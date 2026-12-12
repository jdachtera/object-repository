# Magento 2 on object-repository

A realism benchmark in the style of [`docs/QUERY_SURFACE.md`](../../../docs/QUERY_SURFACE.md): the hardest part of
Magento 2's MySQL schema rebuilt on this library's public API, and the application's own data-layer operations
replayed on every engine (in-memory reference, SQLite, IndexedDB, pg-mem, live Postgres 16, live MySQL 8, live Mongo)
through `src/testing/engines.testutil.ts`.

- **Source:** https://github.com/magento/magento2 at commit `20994ef879ae2c4e4c99c2b78f3eac3fd741d3ea` (shallow,
  sparse clone). Schema read from `app/code/Magento/{Store,Eav,Catalog,ConfigurableProduct,CatalogInventory,UrlRewrite,
  Customer,SalesSequence,Quote,Sales}/etc/db_schema.xml`. Query code read (and cited above each case):
  `Eav/Model/ResourceModel/{ReadHandler,AttributePersistor}.php`, `Eav/Model/ResourceModel/Entity/Attribute/Collection.php`,
  `Catalog/Model/ResourceModel/{Category,Category/Tree,Collection/AbstractCollection,Product/Collection}.php`,
  `ConfigurableProduct/Model/ResourceModel/{Product/Type/Configurable,Attribute/OptionSelectBuilder}.php`,
  `CatalogInventory/Model/ResourceModel/Stock.php`, `UrlRewrite/Model/Storage/DbStorage.php`,
  `Customer/Model/ResourceModel/Customer.php`, `SalesSequence/Model/Sequence.php`, `Quote/Model/QuoteManagement.php`,
  `Sales/Block/Order/History.php`, `Sales/Model/ResourceModel/Report/Order/Createdat.php`,
  `Reports/Model/ResourceModel/Report/AbstractReport.php`.
- **Files:** [`models.ts`](./models.ts) (per-module `define*` functions + `defineMagentoModels`),
  [`app.test.ts`](./app.test.ts) (SUPPORTED / GAP operations), [`bugs.test.ts`](./bugs.test.ts) (repros written as `it.fails`; all fixed now, so plain `it`).
- **Run:**
  ```sh
  PG_URL=postgres://test:test@127.0.0.1:5432/test MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
  MONGO_URL=mongodb://127.0.0.1:27017 REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/magento
  ```
  Last run: `Test Files 2 passed (2) · Tests 230 passed (230)`; `pnpm exec tsc --noEmit -p .` clean.

## The slice

24 models (all prefixed `mg_`), covering the structures Magento is known for:

| Magento table(s) | Model | Why it is in the slice |
| --- | --- | --- |
| `store` | `mg_store` | store views / websites / timezone — the scope every EAV value and report hangs off |
| `eav_attribute` (+ `catalog_eav_attribute.is_global`) | `mg_eav_attribute` | attribute registry, composite unique `(entity_type_id, attribute_code)` |
| `eav_attribute_group`, `eav_entity_attribute` | `mg_eav_attribute_group`, `mg_eav_entity_attribute` | attribute sets → groups → ordered attributes |
| `eav_attribute_option`, `eav_attribute_option_value` | `mg_eav_attribute_option(_value)` | select options with per-store labels and fallback |
| `catalog_product_entity` | `mg_catalog_product_entity` | the static part of the EAV entity |
| `catalog_product_entity_{varchar,int,decimal,text}` | `mg_catalog_product_entity_*` | **EAV value tables per backend type**, `(entity_id, attribute_id, store_id)` unique, store 0 = default |
| `catalog_product_website` | `mg_catalog_product_website` | composite primary key |
| `catalog_category_entity` | `mg_catalog_category_entity` | **materialized-path tree** (`path` "1/2/5", `level`, `position`, `children_count`) |
| `catalog_category_product` | `mg_catalog_category_product` | many-to-many with per-category position |
| `catalog_product_super_link`, `catalog_product_super_attribute` | `mg_catalog_product_super_*` | configurable products |
| `cataloginventory_stock_item` | `mg_cataloginventory_stock_item` | stock per (product, stock/website), decimal qty, counters |
| `url_rewrite` | `mg_url_rewrite` | unique `(request_path, store_id)`, polymorphic `(entity_type, entity_id)` |
| `customer_entity`, `customer_visitor` | `mg_customer_entity`, `mg_customer_visitor` | case-insensitive email uniqueness per website; `bigint unsigned` ids |
| `sales_sequence_meta` + `_profile` + `sequence_order_N` | `mg_sales_sequence` | increment_id generation (collapsed into one counter row) |
| `quote`, `quote_item` | `mg_quote`, `mg_quote_item` | the cart converted into an order |
| `sales_order` (+ `sales_order_payment` folded in), `sales_order_item`, `sales_order_address` | `mg_sales_order*` | multi-currency `base_*`/order amounts, decimal(20,4) money, relations |

