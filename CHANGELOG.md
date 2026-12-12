# Changelog

## Unreleased

Every behaviour change below, with the SQL or steps to run on an existing deployment, is in
[docs/UPGRADING.md](docs/UPGRADING.md). Design choices are in [docs/DECISIONS.md](docs/DECISIONS.md).

### Added

- `create` / `queueCreate` with `onConflict` ("fail" | "ignore") on insert-only backends (in-memory,
  SQLite/D1); conditional `patch(uuid, spec, { where })`; `patchWhere` returns the number of records
  changed.
- A portable, version-gated migration runner (`object-repository/migrations`, `orm.migrate`,
  `orm.plan`): an operation IR with one reference executor, expand/contract phases behind
  `minSupportedSchemaVersion`, rename windows, a compare-and-set lease, resumable phases, and
  client/server schema-version negotiation on the handshake and the sync path. See
  [docs/MIGRATIONS.md](docs/MIGRATIONS.md).
- `readThrough` on the manager and `capabilities.sharedStore`: over Postgres, MySQL and Mongo,
  `get()` and `list()` read through to the store by default and update cached instances in place.
- Transports: `HttpTransport` `headers` (static or a function), `timeoutMs`, `retries` for reads,
  `HTTP_<status>` errors for non-JSON answers; both transports reopen a dropped change feed with backoff
  (`reconnect`, `onReconnect`), and `WebSocketTransport` pings to find a dead connection (`heartbeatMs`).
- Sync refusals are per change (`SyncPushResult.rejected`, `SyncBackendOptions.onRejected`): the rest
  of a push goes through, and the client takes the server's version of a refused record. The server
  refuses versions that aren't HLC timestamps or run ahead of its clock (`maxClockSkewMs`).
- `ObjectRepositoryError` (with `code`) is the base of every library error; `RemoteError` and
  `isObjectRepositoryError`. Typed errors cross the wire (`WireError.details`) and are rebuilt by
  `RemoteBackend` / `RemoteSyncTarget`. `BackendAdapterOptions.onError` sees internal errors;
  `SqlBackendOptions.onScan` reports queries answered in memory.
- `repo.removeWhere(filter, { hard })`: remove every matching record in one persist (soft-delete models
  stamp the marker unless `hard`).
- `nullable(property)`: a scalar field that takes `null`, typed `T | null` and read back as `null` on
  every engine (an absent value too); `isNull` finds it.
- Optional `Backend.takePending()` / `restorePending()` for custom backends; `discardPending` is
  required without an interactive `transaction()`.
- `timestamps` accepts field names: `timestamps: { createdAt: "created_at", updatedAt: "updated_at" }`.
- `ProvisionWarning` and `isProvisionWarning`: an index that can't be built as declared is reported
  through `onProvisionError` while the model stays usable.
- `uniqueKeySpecs()` (root export) for custom backends; `SqliteBackendOptions.ensureSchema`.
- Mongo: `MongoIdentity.expressions` (read/write value expressions for custom `_id` types; the
  ObjectId identity uses `$toString`/`$toObjectId`), `MongoRestoreError`,
  `MongoBackendOptions.transactions`.
- Postgres/MySQL: a filter that can't be compiled whole no longer reads the whole table; its
  compilable conditions narrow the read and the rest is checked in memory.
- In-memory and IndexedDB: `patch` and `patchWhere` are native and atomic (one step; one readwrite
  transaction).
- Postgres/MySQL: `patch` and `patchWhere` are atomic per record (rows locked with `SELECT … FOR
  UPDATE` and patched in one transaction), so concurrent `inc`s all count and a `where` guard works as an
  optimistic lock.
- `new SyncTargetAdapter({ target, models, policy, maxChanges, maxPush })`: sync pulls and pushes
  scoped by an `AccessPolicy` (pushes checked against the record they replace), pushed records
  validated, pulls paged (`SyncPullResult.hasMore`, `SyncTarget.latest()`); store errors stay on the
  server. `RemoteBackend.count()` counts on the server.
