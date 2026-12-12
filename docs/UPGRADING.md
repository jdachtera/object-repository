# Upgrading

What changes for an existing application when it moves to a newer release, and what to run or
change. New API you can ignore is under [New, opt-in](#new-opt-in). Before the first production run of
a migration, read [Running a migration safely](MIGRATIONS.md#running-a-migration-safely).

## Unreleased (since 2.1.0)

The next release is a major version (3.0.0).

### Before you upgrade

These changes need action. Each links to the details.

1. Node 20.16 or later; MySQL 8.0.17 or later (MariaDB is not supported).
2. Server code imports `BackendAdapter`, `SyncTargetAdapter`, `createRequestListener`,
   `attachWebSocketServer` and `DurableObjectSocketHost` from `object-repository/transport/server`, and
   moves to the options constructors `new BackendAdapter({ backend, models, … })` and
   `new SyncTargetAdapter({ target, models, policy, … })` (the positional forms are deprecated). The
   new form caps results at `maxRows` (default 10,000). See
   [The transport](#the-transport-backendadapter-remotebackend).
3. Replace `SqlBackend.migrate()` / `rollback()` with `orm.migrate()` / `orm.rollback()`, importing
   `Migration` from `object-repository/migrations`. Upgrade every process that migrates the store at
   once, and persist pending writes before migrating. See [Migrations](#migrations).
4. Run SQL on existing databases: Postgres text columns to `COLLATE "C"`, a `current_schema()` check and
   `#>` expression indexes ([Postgres](#postgres)); one `ALTER TABLE` per MySQL table ([MySQL](#mysql));
   rebuild partial unique indexes an earlier release built on Postgres, MySQL or SQLite
   ([Unique indexes](#unique-indexes)).
5. Find duplicates before deploying. Postgres and MySQL now build unique indexes over relations and JSON
   fields and report failed `CREATE INDEX`; Mongo writes fail while a unique index can't be built. Run
   `await orm.ready()` against a copy of production. See [Unique indexes](#unique-indexes),
   [Provisioning](#provisioning) and [Mongo](#mongo).
6. On Mongo, drop the old indexes reported as `ProvisionWarning`, fill in TTL copies once, and move
   unique keys off arrays. See [Mongo](#mongo).
7. Fix stored values that no longer validate (`integer()` beyond ±2^53 − 1, U+0000 in text or a uuid)
   and rename properties with reserved names (`uuid`, `_id`, …). See
   [Properties, types and `define()`](#properties-types-and-define).
8. Transport deploy order: update sync clients before the server. `RemoteBackend.create()` needs a
   server of this release; against an older server set `heartbeatMs: 0`. A cross-origin server must allow
   the `x-object-repository-schema` header.
9. Match errors by `error.code` or class, not message text: rebuilt errors lose their
   `VALIDATION_FAILED:` / `FORBIDDEN:` prefix, SQLite unique violations throw `UniqueConstraintError`,
   and MySQL refuses a secondary unique collision at `persist()`. A custom `onProvisionError` that exits
   on any error should let `isProvisionWarning(error)` through.

### Repositories

- A save keeps fields the model doesn't declare (written by a newer or older build). Deleting a property
  no longer purges its values on the next save: remove stored data with a migration
  (`m.dropField("User", "ssn")`).
- While `orm.migrate()` or `orm.rollback()` runs, `save`, `remove`, `persist`, `patch`, `patchWhere`,
  `upsert` and `transaction` on the same manager's repositories throw. Persist pending writes before
  migrating.
- On SQL stores, two saves of the same record before one `persist` produce one change event and one
  `saved` entry.

### Transactions and the identity map

- `orm.transaction()` gives each transaction its own unit of work on in-memory, IndexedDB, SQLite/D1
  and Mongo: `tx.repository(…)` writes are committed in one flush when the callback returns and dropped
  on a throw. `persist()` on a `tx` repository inside the callback writes nothing (before, it committed
  at once and survived a rollback), so a query inside the transaction doesn't see those writes.
- A `SqlBackend` executor without a `transaction` hook declares `transactions: false` and batches
  likewise. SQLite and D1 have no interactive transactions: `patch`, `patchWhere`, `upsert` and `create`
  inside `orm.transaction` stay refused. Use Postgres or MySQL for read-your-writes inside a
  transaction.
- SQLite runs one operation at a time on its connection, so concurrent persists no longer fail or undo
  each other, but one slow operation delays the ones behind it. D1 does not queue.
- A `PolicyBackend` write rule or `HooksBackend` `beforeSave` that refuses a `tx` write fails the whole
  transaction at commit, not at `save()`.
- A transaction covers the code inside its callback (an `AsyncLocalStorage` context), not the manager:
  - Outer-repository writes inside the callback join the transaction; an outer `persist()` there writes
    nothing until it ends (on Postgres/MySQL it writes on the transaction's connection). Outer reads see
    committed data only.
  - A throw no longer discards writes other callers queued, and a commit flushes only its own writes.
  - Other requests' `patch()`, `patchWhere()`, `upsert()` and `create()` run while a transaction is open.
    Inside the callback they are refused on outer repositories: call them on `tx.repository()`.
  - Work left running after the callback (a timer) is outside the transaction; a `tx.repository()` used
    after the transaction ended throws.

  `AsyncLocalStorage` comes from `process.getBuiltinModule` (Node 20.16+, 22.3+, Deno, Bun) or a global.
  Without it (a browser, older Node) every write counts as part of the open transaction, a throw discards
  the shared queue, and outer `patch()`/`upsert()`/`create()` are refused while it is open.
- Postgres and MySQL transactions hold change events until commit and drop them on rollback.
- A failed `persist()` evicts every instance that flush carried. `get(uuid)` then returns `null` for a
  refused insert and re-reads a refused update. A reference you hold keeps its values but is no longer
  the cached instance until you `save()` it again.
- Cached instances take values committed through another Repository object (`tx.repository()`, another
  manager, sync, native SQLite/Mongo writes) in place, for fields you haven't edited. `patch()` and
  `patchWhere()` also update the cached instance in place, and `patch()` returns it. Copy an instance if
  you kept it as a "before" snapshot. The Mongo compatibility layer's
  `findOneAndUpdate(…, { returnDocument: "before" })` returns a copy.
- Over Postgres, MySQL and Mongo, `get()`, `getMany()` and `list()` read through to the store, so other
  app instances' writes are seen. Records update cached instances in place; one with an unpersisted
  write here is served from the cache. This costs a query per read. `new RepositoryManager({ readThrough:
  false })` keeps the old caching; `readThrough: true` reads through on any store.

### Upsert and patch

- Every engine patches natively: concurrent `inc`s all count and a `where` guard admits one writer
  (Postgres and MySQL lock the rows; see [Postgres](#postgres)). A native patch no longer flushes queued
  saves. Behind `multiWriteBackend` a patch fans out natively when every store patches.
- `eq(field, null)` on a `nullable()` field is `isNull`; `inList` with `null` adds the null case,
  `notInList` with `null` removes it.
- `upsert()` seeds a new record with the match's equality fields on every engine (before, only Mongo):
  `upsert(eq("k", v), { set })` inserts `k = v`. Seeded: `eq` on `uuid` or a declared top-level scalar,
  an `and()` of those, a one-value `inList`; `eq` on an `array()` field seeds a one-element array.
  `setOnInsert`, then `set`, take precedence. Rows earlier upserts inserted without the key are never
  matched again. Find them and delete or merge them:

  ```sql
  -- Postgres / MySQL
  SELECT uuid FROM <table> WHERE <k> IS NULL;
  -- SQLite / D1
  SELECT uuid FROM <table> WHERE json_type(data, '$.<k>') IS NULL;
  ```

  On IndexedDB or the in-memory backend, use `filter(isNull("<k>"))` in app code.
- Mongo: an upsert's insert holds only what the record is created with. A declared relation in the match
  (`upsert(eq("owner", id), …)`) is no longer seeded, and neither are `contains`, `isNull`, dotted-path
  or undeclared-field matches. Put such a field in `setOnInsert`.
- Native upsert (SQLite, D1, Mongo) builds the insert like `createInstance`: it keeps `uuid` and
  `createdAt` from `setOnInsert`, fills defaults and starts relations empty. Rows inserted earlier have a
  generated uuid and lack defaulted fields. To backfill a default:

  ```sql
  -- SQLite / D1
  UPDATE <table> SET data = json_set(data, '$.<field>', <default>) WHERE json_type(data, '$.<field>') IS NULL;
  ```

  ```js
  // Mongo
  db.<collection>.updateMany({ <field>: { $exists: false } }, { $set: { <field>: <default> } })
  ```

  To re-key a row to its intended uuid, rewrite its key (SQLite: the `uuid` column and `$.uuid` in
  `data`; Mongo with uuid identity: the `uuid` field) and every row that references it.
- A field in both `set` and `setOnInsert` inserts `set`'s value on every engine (Mongo refused it).
- Native upsert throws `ValidationError` for a missing `required` field or invalid `setOnInsert` value
  when it inserts; such a call is read-then-write, not atomic.
- Computed patches (a value expression, `inc`, `mul`) throw `ValidationError` and write nothing when the
  result fails the field's schema (a fraction into `integer()`, a number into `text()`, past the
  safe-integer range). For integer division write `div(sub(x, mod(x, n)), n)`. To find fractional values
  already stored in `integer()` fields:

  ```sql
  -- SQLite / D1
  SELECT uuid FROM <table> WHERE json_type(data, '$.<f>') = 'real';
  ```

  ```js
  // Mongo
  db.<collection>.find({ $expr: { $and: [{ $isNumber: "$<f>" }, { $ne: ["$<f>", { $trunc: "$<f>" }] }] } })
  ```

- SQLite and Mongo guard native computed writes into `integer()`, `float()` and `date()` by the field's
  range. These computed patches now read, compute in JS and write, so they aren't atomic: a division or
  fraction into `integer()`, a write into a field with its own schema, a `boolean()` or `json()` field,
  string-plus-number concatenation. A computed comparison into `boolean()` is `true`/`false` on SQLite
  (was 1/0).
- A dotted patch key on an undeclared field (`patch({ "meta.on": … })`) writes a top-level property
  literally named `"meta.on"` on every engine but Mongo, which treats it as a path. Patch a declared
  `embedded()` field as a whole to change a nested value portably.

### Queries and aggregates

Results that were wrong on some engines and now match the in-memory reference (no action unless code
relied on the old results):

- `notInList`/`neq` across a relation are the complement of `inList`/`eq`. `select()` compares dates by
  time; a `Date` operand in a value expression is its epoch ms.
- `scalar()` filters on Postgres, MySQL and pg-mem compare the stored JSON. Ranges, sorts and value
  expressions over `scalar()`/`array()`/`embedded()` columns, and sorts on a to-one relation, run in
  memory (correct, but O(table)).
- Long IN lists work at any length; Mongo's empty `and()`/`or()` no longer throw; a repeated sort key
  uses its first occurrence (an old keyset cursor on Mongo may resume at a different point once).
- Aggregates without push-down reduce stored values, and `min`/`max` over large sets don't throw.
- `sum`/`avg`/`min`/`max` ignore non-numeric values and return 0 over a group with none. On SQL these run
  in memory unless the field is `integer()`/`float()`/`date()`.
- Float `sum`/`avg` are compensated on every engine but Mongo (last-bit differences). On Postgres and
  MySQL fractional sums run in JS over each group's values; on MySQL a group's JSON array must fit
  `max_allowed_packet` (about 20 bytes per value). A SQLite older than 3.43 sums plainly.

Changes that can need code changes:

- `timestamps` takes field names: `timestamps: { createdAt: "created_at", updatedAt: "updated_at" }`.
  A name can't be the soft-delete marker's.
- A dotted path through a declared `array()` field (`eq("tags.name", …)`, `gt("xs.0", …)`) is refused
  in filters, sorts, group keys and window partitions. Use `any("tags", eq("name", …))`.
- groupBy keys have the field's runtime type (numbers, booleans, `Date` for `date()`, decoded codecs).
  Arithmetic on a date key needs `key.getTime()`. `groupByExpr`/`groupByMany` keys are typed
  `JsonValue | Date`.
- groupBy over a relation returns the related uuid; load records with `getMany(keys)`. The key type is
  `GroupKey<T[K]>` (`string | null` for a to-one relation).
- Grouping or aggregating by a `computed()` field throws.
- `AggregateExpr.reduce(rows)` is removed; `Queryable.runAggregate` always returns rows with `key:
  unknown[]` (custom `Queryable` implementations only).

#### Value rules

The in-memory reference defines how values compare ([DECISIONS.md](DECISIONS.md) §4), and every engine
now follows it:

- A comparand of the wrong JSON type (`eq("count", "5")`) matches nothing for `=` and orderings and
  everything for `!=`; Postgres, pg-mem and MySQL used to coerce. Convert first
  (`eq("count", Number(id))`). This covers filters, patch/upsert guards, value expressions and partial
  index predicates. On SQLite a field without a fixed type matches only the comparand's JSON type.
- Arrays and objects compare whole with `eq`/`neq`/`inList`/`notInList` and have no order (`lt`/`gt`
  match nothing). On an `array()` field a scalar `inList` member means membership. `contains(xs, [1, 2])`
  takes an element only.
- `not(...)` keeps rows where the field is absent, on SQL too, including a partial index's `where`
  (existing indexes keep their old predicate: see [Unique indexes](#unique-indexes)). Logical value
  expressions read null as false.
- A `null` comparand equals only a stored null and is unordered. Use `isNull`/`isNotNull` for missing
  fields. In value expressions, `=`, `<=`, `>=` hold when both sides are null; SQL wraps such a
  comparison in `COALESCE`, so an index can't serve `eq(field("x"), v)` (plain `eq("x", v)` still can).
- Strings order by code point everywhere (see [Postgres](#postgres)); in memory only an astral character
  against U+E000–U+FFFF moves.
- A comparison with a string holding NUL never holds, and `!=` always does, on every engine (see
  [Properties, types and `define()`](#properties-types-and-define)).

### Properties, types and `define()`

- A uuid can't hold U+0000: `createInstance` and `save` throw `ValidationError`, and a stored NUL uuid
  (possible on SQLite or Mongo) reads but can't be saved. A NUL literal in a value expression is refused.
- `integer()` holds safe integers only (|n| ≤ 2^53 − 1), also with a custom `schema` or codec; a
  migration retyping or copying to integer throws `CoercionError`. Stored rows still read but must be
  brought into range before they are saved. To find them:

  ```sql
  -- Postgres / MySQL
  SELECT uuid FROM <table> WHERE ABS(<col>) > 9007199254740991;
  -- SQLite / D1
  SELECT uuid FROM <table> WHERE ABS(json_extract(data, '$.<field>')) > 9007199254740991;
  ```

  ```js
  // Mongo
  db.<collection>.find({ $and: [{ <field>: { $type: "number" } },
    { <field>: { $not: { $gte: -9007199254740991, $lte: 9007199254740991 } } }] })
  ```

  A 64-bit id belongs in a zero-padded `text()` key.
- `text()` refuses U+0000, as do strings and keys inside `array()` and `embedded()` values (`json()` and
  custom `scalar()` are unchanged). Existing rows read but can't be saved until cleaned:

  ```sql
  -- SQLite / D1: a text() field
  SELECT uuid FROM <table> WHERE instr(json_extract(data, '$.<field>'), char(0)) > 0;
  -- SQLite / D1: an array() or embedded() field, stored as JSON text with the \u0000 escape
  SELECT uuid FROM <table> WHERE instr(json_extract(data, '$.<field>'), '\u0000') > 0;
  -- MySQL: a text() column
  SELECT uuid FROM <table> WHERE LOCATE(CHAR(0), <col>) > 0;
  -- MySQL: an array() or embedded() column
  SELECT uuid FROM <table> WHERE LOCATE('\\u0000', <col>) > 0;
  ```

  ```js
  // Mongo: any string field, including strings inside arrays; for an embedded() field name each string's
  // dotted path (e.g. addr.city). The pattern is the four characters \x00, since MongoDB refuses a real NUL
  // in a regular expression.
  db.<collection>.find({ <field>: { $regex: "\\x00" } })
  ```

- `define()` refuses reserved property names, case-insensitively: `uuid`, `_extra`, `_id`, `__ttl`,
  `_version`, `_deleted`, `_fieldVersions`, and names containing `.` or starting with `$`. Rename the
  field (e.g. `member_uuid`). No data moves: on SQLite, IndexedDB and Mongo a `uuid` property was the
  record identity, and on Postgres/MySQL such a model never provisioned.
- Types: `Model<typeof repo>` is the row type for `timestamps`/`softDelete` repositories (was `never`).
  `softDelete: { field: "deleted_at" }` types the marker as `deleted_at`, so `.deletedAt` on a renamed
  marker no longer compiles. Filter builders accept a `Date` (new type `Comparand`).

### Unique indexes

- A persist that moves a unique value between its records throws `UniqueConstraintError` on every engine,
  as stores always did; the in-memory backend accepted it, so tests may now fail. To swap two values,
  persist through a temporary one (`a.k = tmp`, persist, `b.k = 1`, `a.k = 2`, persist). A migration
  `copyField` that would do this is refused too.
- Partial unique indexes (`indexes: [{ fields, unique: true, where }]`) refuse duplicates only among the
  records `where` matches, on every engine (before, only Mongo). MySQL needs 8.0.13+.
- A partial unique index an earlier release built on Postgres, MySQL or SQLite keeps its old, full-unique
  definition: provisioning never rebuilds an existing index. Dropping it only relaxes the constraint, so
  the rebuild can't fail. Drop it before deploying if its `where` uses `not(...)` or a mistyped comparand
  (see [Value rules](#value-rules)). The portable way is one migration:

  ```ts
  { name: "0042-partial-published-slug", up: (m) => {
      m.dropIndex("<model>", "<index>");
      m.addIndex("<model>", {
        name: "<index>",
        fields: [{ path: "post_type" }, { path: "post_name" }],
        unique: true,
        where: eq("post_status", "publish").serialize()
      });
  } }
  ```

  By hand:

  ```sql
  -- SQLite / D1: drop it; the next startup builds
  -- CREATE UNIQUE INDEX … WHERE json_extract(data, '$.<field>') = '<value>'
  DROP INDEX "<model>_<index>_idx";

  -- Postgres: drop it and restart, or, without a window, build the new one first
  CREATE UNIQUE INDEX CONCURRENTLY "<model>_<index>_p" ON "<model>" ("<cols>") WHERE <predicate>;
  DROP INDEX CONCURRENTLY "<model>_<index>";
  ALTER INDEX "<model>_<index>_p" RENAME TO "<model>_<index>";

  -- MySQL (8.0.13+): drop it and restart, or in one statement
  ALTER TABLE `<model>` DROP INDEX `<model>_<index>`,
    ADD UNIQUE INDEX `<model>_<index>` ((CASE WHEN <predicate> THEN `<col>` END));
  -- a text() column's key part:
  -- (CAST(UNHEX(SHA2(CASE WHEN <predicate> THEN `<col>` END, 256)) AS BINARY(32)))
  ```

  IndexedDB rebuilds on the next open; Mongo keeps the old index and reports a `ProvisionWarning`.
- A partial-index predicate an engine can't express makes `ready()` reject (`Can't build the partial
  unique index …`); it used to be built as a full unique index. On Postgres and MySQL use `=`, `!=`, `<`,
  `>`, `in`, `between`, `isNull` and `and`/`or`/`not`. `exists(k)`/`isNotNull(k)` on the key itself
  builds a plain unique index.
- Postgres and MySQL now build unique indexes over fields with no column (a `relationToOne`, an
  undeclared field, an `embedded()` subfield such as `"address.city"`); they were skipped. The next start
  builds them, locking the table, and fails if rows hold duplicates (missing or JSON-null keys never
  count). To find duplicates for a unique index over a relation `<rel>` and a column `<col>`:

  ```sql
  -- Postgres
  SELECT _extra::jsonb -> '<rel>', <col>, COUNT(*) FROM <table>
   WHERE _extra::jsonb ->> '<rel>' IS NOT NULL AND <col> IS NOT NULL
   GROUP BY 1, 2 HAVING COUNT(*) > 1;
  -- MySQL
  SELECT JSON_EXTRACT(_extra, '$.<rel>'), <col>, COUNT(*) FROM <table>
   WHERE JSON_EXTRACT(_extra, '$.<rel>') IS NOT NULL AND JSON_TYPE(JSON_EXTRACT(_extra, '$.<rel>')) <> 'NULL'
     AND <col> IS NOT NULL
   GROUP BY 1, 2 HAVING COUNT(*) > 1;
  ```

  A unique index over a path into a `json()`, array or custom-scalar column is refused.
  `uniquePreCheck: true` now covers relations and embedded paths too.
- The in-memory reference and IndexedDB's partial check now enforce unique dotted paths into
  `embedded()` (`"billing.customerId"`). An IndexedDB database may already hold such duplicates; saving
  either record is refused until one key changes. Find them with a scan grouped by the path.
- Mongo refuses a unique index that would meet an array: see [Mongo](#mongo).

### Provisioning

- Provisioning failures go to `RepositoryManager({ onProvisionError })` (default `console.error`) and
  reject `orm.ready()`, instead of being swallowed. `ready()` also waits for models with a compatibility
  window. On Postgres, MySQL and Mongo a failed model is retried before each operation on it.
- `ProvisionWarning` (from `object-repository`) means the model works but something needs action (on
  Mongo, an old index with the `dropIndex` to run). It doesn't reject `ready()`. `ensureSchema: false`
  stops provisioning on use only; `migrate()` still runs its DDL.
- Postgres and MySQL report a failed `CREATE INDEX` or `ADD COLUMN` (only "already exists" is ignored),
  so a database where a declared index silently failed now fails `ready()`. Common causes are existing
  duplicates (`SELECT email, COUNT(*) FROM users GROUP BY email HAVING COUNT(*) > 1`) and MySQL index
  names over 64 characters.
- Postgres and MySQL never run provisioning DDL inside a transaction. Failed models are retried before
  `BEGIN`, on every transaction, so fix a lasting failure rather than leave it.
- Postgres and MySQL shorten an index name `<model>_<index name>` over 63 (Postgres) or 64 (MySQL)
  characters to 54 (55 on MySQL) characters, `_` and an 8-hex-digit hash. MySQL builds the indexes it
  used to skip. Postgres keeps an existing truncated name, unless two indexes shared their first 63
  characters: both are rebuilt under new names, and the old one can be dropped:
  `DROP INDEX "<first 63 characters>";`.

### Migrations

- `orm.migrate()` runs on the portable runner, which keeps a journal and adopts the old SQL-only history
  (see [Upgrading an existing database](MIGRATIONS.md#upgrading-an-existing-database)). It evaluates
  every `up()` on every run to detect edits, so keep `up()` free of side effects. Legacy builder aliases
  (`createTable`, `addColumn`, `createIndex`, …) still work. `m.sql()` parameters must be JSON values
  (pass a `Date` as a number or ISO string). An unknown column type gets the generic column; `uuid`
  becomes `text`.
- `SqlBackend.migrate()` and `rollback()` are deprecated, with the `Migration`, `SchemaBuilder`,
  `runMigrations`, `rollbackMigrations`, `isMigratable` and `MIGRATIONS_TABLE` exports of
  `object-repository/sql`. They warn once per process and will be removed. Pass the same migrations to
  `orm.migrate()`; its first run adopts what the old flow recorded, so nothing is applied twice:

  ```ts
  // before
  import type { Migration } from "object-repository/sql";
  await postgresBackend.migrate(migrations);
  // after
  import type { Migration } from "object-repository/migrations";
  await orm.migrate(migrations);
  ```

  Deploy it to every process that migrates the store at once.
- A stored `null` counts as unset in `addField`, `copyField` and `renameField` (Mongo and IndexedDB
  treated it as a value).
- A migration with a `schemaVersion` runs its destructive steps only once `minSupportedSchemaVersion`
  reaches it and `applyContracts: true` is passed. Migrations without one run whole.
- MySQL journals each phase page by page and resumes after an interruption; Postgres runs a phase as one
  transaction.
- `observe(backend)` emits no `migrate`/`rollback` metrics; time `orm.migrate()` itself.

### `PolicyBackend`

- New `AccessPolicy.hide(model, ctx)` hides top-level fields from a context's results and change events,
  and refuses filters, sorts and saves that name them. `raw()` is not covered.
- At `persist`, the stored row behind each uuid must also be visible to and writable by the context. A
  refusal drops the whole batch and surfaces at `persist()`, not `save()`. `create()` skips this check
  when the backend honours `insertOnly`.
- A write with a non-string `uuid`, or a remove without a non-empty string uuid, is refused.
- `migrate` and `rollback` exist only when the wrapped backend is migratable. Check
  `isMigratable(policy)` first, or use `orm.migrate()`.

### The transport (`BackendAdapter`, `RemoteBackend`)

- The server half moved to `object-repository/transport/server` (`BackendAdapter`, `SyncTargetAdapter`,
  `createRequestListener`, `attachWebSocketServer`, `DurableObjectSocketHost` and their option types).
  `object-repository/transport` keeps the client and shared commands, and no longer needs `@types/node`.

  ```ts
  // before
  import { BackendAdapter, createRequestListener } from "object-repository/transport";
  // after
  import { BackendAdapter, createRequestListener } from "object-repository/transport/server";
  ```

  A test using `InProcessTransport` imports from both entries.
- `new BackendAdapter({ backend, models, … })` replaces the deprecated positional constructor. Pass the
  server's `RepositoryManager` (with the clients' models defined) as `models`, or `models: null` to
  validate in the backend. The adapter validates persisted records (`VALIDATION_FAILED`), exposes only
  those models (`expose` narrows them; formerly `allowedModels`), and refuses a result over `maxRows`
  (default 10,000) with `TOO_MANY_ROWS`, where `maxPageSize` truncated it. Page large reads or raise
  `maxRows`. `fingerprint` and `schema` are options. A `PolicyBackend` refusal arrives as `FORBIDDEN`.
- `new SyncTargetAdapter({ target, models, policy, … })` replaces the deprecated positional constructor.
  It validates pushes, applies an `AccessPolicy` (needs the target's new `latest()`), pages pulls
  (`maxChanges`, default 1,000, `SyncPullResult.hasMore`) and caps pushes (`maxPush`). A custom
  `SyncTarget` may take `options.limit` on `pull` and set `hasMore`.
- A partly refused sync push lists refusals in `SyncPushResult.rejected` and applies the rest;
  `SyncBackend` takes the server's version of a refused record (`onRejected`) and re-stamps a
  `VERSION_AHEAD` change. Versions must be HLC timestamps at most `maxClockSkewMs` (default 5 minutes)
  ahead; pass `null` for another scheme. Update clients before the server: an older `SyncBackend` keeps
  refused edits locally and stops after the first page of a pull until its next `reconcile`.
- Change feeds reconnect with backoff (`reconnect: false` turns it off); changes missed while down are
  not replayed, so refetch in `onReconnect`. `WebSocketTransport` pings every 25 s (`heartbeatMs`); set
  `heartbeatMs: 0` against an older server, which ignores the ping.
- `HttpTransport` retries reads on network failures and 502/503/504 (`retries`), never writes, and turns
  a non-JSON response into an `HTTP_<status>` error. New options: `headers`, `timeoutMs`.
- Every library error extends `ObjectRepositoryError` and has a `code`. `RemoteBackend` rethrows
  `UniqueConstraintError`, `ValidationError` and `PolicyError` (other codes: `RemoteError`, message
  `CODE: message`). Their messages no longer start with `VALIDATION_FAILED:` / `FORBIDDEN:`; check
  `error.code` or the class. `RemoteSyncTarget`'s other errors lead with their code (`SYNC_ERROR: …`).
- `create()` over `RemoteBackend` needs a server of this release; an older one overwrites. Servers
  refuse a record with a non-string or empty `uuid` (`INVALID_RECORD`); feeds carry only exposed models.
- With `schema: { schemaVersion }` on `BackendAdapter`, every request and feed subscription is checked
  against the client's advertisement (none counts as version 0), including in `DurableObjectSocketHost`.
  `RemoteBackend.handshake()` takes the versions as a third argument.
- The SSE request now carries an `x-object-repository-schema` header. A cross-origin server must list it
  in `Access-Control-Allow-Headers`, or the feed won't connect.
- `WireMethod` has a new member, `"migrationState"`; exhaustive switches need a case.

### Postgres

- `patch` and `patchWhere` (Postgres and MySQL) lock rows with `SELECT … FOR UPDATE` and write in the
  same transaction; a concurrent writer waits. Without an executor `transaction`, they stay separate.
- Text sorts and compares by code point. New tables declare every text-backed column (`uuid`, `text()`,
  `json()`, `array()`, `embedded()`, custom scalars, `_extra`) `text COLLATE "C"`, as do columns that
  provisioning or migrations add or retype. Sorts, ranges, `page()` cursors and MIN/MAX over text change
  on an `en_US.utf8` database; equality, `IN` and unique indexes don't.
- Existing tables keep their collation, unreported. List old columns (add your model tables and the
  `_object_repository_*` tables):

  ```sql
  SELECT table_name, column_name, collation_name
  FROM information_schema.columns
  WHERE table_schema = current_schema() AND data_type = 'text'
    AND collation_name IS DISTINCT FROM 'C'
    AND table_name IN ('users', 'orders');
  ```

  A NULL `collation_name` is the database default, which is code-point order only when
  `SELECT datcollate FROM pg_database WHERE datname = current_database()` is `C` or `POSIX`. Move each
  table's columns in one statement so indexes rebuild once (it takes an ACCESS EXCLUSIVE lock):

  ```sql
  ALTER TABLE "users"
    ALTER COLUMN "uuid" TYPE text COLLATE "C",
    ALTER COLUMN "name" TYPE text COLLATE "C",
    ALTER COLUMN "_extra" TYPE text COLLATE "C";
  ```

  Or generate the statements:

  ```sql
  SELECT format('ALTER TABLE %I %s;', table_name,
           string_agg(format('ALTER COLUMN %I TYPE text COLLATE "C"', column_name), ', '
                      ORDER BY ordinal_position))
  FROM information_schema.columns
  WHERE table_schema = current_schema() AND data_type = 'text'
    AND collation_name IS DISTINCT FROM 'C' AND table_name IN ('users', 'orders')
  GROUP BY table_name;
  ```

- The library looks for a model's table, columns and indexes only in `current_schema()`. If that is not
  the schema holding your tables (a role-named schema ahead of `public` in `"$user", public`), it creates
  new empty tables that shadow yours. Check `SELECT current_schema();` and, if needed, put your schema
  first (`ALTER ROLE app SET search_path = public`, or `options=-c search_path=public` in the connection
  string).
- JSON-path filters compile to `("col"::jsonb -> 'a' -> 'b')` instead of `#>`. Recreate an expression
  index built on the `#>` form:

  ```sql
  CREATE INDEX comments_post ON "comments" ((("_extra"::jsonb -> 'post')));
  ```

- `mod()` truncates through bigint; past |a / b| ≥ 2^63 it fails with "bigint out of range". Lists over
  1,000 values bind as one array (`= ANY($n)`).
- Fixed: fractional or huge numbers compared with `integer()`/`date()` columns, `groupByExpr` keys that
  bind parameters, `uniquePreCheck` over 32,767 records, and index names sharing a 63-character prefix.

### MySQL

- MySQL 8.0.17 or later is required (functional key parts, `utf8mb4_0900_bin`). MariaDB is not
  supported.
- A collision on a secondary unique index throws the driver's duplicate-key error at `persist()`; before,
  `ON DUPLICATE KEY UPDATE` silently overwrote the other row. Use `uniquePreCheck: true` for a
  `UniqueConstraintError`.
- New tables and columns use `longtext` for `text()` (was `TEXT`, 65,535 bytes), `utf8mb4_0900_bin`
  (trailing spaces now significant in comparisons, unique keys and the uuid), `varchar(255)` uuids (also
  `_object_repository_migrations.name`), and unique indexes over text keyed on a 255 prefix plus a
  SHA-256 hash, so the whole value is enforced. A `retypeField` from `text` to `json`/`scalar` no longer
  alters the column.
- Existing tables keep the old definitions until upgraded. Per table, one statement converts the
  collation, widens the uuid and every `text()` column, and rebuilds each prefix-only unique index; it
  finds no duplicates, since trailing-space variants couldn't be written before:

  ```sql
  ALTER TABLE `<table>`
    CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin,
    MODIFY COLUMN `uuid` varchar(255) COLLATE utf8mb4_0900_bin NOT NULL,
    MODIFY COLUMN `<text_col>` longtext COLLATE utf8mb4_0900_bin,             -- each text() column
    DROP INDEX `<table>_<index>`,                                             -- each unique index over text
    ADD UNIQUE INDEX `<table>_<index>`
      (`<text_col>`(255), (CAST(UNHEX(SHA2(`<text_col>`, 256)) AS BINARY(32))));
  ```

  A compound unique index keeps its columns in order, each text column with its prefix, then one hash
  part per text column: `(a(255), n, (CAST(UNHEX(SHA2(a, 256)) AS BINARY(32))))`. Text columns sharing
  an index split InnoDB's 3072-byte key evenly (three get 248-character prefixes). To list what needs
  this:

  ```sql
  SELECT table_name, column_name, column_type, collation_name FROM information_schema.columns
   WHERE table_schema = DATABASE()
     AND (data_type = 'text' OR collation_name = 'utf8mb4_bin'
          OR (column_name = 'uuid' AND character_maximum_length = 64));
  SELECT table_name, index_name, column_name, sub_part FROM information_schema.statistics
   WHERE table_schema = DATABASE() AND non_unique = 0 AND sub_part IS NOT NULL;
  ```

  `MODIFY` and `CONVERT` copy the table: use a maintenance window or an online schema-change tool.
- Migrations: `dropField`/`renameField` of a `text()` column under a unique index works. A rename or
  retype of a column keyed by an expression (any partial unique index) rebuilds the index from the
  model's declaration; a manager that doesn't declare the model refuses unless the expression is ASCII,
  so define the model with its indexes first.
- `div()` over integers is a double (was DECIMAL).

### SQLite / D1

- Unique violations throw `UniqueConstraintError` (so does an insert-only conflict in memory). Catch it
  instead of `SQLITE_CONSTRAINT`.
- `patchWhere` returns the number of records changed, not matched.
- `push`/`addToSet`/`pull` store a JSON array and keep element types. Rows written by earlier builds
  hold a JSON string, or string elements for objects and arrays and `1`/`0` for booleans. To fix them,
  find `json_each.type = 'text'` elements that parse as JSON objects in the affected `array()` fields
  and rewrite them with a `set` of the parsed array.
- `patch`, `patchWhere` and `upsert` use `RETURNING` (SQLite 3.35+) and emit a `saved` event per record.
  A custom `SqliteDatabase` driver must run `all()` on `UPDATE … RETURNING` / `INSERT … RETURNING`.
- `select()` returns fields as stored (missing is absent, `boolean()` is `true`/`false`). IN lists bind
  as one JSON parameter; D1 caps one value at 2 MB, about 50,000 uuids.
- Without `fields`, `SQLiteBackend.registerModel(model, indexes, fields)` reduces aggregates in memory.
- Fixed: booleans in set-based writes bind; date parts read text as `Number()` does.

### Mongo

- Writes wait for the model's index build, and a failing unique index build fails every write to the
  model until it succeeds (before, writes went on without it). Run `await orm.ready()` against a copy of
  production first. To find duplicates for a unique index over `(a, b)`:

  ```js
  db.<model>.aggregate([{ $group: { _id: { a: "$a", b: "$b" }, n: { $sum: 1 } } },
    { $match: { n: { $gt: 1 } } }])
  ```

  A plain or TTL index whose definition changed under the same name gets a `ProvisionWarning` with the
  `dropIndex` to run, and writes go on. A changed `ttlSeconds` alone is applied in place.
- Unique indexes ignore missing or null keys, as on SQL. An index an earlier release built under the same
  name is kept and still treats missing/null keys as colliding; each start reports a `ProvisionWarning`.
  To rebuild it, run `db.<model>.dropIndex("<name>")` and restart, or migrate with a drop and add. A
  same-named unique index over other fields or with another filter makes `ready()` reject until dropped.
- A unique index over a declared `array()` field, or a key through one (`items.k`, `xs.0`), is refused,
  as is a write that puts an array into any unique-indexed field. Keep such a key in a `text()` field.
  The multikey index an earlier release built keeps refusing per element until you drop it:
  `db.<model>.dropIndex("<name>")`, or a migration `dropIndex`.
- Partial indexes: `where: isNotNull(x)` builds; predicates a partial index can't hold (`neq`, `not`,
  `notInList`, `exists(x, false)`, `size`, text matches, `any`, value-expression comparisons) are
  refused. `$in`, `$or` and nested `$and` need MongoDB 6.0+. A partial index with
  `inList(x, [null, …])` compiles differently: drop the old one before deploying
  (`db.<model>.dropIndex("<name>")`).
- TTL indexes now expire documents. The backend keeps a BSON date copy of each TTL field under the
  reserved field `__ttl` and indexes `__ttl.<field>`; only `raw()` returns it.
  - An old TTL index over the epoch-ms field gets a `ProvisionWarning`. Drop it
    (`db.<model>.dropIndex("<name>")`) and restart.
  - Existing documents get the copy only when next written. Fill it in once (or run a migration
    `addIndex` with `ttlSeconds`). Documents older than `ttlSeconds` are deleted within about a minute,
    so check `ttlSeconds` first.

    ```js
    db.<model>.updateMany({ <field>: { $type: ["double", "int", "long", "decimal"] } },
      [{ $set: { "__ttl.<field>": { $toDate: { $toLong: "$<field>" } } } }])
    ```

  - Every process that writes the model must run this release with the TTL index declared. TTL
    deletions are not on the change feed. A TTL index over several fields or a non-`date()` field is
    refused.
  - Removing a TTL index from `define()` doesn't drop it, and documents keep expiring (with a
    `ProvisionWarning`). Drop it with `db.<model>.dropIndex("<name>")` or a migration `dropIndex`, which
    also removes the copies.
- A persist of several records is all or nothing: one transaction on a replica set or sharded cluster
  (needs the driver's `Db` with `client`), turned off with
  `new MongoBackend(db, identity, { transactions: false })`. On a standalone server a failed write is
  undone from a prior read (not isolated, not crash-safe); a failed undo throws `MongoRestoreError`.
- Native writes emit a `saved` event per record and make extra reads. Date parts use `$convert` (a
  MongoDB-compatible service must support it). Under `objectIdIdentity`, value expressions read ids as
  hex.
- A custom `MongoIdentity` that changes the id must add `expressions: { read(stored), write(id) }`
  (aggregation expressions), or value expressions over the key or a reference field throw.
- Fixed: `set(expr)` mixed with array ops, `inList`/`notInList` with `null`, `field("$ROOT")` refused,
  `sum`/`avg`/`min`/`max` see only numbers.

### IndexedDB

- The next open upgrades the database to build declared indexes it lacks. A new `unique` index over
  duplicates fails the upgrade; a tab running an older build blocks it (`SchemaUpgradeBlockedError`).
- A unique index over values IndexedDB can't key (booleans, `embedded()` objects, arrays holding them) is
  checked in the write and refuses duplicates. Find existing ones with a `groupBy` over the field.
- A partial unique index is rebuilt non-unique on the next open and checked in each write.
- Filters that threw `DataError` and strings bound at or above U+D800 scan instead.

### pg-mem (tests)

- Relation filters, dotted paths and `mod()` work. Remaining pg-mem-only defects: jsonb equality treats
  `0`, `false`, `""` and `null` as equal; `bigint - double precision` swaps operands; strings order by
  UTF-16 code unit; `col IS NOT NULL AND (col IS NULL OR col NOT IN (…))` on an indexed column returns
  nothing.

### Custom backends and dialects

- `SqlBackend.transaction()` leaves writes queued on the backend itself alone; write through the backend
  `fn` receives.
- Optional `Backend.takePending()` / `restorePending()`: a custom batching backend should implement them,
  or a transaction's commit flushes other callers' writes. Built-in backends and decorators have them.
- A backend with no interactive `transaction()` must implement `discardPending()` (and decorators forward
  it), or `transaction()`, `migrate()` and `rollback()` throw. `changes()` must report every write the
  backend commits.
- `multiWriteBackend` claims every store's queue when `persist()` starts; a batch the primary refuses is
  dropped from the secondaries.
- `Capabilities.sharedStore` makes repositories read through (`SqlBackend`, `MongoBackend` set it).
  `UpsertingBackend`: `setOnInsert` carries the whole inserted record; insert `{ ...setOnInsert, ...set
  }`. Native writes (`patch`, `patchMany`, `upsert`) emit a `saved` event per record.
- Unique-key toolkit (root export): `uniqueKeySpecs()`, `uniqueScope()`, `inUniqueScope()`,
  `UniqueKeySpec`. `uniqueKeySets()` is deprecated: it enforces a partial index on every record.
- `SqlDialect`: `createIndex(model, name, keys, unique, columnTypes?, where?, keyed?)` takes
  `IndexKey[]`; new members `maxIdentifierLength`, `jsonKey`, optional `anyOf` and `collation`.
  `lowerToSql` takes an optional `keyedPartial`; `compileAggregate` takes the column types.
- Mongo: `MongoDatabase` gains optional `client` and `command`; pass `options.session` through
  `MongoCollection.bulkWrite`. `MongoBackend.registerModel` takes `FieldSpec[]` third.

### New, opt-in

- `repo.create()` / `queueCreate()` with `onConflict`, conditional `patch(uuid, spec, { where })`,
  `RepositoryManager({ onProvisionError })` / `orm.ready()`, `SqliteBackendOptions.ensureSchema`, and
  `DurableObjectSocketHost` (see the README and [durable-object-host.md](durable-object-host.md)).
- `RepositoryManager({ schema })`, `orm.migrate()`, `orm.plan()` / `formatPlan()`, `orm.rollback()`,
  `orm.refreshSchemaState()`, compatibility windows (`deprecatedSince`, `mirrors`), the portable
  operations (`createModel`, `dropModel`, `addField`, `dropField`, `renameField`, `copyField`,
  `retypeField`, `addIndex`, `dropIndex`, `transform`, `sql`), `interruptedPage` and
  `MigrationInterruptedError`, and the `migrationState` wire method. See [MIGRATIONS.md](MIGRATIONS.md).
- Types `Comparand`, `GroupKey` and `GroupedRow`.
- For custom backends: `MigrationLoweringBackend`, `LeasingBackend`, `ModelProbingBackend`,
  `JournalSourceBackend`, `SchemaAwareBackend.columnar` and `registeredIndexes`,
  `Capabilities.transactionalDdl`.
