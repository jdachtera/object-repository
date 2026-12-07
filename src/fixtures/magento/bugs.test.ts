/**
 * Bugs found porting Magento 2's data layer (see README.md "Findings"). Each is a minimal reproduction written
 * with `it.fails`, so this file stays green while the bug exists and turns red once it is fixed. Every case was
 * run once as a plain `it` to confirm it fails for the stated reason (the failure is quoted in its comment).
 *
 * Engine-specific cases open that engine directly (`engines.list.find(e => e.name === …)`); the in-memory
 * reference is `engines.reference()`.
 */
import { describe, it, expect } from "vitest";
import { useEngines } from "../../testing/engines.testutil.js";
import type { Backend } from "../../core/Backend.js";
import { RepositoryManager } from "../../repository/RepositoryManager.js";
import { text, scalar } from "../../properties/factories.js";
import { eq, gte, lte, lt, endsWith, includesText, or } from "../../expressions/builders.js";
import { field } from "../../expressions/values.js";
import type { StandardSchemaV1 } from "../../core/standardSchema.js";
import { defineCatalog, defineEav, defineStore, defineInventory, defineSales, defineUrlRewrite } from "./models.js";

const engines = useEngines("mg_");

/** Open one engine by its harness name; skips the case when that server isn't reachable. */
async function open(name: string, skip: () => void): Promise<Backend> {
  const backend = await engines.list.find((e) => e.name === name)!.open();
  if (!backend) skip();
  return backend!;
}

async function boot<M>(backend: Backend, define: (orm: RepositoryManager) => M) {
  const orm = new RepositoryManager({ backend });
  const m = define(orm);
  await orm.ready();
  return { orm, m };
}

