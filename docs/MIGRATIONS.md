# Migrations

Schema and data migrations that run on every backend and never destroy anything unless you ask
twice.

Before running one against production data, read
[Running a migration safely](#running-a-migration-safely): take a backup, read the `plan()`, and
release destructive steps as a separate deploy.

- **A migration is a list of portable operations, not DDL.** It works on SQL tables, Mongo
  collections, IndexedDB and in-memory alike. A backend that can do better does (SQL turns a rename
  into `ALTER TABLE … RENAME COLUMN`), but it changes only the cost, never the effect on your records.
- **`migrate()` only ever adds.** A versioned migration's destructive operations are withheld until
  you raise a version floor *and* ask for them. They are always reported. A migration with no
  `schemaVersion` runs whole.

## The two numbers

```ts
const orm = new RepositoryManager({
  backend,
  schema: { schemaVersion: 7, minSupportedSchemaVersion: 5 }
});
```

| | who moves it | what it means |
|---|---|---|
| `schemaVersion` | the developer, with each migration | the shape this build writes |
| `minSupportedSchemaVersion` | the operator, separately | the oldest build still expected to read and write this store |

`minSupportedSchemaVersion` defaults to `schemaVersion - 1`, so shipping a migration and destroying
what it replaced are never the same deploy. Omit `schema`, or leave `schemaVersion` off a migration,
and it is ungated: every operation applies immediately, in order.

## A rename, end to end

```ts
const migrations = [
  { name: "0012_fullname", schemaVersion: 7,
    up: (m) => m.renameField("User", "name", "fullName", "text") }
];
```

It decomposes across two phases:

```
expand    addField(User.fullName)
          copyField(name → fullName, overwrite: false)   ← don't clobber a new-build write
contract  copyField(name → fullName, overwrite: true)    ← adopt what old builds wrote
          dropField(User.name)
```

The contract-side re-copy keeps everything old builds wrote to `name` during the window.

### Deploy timeline

**1. Ship the migration.** `minSupportedSchemaVersion` is still 5, so only the expand runs.

```ts
const report = await orm.migrate(migrations);
report.expanded;   // ["0012_fullname"]
report.deferred;   // [{ migration: "0012_fullname", gate: 7, minSupported: 5, reason: "… drops User.name …" }]
```

Both fields now exist. Declare the window on the model so old and new stay in step:

```ts
orm.define({
  name: "User",
  properties: {
    fullName: text(),
    name: text({ deprecatedSince: 7, mirrors: "fullName" })
  }
});
```

Your code uses `fullName`. Queries on `fullName` find rows an old build wrote, and writes through it
stay readable by builds that only know `name`.

**2. Wait** until every old instance is gone and every offline client has synced.

**3. Raise the floor.** Now the contract is *permitted*, but still doesn't run:

```ts
// schema: { schemaVersion: 7, minSupportedSchemaVersion: 7 }
const report = await orm.migrate(migrations);
report.releasable;   // [{ migration: "0012_fullname", … }] — what applyContracts would destroy
report.contracted;   // [] — still nothing destroyed
```

**4. Release it, deliberately.**

```ts
await orm.migrate(migrations, { applyContracts: true });
```

The legacy values are re-copied and the column is dropped. This, not raising the floor, closes the
window; until then the legacy field is authoritative and receives every write.

The process that ran the contract stops mirroring at once; other running processes pick it up with
`orm.refreshSchemaState()` or on restart (a `RemoteBackend` client asks the server via
`migrationState`). Then delete the deprecated property from the model.

A client is told of the fields and models that were renamed or dropped, with the name of the migration and when it
ran: of the models the server exposes to it, and not of a field hidden from it. So don't put into the name of a
migration that touches such a model what clients shouldn't read.

A migration whose gate is open *and* whose contracts are applied in the same run is not split: it runs
whole, in order (so SQL keeps its `RENAME COLUMN`), and is reported under both `expanded` and
`contracted`.

### Deleting a migration doesn't cancel what it owes

The journal records what the contract half still owes. If the migration is removed from the array,
its debt is still reported (`orphaned: true`) and released by `applyContracts`. A debt that runs a
`transform` is refused (`UNRECOVERABLE_CONTRACT`) until the migration is restored, since its code went
with it, or the debt given up (`settleContracts`, below).

### A later migration waits for the contract it builds on

A withheld contract runs after everything shipped in the meantime. Where that would change what comes of
it, the later migration is refused (`PHASE_REORDER`) until the contract is released: it adds a field again
that an earlier one still has to drop, say, or retypes a field that a withheld `transform` rewrites. Then
either

- **release the earlier contract**: a run with `applyContracts: true` and a `minSupportedSchemaVersion` of
  at least its version. The same run goes on to the later migration. Or
- **give it up**, if its steps are no longer wanted:
  `migrate(migrations, { settleContracts: ["0001_drop_nick"] })` records what an earlier run left owed as
  done and runs none of it. The field keeps its old values. What is still wanted of the contract goes into
  a new migration.

Indexes, new fields, a copy out of a field that is still to be dropped, and a `transform` of other fields
don't wait. A `transform` counts for the fields it lists, so list every field it reads or writes. (A retype,
or an ungated drop or rename, waits for any `transform` owed on its model.)

