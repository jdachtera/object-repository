# Design decisions

Decisions on the design questions raised by the review of the cross-engine fixes, by
[REAL_WORLD_GAPS.md](REAL_WORLD_GAPS.md) and by [CLOUD_DATABASES.md](CLOUD_DATABASES.md). Each entry
says what was decided and what it settles. Where a decision changes behaviour, the change is in
[UPGRADING.md](UPGRADING.md).

## 1. Transaction scope — built

A transaction covers the code running inside the `orm.transaction(fn)` callback, tracked with
`AsyncLocalStorage`. It does not cover the whole manager. (Before, a rollback discarded writes other
requests had queued, and their immediate writes were refused while a transaction was open.)

- Writes made through the outer repositories inside the callback join the transaction.
- Writes from anywhere else are untouched. A rollback discards only the transaction's own writes, and
  other requests' immediate writes are never refused because a transaction is open.
- `SqlBackend` no longer moves writes queued before BEGIN into the transaction.
- Where `AsyncLocalStorage` is unavailable (IndexedDB in a browser), the scope falls back to the whole
  manager, and this is documented.

## 2. `patch()` and the identity map — built

`patch()` no longer evicts the cached instance. The committed values are applied to the cached instance
in place, as for every other committed write, and unsaved local edits are kept. An instance held before a
`patch()` therefore shows the patched values afterwards.

## 3. Caches over a shared database (cross-process staleness) — built

On Postgres, MySQL and Mongo, `list()` and `get()` read through to the database by default, keeping
object identity (and fields edited here and not yet saved). IndexedDB, SQLite and in-memory keep
caching; `readThrough` on the manager overrides the default either way. Caching on the shared
engines can come back later as an opt-in, driven by a cross-process feed (LISTEN/NOTIFY, change
streams). This fixed the stale reads the osTicket and Zammad fixtures found.

## 4. The reference is the spec for values — built

The in-memory reference defines every query's answer. Where an engine's native semantics differ (SQL's
three-valued logic included), the engine is changed to match, and each change is noted in UPGRADING.
This settled the comparisons with `null`, `NOT` over absent fields, comparisons across types (also
inside value expressions) and ordering of arrays and objects. Within it:

- **Arrays and objects have no order.** An ordering comparison (`lt`, `lte`, `gt`, `gte`,
  `between`) with an array or object on either side matches nothing on every engine, like a comparison
  across types.
- **`null` equals only a stored `null` and is never ordered.** `eq`/`inList` with `null` match a
  stored `null`. `neq(x, null)` matches every row. An ordering comparison with `null` matches only a
  stored `null`. Absent fields are tested with `isNull`/`isNotNull`.
- **`not(...)` keeps rows where the field is absent**, as the reference does.

## 5. Mongo — built

- **Dotted paths through arrays.** A dotted path whose prefix is a declared `array()` field is
  refused, with an error pointing to `any()`. For `embedded()` values with no declared shape, the
  difference (Mongo matches by element) is documented in QUERY_SURFACE.
- **Unique index over a field that holds arrays.** Refused on Mongo, at registration and when an
  array value is written. A shadow copy of the whole value can be indexed later if someone needs it.
- **Changed index definitions.** Writes are blocked only when a unique index can't be built. Other
  index failures are reported through `onProvisionError`, and a `ttlSeconds` change is applied in place
  with `collMod`.

## 6. Timestamp names — built

`timestamps` accepts field names: `timestamps: { createdAt: "created_at", updatedAt: "updated_at" }`.

## 6a. Unique values moved within one persist — built

Every store checks a unique index as each write lands, and none can take a value a later write of the
same persist gives up: a swap of two records' values is refused by SQLite, IndexedDB, Postgres, MySQL and
Mongo alike. The reference checked only the batch's end state and accepted it. Decided: the reference
refuses it too, rather than every store writing in two passes (a large change, and Mongo without a
replica set has no transaction to hold the passes in). The rule all engines now share: a persist's saves
are written in the order they were queued, each against the records as the saves before it left them,
and its removals after all of them. The SQL store keeps that order (runs of the same changed columns
rather than one group per column set; MySQL's batch `UPDATE` ordered by the queue). To swap, persist
twice through a temporary value.

## 6b. The server surface — built

- **The server validates what clients write.** `BackendAdapter` and `SyncTargetAdapter` take the
  server's `RepositoryManager` as `models` and check each record as a local `save` would build it.
  Undeclared plain fields are kept (two builds share a store during a rolling deploy); fields that
  name a store's internals are refused. Fields hidden from the writer are neither required nor
  defaulted: the store keeps their stored values.
- **Oversized results are refused, not cut short.** `maxRows` (default 10,000) answers
  `TOO_MANY_ROWS`, since a silently truncated `list()` looks complete. Counts and uuid lists aren't
  capped; `count` became a wire method so a count never moves rows.
- **Field-level hiding is part of the access policy** (`AccessPolicy.hide`), applied to reads, the
  change feed, the persist result, filters and sorts (refused: they would reveal the value), writes
  (refused) and sync. A save without a hidden field keeps its stored value. Top-level fields only.
- **Sync uses the same policy, checked against the stored record.** A push is judged by the record it
  replaces (`SyncTarget.latest()`), so a client can't take over a record by its uuid; the server
  stamps pushed records with their change's uuid and version. Versions themselves stay client-chosen
  for now (see the roadmap).
- **Positional constructors stay, deprecated**, with their old behaviour; the options forms are the
  restrictive ones.

## 6c. Atomic patches on Postgres and MySQL — built

`patch`/`patchWhere` lock the matching rows (`SELECT … FOR UPDATE`, in uuid order so overlapping
patches can't deadlock) and apply the ops in JS with the reference's own `applyPatch`, in one
transaction. Chosen over compiling each op to `UPDATE … SET x = x + ?`: one code path gives the
reference's exact semantics for every op (arrays, `_extra` fields, value expressions) and still makes
concurrent increments and optimistic locks correct. The cost is a round trip more than a compiled
`UPDATE`.

## 7. What to build next

Atomic `inc` and guarded patches on Postgres and MySQL, and compiling what can be compiled of a partly
uncompilable condition, nullable scalars (`nullable(date())`), `removeWhere`, and atomic patches on every engine are built. Joins
and recursive queries come later. The wider list is in [PRODUCTION_ROADMAP.md](PRODUCTION_ROADMAP.md).

## 8. DynamoDB

Deferred until a user needs it. Before building, the spike runs against a real AWS account, and the
questions in CLOUD_DATABASES §6.7 are answered.
