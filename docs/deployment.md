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
refuses the request (HTTP) or closes the connection (WebSocket). A client with an open change feed tries
again after a delay that doubles, up to 30 seconds (`reconnect`). For a WebSocket, and for a change feed
over HTTP (`GET /changes`), the context is resolved once, when the connection opens, and holds for as long
as it stays open: short-lived tokens need a reconnect to refresh.

**When a user loses access** (signed out, removed from a tenant, a role less), a request over HTTP is judged
anew, but a WebSocket and an open feed go on under the context they were opened with. Close that user's
connections: the WebSocket, or the response of the `/changes` request. The client reconnects by itself,
`context` is asked again, and because its answer has changed, the feed starts over instead of being resumed.
There is no other switch. Rules that look a membership up themselves, rather than read it from the context,
are asked for each event and need none of this.

**Cookies.** A browser sends a cookie with every request to its server, whichever page made the request, so a
session cookie alone doesn't say that your own page did. Set it `HttpOnly; Secure; SameSite=Lax` (or
`Strict`), which keeps other sites' pages from using it, though not those of another subdomain. The hosts do the
rest: `POST /rpc` takes `content-type: application/json` alone (415 otherwise), which a page of another origin can
send only once your server has allowed it (CORS: name your own front ends there, never every origin with
credentials), and a WebSocket is refused when it brings a cookie, or a password the browser keeps (Basic, Digest), from
a page whose origin isn't the server's own.
That is told by `Host`, or by the `X-Forwarded-Host` of a proxy. A front end on another origin (another
subdomain or port included) that connects to `attachWebSocketServer` or `DurableObjectSocketHost` has to be
named, even where the cookie is not the one you sign users in by:

```ts
attachWebSocketServer(wss, adapter, { context: authenticate, allowedOrigins: ["https://app.example.com"] });
```

A bearer token, or a ticket in the WebSocket's URL, is only sent by a page that has it, and needs none of this.
A function in place of the list is asked about whatever the client calls its origin, `null` and nonsense included; it
allows by returning `true`, and one that throws doesn't.

**A server that asks nobody who they are** (no `context`) is safe only where nobody else can reach it: on your own
machine, in an office. A browser there reaches it for every page it has open. So `attachWebSocketServer` without a
`context` refuses the pages of every other host (`localhost` on another port, as in development, is no other) unless
`allowedOrigins` names them, as the content type keeps them from `POST /rpc`. That is no protection from a page whose
host name its owner points at your machine (DNS rebinding), or from other programs: give it a `context` that asks for a
token. If your `context` goes by something else that a browser brings for any page, a client certificate or the caller's
address, compare `Origin` in it yourself.

On the client, `HttpTransport`'s `headers` option sends the token, from a function when it is refreshed:
`headers: async () => ({ authorization: `Bearer ${await token()}` })`.

## Authorization

Everything a client can do goes through the backend the adapter serves, so wrap it in a `PolicyBackend`:

- `read(model, ctx)` returns a filter ANDed into every query, count, aggregate and the change feed. Of a
  removal, the feed tells those who could read the record, if it was made through this `PolicyBackend`.
- `write(model, record, ctx)` judges each save by the record sent, by the stored record it would
  replace, so a client can't take over a record by naming its uuid, **and** by what it makes of that one: with the
  fields hidden from the caller, and with the stored values of those that a save of some fields doesn't name. A
  removal (`remove`, `removeWhere`, a cascade) names its record by uuid alone, so it is judged by the stored record.
  One the caller can't read or may not write refuses the whole persist; one that isn't there is nothing to remove,
  and no error.
- The stored record is the one there when the write is made. The store looks at it again as it writes, in the same
  transaction, and where another client has changed it since the rules were asked, they are asked again; so a lock,
  a hidden flag or a new owner set meanwhile holds. Every built-in store does that, and passes through `observe()`,
  `HooksBackend` and `multiWriteBackend` too. A backend of your own needs `queueCheck` (`CheckingBackend`) for it:
  without, or behind a `RemoteBackend`, a write lands on whatever has come in between.
