# Upgrading to 3.0

What an application on 2.x changes to run on 3.0. 3.0 has no compatibility layer for 2.x: deprecated
APIs are gone, and it doesn't adopt or repair what a 2.x release stored. The data checks below cover
SQLite and D1. An application on a release candidate reads [From a 3.0 release candidate](#from-a-30-release-candidate),
and both read [Servers](#servers).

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
- **A pushed edit with a field that `hide` names** goes through without it, from 3.0.0-rc.13 too, where it was refused
  (`FORBIDDEN`) with all the user had changed. The field keeps its stored value. `SyncPushResult.ignored` names it, and
  `SyncBackend` drops its copy and calls `onIgnored` if the user had changed it: tell them there. A `SyncTarget` wrapper of
  your own that builds its answer anew passes `ignored` on. Update the server first or the clients, as you like.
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
- **Patches** are atomic on every engine: native where the store can compute them, else computed on the
  record as it stands in the write. A client of a server, or one behind a `PolicyBackend`, writes only while
  the record is as it was read, and tries again. So does a `SyncBackend`, one patch after the other. Through
  `HooksBackend` over another store, or a remote backend before its `handshake`, they are read-then-write.
  `patchWhere` returns the number of records changed; one that fails part-way on D1, through a server or
  behind a policy leaves the records before it patched, and the error's `patched` says how many. `upsert()`
  seeds a new record with the match's equality fields.
- **Reads** go through to the store on Postgres, MySQL and Mongo (`readThrough: false` turns it off).
- **`PolicyBackend`** checks the stored row behind each uuid at `persist` (it must be visible to and
  writable by the context); a refusal drops the batch and surfaces at `persist()`. `write` judges a removal
  by the stored record alone, never by the bare uuid it was named by. `AccessPolicy.hide(model, ctx)` hides
  fields.
- **Transports:** change feeds reconnect with backoff (missed changes aren't replayed: refetch in
  `onReconnect`); `WebSocketTransport` pings every 25 s; `HttpTransport` retries reads, never writes. The
  SSE request carries an `x-object-repository-schema` header, so a cross-origin server must list it in
  `Access-Control-Allow-Headers`. Upgrade server and clients together: a 3.0 client needs a 3.0 server. What a
  server has to change is under [Servers](#servers).
- **Index names:** two different indexes of one name on a model are refused by `define()`, two unnamed ones
  over the same fields among them (one of them partial, say): name the second. An index declared under a
  property's name replaces the property's own `index: true`; a partial or TTL index can't have the name of a
  `unique: true` property.

## From a 3.0 release candidate

What an application on 3.0.0-rc.9 meets:

- **`define()` refuses more**, so an application can fail at its start:
  - a property whose name starts with `__`, which is for the library's own fields now. Give the property another
    name and what is stored too: `m.renameField("Item", "__mine", "mine", "text")`.
  - two different indexes of one name on a model. Two unnamed ones over the same fields have one name as well (one
    descending or with a `where`, say), and a partial or TTL index can have the name of a `unique: true` property. Give
    one of them a `name`: on SQL only the first was built so far.
- **A declared `unique` index named like a field that also has `index: true`** was built without `unique` on
  SQL, and so was a field changed from `index: true` to `unique: true`. The first start of 3.0 builds the unique
  index in the place of the plain one; writes to the table wait meanwhile. Look for duplicates beforehand
  (`SELECT email, count(*) FROM users GROUP BY email HAVING count(*) > 1`): where records share a value, the plain
  index stays and `onProvisionError` hears of it at each start until they are removed. On Mongo, where rc.9 refused
  the writes of a model with such a plain index, 3.0 replaces it too, and refuses them only while records share a
  value. For a large table see [backends.md](backends.md).
- **Indexes that differ from their declaration** are reported through `onProvisionError`, with the migration
  to write (`dropIndex`, then `addIndex`). A migration's `addIndex` that finds another index of its name
  fails with `IndexConflictError` (`INDEX_CONFLICT`); it counted as applied before. In a database that rc.9
  migrated or built, expect it for
  - an index over a renamed field's old column, or over the JSON overflow, under a name you declare (SQL);
  - a partial index whose `where` compares a `decimal()` or `bigint()` field: it was built to match no record, on
    Mongo and SQL, and guards nothing. Look for duplicates before you build it anew.

  One that nothing declares any more isn't reported. On MySQL, where a migration has dropped a field that was in an
  index over several, the index stayed over the others, and a unique one refuses valid records: drop it
  (`SHOW INDEX FROM <table>`).
- **Mongo looks up the indexes it has built**, for the server can say so of one it hasn't. If you pass `MongoBackend` a driver
  of your own, a fake one in tests say, its `listIndexes` has to list what its `createIndex` made. Where it always answers
  with nothing, leave `listIndexes` out: provisioning fails otherwise.
- **Case-insensitive unique indexes on Mongo:** one that rc.9 built over a collection with documents doesn't cover
  those. Find them, and give the index anew in a migration (`dropIndex`, then `addIndex`):
  `db.users.find({ email: { $type: "string" }, "__ci.email": { $exists: false } })`. An index of this kind that is
  new reads the whole collection at the first start, while writes wait: for a large one, let a migration add it.
- **Flushes:** `persist()` stores and answers for what was queued when it was called. `create()`,
  `upsert()`, `removeWhere()` and `restore()` store their own write alone, after what was queued before. So
  `save(a)` and then a refused `create(b)` stores `a`: use `queueCreate` and one `persist()`, or a
  transaction, for records that only make sense together. A refusal of what was queued before is told by the
  next `persist()`. Of two managers over one backend, `persist()` can now reject because the other's flush was
  refused and took these writes along: they had been lost without a word.
- **Saves in memory and on IndexedDB** write only the fields that changed. Code that relied on a save to put back the
  whole record has to set the fields.
- **A `create()` or `queueCreate()` that gave way** to a record that was there leaves an instance whose later save stores only what
  has been changed on it since. It wrote over the whole record. To have that, read the record, set all of its fields and save it.
  Given another uuid, or once that record is removed, it is stored whole.
- **Saves over a `SyncBackend`** without `fieldLevel` write the fields they changed into the record as it is stored by then, from
  3.0.0-rc.12 too, where they stored the whole record as its instance had it. One that `onRejected` makes at once is also of the
  fields in which the refused record differs from the server's, as it was; one made later is of what it changes on the
  server's version. To store what the user had with the refused field put right, name both in a `patch()`: that holds at any
  time and in every mode ([sync.md](sync.md#guarantees--limits)).
- **Two managers over one store:** `create()`, `upsert()` and `removeWhere()` of one no longer store what another has saved
  and not persisted. Call `persist()` on the manager that saved it.
- **A removal that a `write` rule refuses** is told by `persist()`, not by `remove()`: the rule is asked about the stored
  record. rc.9 asked it about `{ uuid }` alone, so most rules refused every removal of a repository.
- **An insert after a save** of the same new record, in one flush (`InsertMode` of `Backend.save`), gives way or is refused
  on every engine. rc.9 wrote it over the save in memory and on IndexedDB.
- **`upsert()` and `restore()`** leave edits on a held instance unsaved. Call `save()` for them. An `upsert()` whose `match`
  finds a record that is removed softly answers that one, `deletedAt` and all (from 3.0.0-rc.12 too, where it answered
  `undefined`), and doesn't restore it.
- **While IndexedDB is blocked** by another tab, `persist()` rejects with `SchemaUpgradeBlockedError`, and so do the calls
  that wait behind it. Saves and removals stay queued, and the next `persist()` stores them in order; make a `create()`,
  `patch()`, `upsert()` or `removeWhere()` that rejected again.
- **Transactions can be refused** on SQLite, D1, IndexedDB, Mongo and in memory, from 3.0.0-rc.12 too: where another writer has changed
  what a `patch()`, `patchWhere()`, `removeWhere()` or `upsert()` in it went by, `orm.transaction()` rejects with a `TransactionConflictError` (code
  `TRANSACTION_CONFLICT`) at its end, and stores nothing. Up to now both were told they had succeeded, and one increment was
  lost or a guard let too many through. Catch it where you catch a deadlock on Postgres, or pass `{ retries: 5 }` if the
  callback only writes to the store. A single `patch()` outside a transaction needs neither.
- **An `orm.transaction()` inside another** of the same manager is a part of it, from 3.0.0-rc.12 too: it was one of its own. What it
  writes is rolled back with the outer one, and its change events come when that commits. To keep something whatever becomes of the
  outer transaction (a line in an audit log, say), write it after that, or with another manager on a store with a pool. (On a single
  Postgres or MySQL connection that is part of the open transaction, whoever makes it.) In a browser, where there is no
  `AsyncLocalStorage`, it stays one of its own: call `tx.transaction()`.
- **Instances in a transaction are its own**, from 3.0.0-rc.12 too. On SQLite, D1, IndexedDB, Mongo and in memory, `users.patch(id, …)` in the
  callback changed the instance you hold from outside at once, for everybody; now it answers one of the transaction's, and yours takes the
  value at the commit. Go on with what `patch()`, `upsert()` or `get()` answers in there.
- **Instances after a transaction that failed**, from 3.0.0-rc.12 too: one you hold is what it would be without that, with what your code has
  changed on it, which isn't saved then. A `patch()` in the transaction stayed on it, and the next save stored that; and one
  that had been saved in there was no longer the one `get()` serves, which read the record again. Now `get()` serves it with your changes: set them
  back, or save it once more.
- **A `create()` in a transaction** on these stores is refused with it (`TransactionConflictError`) where another writer
  has made a record of that uuid before the commit, from 3.0.0-rc.12 too. It was a `UniqueConstraintError`: catch both around
  `orm.transaction()`. With `{ onConflict: "ignore" }` it had answered `inserted: true`, and the other one's record
  stayed. `retries` runs it again, and it answers `false`. A removal whose cascade meets a record that has changed is refused with the same error,
  not with a `RemovalConditionError`.
- **In a transaction** on SQLite, D1, IndexedDB, Mongo and in memory, `get()` returns records as the transaction has left
  them, and `removeWhere()` throws `ReferenceRestrictError` at the call, not at the commit.
- **Hooks:** what a `HooksBackend` hook saves is part of the write the hook runs for, also with a repository of another
  manager and where the hook sits above a `PolicyBackend` or `SyncBackend` and writes to the store beneath: it is stored
  with that write or not at all. rc.9 kept such a line when the `create()` or transaction was refused. To log refused
  attempts too, write the line with `create()`: it is made after the write, whatever became of that. The hook's
  `persist()` is told what became of the write, and needn't be caught where nobody waits for it.
- **`async` before hooks** (`beforeSave`, `beforeRemove`) are an error: their refusal came too late to stop the write. Look
  up what they need before the write, or in the store the hook sits on.
- **Hooks of `observe()`**, `onScan` and `onError` that throw or reject are ignored. If a throwing one stopped an operation,
  use a policy or a `HooksBackend` for it.
- **Patch operations come from their builders.** If your code writes them as plain objects (`{ kind: "inc", by: 1 }`),
  `patch()` refuses them: use `op.inc(1)`, `op.push(...)` and so on, or `op.set(value)` to store a value that looks like one.
- **A uuid is text.** `get()`, `getMany()` and `patch()` find nothing by a number, an array or an object, and `save()` and
  `remove()` refuse one; `remove({ uuid: 1 })` removed the record `"1"`. (An id object of a driver's still works.) A patch may
  not change the uuid, and an `upsert()` that finds no match and would insert under a taken one is a
  `UniqueConstraintError`: both wrote over the record that had it.
- **`createInstance({ uuid })`** makes an instance that `get(uuid)` and queries answer with only once it is saved.
- **Records embedded in others** (`storage: "embed"`) are each their outer record's own. `children.get(uuid)` reads the
  child's own table alone, and two parents that embed one uuid have an instance each. Where a record stored by itself is
  put into an embedding relation, a copy takes its place at the next read of the outer record: from then on, change the
  copy. A patch of such a relation takes the child's values as its model has them (a `date()` as a `Date`), and a patch by
  a path into any relation (`"shipTo.city"`) is refused: it was stored in a field of that name beside it.
- **Relations in patches and new records:** a patch stores the reference, whatever object it is given; rc.9 stored the
  whole related record, with fields its readers may not be meant to see. Look for relations patched that way, and patch them
  again. `create()` and `save()` refuse `{ uuid }` alone for a relation with a `remoteProperty`, which emptied that record:
  give the record from `get()`.
- **`push`, `addToSet` and `pull`** need an `array()`, `embedded()` or `scalar()` field, and **`inc()` and `mul()`** a finite
  number: `null`, a boolean and `NaN` are refused.
- **A value that was stored under a field's name before you declared it**, by an older build or by a client, is there when you
  do. Where a `date()`, `json()`, `bigint()`, `decimal()` or `vector()` can't hold it, it reads as absent until the field is written,
  and the console names the field once; rc.9 failed every query that came to the record. One the field can hold is taken
  for its own: before you go by a new field that grants something, write it for the records that are there
  (`users.patchWhere(all(), { role: "member" })`).
- **Records that are there already:** on Mongo, `create()` is refused, or tells that it gave way, where another
  process inserted the uuid at the same moment, and `insertOne` and `insertMany` of `compat/mongo` are refused
  for a stored `uuid`, which they overwrote.
- **`compat/mongo` upserts** that insert count `$inc` from 0 and apply `$push`. Code that added the first count
  itself would count it twice.
- **Transactions on Postgres:** if the callback catches a refused write and returns, `transaction()` rejects
  with that error. Postgres had rolled all of it back, without a word.
- **Unsaved edits** survive a query that reads the instance again on every engine. Code that relied on a
  query to throw them away on SQLite, IndexedDB or in memory has to do that itself.
- **Access rules that compare with nothing:** `eq("owner", ctx.identity?.id)` for somebody who isn't signed in gave out the
  records without an owner. It matches none now, and `neq()` all. To show those records to everybody, say so:
  `or(isNull("owner"), …)`.
- **Access policy:** where a `PolicyBackend` rule applies, a filter node of your own type is refused with
  `PolicyError`. Express it with the library's nodes, or read the model through the backend beneath the
  policy. A patch that sets the uuid is refused too.
- **Searches:** a query has words, "phrases" and -exclusions and no other operator on any engine. On
  Postgres `or` was one: use `search(query, { match: "any" })`. Scores of Postgres searches with an
  exclusion or a hyphenated word differ from before, and a phrase stands within one field there.
- **`updateOne` with `upsert` in `compat/mongo`** refuses an operator it doesn't know (`$min`, `$max`, `$rename`) when it
  inserts too; rc.9 dropped it without a word. `$mul` gives 0 there and `$currentDate` the date.
- **Where a column can't be added**, `orm.migrate()` rejects with an error that names it and the model. The driver's error,
  with its `code`, is its `cause`.
- **Computed values over `decimal()` and `bigint()`:** in a release candidate, `set(add(field("price"), 1))` and other
  expressions over such a field computed with 0 in its place. Records patched that way hold wrong amounts, which
  3.0 can't restore: look for such patches in your code, and correct the records from another source. Filters,
  sorts and groups over such expressions now find what they say. A computed patch whose result a number doesn't
  hold exactly is refused.
- **Arithmetic on Postgres and MySQL** is computed in doubles, as in JavaScript. Sums and products of `integer()` fields
  between 2^53 and 2^63 were exact there and are rounded now: keep such numbers in `bigint()` or `decimal()` fields. An
  expression index built by hand on the SQL the library sent for arithmetic or `lower()` has to be built anew from the
  new text.
- **Filters on a `decimal()` with more digits than the field:** `lte("price", "9.995")` on a field of scale 2 no
  longer finds 10.00, and `lt("price", 1000000)` on a `decimal(8,2)` finds every amount.
- **Sorts by values of several kinds** (a field the model doesn't declare, a path into an `embedded()` one) put numbers first,
  then texts, then arrays and objects, then booleans, on every engine. On Mongo such a sort uses an index only if the
  model declares it.
- **Comparisons with `NaN` or `undefined`** match nothing, and `neq` and `notInList` everything, on every engine.
- **A Mongo filter** that is a list, a number or a text, or `$options` without `$regex`, is refused. It matched every record.
- **Long texts:** one of more than 200 characters looked for with `contains` or `endsWith`, a group or sort key that spells
  out more than 10,000, and an aggregate with more than twenty text keys are computed in memory. `onScan` reports them, and
  a backend that refuses scans refuses them.
- **`Expression.hash()`** returns another text for `and`, `or` and `not`: drop hashes you stored.
- **Expressions over values of another kind:** arithmetic over text, `concat` of a number or a boolean, and a computed
  number compared with text have the reference's answer everywhere ([QUERY_SURFACE.md](QUERY_SURFACE.md)). SQLite and
  MySQL had their own, so a filter that relied on one (`concat` of `true` was `"1"`) finds other records.
- **Timezones:** a name that doesn't exist is refused with a `TypeError` before anything is read.
- **Cursors:** one of `page()` taken before the upgrade is refused where the sort is an expression that compares
  values, or falls back from a `decimal()` or `bigint()` field. Start such a listing again.
- **Paging behind a load balancer:** a cursor of 3.0 can hold a count, which rc.9 passes over. Upgrade the processes that
  serve one paged list together.
- **Long searches on Postgres:** a query of more than eight words is ranked by how often a record has each, not by how
  near they are to one another.
- **Searches through a layer:** behind `PolicyBackend`, `HooksBackend`, `multiWriteBackend`, `SyncBackend` or a
  `RemoteBackend`, `search(query, { index })` goes through the store's own text index now, as it always did on the
  store itself. It finds whole words there and no longer parts of them: "refund" doesn't find "refunds" on SQLite, nor
  on Postgres unless the index has a `language` that knows both, and on Postgres "creme" doesn't find "crème". Leave
  `index` out to search as before.
- **Mongo:** a save of a whole record replaces the document. Fields other programs keep in it, which the
  repository has not read, are gone then.
- **Arrays on Mongo:** a comparison on a field nobody declared, or an `embedded()` one, is with a stored array
  as a whole, as on the other engines. `eq("tags", "x")` no longer finds `["x", "y"]` there: declare the field
  `array()`, or use `contains` or `any`. In an `embedded()` field, `isNull` no longer takes `["a", null]` for a null.
- **Unchanged saves** store nothing. Code that saved records untouched to backfill something needs a patch or
  a migration.
- **Nested values:** MySQL refuses one nested deeper than 100 levels in an `array()`, `embedded()` or undeclared
  field, and SQLite deeper than 1,000 (`ValidationError`): neither could read the column after.
- **Migrations:** a `transform` can be called again for a record the application changed while the migration
  ran: compute from the record alone. A backend of your own needs `queueRewrite` (`RewritingBackend`) for the
  application to go on writing beside a migration; without it, migrations work as before.
- **A later migration waits for an earlier contract on the same field.** If one migration drops a field and
  a later one adds it again, or one has a `transform` and a later one retypes a field of its model, the
  later one is refused (`PHASE_REORDER`) while the first one's contract is owed. Release it
  (`applyContracts: true` with `minSupportedSchemaVersion` at its version or higher; the same run goes on to
  the later migration) or give it up (`settleContracts: [name]`). If a store has run both already, releasing
  the first is refused (`CONTRACT_OVERTAKEN`): give it up. Run `plan()` with your migrations before
  upgrading. A client that migrates its own database on open needs `{ applyContracts: true,
  minSupportedSchemaVersion: <its version> }` if it can have missed a release and its history has such a
  pair.
- **Retype to a wider decimal only after every build older than 3.0.0 is gone:** such a build fails on the
  decimal places it doesn't expect. A rollback whose `down` retypes a field back to a narrower type is
  refused; roll forward with a new field instead.
- **Migrating a device with unpushed edits:** `orm.migrate()` over a `SyncBackend` takes queued edits through retypes,
  fills and transforms. A `transform` is no longer called for removed records (`_deleted: true`), so a check for
  them can go. With `fieldLevel`, unpushed edits that a device on rc.9 made with `patch()`, or of a record made again
  after its removal, can stay its own after the update: let devices sync before they update, where you can.
- **A new device after a rename:** the server's log isn't migrated and keeps records in the shape they were pushed in.
  Keep the old field declared with `mirrors` on the clients, or a device that starts empty reads those records
  without the renamed field.
- **Sync:** a replica gets one more reserved local model, `_sync_state`, and the keys of `_sync_base` changed;
  both are taken care of when it is opened. A build on rc.9 that opens the replica again (a release rolled back,
  a tab still open) doesn't know the new keys: in based mode, an edit 3.0 made and hadn't pushed comes to
  `onConflict` there, with the version it was made from, and is held (not on SQLite, where rc.9 forgets an open
  conflict at its next start). A save over a `SyncBackend` reaches the local store when it is persisted (or by
  the next `reconcile()`), not before. A client on rc.9 doesn't know `reset`: with `compact({ keepRemovalsMs })`
  it keeps a record whose removal was dropped before it pulled it.
- **Sync and unique indexes:** on a replica, a change that doesn't fit one waits instead of making
  `reconcile()` reject; pass `onUniqueConflict` to hear of it. On a server whose `beforeCommit` writes to a
  table with a unique key, a record that breaks it comes back in `rejected` as `UNIQUE_CONSTRAINT`, and the hook
  is called again for parts of the push. Where `atomic(ctx)` is true, `target.push()` throws for it, and a client is
  answered that all of its push is refused.
- **Requests of a sync** have a minute to be answered (`requestTimeoutMs`); then `reconcile()` rejects with
  a `RemoteError` `TIMEOUT` and the next call asks anew. Set `Infinity` for the old behaviour. Set
  `HttpTransport`'s `timeoutMs` too, which ends the request.
- **A partitioned sync log:** `partition.of` is called with the record as the server has it: for a removal,
  `change.record` is the removed record with `_deleted: true`, where it was only the tombstone. Removals
  logged before the update mostly have no partition. The first start of the target gives each the one its record
  was last saved in, before it answers the first request; on a large log that takes a while. Clients hear of them
  with their next session.
- **A `merge` hook** may look at `removed`: the record was then removed and made anew since the edit's base. Without
  it, the two are merged as before.
- **A `SyncTarget` of your own**, or a wrapper around one, passes on `push`'s third argument and, where
  pushes can be all or nothing, implements `atomic(ctx)`. Without them a `SyncBackend` may push in parts to
  an atomic server. One that stores field-level changes answers in `conflicts` the removal a record stands at, too, where
  the change it took was made without knowing of that (`SyncPushResult.conflicts`); without it, a record made anew under
  a removed one's uuid can come out mixed with that.
- **A removal your server's code pushes** into a `BackendSyncTarget` or `InMemorySyncTarget` without a `record` comes
  back with one, its tombstone (`{ uuid, _version, _deleted: true }`), in pulls, `history()`, `beforeCommit` and
  `subscribe`.
- **A device updated from rc.9** keeps for good what it has of a model of which the server's log names no
  record: it can't tell a model the server doesn't serve from one whose every record was removed and
  forgotten.
- **Field-level sync under an access policy** reads the logged changes of the records a pull or push names: run
  `compact()` regularly.
  A record with more than 200 logged changes is put together at its next push where there is a policy or a `stamp`
  hook, and its older `history()` entries go. Copy them elsewhere (in `beforeCommit`, say) if you need them.
- **The `stamp` hook** runs for every saved change, also of clients without `based` and on targets without
  `compareAndSet`. For a field-level change `record` is what the change makes of the stored record. If your hook took a
  base for granted, handle `current` being `null`.
- **Pushes under a policy** are held to what other processes store: where one was first, the push is read and judged
  again, and `beforeCommit` may be called again for it. Server code that calls `target.push()` itself while clients
  push from other processes passes `{ judge: (change) => change }` to take part in that.
- **Saves that aren't persisted when a sync runs** are stored by its `reconcile()`. If that is refused, the next
  `persist()` of the manager that saved them is refused with the same error, where it resolved before.
- **In based mode with a SQLite store on the device**, edits made on rc.9 and not pushed when the device was updated come to
  `onConflict` once, as they did after every restart of rc.9. They are kept.
- **`reconcile()`** may reject with the code `NOT_STORED`, once a session: the device's store can't take a record the server
  has, or a model's name. Everything else was synced. Report it, and go on.
- **Node ids and versions:** the sync server refuses versions of more than 512 bytes, or with U+0000 or a character from
  U+E000 to U+FFFF (full-width letters, for example). A version ends in the client's `nodeId`: if yours has such characters, give
  the device another before you update the server. Its edits stay on the device until then. It also refuses uuids of
  more than 1,800 bytes and model names of more than 255.
- **A client of your own that pushes** many changes of one record at once may have the last of them refused
  (`TOO_MANY_CHANGES`), where they make the server store or look at far more than was sent. Push the latest only, as
  `SyncBackend` does.
- **Offline data:** use one local database, `SyncBackend` and transport for each signed-in account, and keep data you
  don't sync in a database of its own ([sync.md](sync.md)).
- **Clients over `StreamTransport`:** update them before you give the server a schema version. One on rc.9 or before
  fails its handshake there if a repository was defined first.
- **Text indexes:** on SQLite and D1, one that an interrupted start or a failed migration step left empty is
  filled at the first start. On Mongo, one built by rc.9 reads a record's `language` field as the language of the
  text; a model with such a field is told so through `onProvisionError`: drop the index and add it again in a
  migration. A collection takes one text index: of several declared, the first is built, and one that is there stays.
- **Types:** some unions have new members, which an exhaustive `switch` or a `Record` over them has to name:
  `StoredType` (`vector(…)`), `MigrationOp` (`fillIndex`), `MigrationBlockerCode` and `MigrationWarningCode`
  (`CONTRACT_OVERTAKEN`), `ContractAction` (`settled`) and `WireMethod` (`textSearch`, `vectorSearch`).
- **A backend, decorator or dialect of your own** goes on compiling and working: see
  [Custom backends](#custom-backends) for what it can take part in.
- **A clone of this repository** needs one `pnpm install`: until then, checking out a branch runs the git hooks that
  branch brings.

### Texts cut inside an emoji

A text cut inside an emoji (`"party 🎉".slice(0, -1)`) in an `array()`, `embedded()` or undeclared field was stored as an
escape that Postgres and MySQL can't read, and every filter on that column fails while such a row is there. So does
U+0000 in an undeclared field on Postgres. 3.0 stores the first with U+FFFD for the half character. Repair what is
stored once for each JSON column (`_extra`, and one for each `array()` and `embedded()` field):

```sql
-- Postgres: half characters, and U+0000
UPDATE "<table>" SET "<column>" = regexp_replace("<column>", '(?<!\\)((?:\\\\)*)\\u(?:d[89a-f][0-9a-f]{2}|0000)', '\1�', 'g')
WHERE "<column>" ~ '\\u(?:d[89a-f][0-9a-f]{2}|0000)';
-- MySQL: half characters
UPDATE <table> SET <column> = REGEXP_REPLACE(<column>, '(?<!\\\\)((?:\\\\\\\\)*)\\\\ud[89a-f][0-9a-f]{2}', '$1�')
WHERE <column> REGEXP '\\\\ud[89a-f][0-9a-f]{2}';
```

### Columns a release candidate's `retypeField` left behind

A `retypeField` to a decimal or to text left the SQL column at its old type: `integer` or `bigint` to
`decimal(p,s)`, `decimal(p,s)` to a wider one, `bigint` or `decimal` to `text`. What was written after it was
rounded by MySQL and Postgres (`2.2512` in a `numeric(12,2)` became `2.25`) or refused by Postgres, and digits
written as text lost their zeros (`"012"` became `"12"`). Those values can't be recovered from the table. On
SQLite a decimal that became text reads as its stored digits (`d020999999999995` for `-0.05`). 3.0 changes the
column with the type, and reports at `define()` a column narrower than its field (`onProvisionError`).

To check beforehand, find the steps that ran (the name may need backticks on MySQL):

```sql
SELECT name, ops FROM _object_repository_migration_log WHERE phase = 'expand' AND ops LIKE '%"retypeField"%';
```

and compare the columns with your models. A column listed here is wrong where its field is a `decimal` of other
digits, or `text()`:

```sql
-- Postgres
SELECT table_name, column_name, data_type, numeric_precision, numeric_scale FROM information_schema.columns
WHERE table_schema = current_schema() AND data_type IN ('bigint', 'numeric') ORDER BY 1, 2;
-- MySQL
SELECT table_name, column_name, data_type, numeric_precision, numeric_scale FROM information_schema.columns
WHERE table_schema = DATABASE() AND data_type IN ('bigint', 'decimal') ORDER BY 1, 2;
-- SQLite, D1: number columns
SELECT m.name AS "table", p.name AS "column", p.type FROM sqlite_master m JOIN pragma_table_info(m.name) p
WHERE m.type = 'table' AND p.type IN ('INTEGER', 'REAL') ORDER BY 1, 2;
-- SQLite, D1: a decimal that became text (per text field)
SELECT "uuid", "label" FROM "Item"
WHERE "label" GLOB 'd[0-9][0-9][0-9]*' AND substr("label", 2) NOT GLOB '*[^0-9]*';
```

To repair, give the same step again in a new migration. It works on every SQL engine, and is the only way on
SQLite and D1:

```ts
{ name: "0042_price_column", up: (m) => m.retypeField("Item", "price", "decimal(12,2)", "decimal(16,4)") }
```

or change the column by hand on Postgres and MySQL:

```sql
ALTER TABLE "Item" ALTER COLUMN "price" TYPE numeric(16,4);     -- Postgres, a decimal
ALTER TABLE "Item" ALTER COLUMN "label" TYPE text COLLATE "C";  -- Postgres, text
ALTER TABLE `Item` MODIFY COLUMN `price` decimal(16,4);         -- MySQL, a decimal
ALTER TABLE `Item` MODIFY COLUMN `label` longtext;              -- MySQL, text
```

A field added under the old name of a renamed one, in a migration that ran after `define()`, sits in the renamed
field's old column (`price` renamed to `priceCents` and a new `price: decimal(10,2)`: an integer column).
`define()` reports it. Where every value in the column belongs to the new field, change its type by hand as above.

On Mongo, a retype of a `bigint()` or `decimal()` to `text` stored the driver's JSON
(`{"$numberDecimal":"-0.05"}`, or `{"high":…,"low":…,"unsigned":false}` for an integer past 2^53). A step to such
a type that ran before `define()` stored the library's own text for the value, and so did the application after a
history that begins with `createModel`, for `decimal()` and `bigint()` fields of later migrations, until it was
restarted: it reads right, but no filter finds it. A rename or copy failed; on 3.0 the migration goes on. To find them:

```js
db.Item.find({ label: /^\{"(\$numberDecimal|high)":/ }); // a text() field
db.Item.find({ price: { $type: "string" } }); // a decimal() or bigint() field
```

The second kind is repaired by retyping the field to its own type, the first by a transform (leave it out for a
text field that may hold JSON of that shape on purpose):

```ts
const digits = (value: unknown) => {
  if (typeof value !== "string" || !value.startsWith("{")) return value;
  const { $numberDecimal, high, low } = JSON.parse(value);
  if (typeof $numberDecimal === "string") return $numberDecimal;
  return typeof high === "number" && typeof low === "number" ? String((BigInt(high) << 32n) | BigInt(low >>> 0)) : value;
};
const repair = {
  name: "0043_amounts",
  transforms: { digits: (record) => ({ ...record, label: digits(record.label) }) },
  up: (m) => {
    m.retypeField("Item", "price", "decimal(12,2)", "decimal(12,2)");
    m.transform("Item", "digits", ["label"]);
  }
};
```

ObjectId, Decimal128, Long and Binary values that the model doesn't declare and an earlier `transform` went over
are plain objects now, and can't be restored.

## Servers

What a server that clients reach over the network changes or checks, from 2.x and from a release candidate.
[deployment.md](deployment.md) has the reasons. Upgrade servers before clients: what a client of an older one could do is
in the [CHANGELOG](../CHANGELOG.md), under Security. For the library's own clients nothing changes, except where this
list says so.

- **`POST /rpc` needs `content-type: application/json`** (or a `+json` type), and is answered 415 without. `HttpTransport` of
  every version sends it. A client written by hand (`curl -d`, a `fetch` with a string body) has to add the header.
- **Cookies and WebSockets.** If your front end is served from another origin than the WebSocket server (another
  subdomain or port included) and any cookie reaches that server, name the front end:
  `attachWebSocketServer(wss, adapter, { context, allowedOrigins: ["https://app.example.com"] })`, and the same option
  on `DurableObjectSocketHost`. Otherwise the connection is closed with code 1008, or answered 403. Any cookie counts, an
  analytics cookie of the parent domain too, and so does a password the browser keeps. Behind a proxy that
  changes `Host`, let it set `X-Forwarded-Host`, or name the origin. In development this concerns a dev server on
  another port.
- **`context`:** a dropped change feed resumes only if it returns an equal context: the same identity, scope and
  anything else you put into it, but `requestId`. With a token's `iat` or `exp` in it, a `Set`, a function or an
  instance of a class, feeds no longer resume, and clients refetch through `onReconnect` after each drop. Put only what
  your rules ask into it.
- **Commands:** a guard or input check may still refuse with `throw new Error("text for the user")`. A thrown string, an
  error class of your own, or an error with a `code` or a `cause` reaches the client without its text now, and
  `onError` hears of it. Throw a `CommandError` for text meant for the user.
- **Requests a server can't rebuild** from the keys it knows are refused (`INVALID_REQUEST`): a plan, filter, sort key,
  aggregate or patch with a node type or a key of your own.
- **Access rules answer at once.** `read` returns a filter or `null` (not `undefined` or `false`), `hide` an array or
  `null`, `write` a boolean. An `async` rule, which used to let everything through, fails the request with
  `BACKEND_ERROR` and is told to `onError`: look things up when you build the context. `write` is asked about up to
  three records of a save, and again if the record has changed meanwhile, so it must have no side effects.
- **`models: null`:** set `expose`. Without it, names of a database's catalog and another spelling of a registered model's
  name are refused with `FORBIDDEN_MODEL`; every other table can still be named.
- **Server code has to call `persist()` for what it saves.** A client's request handled by a `BackendAdapter` used to
  store what server code had saved on the same backend; it stores the client's writes alone now.
- **Commands that write as their caller** make a manager for that, `new RepositoryManager({ backend: secured, context: ctx })`,
  and call its `persist()`. Its writes are the command's alone now, and are dropped if the handler throws first. It no
  longer stores what the server's own code has queued on the same `PolicyBackend`. Commands that share one manager, or write
  to a store without a `PolicyBackend`, use `orm.transaction()`.
- **A manager made for each request** outside of commands, in a route handler of your own: call its `dispose()` when the
  request is done. The backend keeps it, with every record it has read, otherwise.
- **`hide` names whole fields.** A path into one (`profile.phone`) never hid anything, and is an error now: requests for the
  model fail with `BACKEND_ERROR`, and `onError` says which rule it was. Name the field itself (`profile`).
- **`softDelete` is applied by the client**, as `onDelete` and `timestamps` are. To keep soft-deleted records from clients, add
  `isNull("deletedAt")` to the model's `read` rule.
- **WebSocket servers without a `context`** close connections of pages from another host name (code 1008). If your front
  end is served from elsewhere, name it: `attachWebSocketServer(wss, adapter, { allowedOrigins: ["https://demo.example.com"] })`.
  A dev server on another port of the same host, and clients that are no browser, connect as before.
- **Route handlers that pass a request's values on** to a repository themselves:
  [deployment.md](deployment.md#route-handlers-of-your-own) says what they have to check.
- **Expressions of clients** that could make a text more than 100 times as long as its parts are refused
  (`INVALID_REQUEST`). Set `statement_timeout` (Postgres) or `max_execution_time` (MySQL) in the database besides: the
  library's own timeout stops waiting, not the statement.
- **Reconnecting:** if WebSocket clients seem slow to come back after a deployment, check that the server accepts them
  (`allowedOrigins`, `context`): they wait longer each time for a server that closes connections as they open.
- **Limits** that are new:

  | What | Limit | Past it |
  |---|---|---|
  | The result of one read or patch, as JSON | `maxResultBytes` on `BackendAdapter`, 64 MiB | `TOO_MANY_ROWS`; a patch is refused before it writes |
  | Nesting of a request | 1,000 levels | `INVALID_REQUEST` |
  | Nesting of a value in a record, and U+0000 in a field the model doesn't declare | 500 levels | `VALIDATION_FAILED` |
  | Group keys and reductions of an aggregate together; keys of a sort; names in a field's path | 200; 200; 100 | `INVALID_REQUEST` |
  | Saves of one record in one request, between saves of others that change unique values | 64 | `INVALID_REQUEST` |
  | A number that isn't finite (`1e999`) | in any field | `VALIDATION_FAILED` |
  | Requests of one WebSocket or stream under way | `maxConcurrentRequests`, 32 | The others wait |
  | How far a client may be behind on the change feed | `maxFeedBacklogBytes`, 16 MiB | It is disconnected, reconnects, and resumes or reads again |
  | What is kept for a dropped feed | `feedResume.maxBytes`, 4 MiB; `feedResume.maxDropped`, 2,000 feeds, 20 of one identity | The feed starts over (`onReconnect`) |

  Raise `maxConcurrentRequests` where commands of one client wait for each other (long polls). Split a bulk write
  that emits more than `maxFeedBacklogBytes`. A `StreamTransport` doesn't reopen its feed by itself: read again in
  `onClose`. If you chain hundreds of conditions with `or(or(a, b), c)`, write `or(...conditions)` or `inList(…)`.
- **WebSocket servers:** set `maxPayload` on your `WebSocketServer`. Its default of 100 MiB is what one message may weigh
  before anyone is authenticated. A connection that `context` refuses is closed with code 1008.
- **README's server sample:** if you copied it, add a `context` to `createRequestListener`, and change the write rule to
  `ctx.identity !== null && record.owner === ctx.identity.id`.
- **Durable Objects:** if your object takes events at a `/publish` or `/notify` path of `fetch`, anyone your Worker
  forwards can call it: move it to a method of the object ([durable-object-host.md](durable-object-host.md)).
  `publish()` no longer sends events of models your `models` or `expose` leave out, and takes the fields the policy
  hides out of what each reader gets.
- **A transport adapter of your own:** `subscribe` may get `false` as `resume` (a transport that can't resume). Implement
  `published(event, ctx)` if it is served by a `DurableObjectSocketHost` and hides fields.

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
  record. Of a record that a flush or a transaction writes several times, tell the last state alone: a repository could go on to show
  a reference that was only there in between.
- `patch()` resolves to how many records it wrote (0 or 1), and `upsert()` to the uuid of the one it wrote. Both may still resolve to
  nothing: then a `patch()` of a record that is gone isn't noticed, and an `upsert()` whose `set` moves the record out of its own
  `match` resolves to nothing as well. A decorator passes on what it is given.
- `remove(model, record, ctx, where?, unmet?)` may name a filter the record has to match to be removed, judged
  in the flush. What isn't removed is left out of `PersistResult.removed`, or with `unmet: "fail"` fails the flush
  with a `RemovalConditionError`. `removeWhere()` relies on it: a backend that ignores the arguments removes a record
  another writer has changed since it was read. Decorators forward them.
- Without `queueRewrite` (`RewritingBackend`), a patch the store can't compute is written with `patchMany`, only while the
  record is as it was read, and tried again otherwise; several records may then be patched in part. A decorator
  that has nothing to do with a write forwards it.
- `queueCheck(model, uuid, check, ctx)` (`CheckingBackend`), for a backend beneath a `PolicyBackend` and for transactions that are
  written in one flush: the next persist hands the stored record to `check` before it writes anything, with no other write in
  between, and what it throws takes the persist back. Without it, a write in flight can still undo what someone else has just
  set, and a transaction's guards are compared just before its flush, with a gap of moments. A decorator passes it on,
  and hands over the queued records themselves, not copies: the check may bring one up to date.
- `patchInTurn(step)` (`SerialPatchingBackend`) is what a `SyncBackend` has patches made one after the other by. A decorator of
  your own over one forwards it, with `queueCheck`: without them, two patches at once can go by the same record. A backend of
  your own needs it only where it can neither patch in place (`patchMany`) nor compute a queued write (`queueRewrite`).
- A `SyncTarget` of your own, or a subclass that overrides `push`, works as before: the adapter judges its pushes one after
  the other. To have them judged where they are stored, set `judges` and ask `options.judge` about each change.
- `textSearch` has a fifth argument, `{ match }`. A backend that heeds it, and a decorator that passes it on, says so
  with `textMatchesAny: true`; without that, `match: "any"` is searched the portable way. `textScoresSpanTable: false`
  says that its scores depend on nothing but the record: only then does a `PolicyBackend` with a read rule use it.
- `registerModel` may be given an index with `vector`: leave it out where you have no vector search.
- `resave(model, record, ctx)`, optional, is told of a save in which nothing changed: the repository no longer
  writes one. `SyncBackend` has it (a save settles a conflict in based mode), so a decorator of your own over a
  `SyncBackend` forwards it.
- `SqlDialect.createIndex(model, name, keys, unique, columnTypes?, where?, keyed?)` takes `IndexKey[]`;
  new members `maxIdentifierLength`, `jsonKey`, optional `anyOf`, `collation` and `json.containsAny`.
  `stringFn` and `caseFold` are given a stand-in for the operand's SQL, and may only place it in what they return, not
  read it. `fullText.match` and `rank` get the parsed query as a third argument, an SQL expression with one `?`
  (`fullText.parsed`). A dialect that ignores it goes on getting the query as typed, and is not asked for
  `match: "any"`.