Folded for the slice (documented in `models.ts`): category `name`/`is_active` (EAV in Magento) live on the category
row; the payment row lives on the order; the three sequence tables are one counter row.

## Patterns → modeling → status

| Pattern (Magento source) | How it is modeled | Status |
| --- | --- | --- |
| Composite unique keys (`eav_attribute`, `url_rewrite`, EAV value tables, `catalog_category_product`) | model-level `indexes: [{ fields, unique: true }]` | SUPPORTED |
| Composite/natural primary keys (`catalog_product_website`, EAV value rows) | deterministic `uuid` (`"12:73:1"`) + unique index | SUPPORTED |
| EAV read with store→default fallback, global scope (`ReadHandler`) | one filtered/sorted query per value model, overlay in the app (no UNION ALL) | SUPPORTED |
| EAV write: INSERT IGNORE / UPDATE by natural key / "use default" delete (`AttributePersistor`) | `upsert` (setOnInsert-only / set), `remove` | SUPPORTED (`create({onConflict})` only on in-memory/SQLite → GAP) |
| Attribute-set layout (`setAttributeSetFilter`, group sort) | two sorted reads + `inList` stitch | SUPPORTED |
| Filter/sort a collection by an EAV attribute with store fallback (`_joinAttributeToSelect`) | 3 queries + `notInList`, or fetch-all + sort in memory | **GAP** (no join / cross-row fallback expression) |
| Configurable children/parents, link diff (`Configurable::saveProducts/getChildrenIds`) | `super_link` queries both ways, save/remove diff | SUPPORTED |
| Configurable option select (7-way join, `OptionSelectBuilder`) | six dependent queries stitched in memory | **GAP** (no joins) |
| Tree insert: path/level, `MAX(position)+1`, ancestors `children_count + 1` | `startsWith` + `aggregate(max)`, `patchWhere(inList, inc(1))` | SUPPORTED |
| Subtree / direct children / ancestors / breadcrumbs (`getChildren`, `getParentIds`, `loadBreadcrumbsArray`) | `startsWith("path", p + "/")`, `level`, `inList(path ids)`, `endsWith OR includesText` | SUPPORTED (ORDER BY path → **BUG** (fixed) on Postgres) |
| Tree move (`changeParent`: `REPLACE(path)`, level ± Δ, positions) | read + save every affected row in `orm.transaction` | **GAP** (no string REPLACE/SUBSTRING; patch refused in batching tx) |
| Subtree delete + FK cascade (`deleteChildren`) | list + `remove` each, links removed by hand | **GAP** (no delete-by-filter / cascade) |
| Many-to-many with positions, `position + Δ` (`_saveCategoryProducts`) | diff + `patchWhere(..., { position: add(field("position"), Δ) })` | SUPPORTED |
| Pagination with ties (`ORDER BY position ASC, entity_id DESC`) | `sort().sort(…, true)` + `slice` and keyset `page()` | SUPPORTED |
| Counts per group (`getProductCount`) / distinct | `groupBy`, `countDistinct` | SUPPORTED (Postgres int keys as strings → **BUG** (fixed)) |
| `qty = CASE product_id WHEN … THEN qty - n ELSE qty END` (`correctItemsQty`) | `patchWhere` + `switchExpr`/`cmp`/`sub` | SUPPORTED |
| Guarded decrement, `qty <= min_qty` field-vs-field | `patch(…, { where: gte })`, `lte(field, field)` | SUPPORTED (missing operand on Mongo → **BUG** (fixed)) |
| Concurrent stock decrement / sequences (`lockProductsStock` FOR UPDATE) | `inc()` | **GAP** (lost updates: no atomic patch on Postgres/MySQL/in-memory/IndexedDB, no row lock) |
| Polymorphic reference (`url_rewrite.entity_type/entity_id`) | two plain columns, filtered together | SUPPORTED |
| URL lookup with variants + priority (`doFindOneByData`) | `inList` + app-side priority | SUPPORTED (Unicode paths included) |
| Atomic delete-old / check / upsert (`doReplace`) | `orm.transaction` with reads + `save`/`remove` only | SUPPORTED |
| Case-insensitive unique / lookup (utf8_general_ci: email, request_path) | normalized shadow column with the unique key | **GAP** |
| Duplicate-key detection (catch 1062 → AlreadyExists) | `try/catch` around `persist` | **GAP** (error class differs per engine) |
| Unicode case-insensitive search (customer grid) | `includesText(…, { caseInsensitive })` is ASCII-only; normalized search key | **GAP** |
| `bigint unsigned` ids beyond 2^53 | zero-padded 20-digit string in `text()` | **GAP** (no bigint; `scalar()` codec route → **BUG** (fixed) on SQL) |
| increment_id sequence per store with prefix/suffix (`Sequence::getNextValue`) | counter row + `patch(inc(1))`, sprintf in the app | SUPPORTED sequentially (concurrency → GAP above; no auto-increment) |
| Quote → order conversion (`submitQuote`) | `orm.transaction` with tx-scoped reads + `save` | SUPPORTED (a `persist()` inside it → **BUG** (fixed) on batching engines) |
| Customer order history (status IN, created_at DESC + tie-break, paging) | `filter` + `sort` + `page()` | SUPPORTED |
| NULL handling (guest orders, nullable qty/note, `!=` keeps NULLs, IFNULL) | `isNull`/`isNotNull`/`neq`/`coalesce` | SUPPORTED |
| Admin grid: date range, status IN, store, keyword (FULLTEXT MATCH … AGAINST) | `between`/`gte`/`lt`, `inList`, OR of `includesText` | SUPPORTED (no relevance ranking: full-text is a GAP) |
| Sales report `GROUP BY (day, store_id, status)` with `SUM((IFNULL(a)-IFNULL(b))*IFNULL(rate))` | `groupByMany([dateToString, field, field])` with `sum(mul(sub(coalesce…)))` | SUPPORTED (UTC day; float sums → **BUG** (fixed) on SQLite/Mongo) |
| Same report in the store's timezone (`getStoreTZOffsetQuery`) | `dateToString(…, "%Y-%m-%d", "Europe/Berlin")`; on SQLite, a `switchExpr` over the zone's DST transitions (as Magento writes it) | SUPPORTED (zoned `dateToString` is refused on SQLite; the fixture pins that) |
| Multi-currency `base_*` vs order amounts, `base_to_global_rate` | float columns + arithmetic in the aggregate | SUPPORTED |
| decimal(20,4) money / decimal(12,4) qty | `float()`; workaround integer ten-thousandths | **GAP** |
| Relations order ⇄ items (eager load, inverse) | `relationToMany`/`relationToOne` | SUPPORTED |
| Cross-relation filter (items of complete orders) | `eq("order.status", …)` | SUPPORTED except pg-mem (**BUG** (fixed)) |
| Long text (MEDIUMTEXT descriptions, LONGTEXT JSON) + Unicode | `text()`, `json()` | SUPPORTED to ~40 KB; > 64 KB on MySQL → **BUG** (fixed) |
| Multi-step updates on instances (naive `changeParent` counters) | identity-mapped instances; or `patchWhere(…, inc(±n))` | SUPPORTED with `patchWhere`; instance edits compose on Postgres/MySQL/Mongo (read-through keeps unsaved edits), not on the other engines, where a re-query that misses the cache refreshes them |
| Soft delete | — | not used by Magento (quotes use an `is_active` flag, modeled as a column) |

