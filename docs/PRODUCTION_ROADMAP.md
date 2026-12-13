# Production Roadmap

What stands between the current state and a library teams can run in production, grouped by area.
Each open item has a rough size: **S** (days), **M** (one to three weeks), **L** (a month or more).
The release history is in [CHANGELOG.md](../CHANGELOG.md), behaviour changes in
[UPGRADING.md](UPGRADING.md), and the design decisions in [DECISIONS.md](DECISIONS.md).

## Positioning

An isomorphic query and offline-sync layer (peers: RxDB, Replicache, ElectricSQL), not a server-side
relational mapper like TypeORM or Prisma. It is the data plane of a full-stack app (typed queries,
writes, realtime, offline and row-level auth over one transport), with a command plane for non-CRUD
calls on the same transport.

## Built

Details are in the README, [ARCHITECTURE.md](../ARCHITECTURE.md) and the guides under `docs/`.

- Storage: in-memory, IndexedDB, SQLite/D1, Postgres and MySQL (columnar), Mongo; unique, partial and
  TTL indexes; per-call timeout and retry.
- Queries: push-down with the in-memory reference as fallback, aggregates, windows, keyset paging,
  batched relation loading, soft deletes, `orm.raw()`, a Mongo compatibility facade.
- Writes: dirty tracking, `create` with `onConflict`, conditional and computed `patch`/`patchWhere`/`upsert`, scoped
  transactions.
- Cross-engine consistency: the reference is the spec ([DECISIONS.md](DECISIONS.md) §4), enforced by
  ten application fixtures.
- Migrations: a portable, version-gated runner ([MIGRATIONS.md](MIGRATIONS.md)).
- Sync and transport: HTTP, WebSocket and byte-stream (NDJSON) transports, `RemoteBackend`,
  offline-first `SyncBackend`, row- and field-level policy, `liveQuery`, the command plane.
- Moving data: `copyBackend`, `multiWriteBackend`, `defineFactory`.
- Packaging: ESM subpath exports, JSR, generated API reference, a release workflow that publishes a
  tag on `main` to npm (trusted publishing, provenance) and JSR ([deployment.md](deployment.md)).

## Open

### Transport and sync

- [ ] **Change-feed resume (M).** Both transports reconnect a dropped feed (with backoff and, on
      WebSocket, a heartbeat) and call `onReconnect`, but the changes made while it was down are not
      replayed: that needs a server-side change log a client can resume from by cursor.
- [ ] **Wire protocol completeness (M).** `patch`, `upsert` and windowed queries are not wire
      operations (the protocol has `query`, `queryUuids`, `count`, `aggregate`, `persist`, `command`), so
      over a transport they fall back to read-then-write or to the reference on the client. Add them,
      with capability negotiation in the handshake.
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
- [ ] **Remove the legacy SQL migrations (S).** `SqlBackend.migrate()` / `rollback()` and the
      SQL-only `Migration` exports of `object-repository/sql` are deprecated (they warn once, and
      [UPGRADING.md](UPGRADING.md) has the move to `orm.migrate()`). Remove them in 4.0.

### Queries and storage

- [ ] **What real applications can't express yet** ([REAL_WORLD_GAPS.md](REAL_WORLD_GAPS.md)): 20
      gaps from the ten fixtures. Next: the common features (case-insensitive keys, sorting by an
      expression, decimals, 64-bit integers, cascades on relations). Joins and recursive queries come later.
- [ ] **Deeper push-down on Postgres/MySQL (M).** The compilable parts of a filter already narrow the
      rows read; `exists`, array-of-object filters (`any`, `size`), comparators on nested JSON paths
      and JSON paths into `json()` columns are still evaluated in memory over those rows (they push
      down on SQLite and Mongo).
- [ ] **Single-query relation filters (M).** A to-one relation filter resolves the target predicate
      with a second query; a correlated `EXISTS` (or a `JOIN`) needs cross-model resolution in the
      SQL compiler.
- [ ] **Incremental `QueryCache` invalidation (S–M).** The result cache behind repeated `list()`s on
      the caching engines clears every result for a model on any write.
- [ ] **SQLite onto the columnar layout (M).** SQLite/D1 still store one JSON blob per record, so
      dirty tracking can't scope writes and indexes are expression indexes.
- [ ] **Cloud database compatibility (S each)** ([CLOUD_DATABASES.md §4](CLOUD_DATABASES.md#4-works-with-small-changes)): a Mongo
      option to drop the `$type` partial filter on unique indexes (DocumentDB, Firestore), a
      Turso/libSQL preset, a `transactionalDdl` override (CockroachDB), a PlanetScale executor, a
      Mongo retry wrapper for Cosmos DB's throttling, and an error-code suite per service.
- [ ] **DynamoDB backend (L)** ([CLOUD_DATABASES.md §6](CLOUD_DATABASES.md#6-dynamodb)). Deferred until a user
      needs it ([DECISIONS.md](DECISIONS.md) §8).

### Release and packaging

- [ ] **Publish 3.0.0 (S).** The CHANGELOG is cut, npm trusts `release.yml` and the JSR package is
      linked. Publish the release candidate first: tag `v3.0.0-rc.1` on `main` (a prerelease goes to
      npm under `next`). Then set the version to `3.0.0` and tag `v3.0.0`.
- [ ] **TypeScript 7 (S–M).** The build stays on TypeScript 5.9: TypeScript 7 ships no compiler API,
      which tsup's declaration build and TypeDoc need. Move once they support it (Dependabot ignores
      TypeScript majors until then).
- [ ] **API stability (S–M).** A written stability and deprecation policy, and an API report
      (api-extractor or similar) checked in CI so an accidental public change fails the build.

### CI and testing

- [ ] **Broader CI (M).** A Node version matrix, lint and running the examples,
      IndexedDB in a real browser (not only fake-indexeddb), D1 under workerd, Bun and Deno smoke
      tests, and the Mongo replica-set suite (TTL expiry and multi-document transactions run locally
      only). Pin actions by SHA.
- [ ] **Benchmarks (M).** No performance baseline exists: per-engine read/write/persist throughput,
      relation loading, sync pull/push, tracked across releases.

### Docs

- [ ] **Guides (M).** The README, [deployment.md](deployment.md), [MIGRATIONS.md](MIGRATIONS.md) and
      [sync.md](sync.md) are the guides. Missing: a guide per backend (driver setup, provisioning,
      limits) and publishing the API reference (it builds in CI but isn't hosted).

## Already strong (keep the edge)

- Isomorphic: same model/query code in memory, IndexedDB, server SQL/Mongo, over HTTP/WS, and offline.
- Client/server is a backend swap; the transport *is* the `Backend` contract.
- Offline-first sync built in (HLC, tombstones, durable outbox).
- Row-level security as a query-rewriting decorator, uniform across transports.
- No codegen — pure TS inference.
- Push-down with an in-memory reference fallback ("no silent O(n) cliff"), including across the wire.
- Cross-engine conformance: every engine is held to the reference by fixture, property-based and
  crash-injection tests against real Postgres, MySQL and Mongo.
