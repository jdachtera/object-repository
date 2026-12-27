# Architecture

`object-repository` is a composable, isomorphic persistence and sync library. This document is the
design reference for contributors: how the pieces fit, the invariants they keep, and where the code
lives. Open work is tracked in [docs/PRODUCTION_ROADMAP.md](docs/PRODUCTION_ROADMAP.md); the reasoning
behind larger choices is in [docs/DECISIONS.md](docs/DECISIONS.md).

## 1. Vision

One query API over browser stores (IndexedDB, in-memory) and server stores (SQLite/D1, Postgres,
MySQL, Mongo). Caching, access control, transport and offline sync (§9) are backends that wrap other
backends, so the same code runs embedded or split across a client/server boundary by swapping a
transport. A model definition infers the instance type, which flows into query predicates and results.

## 2. Core principle: the `Backend` interface is the spine (and the protocol)

Every layer implements the same `Backend` contract. The Repository talks to "a backend" and never
knows how deep the stack goes. Because the contract is serializable, it doubles as the network
protocol: HTTP and WebSocket are transports that carry backend operations across a process boundary.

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

`RemoteBackend.query(plan)` serializes the plan and ships it over its transport; the server's
`BackendAdapter` deserializes it and runs it against whatever it wraps. Neither end cares how the
other is composed.

### Core contract

`query` / `save` / `remove` / `persist` / `pull` / `push` / `changes`, every method taking a
`Context`, plus a `capabilities` descriptor. See `src/core/Backend.ts`.

## 3. Query planning: compile the AST, don't scan

- The Expression AST stays backend-agnostic. Each backend compiles it to its native query language.
- `match()` is the reference evaluator: the fallback for backends that cannot push a predicate down
  (in-memory, and IndexedDB beyond what its indexes narrow), and the ground truth every backend's
  compiled behavior is checked against.

```
Compare("age",">",30)
  SQL       → "age > $1", [30]
  Mongo     → { age: { $gt: 30 } }
  IndexedDB → IDBKeyRange.lowerBound(30, true) on an "age" index
  in-memory → expression.match(json)            ← the fallback
```

### Capability-based planning

The public API targets the intersection of what all stores can do. Each backend declares a
`capabilities` descriptor used to optimize:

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

Each backend pushes down what it supports and falls back to fetch-then-`match()` (the shared `scan()`
engine) for the rest. Sorting and paging are part of the `QueryPlan` and are always applied, natively
or in memory after fetching.

## 4. Expression AST + serialization = the RPC payload

Every expression node implements `serialize()` (to a JSON `ExpressionNode`) and `hash()` (for cache
keys) in `src/expressions/nodes.ts`. `parse(node)` (`src/expressions/parse.ts`) rehydrates it on the
server. Together they are the query half of the wire protocol.

## 5. Properties, validation, and types (Standard Schema)

Standard Schema validators check shapes but offer no introspection, which an ORM needs for storage
layout and migrations. So:

- **The property map is the introspectable source of truth.** It drives SQL DDL, IndexedDB object
  stores and indexes, and Mongo collection shape from one definition.
- **Each scalar property delegates validation to a Standard Schema validator**: Zod, ArkType, Valibot
  or the built-in default. No required dependency.
- **Codecs handle serialization** (Date ↔ epoch int, JSON parse/stringify) as one uniform mechanism.
- **The static model type is inferred from the property map**, relations included, so `where({ … })`
  checks field names and value types and results are typed. The `eq`/`gt`/… builders take any JSON
  value or a `Date` (`Comparand`). A comparand of the wrong JSON type for a built-in scalar or the uuid
  is folded to the reference's answer in `preprocessWhere` (`=`/ordering/`between` match nothing, `!=`
  matches all, mistyped list members are dropped) before the query reaches a store.

Relations (`relationToOne` / `relationToMany`) are pure ORM metadata; no validator is involved.

```ts
// Simplified from InferModel in src/properties/infer.ts. A scalar contributes its Runtime type
// (the first type arg, not the stored type), so an enum schema yields a literal union.
type Infer<P> = {
  [K in keyof P]:
      P[K] extends ComputedProperty<infer R>        ? R
    : P[K] extends ScalarProperty<infer R, any>     ? R
    : P[K] extends RelationToOneProperty<infer M>   ? M | null
    : P[K] extends RelationToManyProperty<infer M>  ? M[]
    : never
} & { uuid: string };
```

