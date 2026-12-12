# Production Roadmap

What stands between the current state and a library teams can run in production, grouped by area.
Each open item has a rough size: **S** (days), **M** (one to three weeks), **L** (a month or more).
The release history is in [CHANGELOG.md](../CHANGELOG.md), behaviour changes in
[UPGRADING.md](UPGRADING.md), and the design decisions in [DECISIONS.md](DECISIONS.md).

## Positioning

This is an **isomorphic query + offline-sync layer** (peers: RxDB, Replicache, ElectricSQL), not a
server-side relational mapper like TypeORM/Prisma/Mongoose. The roadmap leans into that lane: make
the SQL backends first-class *and* keep the sync/isomorphic story strong, rather than becoming a
second Prisma.

It is the **data plane** of a full-stack app — typed queries, entity writes, realtime, offline, and
row-level auth over one transport, replacing most of what teams reach for tRPC/GraphQL to do for data
access. The **command plane** (task-based RPC for non-CRUD verbs) rides the same transport, so it can
be a one-stop client↔server surface rather than needing a parallel RPC stack.

## Built

The details are in the README, [ARCHITECTURE.md](../ARCHITECTURE.md) and the guides under `docs/`.

- **Storage.** In-memory reference, IndexedDB, SQLite/D1 (JSON blob), Postgres and MySQL (columnar:
  one typed column per scalar field plus a `_extra` JSON overflow), Mongo. Declared and partial
  unique indexes, TTL indexes, additive column provisioning, multi-row batched writes, per-call
  timeout and retry (`resilientExecutor`).
- **Queries.** Typed `where`, push-down with the in-memory reference as the fallback (text search,
  `isNull`, nested paths, `embedded()` paths, IN lists of any length), aggregates and `groupBy`,
  `countDistinct`, zoned date parts, ranking windows (`windowed()`), keyset paging (`page()`),
  batched relation loading (no N+1), to-one relation filters, array membership, computed fields,
  soft deletes, `orm.raw()`, and a Mongo query and write facade (`object-repository/compat/mongo`).
- **Writes.** Dirty tracking scoped to changed columns, `create` with `onConflict`, conditional and
  computed `patch`/`patchWhere`/`upsert`, field defaults and `required`, unique checks before the
  write (`uniquePreCheck`), interactive transactions on Postgres/MySQL and a per-transaction unit of
  work elsewhere, scoped by `AsyncLocalStorage` (writes from outside the callback are never pulled
  in).
- **Consistency across engines.** The reference is the spec ([DECISIONS.md](DECISIONS.md) §4): the
  ten application fixtures under `src/fixtures/` and the review that followed them found about a
  hundred cross-engine bugs, all fixed with regression tests. Caches read through to the store on
  Postgres, MySQL and Mongo, so a second process's writes are seen (§3).
- **Migrations.** A portable, version-gated runner ([MIGRATIONS.md](MIGRATIONS.md)): an operation IR
  with one reference executor, expand/contract phases behind `minSupportedSchemaVersion`, rename
  windows, `orm.plan()`, a compare-and-set lease, resumable phases, client/server schema-version
  negotiation. Covered by conformance, property-based and crash-injection tests on every engine.
- **Sync and transport.** HTTP and WebSocket transports, `BackendAdapter`, `RemoteBackend` with a
  change feed, offline-first `SyncBackend` (HLC, tombstones, durable outbox, optional field-level
  merge), a durable `BackendSyncTarget`, `DurableObjectSocketHost`, row-level `PolicyBackend`,
  `HooksBackend`, `observe()`, the command plane with middleware, `liveQuery` with predicate-scoped
  invalidation.
- **Moving data.** `copyBackend` (paged bulk copy between any two stores), `multiWriteBackend`
  (dual writes for a cutover), `defineFactory` for seed data.
- **Packaging.** ESM subpath exports, `sideEffects: false`, injected drivers (none bundled), JSR
  config, generated API reference (`pnpm docs:api`).

## Open

