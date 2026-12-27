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

- Storage: in-memory, IndexedDB, SQLite/D1, Postgres and MySQL (columnar, one compiler), Mongo;
  unique, partial and TTL indexes; per-call timeout and retry.
- Queries: push-down with the in-memory reference as fallback, aggregates, windows, keyset paging,
  batched relation loading, soft deletes, `orm.raw()`, a Mongo compatibility facade.
- Writes: dirty tracking, `create` with `onConflict`, conditional and computed `patch`/`patchWhere`/`upsert`, scoped
  transactions.
- Cross-engine consistency: the reference is the spec ([DECISIONS.md](DECISIONS.md) §4), enforced by
  ten application fixtures.
- Migrations: a portable, version-gated runner ([MIGRATIONS.md](MIGRATIONS.md)).
- Sync and transport: HTTP (a Node listener, or a `fetch` handler for Workers, Deno and Bun),
  WebSocket and byte-stream (NDJSON) transports, a Durable Object host, `RemoteBackend`, offline-first
  `SyncBackend` with server-pushed sync (`watch`), row- and field-level policy, `liveQuery`, the
  command plane. `patch`, `patchWhere` and `upsert` are one request each, listed in the handshake and
  run on the server as checked compare-and-sets (windowed queries stay on the client: they return the
  same rows a query does, so pushing them down would move nothing less).
- Moving data: `copyBackend`, `multiWriteBackend`, `defineFactory`.
- API stability: a written policy ([STABILITY.md](STABILITY.md)) and an API report (`api-report.md`)
  a test holds the code to, so a change to the public API is a reviewed one.
- Packaging: ESM subpath exports, JSR, generated API reference, a release workflow that publishes a new
  prerelease version merged to `main`, or a tag on `main`, to npm (trusted publishing, provenance) and JSR.

## Open

### Transport and sync

- [ ] **Change-feed resume across processes (S–M).** A dropped feed resumes from the adapter's
      in-process sessions (`feedResume`); a reconnect that lands on another process starts over. A
      shared session store (or sticky sessions) would close that.
- [ ] **Nested field-level merges (M).** `fieldLevel` merges per top-level field: two devices editing
      different keys of one `embedded()` value concurrently keep one device's value. Per-path versions
      change what a change carries, which the handshake's `features` can now announce.
- [ ] **Send only an edit's changed fields (L).** Every pushed edit carries the whole record, a vector
      included. The server would have to complete the record before it is judged, and announce that as a
      feature. Until then, a large value that rarely changes can live in a model of its own. An edit that then names a field
      hidden from its user is one that changes it, and can be refused as a save online is. Until then it goes through without the field.
      Nor would an edit erase what its device lacks (`shown-again-field-erased`).

### Migrations

- [ ] **Migrating the sync log (M).** A server's migration doesn't reach the records in its sync log, which keeps
      them as they were pushed. A device that starts empty after a rename reads them through the old field, as long
      as the clients declare it with `mirrors` ([OPEN_BUGS.md](OPEN_BUGS.md)).

### Queries and storage

- [ ] **What real applications can't express yet** ([REAL_WORLD_GAPS.md](REAL_WORLD_GAPS.md)): the
      common features are built (case-insensitive keys, sorting by an expression, decimals, 64-bit
      integers, cascades, semi-joins and related aggregates, joins returning both sides, recursive walks,
      a portable search box, full-text search through a `text` index on Postgres, Mongo and SQLite). Left:
      native full-text search on MySQL (see REAL_WORLD_GAPS); vector search is built, its next steps are
      in [VECTOR_SEARCH.md](VECTOR_SEARCH.md).
- [ ] **Deeper push-down on SQL (M, in part).** `exists` (declared columns, embedded paths, the `_extra`
      overflow), `size` and `contains` of a scalar push down on Postgres, MySQL and SQLite. Still
      evaluated in memory over the rows the rest of the filter narrows to: `any` over arrays of objects,
      ordering comparators on nested JSON paths, and `contains` of an object or array element.
- [ ] **Single-query relation filters (M, in part).** An uncorrelated `existsIn` / `notExistsIn` over two
      columns of one type runs as `EXISTS (…)` inside the list's or count's statement on Postgres, MySQL and
      SQLite (`RelatedPushdownBackend`). The stack says when that is safe: the method is one a
      `PolicyBackend` doesn't implement, so behind a read rule the other model is still read through it.
      `join` is one `JOIN` statement and `recurse` one `WITH RECURSIVE` statement on SQL too
      (`JoiningBackend`, `RecursingBackend`, offered the same way). Left: correlated semi-joins (`outer(…)`),
      to-one relation filters and keys in `_extra`, and related aggregates.
- [ ] **Cloud database compatibility (S each)** ([CLOUD_DATABASES.md §4](CLOUD_DATABASES.md#4-works-with-small-changes)): a Mongo
      option to drop the `$type` partial filter on unique indexes (DocumentDB, Firestore), a
      Turso/libSQL preset, a `transactionalDdl` override (CockroachDB), a PlanetScale executor, a
      Mongo retry wrapper for Cosmos DB's throttling, and an error-code suite per service.
- [ ] **DynamoDB backend (L)** ([CLOUD_DATABASES.md §6](CLOUD_DATABASES.md#6-dynamodb)). Deferred until a user
      needs it ([DECISIONS.md](DECISIONS.md) §8).

### Release and packaging

- [ ] **Publish 3.0.0 (S).** `3.0.0-rc.14` is on npm under `next`, published by `release.yml`. Once the
      release candidates have been used in a real application, set the version to `3.0.0` and tag `v3.0.0`.
- [ ] **TypeScript 7 (S–M).** The build stays on TypeScript 5.9: TypeScript 7 ships no compiler API,
      which tsup's declaration build and TypeDoc need. Move once they support it (Dependabot ignores
      TypeScript majors until then).

### CI and testing

- [ ] **Broader CI (M).** A Node version matrix, lint and running the examples,
      IndexedDB in a real browser (not only fake-indexeddb), D1 under workerd, Bun and Deno smoke
      tests, and the Mongo replica-set suite (TTL expiry and multi-document transactions run locally
      only).
- [ ] **Benchmarks (M, in part).** `pnpm bench` times inserts, reads, paging, counts, aggregates,
      patches, joins, nearest-vector and text searches and sync (push, pull, a round trip of edits, with each engine as the server's store)
      on every engine it can reach (run locally, not in CI; [backends.md](backends.md#measuring)). Left:
      tracking the numbers across releases on one machine. Sync push is the slowest step on the server
      engines (2–3k changes/s) and worth a look.

### Docs

- [x] **Guides (M).** [backends.md](backends.md) covers each backend: driver, options, provisioning,
      limits. The API reference is hosted on JSR, which builds it from each release that `release.yml`
      publishes there: <https://jsr.io/@jdachtera/object-repository/doc>. `pnpm docs:api` builds the
      same reference locally as Markdown in `docs/api`.

## Already strong (keep the edge)

- Isomorphic: same model/query code in memory, IndexedDB, server SQL/Mongo, over HTTP/WS, and offline.
- Client/server is a backend swap; the transport *is* the `Backend` contract.
- Offline-first sync built in (HLC, tombstones, durable outbox).
- Row-level security as a query-rewriting decorator, uniform across transports.
- No codegen — pure TS inference.
- Push-down with an in-memory reference fallback ("no silent O(n) cliff"), including across the wire.
- Cross-engine conformance: every engine is held to the reference by fixture, property-based and
  crash-injection tests against real Postgres, MySQL and Mongo.
