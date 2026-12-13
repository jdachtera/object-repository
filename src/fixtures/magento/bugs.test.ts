/**
 * Bugs found porting Magento 2's data layer, kept as regression tests: each case asserts the correct behaviour.
 * The numbered sections are the ids other fixtures cite as magento-N.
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
// 1. Postgres orders and compares text in code-point order
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("Postgres text order/comparison follows code-point order, not the database collation (en_US.utf8)", () => {
  // Magento: Category::getCategoryWithChildren — `path LIKE '%/3' OR path LIKE '%/3/%' ORDER BY path` — relies on
  // byte order of the materialized path to get parents before their subtrees, and the admin product grid sorts by
  // SKU. Every engine must order (and range-compare) by code point, whatever the database collation.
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

  it("Postgres ORDER BY path / sku and `sku < 'MH01'` agree with the reference", async (ctx) => {
    const backend = await open("Postgres", () => ctx.skip());
    expect(await scenario(backend)).toEqual(await scenario(engines.reference()));
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 2. SUM/AVG over float() fields agree across engines
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("sum/avg of float() money agree between the reference and SQLite/Mongo", () => {
  // Magento: Sales/Model/ResourceModel/Report/Order/Createdat::_aggregateByField — SUM(base_grand_total …) per
  // day/store/status. Three order totals (10.10, 20.20, 30.30) must sum the same everywhere: every engine sums
  // with compensation, as SQLite's sum() does (60.6, not 60.599999999999994). The root problem — no decimal
  // type — is a GAP in app.test.ts.
  const scenario = async (backend: Backend) => {
    const { m } = await boot(backend, (orm) => ({ ...defineStore(orm), ...defineInventory(orm), ...defineSales(orm) }));
    [10.1, 20.2, 30.3].forEach((base_grand_total, i) =>
      m.order.save(m.order.createInstance({ uuid: `o:${i}`, entity_id: i + 1, increment_id: `00000000${i + 1}`, store_id: 1, status: "complete", base_grand_total }))
    );
    await m.order.persist();
    return m.order.all().filter(eq("status", "complete")).aggregate((a) => ({ sum: a.sum("base_grand_total"), avg: a.avg("base_grand_total") }));
  };

  it("reference (compensated sum; it was a naive left-to-right sum)", async () => {
    expect((await scenario(engines.reference())).sum).toBe(60.6); // a naive left-to-right sum gives 60.599999999999994
  });
  it("SQLite sum/avg agree with the reference", async (ctx) => {
    expect(await scenario(await open("SQLite", () => ctx.skip()))).toEqual(await scenario(engines.reference()));
  });
  it("Mongo sum/avg agree with the reference", async (ctx) => {
    expect(await scenario(await open("Mongo", () => ctx.skip()))).toEqual(await scenario(engines.reference()));
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 3. MySQL text() holds more than 65,535 bytes
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("MySQL stores text() values over 65,535 bytes", () => {
  // Magento: catalog_product_entity_text.value is MEDIUMTEXT (Page Builder product descriptions routinely exceed
  // 64 KB), sales_order_item.product_options LONGTEXT. An 80,000-byte value must be stored.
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
  it("MySQL stores an 80 KB product description", async (ctx) => {
    expect(await scenario(await open("MySQL", () => ctx.skip()))).toEqual(await scenario(engines.reference()));
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 4. A failed insert leaves no instance in the identity map
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("get(uuid) returns null for an instance whose insert failed", () => {
  // Magento: UrlRewrite DbStorage::doReplace catches the duplicate-key error, then looks rewrites up again;
  // Customer save catches AlreadyExistsException and re-reads. After `save(new)` + `persist()` rejects on a unique
  // key, `get(uuid)` must say the record does not exist.
  it("after a unique violation, get(uuid) returns null for the record the store refused", async () => {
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
// 5. persist() inside orm.transaction() is rolled back on write-batching engines
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("a persist() inside orm.transaction() is rolled back on in-memory / IndexedDB / SQLite / Mongo", () => {
  // Magento: QuoteManagement::submitQuote places the order (persisting it and its items) inside one DB
  // transaction; an exception later rolls the order back. A tx-scoped `persist()` mid-callback must not survive
  // the callback's throw on the reference, SQLite, IndexedDB or Mongo. (pg-mem's emulated ROLLBACK doesn't undo
  // the write, so it is left out of the control.)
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
  it("the reference drops the order after the transaction threw", async () => {
    expect(await scenario(engines.reference())).toBe(0);
  });
  for (const name of ["SQLite", "IndexedDB", "Mongo"]) {
    it(`${name} drops the order after the transaction threw`, async (ctx) => {
      expect(await scenario(await open(name, () => ctx.skip()))).toBe(0);
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 6. Pushed-down groupBy keys are decoded to the property's type
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("SQL groupBy keys are decoded: Postgres integer keys come back as numbers, MySQL booleans as true/false", () => {
  // Magento: Category::getProductCount (COUNT … GROUP BY category_id), the report's GROUP BY store_id.
  // `groupBy("category_id")` is typed `key: number`; Postgres drivers return BIGINT as a string and MySQL a
  // TINYINT(1) boolean as 1/0, so keys must be decoded.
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
  it("Postgres integer group keys are numbers", async (ctx) => {
    expect((await counts(await open("Postgres", () => ctx.skip()))).perCategory).toEqual([[3, 1], [4, 2]]);
  });
  it("MySQL boolean group keys are true/false", async (ctx) => {
    expect((await counts(await open("MySQL", () => ctx.skip()))).perActive).toEqual([[false, 1], [true, 2]]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 7. Mongo: a field-vs-field comparison with a missing operand doesn't match
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("Mongo computed comparison (field vs field) skips rows whose operand is missing", () => {
  // Magento: CatalogInventory Stock::updateSetOutOfStock — `is_in_stock = 0 WHERE qty <= min_qty` (qty is
  // nullable). A missing operand is unordered, as in SQL, so the NULL-qty item must not be flagged (Mongo's BSON
  // order puts null below numbers).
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
  it("Mongo matches only the zero-qty item, not the NULL-qty one", async (ctx) => {
    expect(await scenario(await open("Mongo", () => ctx.skip()))).toEqual(["si:1"]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 8. Filters on scalar() values match on the columnar SQL engines
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("filters on a scalar() property match on Postgres / MySQL / pg-mem", () => {
  // Magento: customer_visitor.visitor_id is BIGINT UNSIGNED, and `scalar()` is the documented way to store "a
  // BigInt as text". On the columnar SQL engines the stored value is JSON-encoded, so a filter must compare the
  // encoded operand.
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
    it(`${name} eq/gte on the scalar() column find the visitor`, async (ctx) => {
      expect(await scenario(await open(name, () => ctx.skip()))).toEqual(await scenario(engines.reference()));
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 9. SQLite native patch/upsert binds a boolean
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("SQLite patch/patchWhere/upsert setting a boolean() field writes it", () => {
  // Magento: `UPDATE quote SET is_active = 0` when the cart converts (QuoteManagement::submitQuote),
  // `is_in_stock = 0` (Stock::updateSetOutOfStock). SQLite's native patchMany/upsert must store a JSON boolean.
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
  it("SQLite patchWhere({ is_active: false }) deactivates the quote", async (ctx) => {
    expect(await scenario(await open("SQLite", () => ctx.skip()), "patchWhere")).toEqual([false]);
  });
  it("SQLite upsert({ set: { is_active: false } }) deactivates the quote", async (ctx) => {
    expect(await scenario(await open("SQLite", () => ctx.skip()), "upsert")).toEqual([false]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// 10. pg-mem: a to-one relation filter compiles to SQL pg-mem parses
// ─────────────────────────────────────────────────────────────────────────────────────────────
describe("(pg-mem) cross-relation filter on a to-one reference resolves", () => {
  // Magento: Reports' "items of complete orders" — sales_order_item JOIN sales_order ON status. The relation
  // rewrite produces `IN` over the to-one reference, whose JSON path must compile to SQL pg-mem can parse.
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
  it("pg-mem resolves the relation filter", async (ctx) => {
    expect(await scenario(await open("Postgres (pg-mem)", () => ctx.skip()))).toEqual(["24-MB01"]);
  });
});