- Field-level read authorization: `AccessPolicy.hide(model, ctx)` on `PolicyBackend` keeps fields out
  of a context's reads, change feed, filters, sorts and writes.
- `new BackendAdapter({ backend, models, expose, commands, maxRows })`: the server validates every
  record a client persists against its model definitions, exposes only the models it defines, and
  refuses a result over `maxRows` (default 10,000) instead of cutting it short. The positional
  constructor is deprecated.
- `DurableObjectSocketHost` in `object-repository/transport`; an optional `onEnd` callback on
  `Transport.subscribe`.

### Changed

- The server half of the transport moved to a new entry, `object-repository/transport/server`
  (`BackendAdapter`, `SyncTargetAdapter`, `createRequestListener`, `attachWebSocketServer`,
  `DurableObjectSocketHost`). `object-repository/transport` keeps the client and the commands, and a
  browser app no longer needs `@types/node` to type-check it.
- Deprecated: `SqlBackend.migrate()` / `rollback()` and the SQL-only migration exports of
  `object-repository/sql`, in favour of `orm.migrate()`, which adopts what they applied. They warn once
  per process and go in the next major.
- `migrate()` and `rollback()` wait for models still being provisioned before they start.
- Transactions are scoped by `AsyncLocalStorage` to the code inside the `orm.transaction` callback.
  Each batching transaction has its own unit of work (isolated, atomic, dropped on a throw); writes
  from outside the callback are never pulled in or refused.
- `patch()` keeps the cached instance and applies the committed values to it in place.
- The in-memory reference defines every query's answer, and every engine now gives it: comparisons
  with `null` and across types (also inside value expressions), `NOT` over absent fields, no ordering
  of arrays and objects, code-point string order, whole-value array equality, compensated float sums,
  decoded `groupBy` keys. `AggregateExpr.reduce` was removed.
- Unique values: a swap of two records' unique values within one persist is refused on every engine
  (persist twice through a temporary value); partial unique indexes hold their key only where `where`
  matches.
- `integer()` holds safe integers; `text()` and uuids refuse U+0000; `define()` refuses reserved names;
  a dotted path through an `array()` field is refused (use `any()`).
- Upsert builds its insert like `createInstance`, seeds the match's equality fields, and lets `set`
  win over `setOnInsert`; `patch`/`patchWhere` validate and encode `set` values through the field's
  codec.
- Postgres: text columns `COLLATE "C"`, catalog probes in `current_schema()`. MySQL (8.0.17+):
  `LONGTEXT`, `utf8mb4_0900_bin`, `varchar(255)` uuids, whole-value unique keys over text; a column
  rename or retype that would need an index rebuild is refused or rebuilds the index. SQL provisioning
  reports failures, builds unique indexes over JSON fields and shortens long index names.
- SQLite/D1: `push`/`addToSet`/`pull` keep object, array and boolean elements as they are (they were
  stored as strings and numbers); `select()` returns stored values as stored; date parts read text dates; booleans in
  set-based writes; change events from native writes; IN lists bound as one parameter.
- Mongo: writes wait for index builds; persist is all or nothing; TTL indexes expire; equality with an
  array value matches the whole array; upsert seeds survive concurrent inserts; a unique index over
  `array()` is refused; native writes emit change events.
- IndexedDB: non-key comparands and reversed ranges scan instead of throwing `DataError`; unique
  indexes over non-key values are checked.
- `RemoteBackend` reports its own writes once, even when the change feed echoes them.

- Package: `engines` (Node 20.16+), a `default` condition on every export and `./package.json` in
  `exports`, sourcemaps in `dist`; the unused optional `zod` peer dependency is gone (any Standard
  Schema validator works).

### Fixed

- About a hundred cross-engine bugs found by the ten application fixtures (`src/fixtures/`), the
  cloud-database study and the review that followed; each has a regression test.