- A rule answers at once. An `async` one (its promise would pass for a yes), a `read` that returns nothing where it
  means `null`, and a `hide` that returns a string, or a path into a field (`"profile.phone"`: hide all of `profile`),
  are errors: the request fails with `BACKEND_ERROR`, and `onError` is told which rule it was. What a rule has to look
  up belongs in the context, or in a cache it can read.
- `hide(model, ctx)` names fields a caller may not see: they are stripped from reads and the change
  feed, can't be filtered or sorted by, can't be written, and keep their stored values when a record
  is saved back. Hide a field in every model that embeds it, too. An edit that comes by sync and still has a field
  that is hidden by now goes through without it ([sync.md](sync.md#guarantees--limits)).
- A patch (`patch`, `patchWhere`) touches only rows the caller can read and no hidden field. With a
  `write` rule, each row is judged as stored and as it would be after the patch, and written only while
  it is still as judged. The uuid can't be patched.
- Commands (`command({ use: [requireRole("admin")] })`) run with the same context; their own writes go
  through the backend they're given, so pass them the secured one, in a manager made for the call:
  `new RepositoryManager({ backend: secured, context: ctx })`. What that saves is the command's alone: another
  command that is refused doesn't take it down, and if the handler throws before it has called `persist()`, it is
  dropped. That takes `AsyncLocalStorage` (Node, Deno, Bun, Workers with Node compatibility) and a `PolicyBackend`.
  Without either, and in a manager that commands share, what one saves is stored by whoever persists next, though it
  refuses after that: there, write in `orm.transaction()`, or check first and save last.
- A request stores, and is answered with, its own writes alone, also while a command or a job has some queued on
  the same backend; refused, it takes none of theirs down with it. A backend of your own needs `takePending` and
  `restorePending` for that: without them, what is queued goes with whichever request comes next.
- With hooks as well, wrap the store in them and the policy around both: `new PolicyBackend(new HooksBackend(store,
  hooks), rules)`. A hook then sees each record as it will be stored, and may set a field the caller can't.
- `orm.raw()` is not covered by any policy: don't expose it to callers.
- **`onDelete` isn't enforced on what a client removes.** A remote client applies it itself, over the records it can
  see: `restrict` doesn't hold where what references the record is hidden from it (another tenant's invoice, say),
  `cascade` and `setNull` leave such records as they are, and a modified client needn't apply any of it. A server
  that relies on a relation's `onDelete` refuses such removals in `write`, does them in a command through a manager
  that sees every record, or has a foreign key in the database.
- **`softDelete` and `timestamps` are the client's to apply as well.** To the server a soft-deleted record is one with
  a `deletedAt`: a client that asks without the filter its repository adds reads it, and one that may write it can restore
  it, or send a `createdAt` of its own. Where that matters, have `read` leave such records out
  (`and(eq("tenant", tenant(ctx)), isNull("deletedAt"))`): what a caller can't read it can't write either.

Sync has the same rules: `new SyncTargetAdapter({ target, models, policy })` (see [sync.md](sync.md)).

## What clients may send

With `models`, the adapter checks every record a client persists against the server's definitions
(types, `required`, defaults, relation shapes; no computed fields, no store internals) and refuses the
rest with `VALIDATION_FAILED`. A patch is checked by the fields it writes, whatever else the record holds.
A field the model doesn't declare is kept, but for U+0000 and a number that isn't finite (`1e999`) in it, and no value
may be nested deeper than 500 levels: a store that can't read one record fails every query that comes to
it. So by the time a release declares a field, a client can have stored anything under its name. What the field
can't hold reads as if it weren't there, with one warning on the console, and stays stored until somebody writes the
field. What it can hold reads as the field's value: when you declare one that grants something (a role, a limit), write
it for the records that are there (`users.patchWhere(all(), { role: "member" })`) before you go by it. Keep the server's definitions the source of truth: a client build can be old, modified or hostile.
`expose` keeps internal models off the wire, in requests, the change feed and what a client is told of your
migrations. With `models: null` (a backend that validates on its own), it is the only thing that says which models
there are, so set it: without, a client may name any table, and one that SQLite or MySQL reads under another spelling,
past a policy that goes by the model's name. (What can be told is refused all the same: a registered model's name in
another case, and the database's own catalog.) A filter that names another
model (a semi-join sent as such, which no client of this library does) is refused. Of a filter, a sort, a
plan or a patch, the adapter passes on what it knows and nothing else: each is rebuilt from the keys its type
has, and one with an unknown type or operator, or a name that isn't text, is `INVALID_REQUEST`. A
`PolicyBackend` does the same for itself wherever one of its rules applies, so an application's own node type
is refused there (`FORBIDDEN`). `maxRows` refuses a result
larger than it (`TOO_MANY_ROWS`) instead of serving a whole table to one request: clients page with
`page()` or `limit`. `maxResultBytes` (64 MiB unless set) does so for a result whose rows are large, and a page of
a sync pull holds fewer changes where they are. An aggregate takes up to 200 group keys and reductions together, and a
sort up to 200 keys: each is held for every group or record (`INVALID_REQUEST`, ask for the others in another request).
A read that says how many records it takes, in no order of its own (a `slice`, records by uuid, the pages of `nearest()`), the client asks for in smaller parts when it was refused.
`maxBodyBytes` bounds a request body, which is read before `context` runs, and `attachStreamServer`'s
`maxFrameBytes` a frame. What a WebSocket client may send at once is for its server to say:
`new WebSocketServer({ maxPayload: 1 << 20 })`, where `ws` takes 100 MiB unless told. A request nested deeper
than 1,000 levels is refused by every host (`INVALID_REQUEST`), since a value nested that deep can't be stored,
compared and sent back everywhere. Of a filter that is some five hundred conditions chained one by one with
`or(or(a, b), c)`; `or(a, b, c)` takes two levels however many there are.

### What one connection may take

A request is a few bytes, and its answer may be megabytes. So that a client that asks and doesn't read, or
sends before it is let in, can't fill the server's memory:

- `attachWebSocketServer`, `attachStreamServer` and `DurableObjectSocketHost` run up to
  `maxConcurrentRequests` (32) of a connection's requests at a time, and start none while more than 1 MiB of
  what it was sent is unread. The others wait their turn; none is refused, and while more than 1 MiB of them
  waits, the socket isn't read. Raise it where commands of one client wait for each other (a long poll). Those that
  run at once can each come to `maxResultBytes` (32 answers of 64 MiB are 2 GiB): lower one of the two where a client
  can read that much. A paused socket doesn't answer a ping of your own either, so a client that has stopped reading
  looks dead to it.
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

## Route handlers of your own

`BackendAdapter` checks what clients send. A handler that takes values from a request to a repository itself (Express,
a Next.js route, a command) stands where the adapter does, and what the types say of `req.body` is a promise nobody
keeps. What `create`, `patch` and `upsert` refuse by themselves: a value that isn't one of its field, a uuid that isn't
text, an object that has the shape of a patch op, a key with `__proto__` in it, a patch of the uuid. A comparison with a value
of another kind, with NaN (`Number(req.query.max)`) or with `undefined` matches nothing (`neq` and `notInList`, everything). An
access rule's does so too: `read: (_, ctx) => eq("owner", ctx.identity?.id)` shows nothing to somebody who isn't signed in, and
not the records without an owner. The rest is yours to say:

```ts
const Edit = z.object({ title: z.string().max(200), body: z.string() });   // the fields a caller may set, and no other

app.patch("/posts/:id", async (req, res) => {
  const mine = eq("owner", req.user.id);
  const post = await posts.patch(req.params.id, Edit.parse(req.body), { where: mine }); // whose it is, in the write itself
  res.status(post ? 200 : 404).json(post ? { title: post.title, body: post.body } : {});
});
```

- **Name the fields.** `create(req.body)` takes every field the model declares (`role`, `owner`), and `patch(id, req.body)`
  those it doesn't declare as well. A record given for a relation with a `remoteProperty` is saved along, with
  all that is in it: `posts.create({ author: { uuid: "…", role: "admin" } })` writes to the user. The same goes for the
  answer: an instance is the whole record, and `res.json(post)` sends every field of it and of the records it refers to.
- **Check what you `save`.** It stores an instance as it stands, and what was assigned to it isn't checked again.
- **`create` for a new record.** It refuses a uuid that is taken. `createInstance` and `save` store the record under the uuid
  it has, whatever is there: with one from a request, that may be somebody else's.
- **Ask in the write whose record it is**, as above (`patch(…, { where })`, `patchWhere`, `removeWhere(and(eq("uuid", id), mine))`,
  `upsert(and(eq("uuid", id), mine), …)`), not by a `get()` before it: another request may come in between.
- **A filter object is a program.** `where({ token: req.body.token })`, and any filter of `object-repository/compat/mongo`, takes
  `{ "$ne": "" }` for an operator, and matches some other record. Check that the value is a string (`z.string()`), or write
  `filter(eq("token", req.body.token))`, which takes any value for the value it is. So does a pipeline given to `orm.raw()`
  on Mongo (`{ $eq: value }`); on SQL, values go into `params`. (An older mysql2 writes an object given there into the
  statement as `column = value`: check it is none, or give the pool `stringifyObjects: true`.)
- **Names from a list of yours.** A caller who may name the field of a `sort`, a `groupBy`, a filter or a `select` can read, or
  put in order, any field of the model.
- **`page()`'s cursor holds the values of the sort keys** of the page's last record, as readable text. Sort by what the caller may
  see, or keep the cursor on the server.

A repository keeps the records it has read for as long as it lives: they are one object each, for everybody who asks. So treat
an instance that you change and don't save as changed for all, `patch()` where you can, and give a job that reads a whole
table a `RepositoryManager` of its own, and `dispose()` it when it is done.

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

A refusal reaches the client with its code and details, as a typed error (`ValidationError`, `UniqueConstraintError`,
`PolicyError`, `ScanLimitError`, `RemovalConditionError`, `TransactionConflictError`; others as `RemoteError` with the code, and
all of a command as `CommandError`). Anything else — a
driver error, a bug — reaches it as `BACKEND_ERROR: An internal error occurred.` (`COMMAND_ERROR` from a
command, `SYNC_ERROR` from the sync adapter), so table names, hosts and stack traces stay on the server;
log them through `onError`, on `BackendAdapter` and `SyncTargetAdapter` alike. A command's guard refuses with
`FORBIDDEN` and its input check with `INVALID_INPUT` whatever they throw, with the text of a `CommandError`, a
validator's error or a plain `new Error("Only team leads may do this.")`; anything else (their query failed) goes
to `onError`, and the client is told no more than the code says. An answer that can't be written as
JSON (a command that returns a bigint) is `INTERNAL: The request could not be handled.` to the client, and goes
to `onError` too, as does a change event that can't: the subscriber goes without it. An `onError` that fails itself,
at once or by a promise that is rejected, changes no answer, and nobody hears of it.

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
  are retried; single writes only time out. The database goes on with such a statement: set a limit there as
  well (`statement_timeout` on Postgres, `max_execution_time` on MySQL), so that nobody's costly filter or sort
  keeps it from the others.
- **Guards.** What must hold however many requests come at once (credits, stock, one coupon a customer) is a guarded
  `patch()`/`patchWhere()`, or a unique key. In an `orm.transaction` the guard holds as well: on Postgres and MySQL the
  second transaction waits for the first, and on the other stores it is refused at its end with a `TransactionConflictError`.
  Give those that meet `{ retries: 5 }` (it serves for a deadlock, and for a uuid that two make at once, too), and keep them short. That is enough for some twenty that want one record at the same
  moment; for more, a single `patch()` never has to be run again. Write the records of a transaction in one order, by uuid say:
  two that lock the same rows in opposite ones are a deadlock, which Postgres takes a second to notice (`deadlock_timeout`), each
  time. What the callback has read with `get()` or a query and compares by itself is held on no store. For transactions over several
  records, several processes on Mongo need a replica set: a standalone server can't take one back safely beside others.
- **Memory.** A repository keeps each record it has read, so that it is one instance, for as long as the repository
  lives. (`BackendAdapter` and `SyncTargetAdapter` read past it.) A manager that lives as long as the server, and whose
  `get()` and `list()` read whatever clients ask for, comes to hold all of it. Read for a request with `select()`, which
  keeps nothing, inside `orm.transaction`, whose repositories end with it, or through a manager made for the request, and
  then `dispose()` that: without, the backend goes on telling its repositories of every write, and keeps them.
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
