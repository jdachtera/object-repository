# Deploying a server

A server that clients reach over the network: who the caller is, what they may do, what they may
send, and how the schema changes under them. Every option is in the API reference (`pnpm docs:api`).

## The stack

```ts
import { createServer } from "node:http";
import { RepositoryManager, eq, type Context } from "object-repository";
import { PostgresBackend } from "object-repository/postgres";
import { PolicyBackend, observe } from "object-repository/decorators";
import { BackendAdapter, createRequestListener } from "object-repository/transport/server";

const store = new PostgresBackend(pool, { timeoutMs: 5_000, retries: 3 }, { onScan: logScan });

// 1. Authorization: what each caller may read and write (rows and fields).
const tenant = (ctx: Context) => String(ctx.scope?.tenant ?? "none");
const secured = new PolicyBackend(store, {
  read: (model, ctx) => eq("tenant", tenant(ctx)),
  write: (model, record, ctx) => record.tenant === tenant(ctx),
  hide: (model, ctx) => (model === "User" && !isAdmin(ctx) ? ["passwordHash", "email"] : null)
});

// 2. The server's own model definitions: what clients' writes are checked against.
const orm = new RepositoryManager({ backend: secured, schema: { schemaVersion: 7 } });
defineModels(orm);
await orm.ready();

// 3. The wire: only these models, validated writes, bounded results, errors logged.
const adapter = new BackendAdapter({
  backend: observe(secured, { slowThresholdMs: 200, onSlowQuery: logSlow }),
  models: orm,
  expose: ["Post", "Comment", "User"],
  maxRows: 10_000,
  onError: (error, request) => log.error({ error, method: request.method })
});

// 4. Authentication: the context every request runs under.
createServer(createRequestListener(adapter, { context: authenticate, maxBodyBytes: 1 << 20 })).listen(8080);
```

### Workers, Deno, Bun

Runtimes that speak `Request`/`Response` instead of `node:http` take `createFetchHandler`: the same
protocol (`POST /rpc`, the `GET /changes` SSE feed) and options, so `HttpTransport` is its client
unchanged. It answers 404 off its two paths, so a router can try it first.

```ts
import { BackendAdapter, createFetchHandler } from "object-repository/transport/server";

const handle = createFetchHandler(adapter, { context: authenticate, maxBodyBytes: 1 << 20 });
export default { fetch: (request: Request) => handle(request) };   // a Worker
// Deno.serve(handle);   Bun.serve({ fetch: handle });
```

A Worker is stateless, so its change feed sees only the writes that Worker instance makes. For a feed
every client shares (and for WebSocket clients), host the adapter in a Durable Object
([durable-object-host.md](durable-object-host.md)).

## Authentication

`createRequestListener`, `createFetchHandler` and `attachWebSocketServer` take a `context(request)` function: read the
session cookie or bearer token, verify it, and return `{ identity }` (with a `scope` for what else your
rules ask, such as the tenant). **Without one, every request runs
as the system context**, which a `PolicyBackend` typically lets do anything. A function that throws
refuses the request (HTTP) or closes the connection (WebSocket). For a WebSocket, and for a change feed
over HTTP (`GET /changes`), the context is resolved once, when the connection opens, and holds for as long
as it stays open: short-lived tokens need a reconnect to refresh.

**When a user loses access** (signed out, removed from a tenant, a role less), a request over HTTP is judged
anew, but a WebSocket and an open feed go on under the context they were opened with. Close that user's
connections: the WebSocket, or the response of the `/changes` request. The client reconnects by itself,
`context` is asked again, and because its answer has changed, the feed starts over instead of being resumed.
There is no other switch. Rules that look a membership up themselves, rather than read it from the context,
are asked for each event and need none of this.

On the client, `HttpTransport`'s `headers` option sends the token, from a function when it is refreshed:
`headers: async () => ({ authorization: `Bearer ${await token()}` })`.

## Authorization

Everything a client can do goes through the backend the adapter serves, so wrap it in a `PolicyBackend`:

- `read(model, ctx)` returns a filter ANDed into every query, count, aggregate and the change feed. Of a
  removal, the feed tells those who could read the record, if it was made through this `PolicyBackend`.