## Findings

### Bugs (regression tests in `bugs.test.ts`)

**Status:** every bug below is **FIXED** in this release unless its row says otherwise; each row says what changed (C1, C2, … name the cross-fixture bug cluster the fix belongs to; the same cluster recurs across fixtures). Their repros in `bugs.test.ts` now run as plain `it` and assert the fixed behaviour.

1. **FIXED** — **Postgres orders/compares text by the database collation, not code point** (high). `ORDER BY path` in
   `Category::getCategoryWithChildren` returns `1/2/3/41` before `1/2/3/4/11` on live Postgres (en_US.utf8, the
   official image's default) while the reference, SQLite, MySQL (forced `utf8mb4_bin`), Mongo, IndexedDB and pg-mem
   return code-point order; the SKU grid sorts `mh01` before `MJ01`; `sku < 'MH01'` includes `mh01`. Range predicates
   (and so keyset cursors) follow the same collation. Expected: code-point order everywhere (e.g. `COLLATE "C"` on
   text columns or in ORDER BY/compare). Cause: `src/backends/sql/SqlBackend.ts` `orderClause()`,
   `src/backends/sql/compile.ts` `compileCompare()`, `postgresDialect.createTable` (plain `text`).
   **Fixed (C1):** Postgres declares every text-backed column `text COLLATE "C"` (created, added or retyped), so sorts, ranges, keyset pages and MIN/MAX follow code-point order; tables from an earlier release need the ALTER in docs/UPGRADING.md.
2. **FIXED** — **`sum`/`avg` of `float()` differ between the reference and SQLite/Mongo** (medium). Order totals 10.10 + 20.20 +
   30.30: reference/Postgres/MySQL/IndexedDB `60.599999999999994`, SQLite (Kahan–Babuška–Neumaier `sum()`) and Mongo
   (double-double `$sum`) `60.6`. Sales reports, dashboard totals. Expected: identical results (README §"push-down …
   identical"). Cause: pushed-down SUM vs the naive reduce in `src/expressions/aggregateReduce.ts`.
   **Fixed (C16):** The reference and IndexedDB sum with compensation (SQLite's algorithm); Postgres/MySQL return each group's float values and the backend sums them the same way.
3. **FIXED** — **MySQL `text()` is `TEXT` and rejects values over 65,535 bytes** (high). An 80 KB product description
   (`catalog_product_entity_text.value` is MEDIUMTEXT; Page Builder content) fails with `Data too long for column
   'value'`; every other engine stores it. The dialect comment says "no length cap". Cause:
   `src/backends/sql/dialect.ts` `MYSQL_TYPES.text = "text"`.
   **Fixed (C2):** MySQL `text()` is `LONGTEXT`.
4. **FIXED** — **`get(uuid)` returns an instance whose insert failed** (medium, all engines). After `save(new)` + `persist()`
   rejects on a unique key (`url_rewrite` duplicate → Magento retries/looks up the conflict), the repository's identity
   cache still serves the never-stored record; a fresh manager returns `null`. `create()` evicts on failure, `save()`
   does not. Cause: `Repository.createInstance` caches, `Repository.persist` evicts only `pendingCreates`.
   **Fixed (C23):** A failed flush drops every instance it carried from the identity map (`PendingWrites`): `get()` returns null for a refused insert and re-reads a refused update.
5. **FIXED** — **`persist()` inside `orm.transaction()` escapes the rollback on write-batching engines** (high). On the reference,
   SQLite, IndexedDB and Mongo, a tx-scoped `persist()` (the README's interactive pattern; `orderManagement->place`
   inside `submitQuote`) commits immediately and survives the callback's throw; Postgres/MySQL roll it back. SQLite is
   documented as a real-transaction engine (capability `transactions: true`) but `SQLiteBackend` has no
   `transaction()`, so it runs as write-batching (and refuses `patch` inside). Expected: "If fn throws, nothing is
   persisted". Cause: `Repository.persist()` does not check `txState.mode === "batching"`; missing
   `SQLiteBackend.transaction`.
   **Fixed (C24):** Each batching transaction writes through its own unit of work, held until the callback returns and dropped on a throw; SQLite is documented as batching.
6. **FIXED** — **SQL `groupBy` keys are raw driver values** (medium). Postgres returns an `integer()` key as the string `"4"`
   (typed `number`), MySQL a `boolean()` key as `0/1`. Product counts per category, report `GROUP BY store_id`.
   Cause: `src/backends/sql/SqlBackend.ts` `aggregate()` (`key: plan.groupBy.map((_, i) => row[`g${i}`])`, no
   `decodeValue`).
   **Fixed (C4):** The Repository decodes every group key to the field's runtime type (number, boolean, `Date`, codecs decoded) on every engine; computed keys take their expression's result type.
7. **FIXED** — **Mongo field-vs-field comparison matches a missing operand** (medium). `lte(field("qty"), field("min_qty"))`
   (`Stock::updateSetOutOfStock`, nullable `qty`) flags the NULL-qty item on Mongo (`$expr` + BSON order puts null
   below numbers); the reference/SQL treat it as unordered. Cause: `MongoBackend.expr()` / `MONGO_VALUES.vcompare`
   without a null guard.
   **Fixed (C29):** Value-expression comparisons with a null or missing operand follow the reference on every engine (`=`/`<=`/`>=` hold for two nulls, `!=` is the negation, `<`/`>` are false).
8. **FIXED** — **Filters on a `scalar()` property match nothing on Postgres, MySQL and pg-mem** (high). The value is stored
   JSON-encoded (`'"00000000000000000001"'`) but filters bind the plain operand, so `eq`/`gte` on a BigInt-as-text
   visitor id (the factories' own suggested use of `scalar()`) silently return `[]`. Cause:
   `src/backends/sql/dialect.ts` `encodeValue` case `"scalar"` vs `src/backends/sql/compile.ts` `compileCompare`.
   **Fixed (C22):** `=`/`!=`/`IN`/`NOT IN` on a `scalar()` column compare its JSON encoding; ranges, sorts and value expressions over it scan.
9. **FIXED** — **SQLite `patch`/`patchWhere`/`upsert` setting a `boolean()` throws** (medium). `quote.is_active = 0`,
   `is_in_stock = 0`: `TypeError: Provided value cannot be bound to SQLite parameter 1`. Cause:
   `SQLiteBackend` `patchDataExpr()` / `setFieldsExpr()` bind `op.value` unconverted.
   **Fixed (C3):** SQLite/D1 send a boolean in a set-based write through `json(?)`, so `json_set` stores a JSON boolean, as `save()` does.
10. **FIXED** — **pg-mem: a to-one relation filter crashes** (low). `eq("order.status", …)` pushes down
    `("_extra"::jsonb #> '{order}') IN (…)`, which pg-mem cannot parse; live Postgres is fine. Cause:
    `postgresDialect.jsonExtract`.
    **Fixed (C14):** Postgres JSON paths compile to `->` chains, which pg-mem parses.

### Gaps (pinned in `app.test.ts`; the test keeps the working workaround green)

- **No joins / no "store row else default row" expression** (high): every store-scoped EAV filter or sort, and the
  configurable option select, becomes several dependent queries stitched in memory (the `NOT IN` list grows with every
  store-view override; sorting by an attribute fetches all values).
- **No atomic server-side update on Postgres/MySQL/in-memory/IndexedDB and no row locking** (high): `inc()` is
  read-modify-write there, so concurrent stock decrements and sequence increments lose updates (5 concurrent `inc(-1)`
  → 1 applied on the reference). There is no auto-increment either, so `sequence_order_N` must be emulated with this
  unsafe counter.
- **`patch`/`patchWhere`/`upsert` are refused inside `orm.transaction` on write-batching engines** (medium): Magento's
  set-based updates inside transactions (`changeParent`, `correctItemsQty`) must be rewritten as read + save there.
- **No decimal type** (high): `decimal(20,4)` money as `float()` → `1.1 × 3 = 3.3000000000000003`; workaround integer
  ten-thousandths.
- **No case-insensitive unique index / equality; ASCII-only case folding** (high for Magento): customer email per
  website and `url_rewrite.request_path` rely on `utf8_general_ci`; workaround normalized shadow columns.
- **Duplicate-key error class is engine-specific** (medium): `UniqueConstraintError` only on the reference and SQLite
  (Postgres/MySQL/Mongo need the opt-in `uniquePreCheck`, IndexedDB has none).
- **No string REPLACE/SUBSTRING value expression** (medium): the subtree `path` rewrite of a category move is
  row-by-row.
- **No delete-by-filter / FK cascade** (medium): subtree delete and its `catalog_category_product` links by hand.
- **`create({ onConflict })` (INSERT IGNORE) only on in-memory/SQLite** (medium): portable substitute is `upsert`.
- **No bigint** (medium): `bigint unsigned` ids > 2^53 as padded strings in `text()`.
- **Zoned `dateToString` refused on SQLite** (low, documented): store-timezone reports there use a `switchExpr`
  over the zone's DST transitions, as Magento itself writes them.
- **No runtime full-text search** (low): admin grid keyword search is an OR of substring matches, no relevance.
- **Identity map refreshes unsaved edits on re-query on SQLite/IndexedDB/in-memory** (low): a naive port of
  `changeParent`'s two counter updates drifts by the moved subtree size on the shared ancestors there; on
  Postgres/MySQL/Mongo read-through keeps the unsaved edits. `patchWhere(…, inc(±n))` works on every engine.

## Operation index

`app.test.ts` (SUPPORTED unless marked): eav_attribute composite unique · attribute set layout · EAV load with store
fallback · AttributePersistor insert-ignore/update/use-default · GAP addAttributeToFilter with fallback · GAP
addAttributeToSort with fallback · GAP create({onConflict}) · configurable saveProducts/children/parents · GAP
configurable option select · category create · subtree/children/ancestors · GAP move subtree · GAP re-query refresh ·
GAP delete subtree · _saveCategoryProducts · category listing pagination with ties · product count per category ·
correctItemsQty · guarded decrement/out-of-stock · GAP concurrent decrements · findOneByData · unique request_path
per store + polymorphic ref · doReplace transaction · GAP case-insensitive URL · GAP duplicate-key error class · GAP
case-insensitive email · GAP Unicode search · GAP bigint ids · increment_id sequence · quote → order conversion ·
order history · order grid · sales report · GAP zoned report · order ⇄ items relations · cross-relation filter ·
long Unicode text · GAP decimal money.
