# Open bugs and gaps

What is known and not fixed, found while the audit of 2026-12-22 was worked off. "Probed" entries were reproduced
on the engines they name; "read" ones follow from the code. Remove an entry with the change that fixes it.

critical: data loss, wrong results without a warning, or a read-rule leak in ordinary use. high: a documented
feature fails in ordinary use. medium: a plausible edge case. low: the rest.

## High

### A record-by-record migration pass brings back a record removed while it runs

`pass-resurrects-removed`, probed on every engine. src/migrations/ops.ts

`m.transform(M, 't', ['body'])` has read its page, another process removes record `a`, then the page is written. `a` is stored again, on Mongo as half a document (`{ uuid, body }`), because saves are upserts. `copyField`, `addField` with a fill and a rename do the same where they run record by record (Mongo, IndexedDB, in memory).

### On IndexedDB and in memory, the same pass loses a live edit of a field the migration doesn't touch

`pass-loses-live-edit`, probed on IndexedDB. src/migrations/ops.ts

It writes the whole record back: a patch of `n` from 1 to 7 between read and write came back as 1. On SQL and Mongo only an edit of the same field is lost.

### Saving an outdated instance that wasn't changed reverts other writers' changes

`save-unchanged-reverts`, probed on SQLite. src/repository/Repository.ts (computeDirty)

Process A loads a record, B patches `title`, A calls `save()` on its untouched instance and persists: nothing is found changed, no hint is passed, and the whole old record is written. A save that cascades to an unchanged related record does the same.

### A unique index on a replica can block its sync for good

`replica-unique-blocks-sync`, probed in every mode. src/sync/SyncBackend.ts

A and B, both offline, create different records with the same unique `slug`. A syncs. From then on every `reconcile()` of B rejects with a `UniqueConstraintError` when it stores A's record, and B's outbox never drains.

### Field-level sync under an ownership policy judges a push by the latest change, not by the merged record

`field-sync-policy-latest-change`, read. src/transport/SyncTargetAdapter.ts, src/sync/BackendSyncTarget.ts (latest)

An admin hands a record from alice to bob while alice, offline, edits its title a little later. After both sync, the latest change is alice's and still says `owner: alice`: she may go on writing the record, and bob never sees her edits.

## Medium

### A value changed on its way into the store isn't adopted by the saved instance

`save-normalized-value-not-adopted`, probed with a HooksBackend on SQLite. src/repository/Repository.ts (adoptCommitted)

A `beforeSave` hook strips markup. `title` is set to `<b>two</b>` on a loaded record and saved: the store holds `two`, the instance and `get()` keep `<b>two</b>`, and the next save writes it back. The same code takes what a server changes over the wire.

### removeWhere() removes a record that no longer matches

`remove-where-unchecked`, read. src/repository/Repository.ts

It reads the matching uuids and then removes them without looking again: a session whose expiry another writer has just extended is removed all the same.

### On Mongo, a search for several words matches parts of words

`mongo-required-words-as-phrases`, probed. src/backends/mongo/MongoBackend.ts (textSearch)

Required words go to `$text` as phrases: `search("cream soup", { index })` finds "creamery soup", where FTS5 and the word lists don't.

### On a Postgres client without a pool, persist() ends the application's open transaction

`single-client-persist-commit`, probed. src/backends/sql/PostgresBackend.ts

`BEGIN`, an `UPDATE`, `docs.create(…)`, `ROLLBACK`: the update and the new record both stay.

### addField fails when a starting application adds the same column at that moment

`addfield-concurrent-provision`, seen on MySQL, read for Postgres and SQLite. src/migrations, src/backends/sql/SqlBackend.ts

Between the step's check and its `ALTER TABLE`. Only MySQL answers it (as done). A `define()` with a mirrored field followed at once by `migrate()` can fail the same way.

### A rare UniqueConstraintError from a compare-and-set push on MySQL

`cas-push-unique-race`, seen once at a load of about 20. src/sync/BackendSyncTarget.ts

`syncScaleOut.test.ts`, "every edit made from one version at once is merged in, none twice [MySQL]", failed on `scale_changes_parent`, then passed three times alone.

## Low

- `mongo-text-ties`, probed: Mongo's text search sorts by score alone, so equal scores come in any order. The SQL engines break ties by uuid.
- `pg-empty-search`, read: `search("", { index })` returns nothing on Postgres and every record elsewhere.
- `mongo-neq-array-field`, probed: `neq()` and `notInList()` on an undeclared field that holds an array match by element on Mongo.
- `mirror-rewrites-values`, read: in a rename window, a compared object that itself has a string `type` and a `path` or `property` naming the renamed field is rewritten as if it were a filter node, and then matches nothing.
- `text-index-over-bigint-column`, probed: on Postgres, `define()` with a text index over a field the table still holds as `bigint` makes `ready()` reject with the raw driver error, without naming the index.
- `compact-window-across-processes`, read: if `compact()` runs in another process and an edit revives a removed record within the few milliseconds between its last read and its delete, a field value from before the removal can stay on a device that pulled in that moment. It needs a conditional delete in one statement.
- `sync-sends-whole-record`, gap: every pushed edit carries the whole record, its vector included ([PRODUCTION_ROADMAP.md](PRODUCTION_ROADMAP.md)).
- `tiny-vectors-32bit`, estimated: on Postgres, stored vectors of a length around 1e-23 to 1e-20 can rank imprecisely.
