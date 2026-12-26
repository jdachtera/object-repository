# object-repository

A typed TypeScript ORM with one query language for every store: in memory, IndexedDB in the browser,
SQLite/D1, Postgres, MySQL and MongoDB, across a network, and offline with sync. Every layer
implements the same `Backend` contract, so a store, access control, a network transport and sync
compose by wrapping one another. Model and query code stays the same when you swap them. See
[ARCHITECTURE.md](./ARCHITECTURE.md) for the design.

## Install

```bash
npm install object-repository                  # or pnpm add / yarn add
npx jsr add @jdachtera/object-repository       # from JSR; in Deno: deno add jsr:@jdachtera/object-repository
```

Node 20.16+, modern browsers, Deno, Bun and Cloudflare Workers; ESM only. No database driver is
bundled: install the one your backend needs (`pg` for Postgres, `mysql2` for MySQL, `mongodb` for
Mongo) and pass the client in. SQLite uses `node:sqlite` (Node 22.5+) or a D1 binding. IndexedDB and
the in-memory store need nothing.

## Quick start

```ts
import { RepositoryManager, text, integer, eq, gt } from "object-repository";

const orm = new RepositoryManager();            // in-memory backend by default

const users = orm.define({
  name: "User",
  properties: { name: text(), age: integer() }
});

const peter = users.createInstance({ name: "Peter", age: 35 }); // peter.age: number
users.save(peter);
await users.persist();

const adults = await users.all().filter(gt("age", 18)).sort("age").list();

// insert-or-update by a key
await users.upsert(eq("name", "Peter"), { set: { age: 36 } });

// everything written inside the callback commits together, or rolls back and re-throws
await orm.transaction(async () => {
  users.save(users.createInstance({ name: "Ada", age: 36 }));
  users.save(users.createInstance({ name: "Grace", age: 45 }));
});
```

`orm.transaction()` is a database transaction on Postgres and MySQL, and elsewhere one flush of its own unit
of work, all or nothing (on a Mongo replica set, a multi-document transaction made at the end); concurrent
requests' writes never join it. On Postgres and MySQL the callback can read its own uncommitted writes through
`tx.repository("User")`. `create`, `patch`, `patchWhere`, `upsert` and `removeWhere` work inside it on every engine:
natively in a database transaction, and elsewhere as read-then-write into the unit of work — each sees the transaction's earlier
writes, and all of them commit or roll back together.

What a `patch`, `patchWhere`, `removeWhere` or `upsert` in a transaction went by still holds when that commits: a guard
(`patchWhere(gte("credits", 10), { credits: inc(-10) })`) lets no more through than it says, and no `inc` is lost. Postgres and
MySQL lock the rows, and a second transaction waits. **On the other stores a transaction is refused** where another writer, a
second request of the same process too, has changed such a value or removed the record since it was read: nothing is stored, and
`orm.transaction()` rejects with a `TransactionConflictError`. `orm.transaction(fn, { retries: 5 })` runs `fn` again then, in a
new transaction, and after a deadlock on Postgres or MySQL as well. `fn` runs again as a whole, so read the records in it (an
instance from outside keeps what the lost run has changed on it), and do what isn't a write to the store, sending an email say,
after the transaction. What `get()` and queries read isn't held on any store: put what has to be so
into the guard, and use a unique key to catch a racing insert.

What the callback reads or makes are instances of the transaction's own, also through the outer repositories (`users.patch()`):
nobody else sees them change. (On Postgres and MySQL, that is so of `tx.repository()`. The outer repositories read what is
committed there, and `users.get()` answers the instance that others are served.) An instance you hold from outside takes the new values when the transaction commits, but for a field you
have changed on it and not saved. If the transaction fails, it is as if that hadn't run, and what your code has changed on it, and
saved in there, is a change that isn't saved. A callback fails as soon as one of several in a `Promise.all()` does, while the others run
on. What these write after that is refused where they use `tx.repository()`, or are part of a transaction inside another. In an outermost
one, a write through the outer repositories then is one of its own, and stored: use `tx.repository()` there, or wait for
all of them with `Promise.allSettled()`.

An `orm.transaction()` inside another is a part of it: it sees what that has written, and is stored when the outermost one
commits. If its callback throws, only its own writes are taken back, and the outer one can catch that and go on. (A
savepoint on Postgres and MySQL.) What the outer one writes while an inner one runs waits for its end. `tx.transaction(fn)` does
the same, also in a browser, where `orm.transaction()` can't tell that it was called inside another one and is a transaction of its
own. There, use the scope that each callback is given: writing with the outer one's while an inner one runs is refused.

