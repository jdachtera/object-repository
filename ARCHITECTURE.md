# Architecture

`object-repository` is a composable, isomorphic persistence + sync library. This document is the design
reference: the decisions behind the shape of the code, not a tutorial. Current limitations and
planned work are tracked separately in [docs/PRODUCTION_ROADMAP.md](docs/PRODUCTION_ROADMAP.md).

---

## 1. Vision

One library that can:

- **Query the same way everywhere** — browser stores (IndexedDB, in-memory) and server stores
  (SQLite/D1, Postgres, MySQL, Mongo) behind one API.
- **Compose layers** — caching, access control, network transport, and offline sync are
  all just *backends* that wrap other backends.
- **Run isomorphically** — the exact same code runs embedded (no server), or split across
  a client/server boundary, by swapping a transport.
- **Be type-safe end to end** — a model definition infers the instance type, which flows
  into query predicates and results.

Two sub-systems, with very different difficulty curves:

- **(A) the query/persistence layer** — the core of the library: models, expressions, backends.
- **(B) the sync engine** — designed as *one more composable backend* (§9), not a separate
  subsystem, so it doesn't expand the core.

---

## 2. Core principle: the `Backend` interface is the spine (and the protocol)

Every layer implements the **same** `Backend` contract. The Repository only ever talks to
"a backend" and never knows how deep the stack goes. Because the contract is serializable,
**the backend interface doubles as the network protocol** — HTTP/WebSocket are just
*transports* that carry backend operations across a process boundary.

```
SERVER   BackendAdapter               ← deserialize ops (served over HTTP by createRequestListener,
           │                             over WS by attachWebSocketServer); auth establishes ctx
           └─ PolicyBackend           ← authz: rewrite/reject queries by context
                └─ MongoBackend        ← the real store

CLIENT   SyncBackend                   ← offline-first composite
           ├─ IndexedDBBackend         ← local durable reads/writes
           └─ RemoteBackend            ← same Backend interface; every op is an RPC
                └─ HttpTransport (req/resp + SSE change feed) or WebSocketTransport
```

Each box below the adapter satisfies `Backend`. `RemoteBackend.query(plan)` serializes the plan,
ships it over its transport, and the server's `BackendAdapter` deserializes and runs it against
whatever it wraps. Neither end cares
how the other is composed.

### Core contract

`query` / `save` / `remove` / `persist` / `pull` / `push` / `changes`, every method taking a
`Context`, plus a `capabilities` descriptor. See `src/core/Backend.ts`.

---

## 3. Query planning: compile the AST, don't scan

- **The Expression AST stays backend-agnostic.** Each backend *compiles* it to its native
  query language instead of evaluating it.