`computed()` is a virtual field derived from an instance's other fields on every read. It is never
stored, validated or sent to a backend, so it lives entirely in the Repository layer and cannot
diverge across backends. `softDelete: true` and `timestamps: true` are model-level opt-ins that inject
properties (a nullable `deletedAt`, `createdAt`/`updatedAt`) and widen the inferred type the same way.

## 6. Relations across backends

You cannot `JOIN` across Mongo and IndexedDB. The portable mechanism is decompose-and-stitch: a
relational filter is split into per-repository sub-queries keyed by uuid, and results are stitched
(`Repository.preprocessWhere`). A native `JOIN` when both sides share a SQL backend would be an
optimization on top; it is not built.

Relation rewriting and access-policy rewriting (§8) are the same mechanism: an AST → AST transform
before execution.

## 7. Reactivity and the change feed

The `Backend` interface includes a `changes()` subscription. When remote data arrives, `reconcile()`
feeds the changed uuids into the `QueryCache`, which drops the cached results each change can affect
(the record matches a result's filter before or after the write, or is in it; the same test a live
query wakes on) and keeps the rest. Reactive UIs use the same channel without sync.

The feed reports one process's writes. On a store other processes also write to
(`capabilities.sharedStore`, set by the SQL and Mongo backends), `get()` and `list()` read through to
the store by default (`RepositoryManagerOptions.readThrough`). The rows that come back update the
identity-mapped instances in place, keeping fields edited and not yet saved.

## 8. Access control as a composable layer

Authorization is not part of the transport. It is a `PolicyBackend` decorator that wraps the store
and rewrites the query AST before execution (e.g. inject `AND owner == currentUser`) or rejects
disallowed operations, so the same rules apply over HTTP, WS and in-process.

- The **adapter** does authentication (who you are, from the token).
- The **`PolicyBackend`** does authorization (what you may see or do) by AST rewriting.

A plan from outside is rebuilt from the keys its types have before either looks at it
(`src/expressions/canonical.ts`), and the rebuilt plan is what the store runs. So a check and a store can't
read one node in two ways, and whatever a node type adds has to be named there first.

### Context threading

Every backend op takes a `Context` (identity, permissions, request id). The adapter establishes it
from the token and threads it down; the `PolicyBackend` consumes it. Every layer must pass it through.

## 9. Sync as a composite backend

Sync is a stateful decorator implementing `Backend` (`SyncBackend`, `src/sync`). A sketch:

```ts
class SyncBackend implements Backend {
  constructor(options: SyncBackendOptions) {}   // { local, remote, conflict?, nodeId?, fieldLevel?, onRejected?, onIgnored?, onUniqueConflict?, … }
  get capabilities() { return this.local.capabilities; }   // reads come from local

  query(plan, ctx) { return this.local.query(live(plan), ctx); }      // offline-first: read local, but no tombstones
  save(x, ctx)     { this.waiting.push(x); }                          // held until persist
  remove(x, ctx)   { this.waiting.push(tombstone(x)); }
  persist(ctx)     { return this.storeStamped(this.waiting, ctx); }   // each record and its outbox entry, in one flush

  async reconcile(ctx) {                                              // background, not req/resp
    const incoming = await this.remote.pull(this.cursor, ctx);
    for (const c of incoming) await this.conflict(this.local, c);      // composite owns conflicts
    await this.remote.push(this.outbox.drain(), ctx);
  }
}
```

- Reads delegate to local; writes are optimistic-local and queued.
- The composite resolves conflicts because it holds both handles.
- The remote is usually a `SyncTarget` (`pull(since)` / `push(changes)` / `checkpoint`), not a full
  `Backend`.
- Writes wait in the `SyncBackend` until `persist`, which stamps each past what is stored and stores it
  with its outbox entry. The outbox is kept in the local backend under the reserved `_outbox` model, the
  versions based edits are made from under `_sync_base`, and how far the replica last pulled, with the
  changes that wait because a unique index of the replica refuses them, under `_sync_state`. The pull cursor and the HLC are held in memory.

### Storage primitives sync needs

