# Examples

Runnable demos. They import the compiled package (`../dist/`), so they use the same public surface a
consumer sees: build first. Node 22.18+ runs the `.ts` files directly.

```bash
pnpm demo                 # build + run multi-backend.ts
node examples/multi-backend.ts   # after a build
```

## `multi-backend.ts`  (`pnpm demo`)

One model and one block of query and write code, run against several stores, with the outputs
compared as JSON:

| Backend | Store |
|---|---|
| `InMemoryBackend` | in-process map |
| `SQLiteBackend` | SQLite via `node:sqlite` |
| `IndexedDBBackend` | IndexedDB, via `fake-indexeddb` in Node |
| `MongoBackend` (optional) | a real `mongod`, if `MONGO_URL` is set |

The scenario covers filters (`gt`, `startsWith`, `size`), sort and paging, `aggregate`/`groupBy`/
`groupByExpr`, a computed patch, an array `push`, `upsert` and `timestamps`. If any backend's output
differs from the first, it prints the diff and exits non-zero.

```bash
MONGO_URL=mongodb://localhost:27017 node examples/multi-backend.ts   # include Mongo
```

## `realtime-chat.ts`  (`pnpm demo:chat`)

One server store behind a WebSocket `BackendAdapter`, and three clients using the same model through
a `RemoteBackend` over a `WebSocketTransport`. A message saved by one client reaches the others
through the server's change feed, without polling; a late joiner reads the history through the same
API.

## `stats-aggregation.ts`  (`pnpm demo:stats`)

A server holds a 50,000-row event table in SQLite. A client computes revenue by country twice over
HTTP, with a transport that counts the bytes:

- `groupBy(…)` is sent as one `aggregate` request; the server runs `GROUP BY` and returns a few rows.
- The naive path fetches every row and reduces on the client.

The results match; the push-down moves about 14,000 times less data. The server's adapter sets
`maxRows: Infinity` because the naive path deliberately pulls the whole table (the default limit is
10,000 rows).

```bash
N=200000 node examples/stats-aggregation.ts   # larger table
```

## `web/`  (`pnpm demo:web`)

Three browser demos served by `web/server.mjs` on http://localhost:8080, with no bundler. The pages
import the compiled ORM as native ES modules from `/dist/` (core, transport, sync, indexeddb). The
server validates client writes against its own models through `BackendAdapter`.

```bash
pnpm demo:web                                                    # SQLite (default)
pnpm demo:web --db=memory                                        # in-process store
pnpm demo:web --db=postgres                                      # pg-mem emulator, no setup
POSTGRES_URL=postgres://localhost/app pnpm demo:web --db=postgres  # a real Postgres
MYSQL_URL=mysql://root@localhost/app  pnpm demo:web --db=mysql     # needs MYSQL_URL
MONGO_URL=mongodb://localhost:27017   pnpm demo:web --db=mongo     # needs MONGO_URL
pnpm demo:web --db=mongo-memory                                  # throwaway mongod (downloads a binary once)
```

`--db` (or the `DB` env var) picks the store behind the stats and chat demos; the model, query and
transport code don't change. The active store is shown on the stats page and at `/api/orm/info`. The
sync demo's server side is a `SyncTarget`, a different interface, so it stays in memory.

- **Offline sync** (`/sync.html`): each tab is a device with its own IndexedDB store wrapped in a
  `SyncBackend`, reconciling through the server's JSON pull/push API. Go offline and keep editing
  (changes queue in the outbox), open a second device and watch both converge, or edit the same task
  on both while offline: the later hybrid-logical-clock stamp wins everywhere.
- **Live stats** (`/stats.html`): `RemoteBackend` over `HttpTransport` against 50,000 seeded events.
  `groupBy` runs on the server; *Compare vs fetch-all* shows the data the naive path moves instead.
- **Realtime chat** (`/chat.html`): browser clients on a `WebSocketTransport`, updated through the
  change feed. Open two tabs to see it.

### Verifying the web demos

```bash
pnpm demo:web:verify
```

Starts the server on a private port, drives all three demos in headless Chromium (offline queue and
convergence, conflict resolution, push-down vs fetch-all, live chat delivery) and exits non-zero on a
failure. It needs `playwright-core` (a devDependency) and an installed Chromium: the one under
`PLAYWRIGHT_BROWSERS_PATH`, or the binary at `PW_CHROMIUM_PATH`. It downloads nothing.