### Security of the server surface

The server side of the transport assumes a trusted client more than it should. These come first.

- [ ] **Validate writes that arrive over the wire (M).** `BackendAdapter` hands a client's `save` /
      `patch` / `upsert` records to the backend as sent. A server should decode and validate them
      against the model (types, `required`, `text()` NUL refusal, unknown fields) exactly as a local
      `Repository` write does, and refuse the rest with a typed error.
- [ ] **Field-level read authorization (M).** `PolicyBackend` scopes rows; there is no way to hide a
      field (a password hash, an email) from some callers, on reads, the change feed and sync pulls.
- [ ] **Sync authorization and limits (L).** `SyncTargetAdapter` serves every model's changelog to any
      caller: pulls are not scoped by the caller's policy, are not paginated or chunked, and a
      `SyncTarget` has no hook to accept or refuse a pushed change. Errors can carry server detail to
      the client.
- [ ] **Safer transport defaults (S).** `BackendAdapter` exposes every non-reserved model and returns
      unbounded pages unless `allowedModels` and `maxPageSize` are passed, and it takes them as
      positional arguments that are easy to misorder. Move them to an options object, make the
      defaults restrictive, and document them in a deployment/security guide.

### Errors and diagnostics

- [ ] **Typed errors across the wire (S–M).** `UniqueConstraintError`, `ValidationError` and the
      migration errors arrive on the client as plain errors with a code; give the library a common
      base error class and rebuild the typed error on the client. No `onError` hook on the server.
- [ ] **Say when a query falls back to a scan (S).** A query whose condition can't be compiled reads
      the whole table without a sign. Add a logger hook (or an `OperationEvent.plan` on `observe()`)
      that reports a scan fallback and what caused it.
- [ ] **`observe()` coverage (S).** It mirrors the inner backend's capabilities except windowing, so
      wrapping a backend in it turns `windowed()` push-down into the in-memory fallback.

### Transport and sync

- [ ] **Change-feed reconnect and resume (M).** A dropped WebSocket reconnects only when the next
      request opens a new socket, and the changes made in between are never delivered: there is no
      heartbeat, no reconnect with backoff and no resume from the last seen change. `HttpTransport`
      has no timeout, custom headers (auth) or retry options.
- [ ] **Wire protocol completeness (M).** `patch`, `upsert`, `count` and windowed queries are not
      wire operations (the protocol has `query`, `queryUuids`, `aggregate`, `persist`, `command`), so
      over a transport they fall back to read-then-write or to the reference on the client. Add them, with capability negotiation in the handshake.
- [ ] **A WHATWG `fetch` handler (S).** Today the HTTP server is a Node request listener; Workers,
      Deno, Bun and edge runtimes need `(Request) => Promise<Response>`.
- [ ] **Sync server scale-out (M).** `BackendSyncTarget`'s append `seq` is assigned in one process
      (several processes need a shared sequence), and the changelog is never compacted.
- [ ] **Field-level sync limits (S–M).** The version cache that tells an insert from a no-op lives for
      one session, and merges are per top-level field only.
- [ ] **Multi-hop `liveQuery` (S).** Relation-filtered live queries follow one hop, and wake on any
      change to either model.

### Migrations

- [ ] **Unique indexes created at `define()` (S).** Provisioning builds them outside the migration
      gate, so a unique index added in a release is built before the contract phase allows it.
- [ ] **Lease vs. a long statement (S).** A single statement that outlives the migration lease can
      overlap with a successor runner.
- [ ] **Client-side lazy migration (M).** A client cannot migrate its own local store on open, or
      rewrite outbox entries queued in an older shape (the capability reserves `applySchemaOps` as a
      batch so this stays additive).
- [ ] **Retire the legacy SQL migrations (S).** `orm.migrate(migrations)` with a `SchemaBuilder`
      (`object-repository/sql`) predates the portable runner; two exported `Migration` types now
      exist. Deprecate the SQL-only one with a migration guide, then remove it in a major.

### Queries and storage