- `match()` is the **reference/fallback evaluator** — used by backends that cannot push a
  predicate down (in-memory, and IndexedDB for what its indexes can't narrow), and as the ground truth every backend's
  compiled behavior is checked against.

```
Compare("age",">",30)
  SQL       → "age > $1", [30]
  Mongo     → { age: { $gt: 30 } }
  IndexedDB → IDBKeyRange.lowerBound(30, true) on an "age" index
  in-memory → expression.match(json)            ← the fallback
```

### Capability-based planning

Stores differ wildly in power, so the public API targets the **intersection** of what all
stores can do, and each backend declares a `capabilities` descriptor used to *optimize*:

| Store                  | indexes | ranges | sort pushdown | joins | transactions |
| ---------------------- | ------- | ------ | ------------- | ----- | ------------ |
| in-memory (reference)  | no      | no     | no            | no    | yes          |
| IndexedDB              | yes     | yes    | no            | no    | yes          |
| SQLite / D1            | yes     | yes    | yes           | no    | yes          |
| Postgres / MySQL       | yes     | yes    | yes           | no    | yes          |
| Mongo                  | yes     | yes    | yes           | no    | no*          |

\* Mongo declares no interactive transactions, but one persist is still all or nothing (a
multi-document transaction on a replica set). No backend pushes a join down: relations are loaded
one query per model and stitched above the backend.

Each backend pushes down what it supports and **falls back to fetch-then-`match()`** (the shared
`scan()` engine) for the remainder. Sorting and paging are part of the `QueryPlan` and are applied
by the backend, natively or in memory after fetching — never silently dropped.

---

## 4. Expression AST + serialization = the RPC payload

Every expression node implements `serialize()` (to a plain JSON `ExpressionNode`) and `hash()`
(used for cache keys) — `src/expressions/nodes.ts`. That is exactly what lets a query travel over
the wire. The complement is the inverse:

- **`parse(node) → Expression`** rehydrates the AST on the server before it runs against the
  store (`src/expressions/parse.ts`, the peer of `serialize()`).

`serialize()` + `parse()` together are the query half of the wire protocol — putting
`serialize()` on every node is what makes the network-transparent design possible.

---

## 5. Properties, validation, and types (Standard Schema)

Validators (Zod / ArkType / Valibot) are great at static type inference and runtime
validation, but they validate **shapes**, not ORM semantics (relations, storage hints, lazy
loading, query value types). And **Standard Schema** deliberately standardizes only
validation + type inference, **not introspection** — but an ORM needs introspection for
storage layout, indexes, and migrations.

Therefore:

- **The property/metadata map stays the introspectable source of truth.** It drives DDL for
  SQL, object-stores + indexes for IndexedDB, and collection shape for Mongo — from one
  definition. Migrations become "diff the schema, emit per-backend DDL."
- **Each scalar property delegates validation to a Standard Schema validator**, so users can
  bring Zod / ArkType / Valibot / a built-in default. No required dependency.
- **Codecs/morphs handle serialization** (Date ↔ epoch int, JSON parse/stringify) as a single,
  uniform mechanism rather than ad hoc per-property hooks.
- **The static model type is inferred from the property map** (relations included), so
  `where({ … })` checks field names and value types and results are typed — end to end. The `eq`/`gt`/…
  builders take any JSON value or a `Date` (`Comparand`); a comparand of the wrong JSON type for a
  built-in scalar or the uuid is folded to the reference's type-exact answer in `preprocessWhere`
  (`=`/ordering/`between` match nothing, `!=` matches all, mistyped list members are dropped) before
  the query reaches a store.

Relations (`relationToOne` / `relationToMany`) remain pure ORM metadata; no validator is
involved.

```ts
// The real definition is InferModel in src/properties/infer.ts. A scalar contributes its
// Runtime type (the first type arg — NOT the stored/output type), so an enum schema yields a
// literal union; a computed field contributes its return type; a to-one relation is `M | null`;
// a to-many relation is `M[]`.
type Infer<P> = {
  [K in keyof P]:
      P[K] extends ComputedProperty<infer R>        ? R
    : P[K] extends ScalarProperty<infer R, any>     ? R
    : P[K] extends RelationToOneProperty<infer M>   ? M | null
    : P[K] extends RelationToManyProperty<infer M>  ? M[]
    : never
} & { uuid: string };
```

A fourth property kind, **`computed()`**, is a virtual field derived from an instance's other fields
on every read — never stored, validated, or sent to a backend, so it lives entirely in the reference
(Repository) layer and can't diverge across backends. `softDelete: true` and `timestamps: true` are
model-level opt-ins that *inject* properties (a nullable `deletedAt` marker, `createdAt`/`updatedAt`)
and widen the inferred type the same way.

---

## 6. Relations across backends

You cannot `JOIN` across, say, Mongo and IndexedDB. The portable default is
**decompose-and-stitch**: a relational filter is split into per-repository sub-queries keyed
by uuid, then results are stitched (`Repository.preprocessWhere`). A real `JOIN` is a
**per-backend optimization** applied only when both sides share a SQL backend — not the
baseline.

Note: query rewriting for relations and query rewriting for **access policy** (Section 8) are
the *same mechanism* — an AST → AST transform before execution.

---

## 7. Reactivity and the change feed

Sync is *push*, but the request/response contract only answers "the value now." So the
`Backend` interface includes a **`changes()` channel** (a stream / subscription). When remote
data arrives, `reconcile()` feeds "these uuids changed" into the `QueryCache`, which already
knows how to invalidate and re-run cached queries. This is worth having even without sync, for
reactive UIs.

The feed reports one process's writes. A store other processes write to as well (a database server
several app instances share: `capabilities.sharedStore`, set by the SQL and Mongo backends) can't
keep a process's caches fresh this way, so there `get()` and `list()` read through to the store by
default (`RepositoryManagerOptions.readThrough`): the rows that come back update the identity-mapped
instances in place, keeping fields edited and not yet saved. A cross-process feed (LISTEN/NOTIFY,
change streams) could bring caching back there later.

---

## 8. Access control as a composable layer