1. **Changelog**: a hook in `persist()` that appends per-record changes.
2. **Tombstones**: soft-delete markers so deletes propagate.
3. **Versioning**: a hybrid logical clock (`src/sync/hlc.ts`) so replicas can order edits.

Conflict policy is a per-deployment decision. The default is whole-record last-write-wins by HLC
version. `new SyncBackend({ …, fieldLevel: true })` opts into per-field LWW: each record also carries
a `_fieldVersions` map, so concurrent edits to different fields merge.

### Identity & idempotency

The client mints stable 32-char uuids offline, so push is an idempotent upsert by uuid and replaying a
queued write after a network failure is safe.

### Prior art (for extending sync further)

RxDB, PouchDB/CouchDB, Replicache, ElectricSQL, PowerSync, WatermelonDB, TinyBase.

## 10. Transport as a backend boundary

The wire contract is the serialized backend ops; transports implement it:

- **`http`**: request/response ops (query, save, pull, push).
- **`ws` / SSE**: the server→client `changes()` feed. The WS server runs on a `ws` server
  (`attachWebSocketServer`) or inside a Cloudflare Durable Object with hibernation
  (`DurableObjectSocketHost`, [docs/durable-object-host.md](docs/durable-object-host.md)); both speak
  the same frames.
- **`in-process`**: a direct call with no serialization. The app runs embedded with no server, and the
  server + policy + adapter stack is unit-testable with no network.

Server pieces are exported from `object-repository/transport/server` (`src/transport/server.ts`) so a
browser client importing `object-repository/transport` never sees `node:http`. See
`src/core/Transport.ts` for the contract.

## 11. Advanced queries and leveraging each backend

> **Query semantics are defined by the in-memory reference implementation. Backends are
> accelerators, never the source of truth.** A backend can change a query's performance, never its
> result.

This holds for filtering (`Expression.compile` push-down plus `match()` fallback, §3) and for every
stage of the `QueryPlan` pipeline: filter, sort, limit/offset, project, aggregate, groupBy, window.
Each stage has a reference face (in memory) and a compile face (push down, or decline). The planner
pushes down the longest contiguous compilable prefix the backend's capabilities allow and runs the
remaining stages in the in-memory engine (`src/backends/util/scan.ts`).

Ways to use native power without breaking portability:

1. **Declarative indexes** (unique, compound, partial, TTL, text) live in the schema; the planner uses
   them when a query's shape matches. The query never changes.
2. **Backend-scoped raw queries** (`SqlBackend.raw`) for what the portable AST cannot express. They are
   explicitly outside the portability guarantee and kept out of the AST.

Geo indexes and advisory planner hints are not built.

Invariants and limits:

- A fallback aggregation or sort over an unbounded set fetches everything. In-memory aggregation warns
  above 50,000 rows, and `BackendAdapter` refuses a result over `maxRows` (default 10,000) or `maxResultBytes`
  (64 MiB) with `TOO_MANY_ROWS`. Stages don't stream: an in-memory fallback materializes the whole set.