Up to 3.0.0-rc.9 this wasn't refused, so a store may have run the later migration while the contract was
still owed. Releasing that contract would delete or misread what has been written since, and is refused
(`CONTRACT_OVERTAKEN`; `plan()` warns of it before you release anything). Give it up as above.

A field can also come back without a migration, by being declared again, or be written by a build that was
started although its migration was refused. The runner can't tell the new values from the old, and the
release drops both: `plan()` warns of a release that drops what the build declares
(`SCHEMA_STILL_DECLARED`).

**New stores and skipped releases.** A store that is new to the migrations gets the whole history in one
run. If it is empty (no run has completed on it and no model has a record), a history that would be
refused like this runs whole and in order, contracts included. One that holds records needs the release
asked for, once no older build uses it:
`migrate(migrations, { applyContracts: true, minSupportedSchemaVersion: 7 })`. So does the database a
client keeps for itself, if the client may have been away while a contract was released.

### Every refusal comes first

An edited migration (`CHECKSUM_DRIFT`), a narrowing retype, an invalid or regressed version, an
inconsistent journal, an unrecoverable debt, a step on what an earlier contract still owes
(`PHASE_REORDER`), the release of a contract that has been overtaken (`CONTRACT_OVERTAKEN`) and a portable
or vector index over a field nobody declares (`SCHEMA_UNKNOWN`) are all checked before any operation
touches the store, so a refused run changes nothing. `plan()` runs the same checks and lists them under
`blockers`. An index that is malformed (no fields, a vector index without `dimensions`) throws as early,
from `migrate()` and `plan()` alike.

## Seeing what a deploy will do

`plan()` reads the store and writes nothing. Run it in CI and before every deploy.

```ts
import { formatPlan } from "object-repository/migrations";
console.log(formatPlan(await orm.plan(migrations)));
```

```
schema version 7, minSupported 5 (store: 7 / 0)

Will run 2 operation(s):
  0012_fullname [expand] add User.fullName: text  (native)
      ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "fullName" text COLLATE "C"
  0012_fullname [expand] copy User.name → fullName  (native)
      UPDATE "User" SET "fullName" = "name" WHERE "fullName" IS NULL AND "name" IS NOT NULL

Withheld by the version gate (1):
  "0012_fullname" overwrites User.fullName from name, drops User.name at schema version 7; minSupportedSchemaVersion is 5.
```

## Running a migration safely

1. **Back up the store.** A `transform` can change records in ways no `down` reverses.
2. **Read the plan.** `formatPlan(await orm.plan(migrations))` works with a read-only database login
   and lists every step, the SQL a native step will run, what the gate withholds, and what a release
   would destroy.
3. **Migrate from one place**: a deploy step, not every instance on startup. Persist pending writes
   before calling `migrate()`: while it (or `rollback()`) runs, writes through the same manager's
   repositories throw.
4. **Check the report**: `expanded`, `contracted`, `deferred`, `releasable`.
5. **Release contracts separately.** Raise `minSupportedSchemaVersion` once no older build remains,
   then run `migrate(migrations, { applyContracts: true })` as its own deploy, after another backup.