const catalog = (orm: RepositoryManager) => ({ ...defineStore(orm), ...defineEav(orm), ...defineCatalog(orm) });

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 1. Postgres orders and compares text by the database's linguistic collation
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("BUG Postgres text order/comparison follows the database collation (en_US.utf8), not code-point order", () => {
  // Magento: Catalog/Model/ResourceModel/Category::getCategoryWithChildren — `path LIKE '%/3' OR path LIKE '%/3/%'
  // ORDER BY path` — relies on byte order of the materialized path to get parents before their subtrees, and the
  // admin product grid sorts by SKU. The reference (JS `<`), SQLite, MySQL (the backend forces utf8mb4_bin), Mongo,
  // IndexedDB and pg-mem all order by code point; real Postgres emits a bare ORDER BY "path" and the test
  // database's collation is en_US.utf8, which ignores '/' and '-' at the first level and sorts case-insensitively.
  // Plain-`it` failure: expected [ '1/2/3', '1/2/3/4', '1/2/3/41', '1/2/3/4/11' ] to deeply equal
  // [ '1/2/3', '1/2/3/4', '1/2/3/4/11', '1/2/3/41' ]  (and the SKU order / `lt` result set likewise).
  // Suspected cause: src/backends/sql/SqlBackend.ts orderClause() and compile.ts compileCompare() emit no
  // COLLATE "C" for Postgres text columns (dialect.ts creates them as plain `text`).
  const scenario = async (backend: Backend) => {
    const { m } = await boot(backend, catalog);
    for (const [entity_id, path] of [
      [3, "1/2/3"],
      [4, "1/2/3/4"],
      [41, "1/2/3/41"],
      [11, "1/2/3/4/11"],
      [5, "1/2/5"]
    ] as const) {
      m.category.save(m.category.createInstance({ uuid: `c:${entity_id}`, entity_id, path, position: 1, name: `c${entity_id}` }));
    }
    for (const [entity_id, sku] of [
      [1, "MJ01"],
      [2, "mh01"],
      [3, "MH01"],
      [4, "24-MB01"]
    ] as const) {
      m.product.save(m.product.createInstance({ uuid: `p:${entity_id}`, entity_id, sku }));
    }
    await m.product.persist();
    return {
      withChildrenByPath: (await m.category.all().filter(or(endsWith("path", "/3"), includesText("path", "/3/"))).sort("path").list()).map((c) => c.path),
      skuGrid: (await m.product.all().sort("sku").list()).map((p) => p.sku),
      skuBelowMH01: (await m.product.all().filter(lt("sku", "MH01")).list()).map((p) => p.sku).sort()
    };
  };

  it("the reference orders by code point (the contract the other engines meet)", async () => {
    expect(await scenario(engines.reference())).toEqual({
      withChildrenByPath: ["1/2/3", "1/2/3/4", "1/2/3/4/11", "1/2/3/41"],
      skuGrid: ["24-MB01", "MH01", "MJ01", "mh01"],
      skuBelowMH01: ["24-MB01"]
    });
    for (const name of ["SQLite", "MySQL", "Mongo"]) {
      const backend = await engines.list.find((e) => e.name === name)!.open();
      if (backend) expect([name, await scenario(backend)]).toEqual([name, await scenario(engines.reference())]);
    }
  });

  it.fails("BUG: Postgres ORDER BY path / sku and `sku < 'MH01'` disagree with the reference", async (ctx) => {
    const backend = await open("Postgres", () => ctx.skip());
    expect(await scenario(backend)).toEqual(await scenario(engines.reference()));
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 2. SUM/AVG over float() fields differ across engines
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("BUG sum/avg of float() money differ between the reference and SQLite/Mongo", () => {
  // Magento: Sales/Model/ResourceModel/Report/Order/Createdat::_aggregateByField — SUM(base_grand_total …) per
  // day/store/status; the dashboard lifetime sales; any totals report. Three ordinary order totals (10.10, 20.20,
  // 30.30): the reference adds left to right (60.599999999999994), as Postgres/MySQL/IndexedDB do, but SQLite's
  // sum() uses Kahan–Babuška–Neumaier summation (3.43+) and Mongo's $sum a double-double accumulator, both
  // returning 60.6. (avg goes through the same accumulators: in the probe for this port, eight totals averaged
  // 7.750000000000001 on the reference and 7.75 on SQLite/Mongo; for these three the averages happen to agree.)
  // Plain-`it` failure on SQLite and on Mongo:
  //   expected { sum: 60.6, avg: 20.2 } to deeply equal { sum: 60.599999999999994, avg: 20.2 }
  // The library promises "identical result either way" for pushed-down aggregates (README, ARCHITECTURE §11).
  // Root cause is the missing decimal type (GAP); the visible defect is the cross-engine disagreement.
  // Suspected cause: src/repository/QueryCollection.ts aggregate() trusts the pushed-down SUM; the reference's
  // reduce (src/expressions/aggregateReduce.ts) sums naively.
  const scenario = async (backend: Backend) => {
    const { m } = await boot(backend, (orm) => ({ ...defineStore(orm), ...defineInventory(orm), ...defineSales(orm) }));
    [10.1, 20.2, 30.3].forEach((base_grand_total, i) =>
      m.order.save(m.order.createInstance({ uuid: `o:${i}`, entity_id: i + 1, increment_id: `00000000${i + 1}`, store_id: 1, status: "complete", base_grand_total }))
    );
    await m.order.persist();
    return m.order.all().filter(eq("status", "complete")).aggregate((a) => ({ sum: a.sum("base_grand_total"), avg: a.avg("base_grand_total") }));
  };

  // Fixed by summing with compensation on the reference (aggregateReduce.ts compensatedSum), as SQLite and
  // Mongo do; Postgres and MySQL now sum each group's values the same way.
  it("reference (compensated sum; it was a naive left-to-right sum)", async () => {
    expect((await scenario(engines.reference())).sum).toBe(60.6); // was 10.1 + 20.2 + 30.3 = 60.599999999999994
  });
  it("BUG: SQLite sum/avg disagree with the reference", async (ctx) => {
    expect(await scenario(await open("SQLite", () => ctx.skip()))).toEqual(await scenario(engines.reference()));
  });
  it("BUG: Mongo sum/avg disagree with the reference", async (ctx) => {
    expect(await scenario(await open("Mongo", () => ctx.skip()))).toEqual(await scenario(engines.reference()));
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 3. MySQL text() is TEXT: 65,535 bytes
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("BUG MySQL stores text() as TEXT and rejects values over 65,535 bytes", () => {
  // Magento: catalog_product_entity_text.value is MEDIUMTEXT (Page Builder product descriptions routinely exceed
  // 64 KB), cms_page.content MEDIUMTEXT, sales_order_item.product_options LONGTEXT. The dialect maps text() to
  // MySQL TEXT and its comment/README claim "no length cap → never truncates long strings" / "no more varchar(255)
  // truncation". Every other engine stores the 80,000-byte value. Plain-`it` failure on MySQL:
  //   Error: Data too long for column 'value' at row 1
  // Suspected cause: src/backends/sql/dialect.ts MYSQL_TYPES.text = "text" (should be MEDIUMTEXT/LONGTEXT).
  const scenario = async (backend: Backend) => {
    const { m } = await boot(backend, catalog);
    const description = "<p>Größe XL — 日本語の説明 🧳</p>".repeat(2_000); // ≈ 80 KB of UTF-8
    m.productText.save(m.productText.createInstance({ uuid: "1:75:0", entity_id: 1, attribute_id: 75, store_id: 0, value: description }));
    await m.productText.persist();
    const back = (await m.productText.all().list())[0]!.value;
    return { bytes: Buffer.byteLength(back), same: back === description };
  };
  it("reference stores it", async () => {
    expect((await scenario(engines.reference())).same).toBe(true);
  });
  it.fails("BUG: MySQL throws 'Data too long' for an 80 KB product description", async (ctx) => {
    expect(await scenario(await open("MySQL", () => ctx.skip()))).toEqual(await scenario(engines.reference()));
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 4. A failed insert leaves a phantom instance in the identity map
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("BUG get(uuid) returns an instance whose insert failed", () => {
  // Magento: UrlRewrite DbStorage::doReplace / insertMultiple catches the duplicate-key error, then looks rewrites up
  // again (findUrlConflicted); Customer save catches AlreadyExistsException and re-reads. After `save(new)` +
  // `persist()` rejects on a unique key, `get(uuid)` must say the record does not exist. It returns the never-stored
  // instance (createInstance put it in the identity cache and nothing evicts it) — on every engine, the reference
  // included; a second manager over the same store correctly finds nothing. `create()` evicts on failure
  // (Repository.evictPendingCreates), `save()` does not. Plain-`it` failure on the reference:
  //   expected { uuid: 'ur:99', … } to be null
  // Suspected cause: src/repository/Repository.ts persist() only evicts `pendingCreates`; createInstance() caches.
  it("BUG: after a unique violation, get(uuid) returns the record the store refused", async () => {
    const backend = engines.reference();
    const { m } = await boot(backend, defineUrlRewrite);
    m.urlRewrite.save(m.urlRewrite.createInstance({ uuid: "ur:1", url_rewrite_id: 1, entity_type: "product", entity_id: 10, request_path: "a.html", target_path: "x", store_id: 1 }));
    await m.urlRewrite.persist();
    m.urlRewrite.save(m.urlRewrite.createInstance({ uuid: "ur:99", url_rewrite_id: 99, entity_type: "product", entity_id: 11, request_path: "a.html", target_path: "y", store_id: 1 }));
    await expect(m.urlRewrite.persist()).rejects.toThrow();
    const cold = defineUrlRewrite(new RepositoryManager({ backend }));
    expect(await cold.urlRewrite.get("ur:99")).toBeNull(); // the store has no such row…
    expect(await m.urlRewrite.get("ur:99")).toBeNull(); // …but the repository that tried to write it says it has
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 5. persist() inside orm.transaction() escapes the rollback on write-batching engines
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("BUG a persist() inside orm.transaction() is not rolled back on in-memory / IndexedDB / SQLite / Mongo", () => {
  // Magento: QuoteManagement::submitQuote places the order (orderManagement->place persists the order and its
  // items, then the payment and inventory observers run) inside one DB transaction; an exception later rolls the
  // order back. The README's interactive example persists mid-callback ("now visible to the next read in this tx;
  // atomic on commit") and RepositoryManager.transaction's JSDoc says "If fn throws, nothing is persisted". On
  // Postgres/MySQL that holds. On a write-batching backend the tx-scoped repository's persist() flushes straight to
  // the store and survives the throw — although patch()/upsert()/create() are refused there precisely because they
  // "commit immediately and won't roll back". SQLite is affected too even though its capabilities say
  // `transactions: true` and the docs list it with Postgres/MySQL as a real-transaction engine: SQLiteBackend has
  // no transaction() method, so the manager runs it as write-batching (patch() inside it throws as well).
  // IndexedDB and Mongo behave like the reference (write-batching). (pg-mem, too, keeps the row — its emulated
  // ROLLBACK doesn't undo the write — so it is left out of the control.)
  // Plain-`it` failure on the reference, SQLite, IndexedDB and Mongo: expected 1 to be +0 (the order is still there).
  // Suspected cause: src/repository/Repository.ts persist() does not check txState.mode === "batching" (unlike
  // assertImmediateWriteAllowed); src/backends/sqlite/SQLiteBackend.ts lacks transaction().
  const scenario = async (backend: Backend) => {
    const { orm, m } = await boot(backend, (orm) => ({ ...defineStore(orm), ...defineInventory(orm), ...defineSales(orm) }));
    await orm
      .transaction(async (tx) => {
        const orders = tx.repository<typeof m.order>("mg_sales_order");
        orders.save(orders.createInstance({ uuid: "o:1", entity_id: 1, increment_id: "000000001", store_id: 1, state: "new", status: "pending" }));
        await orders.persist(); // place(): the order must exist for the observers that follow
        throw new Error("payment declined");
      })
      .catch(() => undefined);
    return m.order.all().count();
  };
  it("Postgres/MySQL roll it back", async () => {
    for (const name of ["Postgres", "MySQL"]) {
      const backend = await engines.list.find((e) => e.name === name)!.open();
      if (backend) expect([name, await scenario(backend)]).toEqual([name, 0]);
    }
  });
  it("BUG: the reference keeps the order after the transaction threw", async () => {
    expect(await scenario(engines.reference())).toBe(0);
  });
  for (const name of ["SQLite", "IndexedDB", "Mongo"]) {
    it(`BUG: ${name} keeps the order after the transaction threw`, async (ctx) => {
      expect(await scenario(await open(name, () => ctx.skip()))).toBe(0);
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 6. Pushed-down groupBy returns raw driver values as keys
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("BUG SQL groupBy keys are not decoded: Postgres integer keys come back as strings, MySQL booleans as 0/1", () => {
  // Magento: Category::getProductCount for the admin tree (COUNT … GROUP BY category_id), the report's GROUP BY
  // store_id, Reports' GROUP BY is_active/customer_group. `groupBy("category_id")` is typed `key: number`; real
  // Postgres returns the BIGINT column as the driver's string ("4"), MySQL returns a boolean() TINYINT(1) key as
  // 1/0. Rows themselves are decoded (decodeValue) — only aggregate keys are not. Plain-`it` failure on Postgres:
  //   expected [ [ '3', 1 ], [ '4', 2 ] ] to deeply equal [ [ 3, 1 ], [ 4, 2 ] ]
  // and on MySQL: expected [ [ 0, 1 ], [ 1, 2 ] ] to deeply equal [ [ false, 1 ], [ true, 2 ] ].
  // Suspected cause: src/backends/sql/SqlBackend.ts aggregate(): `key: plan.groupBy.map((_, i) => row[`g${i}`])`.
  const counts = async (backend: Backend) => {
    const { m } = await boot(backend, catalog);
    for (const [category_id, product_id] of [
      [3, 1],
      [4, 1],
      [4, 2]
    ]) {
      m.categoryProduct.save(m.categoryProduct.createInstance({ uuid: `${category_id}:${product_id}`, category_id, product_id }));
    }
    for (const [entity_id, is_active] of [
      [3, true],
      [4, true],
      [5, false]
    ] as const) {
      m.category.save(m.category.createInstance({ uuid: `c:${entity_id}`, entity_id, path: `1/2/${entity_id}`, position: 1, name: "x", is_active }));
    }
    await m.category.persist();
    return {
      perCategory: (await m.categoryProduct.all().groupBy("category_id", (a) => ({ n: a.count() }))).map((g) => [g.key, g.n]).sort(),
      perActive: (await m.category.all().groupBy("is_active", (a) => ({ n: a.count() }))).map((g) => [g.key, g.n]).sort()
    };
  };
  it("reference keys keep their types", async () => {
    expect(await counts(engines.reference())).toEqual({ perCategory: [[3, 1], [4, 2]], perActive: [[false, 1], [true, 2]] });
  });
  it("BUG: Postgres integer group keys are strings", async (ctx) => {
    expect((await counts(await open("Postgres", () => ctx.skip()))).perCategory).toEqual([[3, 1], [4, 2]]);
  });
  it("BUG: MySQL boolean group keys are 0/1", async (ctx) => {
    expect((await counts(await open("MySQL", () => ctx.skip()))).perActive).toEqual([[false, 1], [true, 2]]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 7. Mongo: a field-vs-field comparison treats a missing value as smaller than any number
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("BUG Mongo computed comparison (field vs field) matches rows whose operand is missing", () => {
  // Magento: CatalogInventory Stock::updateSetOutOfStock — `is_in_stock = 0 WHERE qty <= min_qty` (both columns;
  // qty is nullable). The reference (and SQL: NULL <= x is unknown) treats a missing operand as unordered → no
  // match. Mongo compiles `lte(field("qty"), field("min_qty"))` to `$expr: { $lte: ["$qty", "$min_qty"] }`, and in
  // BSON order a missing/null value sorts before numbers, so the NULL-qty item is flagged out of stock.
  // Plain-`it` failure on Mongo: expected [ 'si:1', 'si:2' ] to deeply equal [ 'si:1' ]
  // Suspected cause: src/backends/mongo/MongoBackend.ts expr() (and MONGO_VALUES.vcompare) emit no null guard.
  const scenario = async (backend: Backend) => {
    const { m } = await boot(backend, defineInventory);
    m.stockItem.save(m.stockItem.createInstance({ uuid: "si:1", item_id: 1, product_id: 30, qty: 0, min_qty: 0, is_in_stock: 1 }));
    m.stockItem.save(m.stockItem.createInstance({ uuid: "si:2", item_id: 2, product_id: 31, min_qty: 0, is_in_stock: 1 })); // qty NULL
    m.stockItem.save(m.stockItem.createInstance({ uuid: "si:3", item_id: 3, product_id: 32, qty: 5, min_qty: 0, is_in_stock: 1 }));
    await m.stockItem.persist();
    return (await m.stockItem.all().filter(lte(field("qty"), field("min_qty"))).list()).map((s) => s.uuid).sort();
  };
  it("reference: only the zero-qty item", async () => {
    expect(await scenario(engines.reference())).toEqual(["si:1"]);
  });
  it.fails("BUG: Mongo also matches the NULL-qty item", async (ctx) => {
    expect(await scenario(await open("Mongo", () => ctx.skip()))).toEqual(["si:1"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 8. scalar() values are stored JSON-encoded in SQL columns, so filters on them never match
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("BUG filters on a scalar() property match nothing on Postgres / MySQL / pg-mem", () => {
  // Magento: customer_visitor.visitor_id / catalog_product_frontend_action.action_id are BIGINT UNSIGNED. The
  // factories' own doc suggests `scalar()` for "a BigInt stored as text". On the columnar SQL engines the value is
  // written JSON-encoded ('"00000000000000000001"', dialect.ts encodeValue case "scalar") but a filter binds the
  // plain string, so `eq`/`gte` compare against the quoted text: the lookup by id finds nothing. The reference,
  // SQLite, IndexedDB and Mongo find the row. Plain-`it` failure on Postgres:
  //   expected { exact: [], atLeast: [ '18446744073709551615' ] } to deeply equal
  //   { exact: [ '9007199254740993' ], atLeast: [ '18446744073709551615', '9007199254740993' ] }
  // Suspected cause: src/backends/sql/compile.ts compileCompare() pushes down a compare on a "scalar" column
  // without encoding the operand the way encodeValue() encoded the stored value.
  const bigint: StandardSchemaV1<unknown, bigint> = {
    "~standard": { version: 1, vendor: "mg-fixture", validate: (v) => (typeof v === "bigint" ? { value: v } : { issues: [{ message: "bigint" }] }) }
  };
  const key = (n: bigint) => n.toString().padStart(20, "0");
  const scenario = async (backend: Backend) => {
    const { m } = await boot(backend, (orm) => ({
      visitor: orm.define({
        name: "mg_customer_visitor_scalar",
        properties: { visitor_id: scalar<bigint, string>(bigint, { encode: key, decode: (s) => BigInt(s) }), session_id: text() }
      })
    }));
    [1n, 9007199254740993n, 18446744073709551615n].forEach((visitor_id, i) => m.visitor.save(m.visitor.createInstance({ uuid: `v:${i}`, visitor_id, session_id: `s${i}` })));
    await m.visitor.persist();
    return {
      exact: (await m.visitor.all().filter(eq("visitor_id", key(9007199254740993n))).list()).map((v) => v.visitor_id.toString()),
      atLeast: (await m.visitor.all().filter(gte("visitor_id", key(9007199254740993n))).list()).map((v) => v.visitor_id.toString()).sort()
    };
  };
  it("reference, SQLite, IndexedDB, Mongo find the visitor", async () => {
    const expected = { exact: ["9007199254740993"], atLeast: ["18446744073709551615", "9007199254740993"] };
    expect(await scenario(engines.reference())).toEqual(expected);
    for (const name of ["SQLite", "IndexedDB", "Mongo"]) {
      const backend = await engines.list.find((e) => e.name === name)!.open();
      if (backend) expect([name, await scenario(backend)]).toEqual([name, expected]);
    }
  });
  for (const name of ["Postgres", "MySQL", "Postgres (pg-mem)"]) {
    it.fails(`BUG: ${name} eq/gte on the scalar() column miss`, async (ctx) => {
      expect(await scenario(await open(name, () => ctx.skip()))).toEqual(await scenario(engines.reference()));
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 9. SQLite native patch/upsert cannot bind a boolean
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("BUG SQLite patch/patchWhere/upsert setting a boolean() field throws", () => {
  // Magento: `UPDATE quote SET is_active = 0` when the cart converts (QuoteManagement::submitQuote),
  // `is_in_stock = 0` (Stock::updateSetOutOfStock), `UPDATE store SET is_active = …`. With those columns declared
  // boolean(), SQLite's native patchMany/upsert bind the JS boolean as a statement parameter, which node:sqlite
  // rejects; every other engine applies the write. Plain-`it` failure on SQLite:
  //   TypeError: Provided value cannot be bound to SQLite parameter 1.
  // Suspected cause: src/backends/sqlite/SQLiteBackend.ts patchDataExpr() / setFieldsExpr() push `op.value`
  // unconverted (filters go through coerce(), which maps booleans; and storing 1/0 via json_set would also lose the
  // JSON boolean type — `json('true')` is needed).
  const scenario = async (backend: Backend, write: "patchWhere" | "upsert") => {
    const { m } = await boot(backend, (orm) => ({ ...defineStore(orm), ...defineInventory(orm), ...defineSales(orm) }));
    m.quote.save(m.quote.createInstance({ uuid: "q:1", entity_id: 1, store_id: 1, is_active: true }));
    await m.quote.persist();
    if (write === "patchWhere") await m.quote.patchWhere(eq("entity_id", 1), { is_active: false });
    else await m.quote.upsert(eq("entity_id", 1), { set: { is_active: false } });
    return (await m.quote.all().list()).map((q) => q.is_active);
  };
  it("reference deactivates the quote", async () => {
    expect(await scenario(engines.reference(), "patchWhere")).toEqual([false]);
    expect(await scenario(engines.reference(), "upsert")).toEqual([false]);
  });
  it.fails("BUG: SQLite patchWhere({ is_active: false }) throws", async (ctx) => {
    expect(await scenario(await open("SQLite", () => ctx.skip()), "patchWhere")).toEqual([false]);
  });
  it.fails("BUG: SQLite upsert({ set: { is_active: false } }) throws", async (ctx) => {
    expect(await scenario(await open("SQLite", () => ctx.skip()), "upsert")).toEqual([false]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 10. pg-mem: a to-one relation filter compiles to SQL pg-mem cannot parse
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("BUG (pg-mem only) cross-relation filter on a to-one reference crashes", () => {
  // Magento: Reports' bestsellers / "items of complete orders" — sales_order_item JOIN sales_order ON status. The
  // relation rewrite produces `IN` over the to-one reference, which PostgresBackend pushes down as
  // ("_extra"::jsonb #> '{order}') IN ('"o:1"'::jsonb, …). Real Postgres runs it; pg-mem — one of the harness's
  // engines and the library's own Postgres test double — fails to parse `#>`. Low severity (an emulator gap), but the
  // query crashes instead of falling back to the scan path the backend has for everything else it can't compile.
  // Plain-`it` failure on pg-mem: Error: 💔 Your query failed to parse. … Unexpected op_compare token: ">".
  // Suspected cause: src/backends/sql/dialect.ts postgresDialect.jsonExtract (`#>`) used for relation references.
  const scenario = async (backend: Backend) => {
    const { m } = await boot(backend, (orm) => ({ ...defineStore(orm), ...defineInventory(orm), ...defineSales(orm) }));
    const order = m.order.createInstance({ uuid: "o:1", entity_id: 1, increment_id: "000000001", store_id: 1, status: "complete" });
    m.order.save(order);
    m.orderItem.save(m.orderItem.createInstance({ uuid: "oi:1", item_id: 1, order_id: 1, sku: "24-MB01", qty_ordered: 1, order }));
    await m.orderItem.persist();
    return (await m.orderItem.all().filter(eq("order.status", "complete")).list()).map((i) => i.sku);
  };
  it("reference resolves the relation filter", async () => {
    expect(await scenario(engines.reference())).toEqual(["24-MB01"]);
  });
  it.fails("BUG: pg-mem fails to parse the pushed-down relation filter", async (ctx) => {
    expect(await scenario(await open("Postgres (pg-mem)", () => ctx.skip()))).toEqual(["24-MB01"]);
  });
});