- `write(model, record, ctx)` judges each save against the record sent **and** the stored record it would
  replace, so a client can't take over a record by naming its uuid. A removal (`remove`, `removeWhere`, a
  cascade) names its record by uuid alone, so it is judged by the stored record. One the caller can't read
  or may not write refuses the whole persist; one that isn't there is nothing to remove, and no error.
- `hide(model, ctx)` names fields a caller may not see: they are stripped from reads and the change
  feed, can't be filtered or sorted by, can't be written, and keep their stored values when a record
  is saved back. Hide a field in every model that embeds it, too.
- A patch (`patch`, `patchWhere`) touches only rows the caller can read and no hidden field. With a
  `write` rule, each row is judged as stored and as it would be after the patch, and written only while
  it is still as judged.
- Commands (`command({ use: [requireRole("admin")] })`) run with the same context; their own writes go
  through the backend they're given, so pass them the secured one.
- `orm.raw()` is not covered by any policy: don't expose it to callers.

Sync has the same rules: `new SyncTargetAdapter({ target, models, policy })` (see [sync.md](sync.md)).

## What clients may send

With `models`, the adapter checks every record a client persists against the server's definitions
(types, `required`, defaults, relation shapes; no computed fields, no store internals) and refuses the
rest with `VALIDATION_FAILED`. Keep the server's definitions the source of truth: a client build can be
old, modified or hostile. `expose` keeps internal models off the wire, and a filter that names another
model (a semi-join sent as such, which no client of this library does) is refused. Of a filter, a sort, a
plan or a patch, the adapter passes on what it knows and nothing else: each is rebuilt from the keys its type
has, and one with an unknown type or operator, or a name that isn't text, is `INVALID_REQUEST`. A
`PolicyBackend` does the same for itself wherever one of its rules applies, so an application's own node type
is refused there (`FORBIDDEN`). `maxRows` refuses a result
larger than it (`TOO_MANY_ROWS`) instead of serving a whole table to one request: clients page with
`page()` or `limit`. A read that says how many records it takes, in no order of its own (a `slice`,
records by uuid, the pages of `nearest()`), the client asks for in smaller parts when it was refused.
`maxBodyBytes` bounds a request body.

### What one connection may take

A request is a few bytes, and its answer may be megabytes. So that a client that asks and doesn't read, or
sends before it is let in, can't fill the server's memory:

- `attachWebSocketServer`, `attachStreamServer` and `DurableObjectSocketHost` run up to
  `maxConcurrentRequests` (32) of a connection's requests at a time, and start none while more than 1 MiB of
  what it was sent is unread. The others wait their turn; none is refused, and while more than 1 MiB of them
  waits, the socket isn't read. Raise it where commands of one client wait for each other (a long poll). A
  paused socket doesn't answer a ping of your own either, so a client that has stopped reading looks dead to it.
- A change feed whose client is more than `maxFeedBacklogBytes` (16 MiB) behind is ended with its
  connection, on these and on `createRequestListener` and `createFetchHandler`. The client reconnects, and
  resumes or reads again (a `StreamTransport` tells through `onClose`). A single write that emits more than
  that to every client has the same effect: write large imports in batches.
- Requests sent ahead on one HTTP/1.1 connection (pipelining, which browsers and `fetch` don't do) are
  answered one after the other, and nothing can be asked for behind a change feed.
- What a client sends while `context` is still looking it up waits, up to about 1 MiB; of a refused one
  nothing is kept, and it is cut after a second if it doesn't close.

What remains yours is the number of connections and what a single message may weigh before anyone is
authenticated: give `ws` a `maxPayload` (its default is 100 MiB), `attachStreamServer` a `maxFrameBytes`
(8 MiB), and limit connections in the proxy in front or with the server's `maxConnections`.

## Patches

A client that has called `remote.handshake(orm.fingerprint(), ctx)` sends a `patch` or `patchWhere`
as one request, when the server's store patches in place (every built-in store does, and a
`PolicyBackend` over one). The server reads each matching record, applies the ops, checks the result
against its model as it checks a persisted record, and writes it as a compare-and-set: only while the
record still matches the filter and the fields the ops read are unchanged, else it reads and tries
again. So concurrent `inc`s from many clients all count, and a guard such as
`patch(id, { used: inc(10) }, { where: lte("used", cap - 10) })` lets only as many through as fit.
`upsert` is one request too (where the store also inserts insert-only, as every built-in store does):
the server patches the matching record, or else inserts the new one as `create()` would, and patches
again if another writer's insert got in first. Racing clients on a unique key end with one record,
none of them refused; a key held by a record the caller can't see is a `UniqueConstraintError`, not an
overwrite. Without the handshake, or against an older server, a patch or upsert is read on the client
and written back in a second request, which two clients at once can interleave.

