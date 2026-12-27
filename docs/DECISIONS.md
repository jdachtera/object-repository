# Design decisions

Each entry gives the decision, the reason, and what it means for users. Behaviour changes are in
[UPGRADING.md](UPGRADING.md). Section numbers are cited from the code and other docs; keep them.

## 1. Transaction scope

A transaction covers the code running inside the `orm.transaction(fn)` callback, tracked with
`AsyncLocalStorage`, not the whole manager.

- Reason: scoping to the manager let a rollback discard writes other requests had queued, and refused
  their immediate writes while a transaction was open.
- For users: writes through the outer repositories inside the callback join the transaction; writes
  from elsewhere are untouched. Where `AsyncLocalStorage` is unavailable (IndexedDB in a browser), the
  scope falls back to the whole manager: what was saved and not persisted before the transaction goes with its
  commit, so call `persist()` first.

A transaction has repositories of its own, with instances of their own. What is done in it goes through these, also where it is called on the
manager's or, in one inside another, on the outer one's. When it is done, its instances go over to the repositories around it, which take
the new values of those they have.

- Reason: with one identity map for both, others were shown what wasn't committed and could store it, and a rollback had to put
  back what it had done to each instance, one case at a time.
- For users: `await users.patch(id, …)` in a transaction answers another object than one held from outside, which shows the patch
  once the transaction commits, as it always was on Postgres and MySQL with `tx.repository()`. Saving one held from outside writes what the
  application has changed on it. Such a change shows on that object to whoever else holds it, before the commit too: it is the
  application's own. After a failure, an instance is what it would be without the transaction, with the application's changes as ones that
  aren't saved; it stays the one that `get()` serves, unless it was made in there. A reference that was moved to a record the manager
  hasn't loaded shows on a held instance after the next `get()`, and is left as it is stored by a save before that. Of a record that it
  writes several times, a transaction tells others the last state alone. In a database's transaction the manager's own repositories still
  read what is committed, and refuse to patch.
- What still runs of a transaction inside another that has failed is refused what it goes on to write, for it would be stored with the outer
  one. After the outermost has ended it isn't: a timer that was started in a callback may write for as long as the process runs.

A transaction on a store that writes it in one flush at the end (every one but Postgres and MySQL) is refused where what its
patches and `removeWhere()` went by has changed: `TransactionConflictError`. For each record that is: that it is there, the
fields that the guard or filter names, those that `inc`, `push` or an expression computes from, all of them with `{
returning: true }`, and for a `create()`, or an `upsert()` that inserts under a uuid it was given, that there is none. The
store compares them in the flush, as nobody else can write (`queueCheck`).

- Reason: a guard that lets too many through, or an increment that is lost, does so without a word. Waiting for a lock instead
  would need one that the store doesn't have.
- For users: writes of other fields, and other callers' queued writes, conflict with nothing. `retries` is 0 unless told: the
  callback runs again as a whole, with whatever else it does. What `get()` and queries read isn't held, as in a database's
  transaction at READ COMMITTED: a guard says what has to be so. A save of an instance isn't either; it writes the fields it
  changed. A backend that can't look in its flush (`RemoteBackend`, one of somebody's own without `queueCheck`) has the records
  read again just before it: another writer gets in only in the moments between.

A transaction inside another one of the same manager is a part of it, at any depth: a savepoint on Postgres and MySQL, elsewhere a
unit of work in front of the outer one's.

- Reason: one of its own stayed committed when the outer one rolled back, and with a pool waited without end for a row that the
  outer one had written.
- For users: it is stored, and its events are told, when the outermost commits, which is also the only one that can conflict
  and to which `retries` belongs. If it throws, its writes alone are taken back. Several begun at once run one after the
  other, and the outer one's own writes wait meanwhile, so one inside mustn't wait for such a write. Another manager's transaction
  stays independent, but for a single Postgres or MySQL connection: that has one transaction at a time, and all that is written on it
  meanwhile is part of that. Without `AsyncLocalStorage`, `tx.transaction(fn)` is how to begin one inside `tx`. While that runs, a
  write with the scope of `tx` is refused there: nothing tells whether it is made in the inner one or beside it, and in the one case
  it would wait for itself, in the other be lost if that fails.

