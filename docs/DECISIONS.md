# Design decisions

Decisions on the open questions raised by [OPEN_BUGS.md](OPEN_BUGS.md),
[REAL_WORLD_GAPS.md](REAL_WORLD_GAPS.md) and [CLOUD_DATABASES.md](CLOUD_DATABASES.md). Each entry
says what was decided and which bugs or gaps it settles. Where a decision changes behaviour, the change
goes into [UPGRADING.md](UPGRADING.md) when it is built.

## 1. Transaction scope (R1, R2) — built

A transaction covers the code running inside the `orm.transaction(fn)` callback, tracked with
`AsyncLocalStorage`. It does not cover the whole manager.

- Writes made through the outer repositories inside the callback join the transaction.
- Writes from anywhere else are untouched. A rollback discards only the transaction's own writes, and
  other requests' immediate writes are never refused because a transaction is open.
- `SqlBackend` no longer moves writes queued before BEGIN into the transaction.
- Where `AsyncLocalStorage` is unavailable (IndexedDB in a browser), the scope falls back to the whole
  manager, and this is documented.

## 2. `patch()` and the identity map (R3) — built

`patch()` no longer evicts the cached instance. The committed values are applied to the cached instance
in place, as for every other committed write, and unsaved local edits are kept. An instance held before a
`patch()` therefore shows the patched values afterwards.

## 3. Caches over a shared database (cross-process staleness) — built

On Postgres, MySQL and Mongo, `list()` and `get()` read through to the database by default, keeping
object identity (and fields edited here and not yet saved). IndexedDB, SQLite and in-memory keep
caching; `readThrough` on the manager overrides the default either way. Caching on the shared engines can come back later
as an opt-in, driven by a cross-process feed (LISTEN/NOTIFY, change streams). This flips the pins
osticket-1 and zammad-12.

## 4. The reference is the spec for values — built

The in-memory reference defines every query's answer. Where an engine's native semantics differ (SQL's
three-valued logic included), the engine is changed to match, and each change is noted in UPGRADING.
This settles SQL-5, L5, V2, SQL-8, V5, SQL-12, V3, SQL-4, L9 and V7. Within it:

- **Arrays and objects have no order (L9).** An ordering comparison (`lt`, `lte`, `gt`, `gte`,
  `between`) with an array or object on either side matches nothing on every engine, like a comparison
  across types.
- **`null` equals only a stored `null` and is never ordered (V7).** `eq`/`inList` with `null` match a
  stored `null`. `neq(x, null)` matches every row. An ordering comparison with `null` matches only a
  stored `null`. Absent fields are tested with `isNull`/`isNotNull`.
- **`not(...)` keeps rows where the field is absent (SQL-5)**, as the reference does.

## 5. Mongo — built

- **Dotted paths through arrays (M12).** A dotted path whose prefix is a declared `array()` field is
  refused, with an error pointing to `any()`. For `embedded()` values with no declared shape, the
  difference (Mongo matches by element) is documented in QUERY_SURFACE.
- **Unique index over a field that holds arrays (M7).** Refused on Mongo, at registration and when an
  array value is written. A shadow copy of the whole value can be indexed later if someone needs it.
- **Changed index definitions (M3).** Writes are blocked only when a unique index can't be built. Other
  index failures are reported through `onProvisionError`, and a `ttlSeconds` change is applied in place
  with `collMod`.

## 6. Timestamp names (C47 leftover) — built

`timestamps` accepts field names: `timestamps: { createdAt: "created_at", updatedAt: "updated_at" }`.

## 6a. Unique values moved within one persist (MIG-2) — built

Every store checks a unique index as each write lands, and none can take a value a later write of the
same persist gives up: a swap of two records' values is refused by SQLite, IndexedDB, Postgres, MySQL and
Mongo alike. The reference checked only the batch's end state and accepted it. Decided: the reference
refuses it too, rather than every store writing in two passes (a large change, and Mongo without a
replica set has no transaction to hold the passes in). The rule all engines now share: a persist's saves
are written in the order they were queued, each against the records as the saves before it left them,
and its removals after all of them. The SQL store keeps that order (runs of the same changed columns
rather than one group per column set; MySQL's batch `UPDATE` ordered by the queue). To swap, persist
twice through a temporary value.

## 7. What to build next

After sections 1–3: atomic `inc` and guarded patches on Postgres and MySQL, then compiling what can be
compiled of a partly uncompilable condition (no full-table read), then nullable scalars and
`removeWhere`. Joins and recursive queries come later.

## 8. DynamoDB

Deferred until a user needs it. Before building, the spike runs against a real AWS account, and the
questions in CLOUD_DATABASES §6.7 are answered.