The instance type is inferred from the property map, so `createInstance`, filters and results are
type-checked without codegen. `type User = Model<typeof users>` names it.

## Models & properties

Each scalar has a [Standard Schema](https://standardschema.dev) validator (a built-in one by default,
or Zod, ArkType, Valibot) and a codec. If the validator narrows the type (an enum, a literal union),
the field's type narrows too.

```ts
import { text, integer, bigint, decimal, float, date, json, array, embedded, nullable, eq } from "object-repository";
import { z } from "zod";

orm.define({
  name: "Account",
  timestamps: true,                     // createdAt on first save, updatedAt on every write (Date)
  properties: {
    handle:  text({ unique: true, schema: z.string().min(3) }),
    tier:    text({ schema: z.enum(["free", "pro"]) }), // typed "free" | "pro"
    age:     integer({ index: true }),  // safe integers only
    snowflake: bigint({ unique: true }), // a JS bigint: 64-bit, native BIGINT / NumberLong
    balance: float({ default: 0 }),     // default value or () => value
    credit:  decimal({ precision: 12, scale: 2 }), // exact amounts as text ("12.30"): NUMERIC / DECIMAL / Decimal128
    role:    text({ required: true, default: "member" }),
    closedAt: nullable(date()),         // Date | null
    tags:    array<string>(),           // supports push / addToSet / pull patches
    prefs:   json<{ theme: string }>(), // stored as an opaque JSON blob
    billing: embedded<{ customerId: string }>(), // queryable by dotted path; or embedded(zodSchema)
  },
  indexes: [
    { fields: ["handle", { path: "createdAt", descending: true }], unique: true },
    // partial unique: only records matching `where` hold the key
    { name: "paid_billing", fields: ["billing.customerId"], unique: true, where: eq("tier", "pro") },
    // case-insensitive (ASCII): refuses "Ann" next to "ann"; "Jörg" and "JÖRG" stay distinct
    { name: "handle_ci", fields: [{ path: "handle", caseInsensitive: true }], unique: true },
    // TTL: Mongo only; other engines build no index and expire nothing
    { name: "ttl", fields: ["createdAt"], ttlSeconds: 60 * 60 * 24 * 30 }
  ]
});
```

A default that is an array or a plain object is copied for each record; one that holds a class instance edited in
place (a `Set`, say) should be a function. A property's `unique: true` holds for every record: an index over the same
field for some of them (`where`), or a TTL index, takes another name.

Values follow the same rules on every engine: `integer()` holds a safe integer, text can't contain
U+0000, and computed writes are validated like literals. `define()` refuses reserved names (`uuid`,
`_id`, `_extra`, …), names starting with `__` or `$`, and names containing `.`.