## 2. `patch()` and the identity map

`patch()` applies the committed values to the cached instance in place, keeping unsaved local edits,
instead of evicting it.

- Reason: every other committed write updates cached instances in place.
- For users: an instance held before a `patch()` shows the patched values afterwards. An `upsert()` of a record that is
  there, and `restore()`, are held to the same: they store the fields they were given, and an edit made on the instance
  stays one until it is saved. So it is with one made while they wait for their turn, and with what another `upsert()` of the
  record is to store.
- A record inside another one (a relation with `storage: "embed"`) isn't in the identity map: it says what whoever wrote the
  outer record says, whatever uuid it carries. `children.get(uuid)` reads the child's own table, not the copy. An object made
  to be put inside (`createInstance()`, or a plain one) stays the one there as the outer record is read again. For a record
  read or saved by itself that was put there, a copy takes its place then: edit that one, `order.customer`.

## 2a. What a `save()` writes

The fields that changed since the record was last read or stored. What else of the record has been written since, by
another process or by a `patch()` made before the save was flushed, stays: the stores that keep whole records (in
memory, IndexedDB), and a `SyncBackend` in every mode, put the fields into the record as it is by then. That goes for the saves
of several managers that meet in one flush, too. On SQL, relations, embedded records and undeclared fields are one of those
fields together, for they share a column: a save that changed one of them writes the others as it knew them, so where
several processes change them, `patch()` them.
When none did, `save()` writes nothing,
and the related records it cascades to are held to the same. A store may keep something else than it was
given (a `beforeSave` hook or a server normalized a value): the instance takes that when `persist()`
resolves, except where it has been edited since `save()`.

- Reason: writing an unchanged record puts back what others have changed since, or a record they removed.
- For users: a save that changes nothing runs no hook, sends no change event and brings no removed record
  back. On a model with `timestamps` it still stamps `updatedAt`. A reference to a record that wasn't found
  (soft-deleted, or hidden by an access policy) reads as `null`, and stays stored until it is changed.

## 2b. What `removeWhere()` removes

The records that match when they are removed, not those that did when they were read. Each removal carries the
filter down to the store, which judges it in one step with the removal.

- Relations declared `onDelete` over the model make the removals depend on each other: what they cascade to is
  worked out from the records as read (`remove()` and `persist()` too). Those flushes go through whole or not at all,
  and are worked out again when a record has changed: one that was moved to another parent meanwhile stays, with
  what hangs on it. A reference is cleared in the record as it stands then, not as it was read (on Mongo, and in a
  transaction that writes at its end, by a save of that field).
- What the same persist saves counts: children moved to another parent, and their old parent removed, in one
  persist, stay.
- In a write-batching transaction (in memory, IndexedDB, SQLite, Mongo) such a cascade is worked out before the
  commit, so there the records matching go as the transaction read them; and one of what they cascade to that has been
  moved on by then fails the transaction, which stores nothing (`TransactionConflictError`: `retries` runs it again).
- On a Mongo without transactions, two callers that remove the same records at the same moment may both count
  them.

## 2c. Whose writes a flush carries

A manager has one write queue, and each call that flushes it answers for writes of its own. `persist()` stores what
was queued when it was called: not what is queued while an earlier flush is still running, which waits for the
`persist()` it was queued for. A write that is stored at once (`create`, `upsert`, `removeWhere`, `restore`, a `patch`
where the backend has none of its own) goes by itself. What was queued before it goes ahead in a flush of its
own; if that is refused, the next `persist()` fails with it, as it would have without the other call in between.
An `upsert()` and a `removeWhere()` read the records only after that, so they find what was saved before them.

- Reason: one flush for all told each caller of the others' conflicts, or of none: a `persist()` resolved though its
  records had gone down with somebody else's `create()`.