6. **If a run is interrupted,** run it again: it resumes. Until an interrupted rollback is finished,
   `migrate()` refuses with `ROLLBACK_INTERRUPTED`. On Mongo a non-idempotent step may stop with
   `MigrationInterruptedError`; see [Interrupted runs](#interrupted-runs).

## The operations

| operation | phase | notes |
|---|---|---|
| `createModel`, `addField`, `copyField` | expand | nothing pre-existing is disturbed |
| `copyField` with `overwrite: true` | **contract** | clobbers whatever the target already holds |
| `transform` | **contract** by default | it can delete records or overwrite values. Declare `{ phase: "expand" }` for a pure backfill; an expand transform that tries to delete fails the run instead |
| `retypeField` (widening) | expand | value-preserving by the type lattice (below); a SQL column changes its type with it |
| `addIndex` | expand | …unless `unique` |
| `addIndex` with `portable` | expand, and its fill again as **contract** | also adds the fields the index keeps (`addField`) and computes them for the stored records (`fillIndex`); the second pass corrects what older builds wrote meanwhile. See [VECTOR_SEARCH.md](VECTOR_SEARCH.md) |
| `fillIndex` | expand, and again as **contract** | computes what a `portable` index keeps for the records whose copy isn't their value's. Only needed after `sql()` rewrote an indexed field |
| `addIndex` with `unique: true` | **contract** | rejects writes an older supported build may legitimately make; on IndexedDB a unique index over already-duplicate data aborts the upgrade transaction and bricks the local database |
| `dropField`, `dropModel`, `dropIndex`, `renameField` | **contract** | destroys the old shape |
| `retypeField` (narrowing) | **refused** | add a new field of the new type and convert values with a `transform`. A rename's window can't change a type: both halves must match |
| `sql()` | author-declared, defaults to expand | SQL backends only |

- A `transform` rewrites records in place. It may not change a record's `uuid`; a `uuid` it leaves out
  is kept. Changes are found by diffing each record, so a field missing from `fields` is still written.
  It sees every physical column, including ones the model no longer declares.
- Models may be defined before the migration runs or after it. Defined first, a renamed field's new column is there
  already: the values move into it and the old column is dropped, so a field added under the old name gets a
  column of its own type. An `addField` whose column is there with values of another type fails, naming it:
  rename or drop what the other field left first. (One that holds nothing is replaced.)
- A unique `addIndex` over data that already has duplicates fails the run with `UniqueConstraintError`
  on every store. A key with a null or absent part isn't enforced, as in SQL. Once built, the index
  holds for the rest of the run.
- `addIndex` where an index of that name is already there: the same one is left as it is, and a unique one takes
  the place of a plain one. Any other fails the run with `IndexConflictError` (`INDEX_CONFLICT`), since a
  store keeps one index a name: write a `dropIndex` before it. The step is passed over where a later one of the
  run drops or replaces the index (on SQL also where one drops or renames a field it is over), as on a new database,
  which `define()` has given the last definition already.
- `createModel` on a table that is there, as on such a new database, adds the columns it lacks: later steps may rename
  or drop them. (Not with `ensureSchema: false`.)
- A unique index the model also declares at `define()` waits for that contract: on a manager with
  `schema`, provisioning leaves out a unique index a pending (withheld) contract still owes, and so do the
  runs and rollbacks that meanwhile rewrite the model, so an older build still running isn't refused writes
  it may make. The contract builds it when released; a process started afterwards provisions it as usual.
  A versioned manager reads the journal before it provisions a model that declares a unique index (as it
  does for one declaring a window). Before the migration has run, the journal holds nothing back: migrate
  first, then start the processes of the new build.
- In a versioned migration, contract steps run after the expand steps written after them. A contract
  followed by an expand on the same field (drop then add of the same name, rename then retype of
  either half, anything withheld on a model before a `transform` of it) is refused (`PHASE_REORDER`).
  Reorder the steps, or put the later one into a migration of its own and
  [release the first before deploying it](#a-later-migration-waits-for-the-contract-it-builds-on).
- An index's fields are given by name (`fields: ["email"]`) or as `{ path, descending }`, as in `define()`. A
  unique one may cover a path into an `embedded()` field or a relation: the step builds it on the JSON value, with
  `ensureSchema: false` too.
- Whatever rewrites a field a `portable` index covers leaves the index's copies right: a pass over the
  records writes them with the field, and where the store ran the step itself (an `UPDATE`, a renamed
  column) a `fillIndex` is added, which `plan()` lists. That goes for the indexes the
  application's models declare as well as those the migration adds. Only `sql()` can't be followed: add
  `m.fillIndex(model, index)` after it. A `transform` doesn't see the copies.
- Fills run last, once every other step of the run has: `plan()` lists each with its migration.
- A value converted by a retype, fill or typed copy lands as the same stored value on every store. One
  that can't be converted exactly (`"abc"` to a number, `3.7` to an integer) fails the run.
- A `transform` returns stored forms (an integer field a safe integer, a date epoch ms, a `json` field
  its text), and nothing converts them. A value outside its field's stored form (`31.1` in an integer
  field, `"8"` in a number field) fails the run (`TRANSFORM_VALUE_INVALID`) rather than being left to
  each store: MySQL would round it, Postgres refuse it, the in-memory store keep it.
- What a type may widen to: `integer` to `bigint`, `float`, `text`, `json`, `scalar`, or a `decimal(p,s)` with 16
  digits before the point; `bigint` to `text`, or a decimal with 19; `decimal(p,s)` to a decimal with as many
  digits on both sides of the point, or `text`; `vector(n)` to `text`; `float`, `boolean` and `date` to `text`, `json`
  or `scalar`; `text` and `array` to `json` or `scalar`. On SQLite, a unique index over the records where a
  field compares with a number has to be dropped before the field becomes a decimal, and declared anew after.
- An unrecognised operation kind classifies as contract.

## Per-backend support

Every operation works everywhere; this is only about how:

| backend | realized natively | falls back to record rewriting |
|---|---|---|
| Postgres / MySQL / SQLite / D1 | tables, columns, renames, retypes (SQLite rebuilds the column), indexes, `copyField` (one `UPDATE`), `sql()` | `transform`, `fillIndex`; any field held in the `_extra` JSON overflow (relations, undeclared fields) |
| Mongo | `dropField` (one `updateMany` with `$unset`), `addIndex`, `dropIndex` | everything else |
| IndexedDB | `dropIndex` (in a version-change upgrade) | everything else |
| in-memory | none | everything: it is the reference |

A SQL table reads `text`, `json`, `array` and `scalar` columns all back as text, so the runner works
out a field's type from the model and the steps still to come, later migrations' among them: a store that
skipped a release runs several migrations at once, and each sees the fields as it would have in a run of
its own. A field nothing declares (one a later `dropField` removes) has no known type: when copying from
it, pass `m.copyField(model, from, to, type, { fromType })`, or an `array`, `json` or `scalar` value
arrives as its JSON text, and on SQLite a `decimal` as the digits it is kept as.

A SQL column that holds less than its field is reported when the model is defined (a `ProvisionWarning`, through
`onProvisionError`): `price` declared `decimal(16,4)` over a `numeric(12,2)` would have every amount rounded to two
places. That is so between `define()` and the migration that retypes the field, and after a retype by a
release before 3.0.0, which left some columns as they were; the warning names the step that changes it.
Provisioning itself only adds columns. A column of another kind than numbers, or as wide, is never reported.

## Client and server

During a rolling deploy client and server run different builds. Both ends declare their versions,
and the connection is checked before any data moves.

```ts
// server
import { BackendAdapter } from "object-repository/transport/server";
new BackendAdapter({ backend, models: manager, fingerprint: manager.fingerprint(), commands,
  schema: { schemaVersion: 7, minSupportedSchemaVersion: 5 } });

// client
await remote.handshake(manager.fingerprint(), ctx, { schemaVersion: 6 });
```

When both ends advertise a version, compatibility is judged by range and the schema fingerprint is
advisory. When either end declares none, fingerprint equality rules.

| situation | result |
|---|---|
| client within `[minSupported, schemaVersion]` | connects |
| client below the floor | `SchemaTooOldError` — the client must upgrade |
| client ahead of the server | `SchemaTooNewError` — deploy the server first; it must lead |
| no versions, shapes differ | `SchemaMismatchError` |
| the same version, shapes differ | `SchemaMismatchError`: a model change without a version bump |
| a version that isn't a non-negative integer (an unset env var read as `NaN`) | refused, `SCHEMA_INVALID` |

`SchemaTooOldError` and `SchemaTooNewError` extend `SchemaMismatchError`.

A server that declares a `schemaVersion` checks the client's version on every request and on the
change-feed subscription, not only at the handshake, so a client still connected when a redeploy
raised the floor is refused on its next request. A client that advertises no version counts as
version 0.

On the sync path, `SyncBackend` handshakes before its first exchange and every pull and push is
checked again. A refusal throws `SyncSchemaError` with its `code`.

**The server leads.** Deploy it with the new version, and a floor low enough to serve the old clients,
before any client updates.

## Concurrency

`migrate()` and `rollback()` take a lease; a second runner gets `MigrationLockedError`. Every built-in
store claims it atomically. The lease expires (5 minutes), so a process that dies mid-migration does
not block later deploys; a live runner renews it after every page and before every contract, and on a
timer every minute meanwhile, so one statement that outlasts the lease (a native index build, a large
`UPDATE`) doesn't let it lapse. A runner that finds its lease taken stops with `MigrationLockedError`.

### While the application writes

The application can go on writing beside a migration, on every built-in store. A pass over the records
(`transform`, and the steps a store has no statement for) works a page out from what it read, then writes each
record from what the store holds at that moment: a field changed meanwhile keeps the change, a record that was
changed is transformed again as it now is, and one that was removed stays removed. So a `transform` can be called
twice for a record: compute from the record alone.

What makes the read and the write one step differs. Postgres and MySQL lock the page's rows, SQLite and IndexedDB
have one writer at a time, and Mongo uses a transaction on a replica set or a sharded cluster. D1 and a
standalone Mongo find out in the write that a record was changed, and start over from there; one that changes before
each of 64 attempts fails the run, with nothing of its page written. Resume that as any
[interrupted run](#interrupted-runs) (on Mongo, a `transform` takes `interruptedPage: "reapply"`).

Nothing is lost, but a writer may have to wait. On Postgres a phase is one transaction, so a record it has rewritten
is free again only when it commits. So is the whole table where the phase changes the table itself: adds or alters
a column, or builds an index.

A record the pass is past is written as the application writes it: what an older build stores there in the old
form isn't transformed. A rename's window and `portable` indexes have a second pass for that, in the contract half.

A column or table that a starting application adds at the same moment as the migration counts as added, if it has
the type the step asks for; one of another type fails whichever came second.

### Interrupted runs

- **Postgres**: each phase's operations and journal rows commit in one transaction, DDL included.
- **MySQL** commits implicitly on DDL, so a phase is journalled page by page and its DDL is safe to
  re-run. A native op's data changes commit with the journal marker, so a retry never repeats them.
- A commit whose answer is lost with the connection (`resilience` runs the transaction again) is looked up in the
  journal first, on both: what it holds as done isn't done twice.
- **Other stores**: a record pass keeps a resume marker and continues from its last persisted page, so
  a non-idempotent `transform` (`price * 100`) is not applied twice. On MySQL, SQLite, D1, IndexedDB and
  in memory the page and its marker persist together and a resume is exact.
- **Fills of portable indexes** come after all of this, page by page on every store, Postgres included: one
  long transaction would hold up every writer of a record already filled. The migration counts as applied
  by then, and the next run goes on where an interrupted fill stopped, or leaves it if it drops the index.
  The application may go on writing: a copy is written only while the record's value is the one it was
  computed from, and nothing else is. (A rollback's fills are steps of the rollback, inside its transaction
  on Postgres.)
- **Mongo** (and a journal kept in another store) writes the marker after the page. A `transform` or a
  `retypeField` to `json` is not safe to apply twice, so a run that resumes onto such a page stops with
  `MigrationInterruptedError` naming the records it can't vouch for. Check them, then re-run with
  `interruptedPage: "reapply"` if they weren't rewritten or `interruptedPage: "skip"` if they were.

Pass `skipLock: true` only if you already guarantee a single runner.

### Who may write the journal

What a migration still owes is run from the journal, a deleted one's included, so whoever can write
`_object_repository_migration_log` decides what the next run does. Where migrations run under a login of their
own, with more rights than the application's, let the application's only read that table and
`_object_repository_schema_state`. (An applied migration leaves nothing but the filling of indexes for later:
anything else in its row is refused, `JOURNAL_INCONSISTENT`.)

## Decorated and synced stacks

A migration runs on the store beneath every decorator (`migrationTarget()`):

- **`PolicyBackend`, `HooksBackend`, `observe()`** unwrap to what they wrap: no row policy, no hooks.
- **`SyncBackend`** unwraps to its local store. Records keep their `_version` and nothing is queued for
  push. Each replica migrates its own store, and the server its own. The journal, schema state and
  lease (`_object_repository_*`) never sync. A client migrates on open, before it syncs:
  `await orm.migrate(clientMigrations)`. The changes still queued in its outbox, made in the old shape,
  are brought to the new one as each phase applies: what is done to a stored record is done to the queued
  one, a retype, a fill and a transform included. The server doesn't convert what it receives, it refuses a
  record of the old shape. A transform isn't called for a removed record, which a replica keeps a note of.
- **`multiWriteBackend`** refuses. Migrate each store through its own manager.

## What this does not protect you from

1. **Writes that bypass the Repository.** Transport-level writes, `copyBackend`, and any direct
   `Backend` use see raw storage. They neither maintain the mirror nor read through it.
2. **A build that declares neither half of a window.** A blind `createInstance()` + `save()` on a uuid
   the repository has never loaded replaces the record wholesale. Read before you write.
3. **Non-library readers during a window.** The *legacy* column is the source of truth while the window
   is open. BI tools, reporting replicas and hand-written SQL must read it. `plan()` prints the pair.
4. **A process that outlives a migration it didn't run.** It keeps mirroring into a dropped legacy
   field, and records it loaded earlier still carry dropped fields that a save writes back. Call
   `orm.refreshSchemaState()` at startup and after every deploy that migrates, or restart app servers.
   A process's own `migrate()` and `rollback()` do this for it.
5. **Field-level sync during a window.** `mergeByField` can briefly pick the legacy half from one
   replica and the canonical half from another. It self-heals on the next full write.
6. **A runner that can't renew for the length of a lease.** The lease is renewed on a timer, so a long
   statement is covered; a process whose event loop is blocked for 5 minutes (a synchronous
   `transform` over a huge page) or that loses its connection to the store for that long can still
   overlap with a successor, and stops at its next renewal. Run migrations from one place.
7. **`unique` on the canonical half of a window.** Refused at `define()`; the legacy half carries the
   constraint until the contract runs.
8. **Chained windows** (`a → b` and `b → c` open at once). Refused. Close one before opening the next.
9. **Copying, on SQL, from a field nothing declares.** Pass `copyField(…, { fromType })`; see
   [Per-backend support](#per-backend-support).
10. **A record loaded before a rename is rolled back.** Its next save writes the renamed field back
    next to the restored one. Reload records after a rollback.
11. **MariaDB.** The supported MySQL target is 8.0.17 or later (functional key parts,
    `utf8mb4_0900_bin`). MariaDB has neither, and it rounds a `DOUBLE` to 15 significant digits on
    every read.
12. **Older builds writing a retyped field during a window.** A widening `retypeField` runs at the
    expand, while older builds still write the old type: SQL converts it, a document store keeps it as
    written (as it keeps what a newer build wrote in the new type before the migration ran), and text
    written into a field retyped to `json` is stored as raw text. An older build reads
    a wider decimal column, but one of a release before 3.0.0 fails on the digits it doesn't expect. Retype
    after every older build is gone, or add a new field of the new type behind a rename window.
13. **Renaming or dropping an indexed field.** On IndexedDB and Mongo an index stays on the old field path
    (on SQL it follows the column, SQLite's text index too, and a dropped column takes every index over it along, one
    over several fields included; an index over a relation's stays, and is for a `dropIndex`). Drop the index before
    the rename and add it on the new name after. An index the model declares over a name that the run gives to another
    field once the old one is renamed is taken for that field's: on SQL the rename drops it, and it is built over the
    new field by the end of the run (not with `ensureSchema: false`). What
    a `portable` index kept of the old field stays under the old name: drop it too
    (`m.dropField(model, name)` for each of `derivedFieldNames(oldIndex)`). While the window is open,
    `search(…, { index })` leaves a text index over the renamed field out and reads the records instead.
14. **Live edits, through a backend of your own.** What another process writes between a pass's read and its write
    is safe on the built-in stores ([While the application writes](#while-the-application-writes)). A backend
    without `queueRewrite` (`RewritingBackend`) gets the records written back as they were read: an edit in
    between can be lost, and a record removed in between comes back. Implement it, or pause the application.

## Rollback

```ts
await orm.rollback(migrations);          // the most recently applied migration
await orm.rollback(migrations, 2);       // the two most recent, newest first
```

The targets are the `count` most recently applied migrations by the store's history, not declaration
order. If any target can't be reverted safely, the whole rollback is refused before anything runs. A
target is refused when:

- it declares no `down`, or is no longer declared at all;
- its window is still open (the `down` would overwrite the authoritative legacy values), or its contract was
  given up (`settleContracts`), so the steps `down` undoes never ran;
- what it ran destroyed data `down` can't restore: a bare drop (a rename is fine);
- its `down` narrows a type (a `retypeField` back): the old type may not hold what has been written since.

Prefer rolling forward in production. `down` is most useful in development.