## Searches

After the handshake, a client's `nearest()` is one request, and so is a `search()` through a declared `text`
index where the server's store has a text search of its own. The server answers with the hits alone: by the
store's own search ([VECTOR_SEARCH.md](VECTOR_SEARCH.md#engines)), or, for vectors on a store without one, by
comparing the matching records itself, through the compact copies the server's model declares. The read
rules, hidden fields and `maxRows` hold as for a query. `maxScan` on `BackendAdapter` bounds how many
records one such comparison reads (20,000 vectors or 200,000 compact copies unless set); past it the
client gets a `ScanLimitError`, and its own `maxScan` doesn't apply.

A server with `models: null` may not know that the records have compact copies. Where comparing the vectors is
too much for it, and it sets no `maxScan`, the client reads the copies itself, under its own `maxScan`.

A text search the store can't run (MySQL, IndexedDB, in memory, SQLite under a read rule) the client does
by reading the records that match, as it does every search without the handshake or against an older
server. Give the index `portable: true` there, so that those are the records holding the words. An older
server refuses what such an index keeps, so to one each write of those fields is sent twice: with it, then
without.

## Errors

A refusal reaches the client with its code and details, as a typed error (`ValidationError`,
`UniqueConstraintError`, `PolicyError`, `ScanLimitError`; others as `RemoteError` with the code). Anything else — a
driver error, a bug — reaches it as `BACKEND_ERROR: An internal error occurred.` (`COMMAND_ERROR` from a
command, `SYNC_ERROR` from the sync adapter), so table names, hosts and stack traces stay on the server;
log them through `onError`, on `BackendAdapter` and `SyncTargetAdapter` alike.

## Schema changes

1. Run migrations before serving: `await orm.migrate(migrations)` in a deploy step, not per request.
   A compare-and-set lease keeps two replicas from migrating at once; a crashed run resumes.
2. Declare `schema: { schemaVersion, minSupportedSchemaVersion }` on the server and on clients. The
   handshake refuses a client older than the floor (`SCHEMA_TOO_OLD`) or newer than the server
   (`SCHEMA_TOO_NEW`); every later request is checked too.
3. Roll out in two steps: an expand release (new fields, renames with a compatibility window), then,
   once every client is past it, raise `minSupportedSchemaVersion` and run with `applyContracts` to
   drop what the old clients needed. `orm.plan()` shows what a run would do without doing it.

See [MIGRATIONS.md](MIGRATIONS.md).

## Operations

- **Connections.** Give the SQL backends a pool, and `resilientExecutor` options (`timeoutMs`,
  `retries`) so a stalled statement fails instead of hanging a request. Reads and whole transactions
  are retried; single writes only time out.
- **Observability.** `observe(backend, { onOperation, slowThresholdMs, onSlowQuery })` times every
  operation. `onScan` on the SQL backends reports queries answered by filtering rows in memory: the
  ones to index or rewrite.
- **Clients.** Both transports reopen a dropped change feed with backoff, and resume it: the adapter
  keeps a dropped subscriber's session (30 s and its last 500 events or 4 MiB by default, `feedResume`), so
  a reconnect within that gets the events it missed, filtered by its own read policy, and no `onReconnect`.
  Later, or past those events, the feed starts over and `onReconnect` is where the client refetches. Sessions
  live in the process: behind a load balancer, a reconnect that lands on another process starts over.
  It resumes only in an equal context: the same identity, the same scope and whatever else you put into it
  (but `requestId`), by value. A context that differs with every request (a token's `iat` or `exp`), or holds
  what has no value to compare (a `Set`, a function, an instance of a class), is safe but never resumes; put
  only what your rules ask into it. The number kept is bounded (`maxDropped`, 2,000, and 20 of one identity),
  the first dropped going first.
- **Several server processes.** Caches read through to Postgres, MySQL and Mongo by default, so a
  write by one process is seen by the others. Several `BackendSyncTarget` processes can share one
  store ([sync.md](sync.md)); each tells only its own subscribers of a push, so notify the others
  (`adapter.notify()`) from whatever learns of it.