- [ ] **What real applications can't express yet** ([REAL_WORLD_GAPS.md](REAL_WORLD_GAPS.md)): 23
      gaps from the ten fixtures. In order ([DECISIONS.md](DECISIONS.md) §7): atomic `inc` and
      guarded patches on Postgres/MySQL (concurrent writers lose increments today), compiling the
      compilable part of a partly uncompilable condition, nullable scalars, `removeWhere`. Joins and
      recursive queries come later.
- [ ] **Deeper push-down on Postgres/MySQL (M).** `exists`, array-of-object filters (`any`, `size`),
      comparators on nested JSON paths, and JSON paths into declared `json()` columns still scan on
      the columnar backends (they push down on SQLite and Mongo).
- [ ] **Single-query relation filters (M).** A to-one relation filter resolves the target predicate
      with a second query; a correlated `EXISTS` (or a `JOIN`) needs cross-model resolution in the
      SQL compiler.
- [ ] **Incremental `QueryCache` invalidation (S–M).** The result cache behind repeated `list()`s on
      the caching engines clears every result for a model on any write.
- [ ] **SQLite onto the columnar layout (M).** SQLite/D1 still store one JSON blob per record, so
      dirty tracking can't scope writes and indexes are expression indexes.
- [ ] **Cloud database compatibility (S each)** ([CLOUD_DATABASES.md](CLOUD_DATABASES.md) §4): a Mongo
      option to drop the `$type` partial filter on unique indexes (DocumentDB, Firestore), a
      Turso/libSQL preset, a `transactionalDdl` override (CockroachDB), a PlanetScale executor, a
      Mongo retry wrapper for Cosmos DB's rate limiting (error 16500), and a suite that checks each
      engine's error codes map to the library's errors.
- [ ] **DynamoDB backend (L)** ([CLOUD_DATABASES.md](CLOUD_DATABASES.md) §6). Deferred until a user
      needs it ([DECISIONS.md](DECISIONS.md) §8).

### Release and packaging

- [ ] **Release process (M).** No git tags, no publish workflow, and the CHANGELOG has only an
      Unreleased section. Add a tagged release workflow (npm with provenance, JSR), a versioning
      policy and Dependabot or Renovate.
- [ ] **Package checks in CI (S).** Run publint, attw (are the types right) and a JSR dry run on
      every push, so a broken `exports` map or type entry fails before a release.
- [ ] **API stability (S–M).** A written stability and deprecation policy, and an API report
      (api-extractor or similar) checked in CI so an accidental public change fails the build.

### CI and testing

- [ ] **Broader CI (M).** A Node version matrix, lint, the API reference build, type-checking and
      running the examples, IndexedDB in a real browser (not only fake-indexeddb), D1 under workerd,
      Bun and Deno smoke tests, and the Mongo replica-set suite (TTL expiry and multi-document
      transactions run locally only). Pin actions by SHA, set a minimal `permissions` block, and add
      `SECURITY.md`.
- [ ] **Benchmarks (M).** No performance baseline exists: per-engine read/write/persist throughput,
      relation loading, sync pull/push, tracked across releases.

### Docs

- [ ] **Guides (M).** The README is the only user guide. Missing: an install section, a guide per
      backend (driver setup, provisioning, limits), a deployment and security guide (transport
      hardening, policies, migrations in CI/CD), and publishing the API reference.

## Already strong (keep the edge)

- Isomorphic: same model/query code in memory, IndexedDB, server SQL/Mongo, over HTTP/WS, and offline.
- Client/server is a backend swap; the transport *is* the `Backend` contract.
- Offline-first sync built in (HLC, tombstones, durable outbox).
- Row-level security as a query-rewriting decorator, uniform across transports.
- No codegen — pure TS inference.
- Push-down with an in-memory reference fallback ("no silent O(n) cliff"), including across the wire.
- Cross-engine conformance: every engine is held to the reference by fixture, property-based and
  crash-injection tests against real Postgres, MySQL and Mongo.
