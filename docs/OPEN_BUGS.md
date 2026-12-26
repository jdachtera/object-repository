# Open bugs and gaps

What is known and not fixed, found while the audit of 2026-12-22 was worked off. "Probed" entries were reproduced
on the engines they name; "read" ones follow from the code. Remove an entry with the change that fixes it. Security
problems aren't listed here: [SECURITY.md](../SECURITY.md) says how to report one.

critical: data loss, wrong results without a warning, or a read-rule leak in ordinary use. high: a documented
feature fails in ordinary use. medium: a plausible edge case. low: the rest.

## Medium

### Queries and writes

- `refused-transaction-takes-others`, probed in memory and on IndexedDB: where there is no `AsyncLocalStorage`, as in a browser, what was saved and not persisted before a transaction is stored with its commit. If the commit is refused (a unique key, say), those writes are dropped with it, and their own `persist()` resolves.
- `cascade-of-a-request`, probed, by design: a related object with fields of its own, given to `create()` or `save()` for a relation with a `remoteProperty`, is written to its own model. Taken from a request, it writes there what the request says ([deployment.md](deployment.md#route-handlers-of-your-own)).
- `work-per-record`, probed: the cost of an expression in memory is its size times the records. 1,000 case-folded matches over 5,000 records take 3.5 s of the process, 100 date keys in timezones 4.4 s. Bound a client's requests with `maxRows` and the filters its rules allow.
- `large-record-save`, probed: saving one changed field of a record that holds a document of 80 KB takes about 3 ms of the process, 0.3 ms on rc.9: every field is compared with what was read, and SQL encodes the whole record. `patch()` writes the field alone.
- `patch-where-per-record`, probed, on rc.9 too, by design: `patchWhere` through a server or behind a policy takes 6 to 9 statements a record, for each is judged. 2,100 records on Postgres take 4 to 5 s. Give a job of the server's own the backend beneath the policy.
- `result-bytes-after-the-read`, read: `maxResultBytes` is checked once the store has handed over all rows of a query, and a sync pull reads up to `maxChanges` changes before it looks at their size. Set `maxRows` and `maxChanges` lower where records are large.
- `restrict-swept-along`, probed, on rc.9 too: a hard removal that `onDelete: "restrict"` forbids, queued by one manager and taken along by the `persist()` of another over the same store, is stored without the check. The first manager's own `persist()` then rejects with `ReferenceRestrictError` although the record is gone.

### Sync

- `sync-log-not-migrated`, probed in every mode: a migration on the server doesn't reach the sync log. After a `renameField`, a device that starts with an empty store gets every record nobody has saved since without the renamed field. Keeping the old field declared with `mirrors` on the clients is the way around it ([sync.md](sync.md#guarantees--limits)).
- `newly-hidden-field-refuses-edit`, probed in every mode: when a policy starts to hide a field, devices still hold it and send it with their next edit of each record. The server refuses that push (`FORBIDDEN`), and the edit goes to `onRejected`. The edit after it goes through. Needs a decision: refuse, or keep the stored value and take the rest.
- `partition-move-field-level`, probed: with `fieldLevel`, a log split with `partition` and no `read` rule on the adapter, a record moved to another partition by a device that doesn't know a concurrent edit of another field arrives there with the old value of that field, and keeps it. With a `read` rule, as sync.md advises, it is right.
- `patches-at-once-over-a-replica`, probed on IndexedDB, on rc.12 too: over a `SyncBackend`, a `patch()` outside of a transaction reads the record and then saves it, and nothing is compared in between. Of 40 calls of `inc(1)` on one record at about the same moment 2 counted. Stores that answer in the same turn (memory, `node:sqlite`) lose none, nor does `orm.transaction(fn, { retries })` on any, as long as no such `patch()` runs beside it. With `queueRewrite` on `SyncBackend` a patch would be computed as it is stored, but an `upsert()` would then insert as a `create()` does, and give way to what other devices have.
- `two-tabs-one-record-at-once`, probed with two tabs over a store in memory whose reads and flushes take a while, on rc.12 too: with a `SyncBackend` in each, one tab stores what it has worked out from a record that the other has just written. With `fieldLevel`, 1 to 8 random histories in 1,000 leave the device with a value the others don't get: one the other tab was taking back as refused, or one stored under a stamp that was given before. Without, the earlier of two edits made at the same moment is lost ([sync.md](sync.md#guarantees--limits)). A flush that compares the record with what was read (`queueCheck`), and a step that is done again then, would end it.

## Low

### Queries

- `overflow-unseen-by-filters`, probed on the SQL engines: a value written before its field had a column is shown by reads, while filters, sorts and counts take the field for null. A `dropField` leaves that copy, so it shows again if the field is declared once more. The first write of a record that touches the overflow (a relation, an undeclared field, a field that is cleared) moves the value into its column. A unique index doesn't hold a value that stands only there against others, and it never moves.
- `infinite-aggregates`, probed: `max` and `sum` over a computed value past what a double holds are Infinity on SQLite and Mongo, where the reference leaves such numbers out. Inside `orm.transaction()` on Postgres, a statement that computes one ends the transaction.
- `mongo-year-of-odd-text`, probed: a date part of U+2028 or of `[]` in an undeclared field is null on Mongo and 1970 in the reference.
- `odd-comparands`, probed: a filter on an undeclared field with U+0000 is an error on Postgres, `inList(path, [{ "$gt": "" }])` one on Mongo, `exists()` with something other than a boolean differs between engines, and `eq("__proto__", {})` matches every record in memory.
- `mongo-long-sort`, probed: a client's sort by more than 32 keys on Mongo, like arithmetic without operands, is a `BACKEND_ERROR` and not an `INVALID_REQUEST`.
- `null-in-order-comparison`, probed on SQLite, D1, Postgres and MySQL: `gte`, `lte` and `between` with `null` on a `nullable()` field find nothing, where the reference finds the stored nulls.
- `exists-of-null`, probed on the same four: `exists()` of a `nullable()` field that holds null is false, on the reference it is true.
- `mongo-null-in-array`, probed: on Mongo, `isNull` and `isNotNull` take an array holding a null for a null on a field nobody declared, and on a path that a declared index names (there the test that reads the index is kept). On other `embedded()` fields they no longer do.
- `mongo-between-nulls`, probed: on Mongo, `between(path, null, null)` on a path into an `embedded()` field also matches records without the path.
- `mongo-ends-with-newline`, probed: on Mongo, `endsWith(field, "abc")` also matches "abc" followed by a newline.
- `infinity`, probed: `Infinity` as a comparand or literal isn't bound as a value. On SQLite and D1, `notInList(floatField, [Infinity])` finds nothing. On MySQL every filter with it fails, and so does an aggregate or a group key over such a literal on every SQL engine.
- `bigint-comparand-on-integer`, probed on every engine: `eq("i", 5n)`, and the other comparisons with a bigint, never match an `integer()` field.
- `zoned-date-before-100`, probed: a date part with a timezone gives the wrong day of the week for the years 0 to 99, and the year without its era before the year 1, wherever the reference computes it.
- `postgres-field-named-null`, probed: on Postgres, `exists("null")` of an undeclared field of that name, or of `embedded.null`, is always false.
- `wire-text-against-number`, probed: a filter that compares text with a number, sent by a client that isn't this library's (which folds it first), is answered by the engine's own rules on MySQL and Postgres. On MySQL `uuid = 0` matches every uuid that doesn't start with a digit. Only records the caller may read come back.
- `d1-long-number-list`, probed: on D1, a list of more than about 100 numbers against an `array()` field fails with "too many SQL variables". Lists of texts are one parameter.
- `mongo-reads-whole-documents`, probed: on Mongo, a query with a condition checked in memory ignores its projection and reads whole documents.
- `soft-removed-not-persisted`, probed: a record soft-removed and not persisted yet is left out by `list()`, but found by `nearest()`, by `search()` through a text index on SQLite, Postgres and Mongo, and counted by `count()`.
- `restored-deletedAt`, probed: after `restore()` the cached instance has `deletedAt: null`, one loaded anew has none.
- `nearest-on-any`, probed with the compiler: on a `Repository<any>`, `nearest()` takes no field name. One typed by `define()` is fine.
- `tiny-vectors-32bit`, probed: on Postgres, an exact cosine search can rank stored vectors of a length around 1e-22 to 1e-21 wrongly. Other lengths and metrics are right. Checking each vector's length would double the time of every such search.
- `mysql-negative-zero-group`, probed: grouping by a computed value that is 0 in one record and -0 in another gives two groups with the key 0 on MySQL, one on the reference.
- `fractional-mod`, probed on SQLite, Postgres and MySQL: `mod()` by a fraction takes the rest of the quotient as the engine rounds it: 1.5 by 0.1 is 0 there and 0.0999… in JavaScript.
- `mod-past-2-53`, probed: `mod()` of doubles whose quotient is past 2^53 is inexact on Postgres and SQLite, and SQLite's bitwise operators stop at the ends of the 64-bit range.
- `mongo-number-in-odd-text`, read: in a path of an `embedded()` or undeclared field, arithmetic on Mongo counts a text in hexadecimal, octal or binary (`"0x10"`) and an array of one number as 0, where the reference reads the number.

### Writes and stores

- `dotted-key-nobody-declares`, probed: a patch of an undeclared dotted key writes a path on Mongo, and a key with a dot in it elsewhere.
- `unvalidated-save`, probed: `save()` doesn't validate, nor does `create()` the content of an embedded relation: an object in a `text()` field is stored in memory, on IndexedDB and Mongo.
- `deadlock-not-retried`, probed: a flush that a database gives up for a deadlock fails with that error, unless the backend was given `resilience` options. Of requests to a server that is about one in several thousand under heavy contention.
- `indexeddb-conflict-at-once`, probed: two saves that conflict on a unique key at the same moment on IndexedDB can fail with a `ConstraintError` instead of a `UniqueConstraintError`.
- `conflict-in-the-gap`, read: a transaction over a `RemoteBackend`, or over a backend of one's own without `queueCheck`, compares what its patches went by just before its flush, and so does every one where there is no `AsyncLocalStorage`. A write of someone else in those moments isn't noticed.
- `inner-waits-for-the-outer`, probed: a transaction inside another that waits for a write its outer one has begun meanwhile (`await` of a promise made outside its callback) never ends: that write waits for it.
- `patch-before-the-save`, probed on Postgres and MySQL: in a transaction there, a `patch()` or `patchWhere()` of a field that a `save()` has queued is written at once and the save by the next `persist()` or the commit, over it. On the other stores a transaction's writes come in the order they were made. Call `persist()` before the patch.
- `define-in-mysql-transaction`, probed: a model defined while a transaction runs on MySQL, and written to in it, has its table created there, and with that MySQL commits what the transaction has written by then. That stays if the callback throws, and inside a second transaction the next write can fail with "SAVEPOINT … does not exist". On Postgres, one of 40 such transactions failed with "current transaction is aborted", as `define()` was creating the table at the same moment. Define the models before.
- `outer-reads-the-inner`, probed on Postgres and MySQL: what the outer transaction reads while one inside it runs can show what that one takes back afterwards. The instances are put right when it is taken back. With `readThrough: false` and a single connection instead of a pool, a read beside any transaction can show it too, and the repository keeps it.
- `events-in-another-order`, probed on Mongo, on rc.12 too: of two writes that change different fields of one record at the same moment, the event of the earlier can arrive last, 1 time in 2,000 with nothing but such writes. An instance that is held then shows the later one's field as it was before, until the record is read again. On Postgres and MySQL it didn't happen in 1,900 tries each. D1's backend says of such an event that it may be the older one, and the record is read again.
- `saved-then-patched-at-commit`, probed in memory: a held instance that is saved in a transaction which then patches the same field shows, in the moments between the change event and the end of `transaction()`, what the application had set there, beside the new values of the other fields. Once the transaction has resolved it shows what is stored.
- `refused-among-several`, read: where a `persist()` of several `queueCreate()` of one model is refused for a uuid that is taken, the error doesn't say which. The instance of that one, saved again as it is, is stored whole, over the record that is there. A single one is told apart, and so is any with `onConflict: "ignore"`.
- `page-key-moved`, probed in memory, on rc.12 too: `page()` of a model with relations takes its cursor from the page's last record as that is known once its related records are loaded. If somebody changes the sort key of just that record in those moments, the next page begins after the new value, and what is in between is left out. Sort by a key that doesn't change (`uuid`, a creation date) to go through all of a table that is written to.
- `upsert-race`, probed through hooks: an `upsert()` through a `HooksBackend`, `PolicyBackend`, `SyncBackend` or `multiWriteBackend`, a backend of one's own without `queueRewrite`, or with a relation in its `set`, reads first and then saves. Of two that claim one record by their `match` both do, and a record that another process creates under its own uuid in between is written over. Of several at once that make one record, only the last one's values are stored, and the others are answered theirs.
- `embed-patched-on-rc9`, probed: a relation that rc.9 patched with a whole object still holds it. Patch it again ([UPGRADING.md](UPGRADING.md)).
- `unique-value-after-whole-save`, probed on the SQL engines: a record saved whole under a stored uuid that was never read (`createInstance({ uuid })`) gives up a unique value, and an insert in the same `persist()` takes it: refused with `UNIQUE_CONSTRAINT`, as the insert goes first.
- `cascade-hook-lines`, probed: where an `onDelete` cascade has to be worked out again, a hook's lines of the attempt before are told to be stored though they aren't.
- `multiwrite-separate-accounts`, read: a manager over a `multiWriteBackend` and one directly over its primary don't tell each other of a refusal.
- `raw-persist-untold`, probed: when the application calls `persist()` on the backend itself and that is refused, a manager's queued writes go with it, and its next `persist()` resolves.
- `indexeddb-second-persist-waits`, probed: while another tab holds up an upgrade of the database, the first `persist()` rejects with `SchemaUpgradeBlockedError`, but a second one waits until that tab lets go.
- `multiwrite-old-secondary`, probed: a secondary of `multiWriteBackend` that has no `takePending` (a backend of one's own from before it) keeps a batch the primary refused, and flushes it with the next `persist()`.
- `object-in-text-column`, probed: with `models: null` on a server, an object or array sent for a `text()` column is stored as `[object Object]` on MySQL or as an array literal on Postgres, and fails on SQLite.
- `mongo-text-index-replaced`, probed: a migration with a `schemaVersion` that drops one text index of a model and adds another fails on Mongo with "An equivalent index already exists": a collection takes one, and the old one stays for the builds before until its drop is released. Add the other with a later migration, once the drop has been applied.
- `mongo-text-index-remembered`, read: `MongoBackend` notes at the start which text index a collection has. If another process replaces it during a rolling deploy, searches run against the new one until a restart.
- `undeclared-models-by-case`, read: on SQLite, two models that nobody declared (`models: null` on a server) and whose names differ only in the case of their letters share one table. A clash with a declared one is refused.
- `older-dialect-whole-embedded`, probed: a filter on a whole `embedded()` field through a `SqlDialect` written for 3.0.0-rc.9 fails on SQLite with "bad JSON path". It does on rc.9 too.

- `changes-unwritten-fields`, probed: an event of `changes()` on SQL and Mongo gives the fields a save didn't write as the saver knew them. Repositories correct that for themselves, a subscriber of the raw feed can't.
- `hook-removals-at-commit`, read: removals a hook makes while a transaction commits don't get their `onDelete` consequences.
- `mongo-undo-crosses`, probed: on a standalone Mongo, undoing a refused flush can overwrite or remove what another process has written to the same uuid meanwhile. A transaction over several records that finds one of them changed half way is such a flush: of 180 transfers between six accounts, made by twelve callers over three clients, one can be left half made. It does so too where nothing is refused in the end, since it is tried again after that: a record that another process has removed meanwhile can come back. Writes of one process take turns. A replica set has transactions.
- `long-uuids-collide`, read: maps by uuid (the in-memory store, identity maps) go through every entry for uuids of more than 16,383 characters.

### Migrations

- `index-over-a-copied-field`, probed on Postgres, on rc.9 too: `define()` with an index over a field that a `copyField` has just made on the same backend logs "column … does not exist" once, then succeeds.
- `unique-over-long-text`, probed: a text of some kilobytes in a field that a later release makes `unique` fails the start of the model on Postgres, as duplicates do. A migration's `addIndex` over one fails its run.
- `mysql-rename-window`, read: where a rename moves values into a column that is there already, MySQL runs the `UPDATE` and the `DROP COLUMN` as two statements. What an older build writes to the old field in between is lost.
- `postgres-retype-under-partial-index`, probed: retyping a number field that a partial index's `where` compares fails on Postgres ("operator does not exist: text > integer"). In a versioned migration a `dropIndex` before it is withheld with the contract, so it doesn't help there.
- `sqlite-copied-number`, probed: a number copied into a new `text()` field and retyped in the same run is stored as "5.0" where the field's column already holds text, or with `ensureSchema: false`.
- `closed-window-unique-index`, probed on SQLite and Postgres: while the old half of a closed rename window is still declared `unique`, every start builds its index again, over the JSON overflow. It would be in the way of a later index of that name.
- `dropped-relation-index`, probed on Postgres and MySQL: `dropField` of a relation leaves its unique index over the JSON overflow. Drop it with a `dropIndex` ([MIGRATIONS.md](MIGRATIONS.md#what-this-does-not-protect-you-from)).
- `portable-index-renamed-in-one-run`, probed: a portable index added and its field renamed in one run isn't filled under the new name. Searches read those records without it, so they are right but slower.
- `reference-pass-unique`, probed: in memory, a pass over the records (`transform`, `copyField`) can store duplicates of a unique index that an earlier run has built, which every database refuses. A run holds its passes to the ones it has built itself.
- `violation-names-no-field`, probed: a unique violation during a migration's pass names no fields on Postgres and MySQL, and for an index over an expression on SQLite not even the model.

### Sync

- `record-grows`, read: a record's size and number of fields aren't bounded over many pushes by someone who may write it, nor is the log of a record saved whole until `compact()` runs.
- `clocks-follow-the-log`, probed: a device's clock follows the versions it pulls, up to `maxClockSkewMs` ahead. A user who pushes such versions can so make the earlier of two edits another user makes on two devices at about the same time win.
- `compact-behind-late-stamps`, probed: `compact({ keepRemovalsMs })` stops at removals with a creation stamp of the coming years, which a user may push, and later ones are kept. Only the log grows.
- `conflict-from-a-strangers-removal`, probed: where `compact()` has left a record's removal alone, another user's newer removal takes its place, and a based client that settles a conflict from it gets another. No edit is lost.
- `nul-in-a-field-name`, probed: with `models: null` on the server, U+0000 in the name of a field nobody declares is stored by a device on Postgres and fails its reads of that record.
- `pull-without-end`, probed: `reconcile()` goes on for as long as the server says there is more, also over empty pages.
- `compact-window-across-processes`, read: if `compact()` runs in another process and an edit revives a removed record within the few milliseconds between its last read and its delete, a field value from before the removal can stay on a device that pulled in that moment. The condition a removal can carry doesn't close it: the deleted rows don't change, a newer one appears beside them. It needs a condition over the log's other rows, or a lock.
- `sync-sends-whole-record`, gap: every pushed edit carries the whole record, its vector included ([PRODUCTION_ROADMAP.md](PRODUCTION_ROADMAP.md)).
- `unanswered-push-after-restart`, probed, based mode: the server merged an edit or still had it under way, no answer came, the app was restarted, and the record is edited again before the next sync. That edit is then merged from the version before both, or comes to `onConflict`. Without a restart it is right, but for a server whose pushes are `atomic`, which can't be asked for that one alone. There, a record made on the device and edited after such a push also comes back where another device has removed it since. It needs a stored note before every push.
- `stored-while-edited-after-restart`, read, based mode: an edit that came to nothing while a pulled change was being stored, and the app ends before the next `reconcile()`: the next edit of the record comes to `onConflict` once with the version it was made from.
- `tabs-first-pull`, read: a tab isn't told of another tab's changes by the first pull of its session, which names every record. A record loaded before that pull ends and changed by the other tab meanwhile stays as it was until it is read again.
- `tabs-within-milliseconds`, read, based mode: an edit stored just while another tab puts the server's version of that record in its place counts as made from that version. Probed, in every mode: two tabs under one `nodeId` that save a record in the same millisecond, neither having read the other's edit, give both edits one version. One of them is then pushed, and the device shows the other for good (with `fieldLevel` only where both set the same field). Closing both needs a lock across tabs ([sync.md](sync.md#guarantees--limits)).
- `tabs-pull-over-a-write`, probed on IndexedDB, with `fieldLevel` too: a tab merges a pulled change with the record as it has read it, and stores the whole over what another tab has written to that record in between. The edit is back once it was pushed and pulled. Until then an `inc()` or a transaction goes by the value from before, and its check passes: two tabs that moved credits between accounts without a pause, and synced as often while another device edited the same records, lost some in 5 of 8 runs of a second. It needs a check of the version read in the flush that stores what was pulled, or a lock across tabs.
- `in-process-hook-error`, read, based mode: over a `SyncBackend` directly on an in-process target, a `beforeCommit` that throws can't be told from a broken connection, so the edit that would set the record right isn't pushed. Through a `RemoteSyncTarget` it is.
- `partition-turned-on-later`, probed: the saved changes of a log that was kept without `partition` have none, so clients scoped to one don't get those records.
- `migrated-outbox-leftovers`, read: of several queued edits of one record, a migration's `transform` reaches the latest alone; an earlier one, pushed only if the latest is refused, and the record a based edit is merged from keep the old values. With `fieldLevel`, a field only the transform writes counts as edited.
- `migrated-outbox-cut-off`, read: if the process dies after a phase of a device's migration is journalled and before the queued edits are stored in the new shape, they stay in the old one, and the server refuses them.
- `rc9-unpushed-edits`, seen in upgrade tests: with `fieldLevel`, a device on 3.0.0-rc.9 with unpushed `patch()` calls, or a record made again after its removal, keeps a value the others never get. In based mode on SQLite, an unpushed edit of a record that others have removed brings it back.
- `nested-value-in-beforeCommit`, read: a `beforeCommit` that writes a value nested deeper than 100 levels to a MySQL table fails the whole push with `VALIDATION_FAILED`, not that change alone.
- `deep-record-in-old-log`, read: a record nested some thousand levels deep that an earlier version took into the log makes each pull that would carry it fail (`INTERNAL`, reported to `onError`) until it is removed by hand.

### Transports

- `frame-per-reader`, probed: each open feed's events are written as JSON for itself. A record of 50,000 fields to 30 sockets takes 0.7 s.
- `bad-frames-cost`, probed, on rc.9 too: 250 KB of short lines that aren't JSON keep a stream server busy for more than a second, and each request that is none reaches `onError`.
- `command-reply-changes`, read: a command's reply collects every change its caller may see for as long as it runs.
- `shared-remote-backend`, probed: a `RemoteBackend` that several users share in one process tells every listener all changes, in the context of whoever listened first.
- `held-feed-not-resumed`, read: while the server hasn't noticed that an old connection is dead (a sleeping laptop), a client that reconnects can't resume its feed and reads again.
- `client-answer-size`, probed: `HttpTransport` and `WebSocketTransport` don't bound what they read, so a server can fill a client's memory. `StreamTransport` has `maxFrameBytes`.
- `client-redirects`, read: `HttpTransport` follows redirects, and `fetch` sends custom headers, an API key say, along to another host.
- `durable-object-any-page`, read: a `DurableObjectSocketHost` without a `context` doesn't refuse pages of other hosts, as `attachWebSocketServer` does. Deployed, anybody reaches it anyway; under `wrangler dev` every page the developer opens does.
- `listener-untold`, probed: a `WebSocketTransport` that only listens isn't told why the server closed its connection. A request that fails says it.