Authorization is **not** baked into the transport — it is a `PolicyBackend` decorator that
wraps the store and **rewrites the query AST** before execution (e.g. inject
`AND owner == currentUser`) or rejects disallowed operations. Keeping it separate from
transport means the same rules apply over HTTP, WS, and in-process.

- The **adapter** does *authentication* (who are you, from the token).
- The **`PolicyBackend`** does *authorization* (what may you see/do) via AST rewriting.

### Context threading

Every backend op takes an ambient `Context` (identity, permissions, request id). The adapter
establishes it from the token and threads it down; the `PolicyBackend` consumes it. Context
threading runs through every layer by design — retrofitting it later would touch every call site.

---

## 9. Sync as a composite backend

Sync is not a bolt-on subsystem — it is a **stateful decorator** implementing `Backend`
(`SyncBackend`, `src/sync`):

```ts
class SyncBackend<T> implements Backend<T> {
  constructor(private local: Backend<T>, private remote: SyncTarget<T>, private merge: ConflictPolicy) {}
  get capabilities() { return this.local.capabilities; }   // reads come from local

  query(plan, ctx) { return this.local.query(plan, ctx); }            // offline-first: read local
  save(x, ctx)     { this.local.save(x, ctx); this.outbox.enqueue(x); } // optimistic + queue
  remove(x, ctx)   { this.local.tombstone(x, ctx); this.outbox.enqueue(x); }
  persist(ctx)     { return this.local.persist(ctx); }                // durable locally + queued

  async reconcile(ctx) {                                              // background, not req/resp
    const incoming = await this.remote.pull(this.cursor, ctx);
    for (const c of incoming) await this.merge(this.local, c);         // composite owns conflicts
    await this.remote.push(this.outbox.drain(), ctx);
  }
}
```

- **Reads delegate to local** (offline-first); **writes are optimistic-local + queued**.
- The composite is the natural home for **conflict resolution** because it holds both handles.
- The **remote is usually a `SyncTarget`, not a full `Backend`** — a thinner
  `pull(since)` / `push(changes)` / `checkpoint` interface. A real queryable server can
  implement `Backend`, but most remotes are sync endpoints, not ad-hoc query stores.
- The composite **owns its own state** (cursor, outbox, HLC, tombstones). That state can live
  in the local backend under a reserved `_sync` store — the interface recurses on itself.

### Storage primitives sync needs

Wired into the storage seam so they're available whether or not a given deployment uses sync:

1. **Changelog** — a hook in `persist()` that appends per-record changes.
2. **Tombstones** — soft-delete markers so deletes propagate.
3. **Versioning** — a monotonic per-record version / **hybrid logical clock (HLC)**
   (`src/sync/hlc.ts`) so replicas can order edits.

Conflict policy (LWW / CRDT / server-authoritative) is a **product decision** per deployment,
not something the library hardcodes. The default is whole-record last-write-wins by HLC version;
`SyncBackend({ fieldLevel: true })` opts into **per-field** LWW — each record also carries a
`_fieldVersions` map, so concurrent edits to different fields merge (each field's higher version
wins) instead of the whole higher-versioned record clobbering the other.

### Identity & idempotency

Client-generated 32-char uuids are an asset, not an accident: the client mints stable IDs
offline (no server round-trip), and **push becomes an idempotent upsert-by-uuid** — replaying
a queued write after a flaky network is safe.

### Prior art (for extending sync further)

RxDB, PouchDB/CouchDB replication, Replicache, ElectricSQL, PowerSync, WatermelonDB, TinyBase.
Sync is where ambitious local-first ORMs tend to die; know which wheel you're choosing to
rebuild and why.

---

## 10. Transport as a backend boundary

Define the wire contract once (serialized backend ops), then implement transports against it:

- **`http`** — request/response ops (query, save, pull, push).
- **`ws` / SSE** — the server→client `changes()` feed. The WS server side runs on a `ws` server
  (`attachWebSocketServer`) or inside a Cloudflare Durable Object with hibernation
  (`DurableObjectSocketHost`, docs/durable-object-host.md); both speak the same frames.
- **`in-process`** — direct call, no serialization. The same app runs embedded with no server,
  and the server + policy + adapter stack becomes unit-testable with zero network.

Swapping embedded ↔ client/server is a transport choice, not a rewrite. That is the payoff of
the symmetry. See `src/core/Transport.ts`.

---

## 11. Advanced queries and leveraging each backend

The central tension: leverage each backend's full power (SQL joins/aggregates, Mongo pipelines,
compound/full-text indexes) **while keeping every query runnable on every backend** — down to a
dumb key-value store. One principle dissolves it:

> **Query *semantics* are defined by the in-memory reference implementation. Backends are
> *accelerators*, never the source of truth.** Whatever a backend can push down natively, it does
> — for speed. Whatever it can't, the engine runs in memory *after* fetching. A backend can change
> a query's **performance**, never its **result**. That is what makes "compatible everywhere" hold
> by construction.

This is already true for *filtering* (`Expression.compile` push-down + `match()` fallback, §3),
and generalizes to **every** operation via the `QueryPlan` pipeline (filter, sort, limit/offset,
project, aggregate, groupBy, window). Each stage has two faces, exactly like an expression:
reference semantics (in memory) and compilation (push-down, or *decline*). The planner pushes
down the longest contiguous compilable prefix a backend's capabilities allow, and runs the
remaining stages in the in-memory engine (`src/backends/util/scan.ts`) — the same query pushes further
down on a richer backend without changing its result.

Escape hatches that leverage native power **without** breaking portability:

1. **Declarative advanced indexes** (compound, partial, full-text, geo) live in the *schema*; the
   planner uses them opportunistically when a query's shape matches. The query never changes — the
   optimization lives in planner + schema, not in the query.
2. **Advisory hints** (use index X, a collation) — a backend *may* honor, others ignore. Permitted
   to affect performance only, never results.
3. **Capped raw/native queries** — for the genuine ~5% (Postgres FTS ranking, Mongo aggregation,
   PostGIS), a `raw` door that is *explicitly backend-scoped and opted out of the portability
   guarantee*. Kept out of the portable AST — a separate, typed-per-backend API.

Honest limits, designed for up front:

- A fallback aggregation/sort over an **unbounded** set means fetching everything to compute in
  memory — a real performance cliff. In-memory aggregation **warns** above 50,000 rows (the "no
  silent O(n) surprise" rule), and the transport's `BackendAdapter` can clamp a client's page
  (`maxPageSize`). No backend refuses an unbounded scan, and stages don't stream: an in-memory
  fallback materializes the whole set (not built).
- The reference implementation pins down **ordering / null-ordering / collation** precisely, so
  every backend's results match exactly — not just "close enough". Strings order by code point
  (`compareText`, the UTF-8 byte order): SQLite's BINARY, MySQL's `utf8mb4_0900_bin` (NO PAD), Mongo,
  and Postgres through column-level `COLLATE "C"`; IndexedDB, which orders keys by UTF-16 code unit,
  takes no index range for a bound at or above U+D800. Equality of arrays and subdocuments is exact,
  ordered and type-exact (`jsonEqual`). `sum`/`avg` are compensated (`compensatedSum`, SQLite's
  algorithm); Postgres/MySQL return a group's float values for the backend to sum the same way.
- An aggregate that doesn't push down reduces the **stored** rows with `reduceAggregatePlan`, the same
  reducer the transport's `BackendAdapter` uses — dates as epoch ms, codec'd fields in stored form — and
  the Repository decodes every group key to the field's runtime type (a relation key to its uuid).
  `AggregateExpr` has no reduce face of its own.
- **Typed pipeline**: each stage transforms the result type (`project` narrows fields, `aggregate`
  reshapes, `include` adds relations), so advanced queries stay fully type-checked end to end.

---

## 12. Current limitations

Implemented and tested: indexes (unique/compound/partial/TTL/text — a partial *unique* index holds its
key only on the rows its `where` matches, on every engine: a native `WHERE` on SQLite and Postgres, `CASE
WHEN` key parts on MySQL and pg-mem, a check inside the write transaction on IndexedDB, a
`partialFilterExpression` on Mongo), Standard-Schema validation +
typed codecs, portable version-gated schema migrations (§13), transactions (both the atomic `transaction(fn)` and interactive
`tx.repository(...)` forms), dirty/field-level change tracking, soft deletes, computed/virtual fields,
seeding factories, an opt-in pre-write unique check, and opt-in field-level sync (per-field LWW).

What remains open is tracked in [docs/PRODUCTION_ROADMAP.md](docs/PRODUCTION_ROADMAP.md) — chiefly the
columnar push-down remainder (`exists`/`size`/`any`/nested comparators/`json()` columns still
scan-fall-back on Postgres/MySQL, where a present-null value would diverge from the reference; they push
down on SQLite/Mongo), collapsing a to-one relation filter's stitch sub-query into a single correlated
`EXISTS`/`JOIN` (the local half now pushes down to `_extra`; the crash is fixed), and making
`QueryCache` invalidation incremental.

Both halves of **field-level change tracking** now exist as opt-ins. The `save()` write path diffs a
saved instance against a per-uuid write baseline and passes the changed field names through
`Backend.save()`, which the SQL/Mongo backends use to write only the changed columns/fields. One layer
up, `SyncBackend({ fieldLevel: true })` carries per-field HLC versions (`_fieldVersions`) so concurrent
edits to different fields merge instead of clobbering; default off preserves whole-record LWW.

## 13. Schema migrations: portable operations, gated destruction

Two ideas, both direct consequences of principles already stated here.

**A migration is a list of classified, serializable operations — not DDL.** §2 says the `Backend`
interface is the spine and §11 says a capable backend pushes an operation down while everything else
falls back to a shared reference. Migrations obey the same law. One reference executor, written against
nothing but `query`/`save`/`persist`, defines what each operation *means* on every store; a backend
implementing `MigrationLoweringBackend` may realize one natively — SQL turns a rename into an O(1)
`ALTER TABLE … RENAME COLUMN` instead of rewriting every row. **A backend changes a migration's cost,
never its effect on the record set.** That is what makes `src/migrations/conformance.test.ts` possible:
every backend is held to producing the same records as the in-memory reference, so a schemaless store
can no longer silently do nothing where a columnar one does the work.

Operations carry no closures — a record transform is named by id and looked up on the migration. That
is what lets an operation be printed in a plan, hashed to detect an edit after the fact, and journalled
so a deferred destructive step survives the migration being rewritten or deleted months later.

**Destruction waits for an explicit decision.** Every operation classifies as `expand` (nothing
pre-existing is disturbed) or `contract` (destroys the old shape). Expands apply immediately. A
contract declared at schema version N applies only once the deployment raises
`minSupportedSchemaVersion` to N — and even then only when the caller passes `applyContracts`, so a
bare `migrate()` in a deploy script can never destroy anything a versioned migration declares.
Deferred contracts are always reported, never silently skipped, since a silent skip is the failure this
exists to prevent. Every refusal (drift, a narrowing retype, a bad version, an unpayable debt) is
decided in a pre-flight pass before any operation runs, and `plan()` runs that same pass.

The two version numbers move independently on purpose: a developer bumps `schemaVersion` when adding a
migration; an operator bumps `minSupportedSchemaVersion` once they know no still-running build and no
returning offline client depends on the old shape. `minSupportedSchemaVersion` defaults to
`schemaVersion - 1`, so shipping a migration and destroying what it replaced are never the same deploy.

A rename decomposes across both phases: expand adds the new field and back-fills it *without*
clobbering; contract re-copies *with* clobbering and then drops. The re-copy is the step that is easy
to omit and expensive to omit — old writers keep writing the legacy field for the entire window, so
dropping without it destroys everything they wrote. The `overwrite` polarity flip between the halves is
that argument in one line.

**During the window the legacy field stays authoritative** and the new one is a maintained mirror
(`mirrors` / `deprecatedSince` on a property; `src/repository/mirror.ts`). The direction is forced:
mirroring is one-way because only the newer build knows both names, so if the canonical field were
authoritative an older build's update would leave it present but stale with nothing to say which was
fresher. Queries naming the canonical field are rewritten to name the legacy one — a pure name
substitution, which is exact for every comparator and preserves index push-down, where a coalesce would
downgrade a comparison to an opaque computed expression and lose the index.

**Across a connection, versions replace fingerprint equality.** The handshake (`RemoteBackend.handshake`,
`src/core/schema.ts`) compares a schema fingerprint at connect time to turn silent client/server drift into a clear error. Equality is the wrong test once
windows exist, because a window is *defined by* the two ends differing — it would refuse exactly the
deploys the gate makes safe. So when both ends advertise a version (`src/core/schema.ts`), the server
serves any client from its floor up to its own version and the fingerprint becomes advisory; when
either end declares none, equality still rules and nothing changes for anyone not using versions. The
same check runs on the sync path. A server declaring a version enforces it on every request, not only
at the handshake, so a long-offline client, or one connected across a redeploy that raised the floor,
is told to upgrade rather than silently exchanging records neither side can interpret. A client
advertising no version counts as version 0. The server must lead a rollout: a client ahead of the
server is refused.

See [docs/MIGRATIONS.md](docs/MIGRATIONS.md) for the operator's guide.