- The reference pins down ordering, null-ordering and collation, and every backend matches it
  exactly. Strings order by code point (`compareText`, the UTF-8 byte order): SQLite's BINARY, MySQL's
  `utf8mb4_0900_bin`, Mongo, and Postgres through column-level `COLLATE "C"`. IndexedDB orders keys by
  UTF-16 code unit, so it takes no index range for a bound at or above U+D800. Equality of arrays and
  subdocuments is exact, ordered and type-exact (`jsonEqual`). `sum`/`avg` are compensated
  (`compensatedSum`, SQLite's algorithm); Postgres/MySQL return a group's float values for the backend
  to sum the same way. `src/repository/aggregateParity.test.ts` and
  `src/repository/floatAggregates.test.ts` enforce this across engines.
- An aggregate that doesn't push down reduces the stored rows with `reduceAggregatePlan`, the same
  reducer `BackendAdapter` uses (dates as epoch ms, codec'd fields in stored form). The Repository
  decodes every group key to the field's runtime type (a relation key to its uuid).
- The pipeline is typed: `project` narrows fields, `aggregate` reshapes, `include` adds relations.

## 12. Current limitations

Implemented and tested: indexes (unique, compound, partial, TTL, text), Standard Schema validation and
typed codecs, version-gated migrations (§13), transactions (atomic `transaction(fn)` and interactive
`tx.repository(...)`), soft deletes, computed fields, seeding factories, an opt-in pre-write unique
check, and opt-in field-level sync (§9). A partial unique index holds its key only on the rows its
`where` matches, on every engine. `save()` diffs an instance against a per-uuid write baseline and
passes the changed field names through `Backend.save()`, so the SQL and Mongo backends write only those
columns. An instance in which nothing changed isn't written at all (`Backend.resave` tells the backends
that want to know). A repository keeps the baseline of every record it has read. Of those it only hears of on the change
feed (on a server, every record that anybody writes) it keeps the last two million characters, so that a server's memory
doesn't grow with what its clients store.

Open, tracked in [docs/PRODUCTION_ROADMAP.md](docs/PRODUCTION_ROADMAP.md):

- `any` over arrays of objects, ordering comparisons on a path into a JSON value and `contains` of an object
  evaluate in memory on the SQL engines. The compilable part of the filter still narrows the rows read
  (`supersetOf` in `src/backends/sql/compile.ts`).
- A to-one relation filter's stitch sub-query is not collapsed into one correlated `EXISTS`/`JOIN`.

## 13. Schema migrations: portable operations, gated destruction

**A migration is a list of classified, serializable operations, not DDL.** As in §11, one reference
executor written against `query`/`save`/`persist` defines what each operation means on every store
(`src/migrations/execute.ts`). Where the backend has `queueRewrite`, as every built-in one does, a record is
written from what the store holds at that moment, so the application can go on writing meanwhile. A backend implementing `MigrationLoweringBackend` may realize an
operation natively: SQL turns a rename into `ALTER TABLE … RENAME COLUMN` instead of rewriting every
row. A backend changes a migration's cost, never its effect on the record set;
`src/migrations/conformance.test.ts` holds every backend to the in-memory reference's records.

Operations carry no closures (a transform is named by id), so an operation can be printed in a plan,
hashed to detect a later edit, and journalled so a deferred contract survives the migration's deletion.

**Destruction waits for an explicit decision.** Every operation classifies as `expand` (nothing
existing is disturbed) or `contract` (destroys the old shape). Expands apply immediately. A contract
declared at schema version N applies only once `minSupportedSchemaVersion` reaches N and the caller
passes `applyContracts`, so a bare `migrate()` never destroys what a versioned migration declares (on a
new store that holds nothing yet, a history that would otherwise be refused runs whole).
Deferred contracts are always reported. Every refusal (drift, a narrowing retype, a bad version, an
unpayable debt, a step that would pass a contract an earlier migration still owes) is decided in a
pre-flight pass before any operation runs, and `plan()` runs the same pass
(`src/migrations/evaluate.ts`, `src/migrations/gate.test.ts`).

The two version numbers move independently: a developer bumps `schemaVersion` with a migration; an
operator bumps `minSupportedSchemaVersion` once no running build or returning offline client depends on
the old shape. It defaults to `schemaVersion - 1`, so shipping a migration and destroying what it
replaced are never the same deploy.

A rename decomposes across both phases (`src/migrations/ops.ts`): expand adds the new field and
back-fills it without clobbering; contract re-copies with clobbering and then drops. The re-copy keeps
everything old writers wrote to the legacy field during the window.

**During the window the legacy field stays authoritative** and the new one is a maintained mirror
(`mirrors` / `deprecatedSince` on a property; `src/repository/mirror.ts`). Mirroring is one-way because
only the newer build knows both names. Queries naming the canonical field are rewritten to name the
legacy one: a pure name substitution, exact for every comparator, which keeps index push-down.

**Across a connection, versions replace fingerprint equality.** The handshake
(`RemoteBackend.handshake`, `src/core/schema.ts`) compares schema fingerprints to turn client/server
drift into a clear error. When both ends advertise a version, the server serves any client from its
floor up to its own version and the fingerprint is advisory; when either end declares none, equality
rules. The same check runs on the sync path. A server declaring a version enforces it on every
request, not only at the handshake, so a long-offline client or one connected across a redeploy that
raised the floor is told to upgrade. A client advertising no version counts as version 0. The server
must lead a rollout: a client ahead of the server is refused.

See [docs/MIGRATIONS.md](docs/MIGRATIONS.md) for the operator's guide.
