# Changelog

## Unreleased

- Added `create` / `queueCreate` with `onConflict` ("fail" | "ignore") on insert-only backends (in-memory, SQLite/D1).
- Added conditional `patch(uuid, spec, { where })`.
- `patchWhere` now returns the number of records actually changed.
- SQLite/D1 unique violations map to `UniqueConstraintError`; added `SqliteBackendOptions.ensureSchema`.
- Added `DurableObjectSocketHost` to `object-repository/transport`.
- Fixed: `patch` / `patchWhere` now validate and encode `set` values through the field's codec, like `create`/`save`. A `json()` field patched with an object was stored raw and broke the next read; a `date()` field was stored as an ISO string instead of epoch ms.

- Fixed the cross-engine bugs the ten application fixtures found (`src/fixtures/*/bugs.test.ts`) and the
  five issues of the cloud-database study. Each behaviour change, with the SQL to run on an existing
  deployment, is in `docs/UPGRADING.md` under "Behaviour changes". In short:
  - Transactions: each batching transaction has its own unit of work (isolated, atomic, dropped on a
    throw); a refused flush evicts what it carried from the identity map; cached instances adopt writes
    committed elsewhere. `discardPending` is required without an interactive `transaction()`.
  - Upsert builds its insert like `createInstance`, seeds the match's equality fields, and lets `set` win
    over `setOnInsert` everywhere; computed patches are validated against the field's schema.
  - groupBy keys are decoded (a relation key is its uuid); aggregates without push-down reduce stored
    values; non-numeric values are ignored by sum/avg/min/max; float sums are compensated; a mistyped
    comparand gets the reference's answer; `select()` fetches what computed fields read; strings order by
    code point; arrays compare by value; value-expression comparisons with nulls follow the reference.
    `AggregateExpr.reduce` was removed.
  - `integer()` holds safe integers, `text()` refuses U+0000, `define()` refuses reserved names; `Model<>`
    works for `timestamps`/`softDelete`; builders accept a `Date` (`Comparand`).
  - Partial unique indexes hold their key only where `where` matches, on every engine.
  - Postgres: text columns `COLLATE "C"`, catalog probes in `current_schema()`, `->` JSON paths, `mod()`
    without `trunc()`. MySQL (8.0.17+): `LONGTEXT`, `utf8mb4_0900_bin`, `varchar(255)` uuid, whole-value
    unique keys over text. SQL provisioning reports failures, builds unique indexes over JSON fields, and
    shortens long index names.
  - SQLite/D1: booleans in set-based writes, change events from native writes, IN lists as one parameter.
  - Mongo: writes wait for index builds; persist is all or nothing; TTL indexes expire; partial
    `isNotNull` builds; a unique index over `array()` is refused; upsert, near-epoch dates, repeated sort
    keys and empty `and()`/`or()` fixed; native writes emit change events. Added `MongoRestoreError` and
    `MongoBackendOptions.transactions`.
  - IndexedDB: non-key comparands and reversed ranges scan instead of throwing `DataError`.

See the README section "Insert-only writes, conditional patch, and SQLite schema ownership".