- For users: a write belongs to the first `persist()` after it. Requests that share a manager and leave writes queued
  across an `await` share that `persist()` too; `orm.transaction()` keeps each one's apart. `save(a)` and then a
  `create(b)` that is refused stores `a`: use `queueCreate` for two records that only make sense together. A backend
  from before `takePending` can't set writes apart: calls that meet there may share a flush, and are all told of it.
- Two managers over one backend object meet on its queue, and a `persist()` of either stores what both have queued. If it
  is refused, the other manager's next `persist()` is refused too, with the same error. So it is with a manager over a
  `PolicyBackend` or a `SyncBackend` and one over the store beneath: a `persist()` of the first takes along what the second
  has queued, not the other way round. A `reconcile()` of a `SyncBackend` stores what is queued on it first: where that is
  refused, whoever saved it is told by the next `persist()`, though the sync may have run in the background.
- Not so for a manager made in a client's command (`BackendAdapter`) over a `PolicyBackend`: another user could have a
  command refused by the rules just as this one persists, or have one refuse what it had saved and see it stored all the
  same. What such a manager queues goes with its own `persist()`, or that of another manager of the same command, and is
  dropped if the command fails before that, on whichever policy it is queued: what still runs of the command is told so by its
  next `persist()`. What a hook over the policy queues for the command goes with it, unless the hook calls `persist()`.
- What is stored by itself is so on the store beneath as well: a `create()`, a transaction, and a client's request to a
  `BackendAdapter`. What a server's own code has queued, on the same backend or on the store beneath the clients' policy,
  isn't stored with a client's writes, doesn't go down with them and isn't told of in the answer.
- What a hook (`HooksBackend`, or `beforeCommit` of a `BackendSyncTarget`) queues, with whichever manager, stands or falls with
  the write it runs for. A `persist()` it calls waits for that write, and tells what became of it, where that is stored at
  once or is one of several that a `save()` queues together; beside a single `save()` it stores what is queued by then, as it
  always has. A `create()` or another write that is stored at once, made in a hook, comes after what the hook runs for,
  whatever became of that. It is the same for a hook above a `PolicyBackend` or a `SyncBackend` that writes to the store
  beneath. A hook that doesn't ask what became of its `persist()` needn't catch the error.
- In a transaction, a `persist()` the callback doesn't wait for is part of it. A refusal the callback catches doesn't make
  the rest look stored: on MySQL what was refused is taken back whole and the transaction can go on, on Postgres it
  has ended and `transaction()` rejects with that error, and so it does where the writes are only made at the end.
- A flush a store couldn't begin (IndexedDB, while another tab holds up its upgrade) fails too. What a `persist()` was
  to store is then queued for the next one, whose consequences for other records are worked out again; a write that is
  stored at once is forgotten with its error, so that making it again doesn't make it twice. The calls that wait behind such
  a flush fail with it, and what they were to store is queued again too, in the order it was saved: stored at once, it would be
  written over by the earlier writes later.

## 3. Caches over a shared database

On Postgres, MySQL and Mongo, `list()` and `get()` read through to the database by default, keeping
object identity and unsaved edits. IndexedDB, SQLite and in-memory keep caching: what the caches hold is served from
them, and a query that does go to the store updates the cached instances, keeping unsaved edits there too.
`readThrough` on the manager overrides the default either way. Where a change of a record is told of while a query is under
way that has found it, and says something else, the store is asked for that record again: neither the query's answer nor the
event is known to be the later one. Where the change would move records, in a sorted list, a page, a join or a search, all of
it is asked for again, once, and what moves after that is served as it was found: so the records are in order, and a page of the
most viewed, read while views are counted, takes at most two queries.

- Reason: other processes write to a shared database, so a cache there serves stale reads.
- For users: a second process's writes are seen. The records of a list needn't be of one moment, though: one that
  was changed while the list was read is as it was just after. Balances that others move amounts between add up in
  `aggregate()`, not in a sum over `list()`. Caching on shared engines may return later as an opt-in driven by a
  cross-process feed (LISTEN/NOTIFY, change streams).

## 4. The reference is the spec for values

The in-memory reference defines every query's answer. Where an engine's native semantics differ (SQL's
three-valued logic included), the engine is changed to match, and each change is noted in UPGRADING.

