# Upgrading to 3.0

What an application on 2.x changes to run on 3.0. 3.0 has no compatibility layer for 2.x: deprecated
APIs are gone, and it doesn't adopt or repair what a 2.x release stored. The data checks below cover
SQLite and D1.

## Requirements

Node 20.16 or later. MySQL 8.0.17 or later (MariaDB is not supported).

## Imports and constructors

- **The server half of the transport moved** to `object-repository/transport/server`: `BackendAdapter`,
  `SyncTargetAdapter`, `createRequestListener`, `attachWebSocketServer`, `attachStreamServer`,
  `DurableObjectSocketHost` and their option types. `object-repository/transport` keeps the client
  (`RemoteBackend`, the transports) and the commands.

  ```ts
  // 2.x
  import { BackendAdapter, DurableObjectSocketHost } from "object-repository/transport";
  // 3.0
  import { BackendAdapter, DurableObjectSocketHost } from "object-repository/transport/server";
  ```

- **`BackendAdapter` takes an options object**; the positional constructor is gone.

  ```ts
  // 2.x
  new BackendAdapter(backend, fingerprint, commands, allowedModels, maxPageSize);
  // 3.0
  new BackendAdapter({ backend, models: orm, fingerprint, commands, expose: allowedModels, maxRows });
  ```

  `models` is required: the server's `RepositoryManager` (writes are validated against its models and
  only its models are reachable), or `null` to skip validation. `expose` narrows the models.
  `maxRows` (default 10,000) **refuses** a larger result with `TOO_MANY_ROWS`, where 2.x's
  `maxPageSize` silently cut it short: page reads that can exceed it (`limit` / `page()`), or raise it.
- **`SyncTargetAdapter` takes an options object** (`{ target, models, policy, maxChanges, maxPush,
  maxClockSkewMs }`). Pulls are paged (`hasMore`), pushes are validated and capped, and a pushed version
  must be an HLC timestamp no more than `maxClockSkewMs` (default 5 minutes) ahead of the server's clock.
  A refused change comes back in `SyncPushResult.rejected` while the rest apply; `SyncBackend` takes the
  server's version (`onRejected`).
- **`SqlBackend.migrate()` / `rollback()` and the migration exports of `object-repository/sql` are
  gone.** Run migrations with `orm.migrate()` / `orm.rollback()` and `Migration` from
  `object-repository/migrations` ([MIGRATIONS.md](MIGRATIONS.md)). The builder has only the portable
  operations: `createModel`, `dropModel`, `addField`, `dropField`, `renameField`, `retypeField`,
  `copyField`, `addIndex`, `fillIndex`, `dropIndex`, `transform` and `sql` (2.x's `createTable`, `addColumn`,
  `renameColumn`, `alterColumnType`, `createIndex`, … are gone).
- **`uniqueKeySets()` is gone**; use `uniqueKeySpecs()`, which keeps a partial index's predicate.
- **Errors:** every library error extends `ObjectRepositoryError` and has a `code`. Match on the code or
  the class, not the message: errors rebuilt by `RemoteBackend` no longer start with
  `VALIDATION_FAILED:` / `FORBIDDEN:`, and a `PolicyBackend` refusal arrives as `FORBIDDEN`.
