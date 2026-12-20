# Magento 2 fixture

The hardest part of Magento 2's MySQL schema rebuilt on object-repository's public API. Magento's own data-layer
operations are run on every engine the test harness has: the in-memory reference, SQLite, IndexedDB, Postgres
via pg-mem, and live Postgres, MySQL and Mongo.

**Source:** https://github.com/magento/magento2 at commit `20994ef879ae2c4e4c99c2b78f3eac3fd741d3ea`. The schema
comes from `app/code/Magento/{Store,Eav,Catalog,ConfigurableProduct,CatalogInventory,UrlRewrite,Customer,
SalesSequence,Quote,Sales}/etc/db_schema.xml`. The query code each case ports is cited above the case.

## What it covers

- `models.ts`: per-module `define*` functions and `defineMagentoModels`. Every model is prefixed `mg_`. They
  cover stores, the EAV attribute registry with attribute sets and options, products with one EAV value table
  per backend type, the materialized-path category tree and its product links, and configurable products.
  They also cover stock items, URL rewrites, customers and visitors, the sales sequence, quotes, and orders
  with items and addresses.
- `app.test.ts`: cases labelled SUPPORTED or GAP, each seeded inline. Most run on every engine and are held
  to the reference. Insert-only writes, error classes and zoned reports are pinned on specific engines.
- `bugs.test.ts`: library bugs found while porting, numbered 1–10. Other fixtures cite them as magento-N. All
  of them are fixed, and the cases are now regression tests.

## Modeling decisions

- Magento's integer surrogate keys (`entity_id`, `attribute_id`, …) stay as `integer()` columns. The record's
  `uuid` is a deterministic natural key such as `"p:12"`, or `"12:73:1"` for an EAV value row. This makes
  writes idempotent and gives composite primary keys without an extra column.
- Composite unique keys are model-level `unique` indexes, as in `db_schema.xml`.
- EAV has one value model per backend type (`varchar`, `int`, `decimal`, `text`), keyed
  `(entity_id, attribute_id, store_id)`. Store 0 is the default scope every store view falls back to. The
  fallback is resolved in the app, because there is no UNION or join.
- The category tree is Magento's materialized path (`path` "1/2/5", `level`, `position`, `children_count`).
  Subtrees are `startsWith("path", p + "/")`. The category `name` and `is_active` are folded onto the row.
- `decimal(20,4)` money and `decimal(12,4)` quantities are `float()`, because there is no decimal type.
- Ids beyond 2^53 (`bigint unsigned`) are stored as zero-padded 20-digit strings in `text()`.
- The three sales-sequence tables collapse into one counter row per (entity type, store). The payment row is
  folded into the order.
- `sales_order` and `sales_order_item` also carry ORM relations, to exercise eager loading and cross-relation
  filters.

## Running

The live engines are skipped when their server is unreachable, unless `REQUIRE_LIVE_DBS=1` is set. The URLs
below are the defaults.

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test \
MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 \
REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/magento
```

## Gaps

Cases labelled **GAP** in `app.test.ts` pin the workaround that works.
The list records the state when the port was written, and the port keeps its workarounds, which
still work. Several of these gaps have since been built: `bigint()` and `decimal()`, sorting by an
expression with `nulls` placement, case-insensitive unique keys, `fold()` matching, string functions
and text aggregates, `topPerGroup`, correlated `existsIn` and related aggregates, `HAVING`, `join`
(both sides), `recurse` (trees and threads), `search` / `textSearch`, `removeWhere`, sequences and
`inc` with `returning`. [REAL_WORLD_GAPS.md](../../../docs/REAL_WORLD_GAPS.md) lists what is
expressible today and what is still missing.

- **Joins, and a "store row, else default row" expression.** Filtering or sorting a product collection by a
  store-scoped attribute takes several queries and a `notInList`, or a fetch-all and an in-memory sort. The
  configurable option select (a 7-way join) is six stitched queries.
- **String REPLACE and SUBSTRING.** Moving a category rewrites every descendant's `path` row by row in a
  transaction.
- **Foreign-key cascades.** Deleting a subtree removes each category and its product links by hand.
- **Dirty-instance protection.** A naive port of `changeParent`'s two counter updates loses unsaved edits
  when overlapping queries refresh shared instances. `patchWhere(…, inc(±n))` avoids this.
- **Portable insert-if-absent.** `create({ onConflict })` (INSERT IGNORE) works on the in-memory and SQL
  backends, not on IndexedDB or Mongo, so the port uses `upsert`.
- **A single duplicate-key error class.** `UniqueConstraintError` comes only from the reference and SQLite.
- **Case-insensitive unique keys and Unicode folding.** Customer email per website and `request_path` rely on
  `utf8_general_ci`, so the port uses normalized shadow columns. Search folds ASCII only.
- **Integers beyond 2^53.** These are stored as padded strings.
- **Decimal money.** `float()` shows artifacts such as `1.1 × 3 = 3.3000000000000003`. Integer
  ten-thousandths are exact.
- **Row locks.** `inc()` is atomic, but there is no SELECT … FOR UPDATE for read-then-write inside a
  transaction.