- **Arrays and objects have no order.** An ordering comparison (`lt`, `lte`, `gt`, `gte`, `between`)
  with an array or object on either side matches nothing, like a comparison across types.
- **`null` equals only a stored `null` and is never ordered.** `eq`/`inList` with `null` match a
  stored `null`; `neq(x, null)` matches every row; an ordering comparison with `null` matches only a
  stored `null`. Test absent fields with `isNull`/`isNotNull`.
- **`not(...)` keeps rows where the field is absent.**

For users: a query returns the same rows on every engine.

## 5. Mongo

- **Dotted paths through arrays.** A dotted path whose prefix is a declared `array()` field is
  refused, with an error pointing to `any()`. Reason: Mongo matches such paths per element, the other
  engines don't. For `embedded()` values with no declared shape, the difference is documented in
  QUERY_SURFACE.
- **Unique index over a field that holds arrays** is refused, at registration and when an array value
  is written. Reason: Mongo indexes each element, so uniqueness would mean something else.
- **Changed index definitions.** Only a unique index that can't be built blocks writes. Other index
  failures go to `onProvisionError`, and a `ttlSeconds` change is applied in place with `collMod`.
  On every engine a plain index gives way to a unique one declared under its name, and an index that is unique is
  never replaced at a start. Reason: replacing a plain one adds a constraint that was missing and takes none away,
  while two builds of an application that run side by side during a deploy, each declaring another unique index,
  would drop each other's at every start. Where duplicates keep the plain one, a SQL model works on with a
  warning. Reason: until 3.0 nothing said that the constraint was missing, and an upgrade must not take a model
  down over records it has worked with.

## 6. Timestamp names

`timestamps` accepts field names: `timestamps: { createdAt: "created_at", updatedAt: "updated_at" }`.
For users: a model can match an existing schema's column names.

## 6a. Unique values moved within one persist

A persist's saves are written in the order they were queued, each checked against the records as the
earlier saves left them, and its removals after all of them. A swap of two records' unique values in
one persist is refused on every engine, the reference included.

- Reason: every store checks a unique index as each write lands. Accepting swaps would mean writing in
  two passes everywhere, and Mongo without a replica set has no transaction to hold both passes.
- For users: to swap, persist twice through a temporary value.

## 6b. The server surface

- **The server validates what clients write.** `BackendAdapter` and `SyncTargetAdapter` take the
  server's `RepositoryManager` as `models` and check each record as a local `save` would. Undeclared
  plain fields are kept, so two builds can share a store during a rolling deploy; fields that name a
  store's internals are refused. Fields hidden from the writer are neither required nor defaulted.
- **Oversized results are refused, not truncated.** `maxRows` (default 10,000) and `maxResultBytes` (64 MiB) answer
  `TOO_MANY_ROWS`, because a silently truncated `list()` looks complete. A client's read that says how
  many rows it takes, in no order of its own, is asked for again in parts by uuid. Counts aren't capped, nor uuid lists by
  `maxRows`, and `count` is a wire method so counting never moves rows.
- **Field-level hiding is part of the access policy** (`AccessPolicy.hide`). It applies to reads, the
  change feed, persist results and sync. Filtering or sorting on a hidden field is refused (it would
  reveal the value), and so is writing one; a save without the field keeps its stored value.
  Top-level fields only. Sync is the exception for writes: an edit there is the whole record as its device had it, from before the
  field was hidden perhaps. Refused, it took the user's other changes with it, so it is taken without the hidden fields, and
  the answer names them. Whether the user had changed one is for the device to say: were it judged by the stored value, a client
  could find that out by trying. Once edits name the fields they changed, a real change to a hidden one can be refused
  again ([roadmap](PRODUCTION_ROADMAP.md)).
- **Sync uses the same policy, checked against the stored record.** A push is judged by the record it
  replaces, so a client can't take over a record by its uuid. The target asks for that verdict itself,
  between reading the record and storing the change: a push under way can't undo what another has just
  stored. The server stamps pushed records with their change's uuid and version. Versions are
  client-chosen HLC timestamps, but the server refuses a malformed one, or one more than
  `maxClockSkewMs` (default 5 minutes) ahead of its clock, with `VERSION_AHEAD`, since last-write-wins
  would let it outrank every later write.