Also available: `softDelete: true` (a `deletedAt` marker that queries skip; `includeDeleted()`,
`get(uuid, { includeDeleted: true })`, a relation's `includeDeleted: true`, `restore()`), `computed()` fields, and `defineFactory` / `sequence` for seed data.

## Querying

```ts
import { eq, gt, lt, lte, field, mul, year, op, lower, toNumber } from "object-repository";

await users.all()
  .filter(gt("age", 30))     // eq neq gt gte lt lte and or not inList contains between isNull …
  .sort("age", true)
  .slice(0, 10)
  .list();

await users.all().sort(lower(field("name"))).list();              // sort by a computed value
await users.all().sort("closedAt", { descending: true, nulls: "first" }).list(); // place records without a value

let p = await users.all().sort("age").page({ limit: 20 });
while (p.hasMore) p = await users.all().sort("age").page({ limit: 20, after: p.nextCursor }); // keyset paging

await users.all().select({ name: true, age: true });            // typed projection
await users.all().aggregate((a) => ({ total: a.count(), avgAge: a.avg("age") }));
await users.all().aggregate((a) => ({ oldest: a.max("age", { ifEmpty: null }) })); // null, not 0, over no rows
await topics.all().filter(hasFlags("flags", ACTIVE | PUBLIC)).list();            // bitAnd/bitOr/bitXor too
await files.all().filter(notExistsIn("attachments", { id: "fileId" })).list();     // anti-join; existsIn: semi-join
await topics.all().filter(existsIn("reads", { id: "topicId" }, compare(field("lastRead"), "<", outer("highest")))).list(); // correlated
await tags.all().sort(relatedCount("postsTags", { on: { uuid: "tagId" } }), { descending: true }).slice(0, 20).list();
await posts.all().groupBy("authorId", (a) => ({ n: a.count() }), { having: gte("n", 3) });
await users.all().groupBy("city", (a) => ({ n: a.count(), names: a.countDistinct("name") }));
await users.all().groupByExpr(year(field("createdAt")), (a) => ({ signups: a.count() }));
await payments.all().sort("createdAt").windowed({ partitionBy: "userId" }, (w) => ({ n: w.rowNumber() }));
await users.all().join(orders.all(), { uuid: "buyer" }, { left: true });       // [user, order | null] pairs
await comments.all().filter(eq("uuid", rootId)).recurse({ uuid: "parent" });   // a thread, with depths
await posts.all().search('creme -"no bread"', { fields: { title: 3, body: 1 }, limit: 20 }); // folded, ranked
await posts.all().search("running", { fields: ["title", "body"], index: "posts_text" });    // tsvector / $text
await chunks.all().filter(eq("doc", id)).nearest("embedding", queryVector, { limit: 10 });  // see below
mergeRanked([await chunks.all().search(question, { fields: ["content"], index: "content_text", match: "any" }),
  await chunks.all().nearest("embedding", queryVector)], { limit: 10 });                     // text and vectors, by rank

// server-side writes
await orders.patch(id, { total: mul(field("price"), field("qty")) });          // computed
await wallets.patch(id, { used: op.inc(n) }, { where: lte("used", cap - n) }); // null if the guard fails
const { after } = (await counters.patch(id, { n: op.inc(1) }, { returning: true }))!;  // UPDATE … RETURNING
const postId = await orm.sequence("posts").next();                               // AUTO_INCREMENT, across processes
await sessions.removeWhere(lt("expiresAt", Date.now()));
await users.patchWhere(eq("active", false), { archived: true });               // returns the count changed
```

An op comes from its builder: an object that only has the shape of one, as a request's JSON may (`{ kind: "inc", by: 1000 }`),
is refused, and `set(value)` stores any value as it is.

`patch(…, { returning: true })` resolves the record's scalar fields just before and just after *this*
write (detached snapshots), so of two concurrent `inc(1)`s each gets its own value. `orm.sequence(name,
{ start, step })` builds on it: `next()` and `reserve(n)` never hand out a number twice, across processes.
Like a database sequence it is not transactional — a number taken in a transaction that rolls back is not
given back (but for a single Postgres or MySQL connection, whose open transaction takes it along). `removeWhere` removes only what still matches when it is removed: a session another request has just
extended stays, and isn't counted.

Filters, sorts, paging, counts and aggregates compile to native SQL or Mongo queries where the
backend supports them, and run in memory otherwise, with the same results. Group keys come back as
runtime values (a `Date` for `date()`, a uuid for a relation). `count()` and `distinct()` work the
same way. For what the builder can't express, `orm.raw()` runs `{ sql, params }` (SQL) or
`{ collection, pipeline }` (Mongo) through the ORM's own connection. The full surface is in
[docs/QUERY_SURFACE.md](docs/QUERY_SURFACE.md).

A `patch`, with or without `{ where }`, is atomic on every built-in store: one statement on SQLite and
Mongo, locked rows on Postgres and MySQL, one transaction on IndexedDB and in memory. What the store can't
compute itself is computed here, on the record as it stands in the write. A client of a server, or one behind a
`PolicyBackend`, writes it only while the record is still as it was read, else tries again; there, and on D1, a
`patchWhere` that fails part-way leaves the records before patched, and the error says how many (`patched`).
Over a `SyncBackend`, patches are made one after the other, and again where a pull came in between. Through any other
backend without `patchMany`, such as a `HooksBackend`, a patch is a read and a save, and two at once can interleave.

### Typed `where`

`filter(eq("age", 30))` checks names and values only at runtime. `where({ … })` checks field names and
value types at compile time, including dotted paths, and compiles to the same expressions:

```ts
users.all().where({ age: { $gte: 30 }, "sub.tier": "gold" });
users.all().where({ $or: [{ name: "bo" }, { age: { $gt: 35 } }] });
users.all().where({ age: "old" });        // compile error: age is a number
await users.patch(id, { age: "old" });    // compile error: patches are typed too
```

The object is a program: a value taken from a request unchecked may be an operator (`{ "$ne": "" }`). Check that it is a
string, or use `filter(eq(…))`; [docs/deployment.md](docs/deployment.md#route-handlers-of-your-own) has the rest of what a
route handler has to see to.

### Live queries

`liveQuery` re-runs a query after each committed change that could affect it, local or from the
change feed, and notifies subscribers:

```ts
import { liveQuery } from "object-repository";

const live = liveQuery(users.all().where({ active: true }).sort("name"));
const stop = live.subscribe(() => render(live.getSnapshot())); // { data, error, loading }
```

The shape fits React's `useSyncExternalStore` and Solid's `from`; [docs/reactive.md](docs/reactive.md)
has `useQuery` / `createQuery` hooks to copy. `collection.subscribe(rows => …)` is the short form.

### Vector search

`nearest()` finds the records whose embedding is closest to a query vector, under the collection's filter and
read rules, on every engine. The application computes the embeddings.

```ts
import { eq, text, vector } from "object-repository";

const chunks = orm.define({
  name: "Chunk",
  properties: { doc: text(), content: text(), embedding: vector({ dimensions: 1536 }) },
  indexes: [{ fields: ["embedding"], vector: { metric: "cosine", portable: "compact" } }]
});
const hits = await chunks.all().filter(eq("doc", id)).nearest("embedding", queryVector, { limit: 10 }); // [{ record, score }]
```

Postgres with pgvector searches in the database, through an HNSW index. Elsewhere the library compares the
matching records itself, up to a limit it enforces, and with `portable: "compact"` through a small copy of each
vector. See [docs/VECTOR_SEARCH.md](docs/VECTOR_SEARCH.md).

## Relations

Relations take the target type as a parameter, because two models that refer to each other can't
infer each other's types.

```ts
import { relationToMany } from "object-repository";

interface UserModel { uuid: string; name: string; events: EventModel[]; }
interface EventModel { uuid: string; title: string; users: UserModel[]; }

const usersRepo = orm.define({ name: "User", properties: {
  name: text(),
  events: relationToMany<EventModel>({ model: "Event", remoteProperty: "users" })
}});
const eventsRepo = orm.define({ name: "Event", properties: {
  title: text(),
  users: relationToMany<UserModel>({ model: "User", remoteProperty: "events" })
}});

const peter = usersRepo.createInstance({ name: "Peter", events: [birthday, interview] });
usersRepo.save(peter);     // updates event.users and cascades the save
await usersRepo.persist();
```

`relationToOne` covers the to-one case. Targets are resolved by model name, so definition order
doesn't matter, and the inverse side is kept in sync on save. Loading is batched: one `uuid IN (…)`
query per relation level, not one per row.

`onDelete` says what removing the target does to the records that reference it:

```ts
author:  relationToOne<User>({ model: "User", onDelete: "cascade" }),  // remove the post with its author
editor:  relationToOne<User>({ model: "User", onDelete: "setNull" }),  // clear the reference
owner:   relationToOne<User>({ model: "User", onDelete: "restrict" }), // refuse while one references it
tags:    relationToMany<Tag>({ model: "Tag", onDelete: "setNull" }),   // drop the id from the list
```

It is resolved when the removal is persisted (`remove()` + `persist()`, `removeWhere()`, or a
transaction's commit) and written in the same batch, so it is atomic wherever the persist is. A
`restrict` refusal throws `ReferenceRestrictError` and writes nothing of that persist. A record that another writer, or
the same persist, has moved to another parent isn't cascaded to. Only a hard removal
triggers it: soft-deleting keeps the references, since the record can be restored.

A repository applies it over the records it can read, and a remote client is one: its server doesn't check what the
client removes against its own `onDelete`. Where that has to hold, see
[Authorization](docs/deployment.md#authorization).

## Backends, decorators, transports

Each store and layer has its own subpath, so a bundle only includes what it imports.

```ts
import { RepositoryManager, InMemoryBackend, eq } from "object-repository";
import { IndexedDBBackend } from "object-repository/indexeddb";
import { SQLiteBackend, D1Backend } from "object-repository/sqlite";
import { PostgresBackend } from "object-repository/postgres";
import { MySqlBackend } from "object-repository/mysql";
import { MongoBackend } from "object-repository/mongo";
import { PolicyBackend } from "object-repository/decorators";
import { SyncBackend } from "object-repository/sync";
import { RemoteBackend, HttpTransport } from "object-repository/transport";
import { BackendAdapter, createRequestListener } from "object-repository/transport/server";

new RepositoryManager({ backend: new IndexedDBBackend() });
new RepositoryManager({ backend: new SQLiteBackend(new DatabaseSync("app.db")) });
new RepositoryManager({ backend: new D1Backend(env.DB) });           // Cloudflare D1
new RepositoryManager({ backend: new MongoBackend(mongoDb) });
new RepositoryManager({ backend: new MySqlBackend(createPool(uri)) });
// optional timeout and retries: reads and whole transactions retry, writes only time out
new RepositoryManager({ backend: new PostgresBackend(pool, { timeoutMs: 5000, retries: 3 }) });

// row- and field-level access control around any backend
const secured = new PolicyBackend(new InMemoryBackend(), {
  read:  (model, ctx) => eq("owner", ctx.identity!.id),
  write: (model, record, ctx) => ctx.identity !== null && record.owner === ctx.identity.id,
  hide:  (model, ctx) => (model === "User" && !isAdmin(ctx) ? ["email", "passwordHash"] : null)
});

// server: define the same models, then serve the store. `context` says who a request is from, and throws
// for one it can't tell (401); without it every request runs without an identity
const serverOrm = new RepositoryManager({ backend: secured });
const adapter = new BackendAdapter({ backend: secured, models: serverOrm });
createServer(createRequestListener(adapter, { context: async (req) => ({ identity: await userOf(req.headers.authorization) }) }));

// client: the same ORM over HTTP
const transport = new HttpTransport("http://localhost:3000", {
  headers: async () => ({ authorization: `Bearer ${await token()}` })
});
new RepositoryManager({ backend: new RemoteBackend(transport, capabilities) });

// offline-first replica: write locally, then reconcile() with the server
const device = new SyncBackend({ local: new IndexedDBBackend(), remote: syncTarget });
```

Each backend's driver, options, provisioning and limits are in [docs/backends.md](docs/backends.md).
Postgres and MySQL map each model to a table with one typed column per scalar field plus a JSON
overflow column. MySQL needs 8.0.17 or later; MariaDB is not supported. Mongo can adopt existing
ObjectId-keyed collections with `objectIdIdentity`. `observe()` from `object-repository/decorators`
wraps any backend to time each operation (`onOperation`, `onSlowQuery`) without losing push-down.

`BackendAdapter` validates every write a client sends against the server's models, exposes only
those models (`expose` narrows further), and refuses results over `maxRows` (default 10,000) or
`maxResultBytes` (64 MiB) so clients page. After `remote.handshake(…)`, a `patch`, `patchWhere` or `upsert` is one request that the
server runs atomically, checked against its models and policy, and a `nearest()` or an indexed `search()`
one that it answers with the hits. Authorization lives in `PolicyBackend`:
`read` is part of every query, and `write` judges a save by the record sent and the stored one it
replaces, a removal by the stored one. Authentication sets the `ctx` the transport passes in. Errors keep
their class across the wire: every library error extends `ObjectRepositoryError` with a stable `code`, and `RemoteBackend` rebuilds it, so
`e instanceof UniqueConstraintError` works locally and remotely. To put a server on the network, read
[docs/deployment.md](docs/deployment.md). Sync is covered in [docs/sync.md](docs/sync.md), and running
the WebSocket server in a Cloudflare Durable Object in
[docs/durable-object-host.md](docs/durable-object-host.md).

### Inserts and SQLite schema ownership

```ts
const { inserted } = await counters.create({ uuid: "c1", n: 0 }, { onConflict: "ignore" });
counters.queueCreate({ uuid: "c2" });  // batched with other writes until persist()
```

`create` stores its record by itself: another call's writes neither fail with it nor fail it.
`create` / `queueCreate` never overwrite an existing uuid: `onConflict: "fail"` (default) throws,
`"ignore"` resolves `{ inserted: false }`, on every engine (`capabilities.insertOnly`; a
`MultiWriteBackend` fan-out has no single answer and refuses them). The instance of one that gave way isn't the record's:
saved later, it stores what has been changed on it since, and all it has where it was given a free uuid. A unique index's violation is a `UniqueConstraintError` on every engine too —
`model` and `fields` name the index (`["uuid"]` for the primary key), the driver's error is its `cause` —
exported from the core entry. Over a `SyncBackend`, the first of two creates of one uuid stands on every
device, and any edit beats both.

SQLite and D1 store a column per scalar field, as Postgres and MySQL do ([docs/sqlite.md](docs/sqlite.md)).
`new SQLiteBackend(db, { ensureSchema: false })` issues no `CREATE TABLE`/`CREATE INDEX`, for when your
own migrations own the schema. Build the tables as provisioning would, with indexes named
`<model>_<index>`, so violations still map to `UniqueConstraintError`. A database written by
3.0.0-rc.3 or earlier must be converted first: `convertBlobTables: true`, or the SQL `sqliteColumnsSql()`
prints.

### Moving data between stores

`copyBackend(source, target, { models, batchSize, transform })` from `object-repository/decorators`
copies records between any two stores in batches, and computes what the target's `portable` indexes keep
from the records as `transform` leaves them. For a cutover, back-fill with it, then run on
`multiWriteBackend({ primary, secondaries })`, which reads from the primary and writes to all of them,
until the new store can become the primary. It is not a two-phase commit: a secondary failure rejects
after the primary has committed (re-run `copyBackend` to reconcile) unless you pass `onSecondaryError`.

### Engine differences

Results are meant to match across engines. The exceptions that can affect application code:

- A unique index over an `array()` field is refused on Mongo, which would enforce it per element.
- On Postgres/MySQL, ranges, sorts and expressions over `scalar()`, `array()` or `embedded()` columns
  run in memory. The backends' `onScan` option reports queries answered that way.
- Postgres text columns use `COLLATE "C"` (code-point order, as elsewhere). Tables created by older
  releases keep their collation until altered; see [docs/UPGRADING.md](docs/UPGRADING.md).

## Migrations

Back up first and read the `plan()`; see
[Running a migration safely](docs/MIGRATIONS.md#running-a-migration-safely).

Migrations run on every backend: a rename is `ALTER TABLE … RENAME COLUMN` on Postgres and a record
rewrite on Mongo, IndexedDB or in memory. Each runs once and is journalled in the store;
`orm.rollback()` reverts through `down`. Versioned migrations split into expand and contract phases,
so a destructive step waits until old clients are gone. Full guide: [docs/MIGRATIONS.md](docs/MIGRATIONS.md).

```ts
const orm = new RepositoryManager({ backend, schema: { schemaVersion: 7, minSupportedSchemaVersion: 5 } });

const report = await orm.migrate([
  { name: "0012_fullname", schemaVersion: 7,
    up: (m) => m.renameField("User", "name", "fullName", "text") }
]);
report.expanded;  // ["0012_fullname"]: the new field is added and back-filled
report.deferred;  // the drop, held until the floor is raised and you pass applyContracts
```

## Commands

For server-side operations that aren't CRUD (`checkout`, `sendInvite`), define typed commands and call
them over the same transport. The client imports only the command map's type.

```ts
// server.ts
import { command, requireRole } from "object-repository/transport";
import { BackendAdapter } from "object-repository/transport/server";

export const commands = {
  checkout: command({
    input: z.object({ cartId: z.string() }),   // validated on the server
    use: [requireRole("customer")],            // middleware
    handler: async ({ cartId }, ctx) => { /* … */ return receiptId; }
  })
};
new BackendAdapter({ backend, models: orm, commands });

// client.ts
import type { commands } from "./server";
const rpc = orm.commands<typeof commands>(transport);
const receiptId = await rpc.checkout({ cartId });
```

A handler refuses with `throw new CommandError("CONFLICT", "changed meanwhile", { conflicts })`: the
client's call rejects with a `CommandError` of that `code`, and `details` arrive with it. A handler that writes does so
best with a manager of its own, for its caller: `new RepositoryManager({ backend: secured, context: ctx })`. Then what it
saves before it refuses isn't stored ([docs/deployment.md](docs/deployment.md#authorization)).

The change events from a command's writes come back with its reply, so live queries and caches on the
client update as they would for a local write.

## Mongo query compatibility

`object-repository/compat/mongo` parses MongoDB query syntax into the portable expressions, so
Mongo-style queries run on any backend, SQL included. It throws on anything it can't map exactly
(`$where`, arbitrary regexes, unsupported stages).

```ts
import { mongoCollection } from "object-repository/compat/mongo";

const people = mongoCollection(repo);
await people.find({ age: { $gte: 30 }, $or: [{ city: "eu" }, { vip: true }] }).sort({ age: -1 }).limit(20).toArray();
await people.updateOne({ email }, { $setOnInsert: { email }, $set: { name } }, { upsert: true });
```

A filter or an update from a request is code, as it is to Mongo: `{ email: req.body.email }` matches any record if that is
`{ "$ne": "" }`. Check the types of what goes into one.

As in Mongo, `updateOne`, `findOneAndUpdate`, `deleteOne` and the `…Many` write a document only while it still matches, so
of several workers that claim jobs with one filter each gets a job of its own. `replaceOne` finds and then saves.
An insert of a document whose `uuid` is stored is refused, with a `UniqueConstraintError` (`code: "UNIQUE_CONSTRAINT"`) rather
than the driver's 11000; `insertMany` keeps those before it, as Mongo's ordered one does.

## Packaging

ESM with `"sideEffects": false`. The core entry contains no driver code, and no driver is bundled.

| Import from | Contents |
| --- | --- |
| `object-repository` | `RepositoryManager`, properties, expressions, queries, `InMemoryBackend` |
| `object-repository/indexeddb` | `IndexedDBBackend` |
| `object-repository/sqlite` | `SQLiteBackend`, `D1Backend` |
| `object-repository/sql` | `SqlBackend`, dialects, connection resilience |
| `object-repository/postgres` | `PostgresBackend` |
| `object-repository/mysql` | `MySqlBackend` |
| `object-repository/mongo` | `MongoBackend`, `objectIdIdentity` |
| `object-repository/decorators` | `PolicyBackend`, `observe`, `multiWriteBackend`, `copyBackend`, … |
| `object-repository/migrations` | migration types, `formatPlan`, the operation IR |
| `object-repository/sync` | `SyncBackend`, `InMemorySyncTarget` |
| `object-repository/transport` | client: `RemoteBackend`, HTTP / WebSocket / stream (NDJSON) / in-process transports, commands |
| `object-repository/transport/server` | `BackendAdapter`, `SyncTargetAdapter`, `createRequestListener`, `attachWebSocketServer`, `attachStreamServer`, `DurableObjectSocketHost` |
| `object-repository/compat/mongo` | `mongoCollection` |
| `object-repository/embedded` | core plus `SQLiteBackend` in one entry |

## Status

Version 3. The six backends, transports, policy and sync layers are implemented and tested with
the same scenarios on every engine, and so are migrations. Open work is listed in
[docs/PRODUCTION_ROADMAP.md](docs/PRODUCTION_ROADMAP.md) and [docs/REAL_WORLD_GAPS.md](docs/REAL_WORLD_GAPS.md);
[docs/UPGRADING.md](docs/UPGRADING.md) lists what an application on 2.x changes, and
[docs/STABILITY.md](docs/STABILITY.md) what later 3.x releases may change. See also [docs/CLOUD_DATABASES.md](docs/CLOUD_DATABASES.md) and [docs/DECISIONS.md](docs/DECISIONS.md).

## Developing

```bash
pnpm install
pnpm test               # vitest
pnpm test:coverage      # with coverage thresholds
pnpm test:mutation      # Stryker (slow)
pnpm typecheck          # tsc --noEmit
pnpm typecheck:fixtures # type-level tests in the fixtures
pnpm build              # tsup -> dist/
pnpm check:package      # pack, install and import every export as a consumer would; publint
pnpm docs:api           # TypeDoc -> docs/api/ (hosted: https://jsr.io/@jdachtera/object-repository/doc)
pnpm bench              # build + time common operations on each reachable engine
pnpm demo               # build + run examples/multi-backend.ts
pnpm demo:chat          # realtime chat over WebSocket
pnpm demo:stats         # aggregate push-down over HTTP
pnpm demo:web           # web demos on http://localhost:8080
pnpm demo:web:verify    # check the web demos in headless Chromium
```

`pnpm install` sets up the git hooks in `.githooks/`: a commit runs both type-checks; a push also runs
the test suite with the coverage gate. A clone from before 3.0.0-rc.10 needs one `pnpm install` more: until
then, checking out somebody else's branch runs whatever hooks that branch brings. Installing or committing
on a branch runs its code in any case, so read it first. The tests that need Postgres, MySQL or Mongo run when
`PG_URL` / `MYSQL_URL` / `MONGO_URL` point at a server and skip otherwise. The demos are described in [examples/README.md](examples/README.md).