- **`define()` refuses reserved property names**, case-insensitively: `uuid`, `_extra`, `_id`,
  `_version`, `_deleted`, `_fieldVersions`, every name starting with `__` (the library's own fields), and
  names containing `.` or starting with `$`.

## Behaviour changes

- **`save()` writes what changed**, and nothing when nothing did: it runs no hook then, sends no change event and
  brings back no record another writer removed. The saved instance takes what was stored for it, where a hook or
  a server changed a value ([DECISIONS.md](DECISIONS.md), 2a).
- **Validation:** `integer()` holds safe integers only (|n| ≤ 2^53 − 1); `text()`, and strings inside
  `array()` and `embedded()` values, refuse U+0000; so does a uuid. Stored rows that break these read
  but can't be saved (see the SQLite checks below).
- **Saves** keep fields the model doesn't declare. Removing a property no longer purges its values:
  drop them with a migration (`m.dropField(...)`).
- **Transactions** cover the code inside the `orm.transaction()` callback: its writes commit in one
  flush when it returns and are dropped on a throw, and `persist()` on a `tx` repository inside the
  callback commits nothing by itself. Inside a database transaction (Postgres, MySQL), call `patch`,
  `patchWhere`, `upsert` and `create` on `tx.repository(…)`: on the outer repository they are refused.
- **Migrations:** while `orm.migrate()` or `orm.rollback()` runs, writes through the same manager throw.
  Persist pending writes first.
- **Patches** are atomic on every engine: native where the store can compute them, else written only while
  the record is as it was read, and tried again. Through `SyncBackend`, `HooksBackend` or a remote backend
  before its `handshake` they are read-then-write. `patchWhere` returns the number of records changed.
  `upsert()` seeds a new record with the match's equality fields.
- **Reads** go through to the store on Postgres, MySQL and Mongo (`readThrough: false` turns it off).
- **`PolicyBackend`** checks the stored row behind each uuid at `persist` (it must be visible to and
  writable by the context); a refusal drops the batch and surfaces at `persist()`. `write` judges a removal
  by the stored record alone, never by the bare uuid it was named by. `AccessPolicy.hide(model, ctx)` hides
  fields.
- **Transports:** change feeds reconnect with backoff (missed changes aren't replayed: refetch in
  `onReconnect`); `WebSocketTransport` pings every 25 s; `HttpTransport` retries reads, never writes. The
  SSE request carries an `x-object-repository-schema` header, so a cross-origin server must list it in
  `Access-Control-Allow-Headers`. Upgrade server and clients together: a 3.0 client needs a 3.0 server.
- **Index names:** two different indexes of one name on a model are refused by `define()`. An index declared
  under a property's name replaces the property's own `index: true`.

## From a 3.0 release candidate

What an application on 3.0.0-rc.9 meets:

- **A declared `unique` index named like a field that also has `index: true`** was built without `unique` on
  SQL and Mongo. A new table gets it right. On an existing one, look for duplicates, then drop the plain
  index in a migration and add it again.
- **Mongo:** a save of a whole record replaces the document. Fields other programs keep in it, which the
  repository has not read, are gone then.
- **Arrays on Mongo:** a comparison on a field nobody declared, or an `embedded()` one, is with a stored array
  as a whole, as on the other engines. `eq("tags", "x")` no longer finds `["x", "y"]` there: declare the field
  `array()`, or use `contains` or `any`.
- **Unchanged saves** store nothing. Code that saved records untouched to backfill something needs a patch or
  a migration.
- **Migrations:** a `transform` can be called again for a record the application changed while the migration
  ran: compute from the record alone. A backend of your own needs `queueRewrite` (`RewritingBackend`) for the
  application to go on writing beside a migration; without it, migrations work as before.
- **Sync:** a replica gets one more reserved local model, `_sync_state`, and the keys of `_sync_base`
  changed; both are taken care of when it is opened. A save over a `SyncBackend` reaches the local store when
  it is persisted (or by the next `reconcile()`), not before. A client on rc.9 doesn't know `reset`: with
  `compact({ keepRemovalsMs })` it keeps a record whose removal was dropped before it pulled it.
- **Sync and unique indexes:** on a replica, a change that doesn't fit one waits instead of making
  `reconcile()` reject; pass `onUniqueConflict` to hear of it. On a server whose `beforeCommit` writes to a
  table with a unique key, a record that breaks it comes back in `rejected` as `UNIQUE_CONSTRAINT`, and the hook
  is called again for parts of the push; `target.push()` throws for it only where `atomic(ctx)` is true.
- **Field-level sync under an access policy** reads the logged changes of the records a pull or push names: run
  `compact()` regularly.

## SQLite and D1

- **Tables are columnar** ([sqlite.md](sqlite.md)): a column per scalar field and an `_extra` JSON
  column, as on Postgres and MySQL. A table in the earlier layout (`uuid`, `data`), from 2.x or
  3.0.0-rc.3, is refused with `SqliteBlobLayoutError` until it is converted. Open the backend with
  `convertBlobTables: true`, or run the SQL `sqliteColumnsSql()` prints in your own migrations
  ([sqlite.md](sqlite.md#converting-a-300-rc3-database)). Run the checks below first: they read `data`.
- With `ensureSchema: false`, a blob table isn't looked for up front: it is refused when a row of it is
  read or a write to it fails. An empty one reads as empty.
- A bare backend (one no `RepositoryManager` registered the model on) decodes no field types: it returns
  each stored column as the driver hands it (a `date()` as its stored text or number, an array as JSON
  text). Read through `orm.define(…)` to get typed records.
- Indexes are named `<model>_<index>` (they were `<model>_<index>_idx`). With `ensureSchema: false`,
  rename yours, or let `sqliteColumnsSql()` rebuild them.
- A stored `null` in a scalar field that isn't `nullable()` reads back as absent, as on Postgres and MySQL.
- A partial unique index with an `exists()` predicate is refused, as on MySQL.
- A date part or `dateToString` with an IANA timezone is answered in memory instead of refused.
- A unique violation throws `UniqueConstraintError` (not `SQLITE_CONSTRAINT`).
- `patch`, `patchWhere` and `upsert` use `RETURNING` (SQLite 3.35+). A custom `SqliteDatabase` driver
  must run `all()` on `UPDATE … RETURNING` / `INSERT … RETURNING`.
- `push`/`addToSet`/`pull` store a JSON array and keep element types. Rows a 2.x build wrote hold a JSON
  string, or string elements for objects and arrays and `1`/`0` for booleans: rewrite those fields with a
  `set` of the parsed array.
- Rows that no longer validate read but can't be saved until fixed. To find them, before converting
  (these read the `data` column):

  ```sql
  -- integer() out of the safe range
  SELECT uuid FROM <table> WHERE ABS(json_extract(data, '$.<field>')) > 9007199254740991;
  -- U+0000 in a text() field
  SELECT uuid FROM <table> WHERE instr(json_extract(data, '$.<field>'), char(0)) > 0;
  -- U+0000 in an array() or embedded() field (stored as JSON text, with the \u0000 escape)
  SELECT uuid FROM <table> WHERE instr(json_extract(data, '$.<field>'), '\u0000') > 0;
  ```

## Postgres

- **Text columns** are created `COLLATE "C"`, so that text sorts and compares by code point, as on every
  other engine. A table from an earlier release keeps its columns' collation: sorts, ranges, keyset pages
  and `min`/`max` over text then follow the database's locale. To change one (this rebuilds the column's
  indexes and locks the table meanwhile):

  ```sql
  ALTER TABLE "<table>" ALTER COLUMN "<field>" TYPE text COLLATE "C";
  ```

## Custom backends

- A backend without an interactive `transaction()` must implement `discardPending()`, and a batching
  backend `takePending()` / `restorePending()`; decorators forward them. `changes()` must report every
  write the backend commits, and native writes (`patch`, `patchMany`, `upsert`) emit a `saved` event per
  record.
- `remove(model, record, ctx, where?, unmet?)` may name a filter the record has to match to be removed, judged
  in the flush. What isn't removed is left out of `PersistResult.removed`, or with `unmet: "fail"` fails the flush
  with a `RemovalConditionError`. `removeWhere()` relies on it: a backend that ignores the arguments removes a record
  another writer has changed since it was read. Decorators forward them.
- `resave(model, record, ctx)`, optional, is told of a save in which nothing changed: the repository no longer
  writes one. `SyncBackend` has it (a save settles a conflict in based mode), so a decorator of your own over a
  `SyncBackend` forwards it.
- `SqlDialect.createIndex(model, name, keys, unique, columnTypes?, where?, keyed?)` takes `IndexKey[]`;
  new members `maxIdentifierLength`, `jsonKey`, optional `anyOf` and `collation`.