- **The adapters take options only.** `models` is required (or an explicit `null`), so a server never
  serves or accepts models it didn't mean to by omission.

## 6c. Atomic patches on Postgres and MySQL

`patch`/`patchWhere` lock the matching rows (`SELECT … FOR UPDATE`, in uuid order so overlapping
patches can't deadlock) and apply the ops in JS with the reference's `applyPatch`, in one transaction.

- Reason: one code path gives the reference's exact semantics for every op (arrays, `_extra` fields,
  value expressions), where compiling each op to `UPDATE … SET x = x + ?` would not.
- For users: concurrent increments all count and an optimistic lock lets one writer through, at the
  cost of one round trip more than a compiled `UPDATE`.
- What only the application can compute or check (a field with its own schema, `decimal()`, a key inside an
  `embedded()` value) is computed in the flush that writes it, from the record as it stands then, on every store
  of the library (`queueRewrite`). `patchWhere` writes all such records or none, and nothing can come in between: rows
  are locked, or a write in between has the flush read again. In a MySQL transaction that is the row's
  present state, not what the transaction's own reads go on showing.
- D1 can lock nothing, so there a flush holds a hundred records: one that another client keeps writing has only
  those read again. A conflict part-way leaves the flushes before it stored.
- A client of a server, and a repository behind a `PolicyBackend`, can only set values: each record is written as a
  compare-and-set, while it still matches the filter and holds what was read, else read again. A server takes some
  twenty-five in a request (its store may be a D1, which binds 100 values in a statement), a policy judges them one
  by one. A failure part-way leaves the earlier ones patched, and the error's message and its `patched` say how many.
- Over a `SyncBackend` a patch is read, computed by the repository and saved, one after the other (`patchInTurn`), and the
  store looks at the record again as it writes (`queueCheck`): where a pull or a save came in between, the patch is made again.
  It isn't computed in the write (`queueRewrite`): what is stamped, queued for the server, judged by a policy and seen by a hook is a
  save, and a hook that writes a line of its own has that stored with it, which it can't once the write is under way. An `upsert()`
  there goes on reading and saving: as `queueRewrite` has it, it would insert as `create()` does, and give way to what other
  devices have. A patch that changes nothing is what a save is that changes nothing: neither pushed nor told to a hook.
- Any other backend without `patchMany` (a `HooksBackend` over a store) reads, then writes, and guards nothing in between.

## 6d. How a vector is stored

A `vector()` is the text `[0.1,0.2]` for everything that reads, compares, copies or sends one, on every
engine. On Postgres with pgvector the column behind it is a native `vector(n)`.

- Reason for text: every engine, sync, a patch, a migration and a driver without a type for it carry text as
  it is, and old and new builds exchange it. A second, binary form would need a version of its own on the wire.
- Reason for the native column: text is parsed for each comparison, 0.25 ms for 1,536 dimensions, which made
  an exact search some 30 times slower.
- Reason against a second, generated column beside the text: twice the storage, and every `SELECT *` would
  have to leave it out.
- What the column is comes from the catalog, never from the declaration, so a table made without the
  extension keeps its text column and works. Values are read back through one function that gives Postgres's
  way of printing a number the stored form; the digits are the same, since both write the shortest decimal,
  rounding halves to even.
- For users: an exact search reads numbers, and `DROP EXTENSION vector CASCADE` drops the vectors.

The compact copy of a `portable` index holds signs around the vector's own mean and three numbers that
describe its spread, not signs around zero: signs alone say nothing for vectors without negative values,
and nothing about length, which the dot product and the euclidean distance depend on.

## 7. What to build next

The open items and their order are in [PRODUCTION_ROADMAP.md](PRODUCTION_ROADMAP.md).

## 8. DynamoDB

Deferred until a user needs it. Before building, the prototype runs against a real AWS account and the
open questions in [CLOUD_DATABASES.md §6](CLOUD_DATABASES.md#6-dynamodb) are answered.
