# Backends

One guide per store: which driver to install, what the backend builds in your database, and where the
store's limits are. Every backend runs the same models and queries and returns the same results. Where
the store can't answer part of a query itself, the library answers that part in memory, over the rows
the rest of the query narrowed to. The [README](../README.md#engine-differences) lists the few
differences an application can see.

The library imports no database driver: you install the one you use and hand the backend its client.

| Backend | Import | Driver you pass | Transactions |
|---|---|---|---|
| `InMemoryBackend` | `object-repository` | none | yes |
| `IndexedDBBackend` | `object-repository/indexeddb` | the browser's `indexedDB` (or `fake-indexeddb`) | yes (one IDB transaction) |
| `SQLiteBackend` | `object-repository/sqlite` | `node:sqlite` `DatabaseSync`, better-sqlite3 | batched (see below) |
| `D1Backend` | `object-repository/sqlite` | a Cloudflare D1 binding | batched |
| `PostgresBackend` | `object-repository/postgres` | `pg` `Pool`/`Client`, Neon, any `query(text, params)` client | yes |
| `MySqlBackend` | `object-repository/mysql` | `mysql2/promise` pool or connection | yes |
| `MongoBackend` | `object-repository/mongo` | the `mongodb` driver's `Db` | on a replica set |

Every backend creates what a model needs the first time the model is used: tables or collections,
columns, and the declared indexes. A change to a model that already holds data goes through a
migration ([MIGRATIONS.md](MIGRATIONS.md)). A new unique index is gated the same way: the library
refuses to build it over rows that would violate it.

### An index declared otherwise than it was built

An index is known by its name. Where the database has one of that name that isn't what the model declares now
(`index: true` turned `unique: true`, other fields or another order of them, another `where`,
`caseInsensitive`), a start of the application does this:

| In the database | Declared | At the start |
|---|---|---|
| plain | unique | The unique index takes its place. Where records share a value it can't: the plain one stays, `onProvisionError` hears of it, and duplicates go on being stored until they are removed and the application starts again. (On Mongo, which has always refused this, the model's writes fail until then.) |
| unique | plain, or unique over something else | Nothing is changed, and `onProvisionError` names the index, the difference and the migration to write (`dropIndex`, then `addIndex`). An older build of the application that is still running may rely on the constraint. (On Mongo the model's writes fail where the declared one is unique.) |
| plain | plain over something else | Reported in the same way. Queries read without it. |

IndexedDB rebuilds any of them when it opens the database: the application there is one build at a time.

An index declared under a new name is a new one, and the old one stays until a migration drops it. Mongo doesn't build
the same index twice: there the old one goes on serving under its name, which `onProvisionError` says, and a migration's
`dropIndex` of the old name builds it under the new one.

The unique index is built before the plain one goes, in one transaction on Postgres, SQLite and D1 and one
`ALTER TABLE` on MySQL. As with every unique index the library builds, writers of the table wait for it. Processes
that start together build it once. For a large table, do it yourself beforehand: on Postgres `CREATE UNIQUE INDEX
CONCURRENTLY` under another name, then drop the plain one and rename the new one to `<model>_<index>`. An index that
is as declared isn't touched. A database without a catalog the library can read (pg-mem) isn't checked.

## In memory

```ts
import { RepositoryManager, InMemoryBackend } from "object-repository";
const orm = new RepositoryManager({ backend: new InMemoryBackend() });
```

The reference implementation: every other backend is tested against its answers. Data lives in the
process and is gone when it exits. Use it for tests, prototypes and as a cache layer. Every query is a
scan over the model's records.

`search(query, { index })` and `nearest()` compare in the process, as on every engine without a search of
its own: see [Search without an engine's own index](#search-without-an-engines-own-index).

## IndexedDB (browser)

```ts
import { IndexedDBBackend } from "object-repository/indexeddb";
const orm = new RepositoryManager({ backend: new IndexedDBBackend({ name: "app" }) });
```

- **Options:** `name` (the database name), `factory` and `keyRange` (inject `fake-indexeddb` in Node tests).
- **Provisioning:** one object store per model, with an IDB index per declared index. A new model or
  index bumps the database version, so an `upgradeneeded` runs. Another open tab blocks it until that
  tab closes its connection. A `persist()` that fails for that reason (`SchemaUpgradeBlockedError`) is written
  by the next one. A `create()`, a `patch()` or another write that is stored at once isn't: make it again. A
  transaction that fails so is rolled back.
- **Writes:** a save of a loaded record sets the fields that changed, so two tabs can each edit one of their own.
- **Queries:** records named by uuid are read by their keys, and a filter on an indexed field becomes a key
  range; the rest of the filter, the sort and the paging run in memory over what was read.
- **Search:** a `portable` text index is a multi-entry index over each record's words, so `search(query, {
  index })` reads only the records holding them. `nearest()` compares in the browser.
- **Limits:** the browser's storage quota. A tab cannot see another tab's writes until it reads again, and
  its live queries don't hear of them. With a `SyncBackend` in each tab they do, once a write has been synced
  ([sync.md](sync.md#guarantees--limits)).

## SQLite and D1

See [sqlite.md](sqlite.md): column layout, `ensureSchema: false` for schemas you own, `maxParams`
(D1 binds at most 100 parameters), and converting a database written by 3.0.0-rc.3 or earlier.

- **Transactions:** SQLite and D1 have one connection and no interactive transaction, so
  `orm.transaction` collects the callback's writes and commits them as one batch (sqlite.md has the details).
- **Search:** a `text` index is an FTS5 table, which `search(query, { index })` reads through. `nearest()`
  compares in the process.
- **Limits:** D1 returns every integer as a JavaScript number, so a `bigint()` past 2^53 fails to read
  instead of being rounded.

## Postgres

```ts
import { Pool } from "pg";
import { PostgresBackend } from "object-repository/postgres";
const orm = new RepositoryManager({ backend: new PostgresBackend(new Pool({ connectionString }), { timeoutMs: 5000, retries: 3 }) });
```

- **Driver:** anything with `query(text, params) => { rows }`. With a `Pool`, a transaction checks
  out one connection. One whose `ROLLBACK` fails too (`pg`'s `query_timeout` gives up on it as on any other
  statement) is closed rather than given back, since the next caller's writes would be part of what is open on it.
- **One connection instead of a pool** (a connected `Client`, or `{ query }` over one): the library's
  transactions take turns on it. While your own `BEGIN` is open on it, what the library writes is part of
  your transaction, committed or rolled back with it, and a write that fails takes back its own statements
  alone (a savepoint). So library writes and your own SQL can be one transaction. Don't open or end one while a
  call of the library's is still running. A read made beside a transaction sees what that has written so far, there
  being one connection: for concurrent requests, use a pool.
- **Options:**
  - The second argument, `{ timeoutMs, retries }`, adds a per-call timeout. Reads and whole
    transactions retry; a write only times out, because retrying it could apply it twice.
  - The third argument takes `SqlBackendOptions`:
    - `uniquePreCheck` checks unique keys before writing, for a friendlier error;
    - `onScan` reports the queries answered in memory;
    - `ensureSchema: false` issues no DDL.
- **Provisioning:** each model is a table in `current_schema()`. It has one typed column per scalar
  field and a `_extra` JSON column for the rest. Text columns are `COLLATE "C"`, so text sorts by code
  point, as on every other engine. Postgres can't index a text longer than about 2,700 bytes compressed, nor the
  words of a very long one: where such a value is stored already, a plain or `text` index declared over the field later
  isn't built. `onProvisionError` hears of it, and queries read without it. (A unique index fails instead.)
  A `vector()` is a `vector(n)` column where pgvector is there when it is
  added, else text ([VECTOR_SEARCH.md](VECTOR_SEARCH.md)). Indexes are named `<model>_<index>`. A partial unique index's `where`
  becomes the index's `WHERE`.
- **Queries:** pushed down to SQL:
  - filters, sorts, keyset paging and counts;
  - grouped aggregates, windows and `topPerGroup`;
  - JSON tests (`exists`, `size`, `contains`);
  - an uncorrelated `existsIn` over two columns, as `EXISTS (…)`; `join` as one `JOIN`; `recurse` as one
    `WITH RECURSIVE`.
  The rest runs in memory over the narrowed rows (see `onScan`). Beside such a condition, one that computes a
  number runs there too: the database fails where it is out of range, on rows the other leaves out as well.
  A `text` index is a GIN index over the fields' `tsvector`, which `search(query, { index })` reads through
  (`language` picks the text search configuration; `simple`, without stemming, by default). `nearest()` runs in the database where the
  `vector` extension (pgvector 0.5 or later) is installed or can be created; a `vector` index is HNSW.
  Where the column still has another type than the field is declared with (`bigint`, say), neither index can
  be built: `onProvisionError` hears of it, and searches read the matching records until a migration has
  changed the column.
- **Limits:** a value in `_extra` or in an `array()`/`embedded()` column is JSON text, so a range or a
  sort over it runs in memory. Declare a column for a field you sort or range over. A text in such a value that was
  cut inside an emoji is stored with U+FFFD for the half character, as the driver writes it in a text column (on
  MySQL and SQLite too).
  What records hold under a field's name from before it was declared stays in `_extra` (on MySQL and SQLite too): reads
  show it, filters and sorts take the field for empty. A record's goes into the column when the field is written, or
  `_extra` is: with a relation, an undeclared field or a field that is cleared.

## MySQL

```ts
import { createPool } from "mysql2/promise";
import { MySqlBackend } from "object-repository/mysql";
const orm = new RepositoryManager({ backend: new MySqlBackend(createPool({ uri })) });
```

- **Version:** MySQL 8.0.17 or later (for `MEMBER OF`). MariaDB is not supported.
- **Authentication:** MySQL 8's default `caching_sha2_password` over a connection without TLS needs the
  server's RSA key, and mysql2 3.27 and later refuse to fetch it unless told to. Connect over TLS (`ssl`),
  pass the key (`serverPublicKey`), or, for a local server, `allowPublicKeyRetrieval: true` (or
  `?allowPublicKeyRetrieval=true` in the URL).
- **`sql_mode`:** mysql2 writes values into the text of a statement, and goes by `NO_BACKSLASH_ESCAPES` from 3.27 on. With
  an older one, or another driver that writes them so, keep that mode off: a value could end its own quotes.
- **Options:** the same as Postgres.
- **One connection instead of a pool:** as on Postgres, a write joins the transaction you have open on it. DDL
  commits it, though, so let `await orm.ready()` finish before you open one.
- **Provisioning:** the same layout as Postgres, with `longtext` for JSON columns.
  - DDL is not transactional on MySQL. A migration's phases each commit on their own, and an
    interrupted one resumes from its journal ([MIGRATIONS.md](MIGRATIONS.md)).
  - Text columns use `utf8mb4_0900_bin`: text compares and sorts by code point, as on the other engines,
    so `"a"` and `"A"` are different unique keys. Declare `caseInsensitive: true` on the index to treat
    them as the same key.
- **Sorting:** MySQL sorts by no text longer than its `sort_buffer_size` (256 KB unless set). Where one is stored, a
  sort by that field reads the rows of the filter and sorts them in the process; raise the setting if your texts are
  that long.
- **Search:** there is no push-down to MySQL's own full-text search: `search(query, { index })` goes
  through the word lists of a `portable` text index. `nearest()` compares in the process.
- **Limits:** the backend reads `DOUBLE` and `BIGINT` exactly, working around mysql2's rounding.
  MySQL has no partial indexes: a partial unique index is emulated with key parts that are `NULL`
  where its predicate doesn't hold, and a `NULL` key is never a duplicate. A value nested deeper than 100 levels
  in an `array()`, `embedded()` or undeclared field is refused, since MySQL couldn't read the column after.

## Mongo

```ts
import { MongoClient, Decimal128 } from "mongodb";
import { MongoBackend } from "object-repository/mongo";
const client = await new MongoClient(url).connect();
const orm = new RepositoryManager({ backend: new MongoBackend(client.db("app"), undefined, { decimal128: Decimal128 }) });
```

- **Options**, the third argument (the second is the `MongoIdentity`, uuids by default):
  - `transactions`: a persist of several records runs as one multi-document transaction. It defaults to
    whether the server is a replica set or a sharded cluster; a standalone server has none, and the
    backend then puts back what it had written when a persist fails, the last write first.
  - `uniquePreCheck`: check unique keys before writing, for a friendlier error.
  - `decimal128`: the driver's class, needed for `decimal()` fields.
- **Provisioning:** one collection per model, keyed by `uuid` under a unique sparse index (`uuid_1`), with an
  index per declared index. A
  unique index takes a partial filter on the field's type, so records without the field don't collide.
  To use an existing collection keyed by ObjectId, see `objectIdIdentity`.
  A `caseInsensitive` unique index is over a folded copy of the value, which every write keeps in the document. The start
  that first builds one gives the documents that are there theirs: it reads the whole collection, and the model's writes
  wait. For a large one, let a migration's `addIndex` do it before the application starts. A build of the application
  from before the index writes no copies, so the index doesn't see its records: stop those first.
- **Writes:** a save of a loaded record sets the fields that changed. Any other save (a new instance over an
  existing uuid, a sync, a copy) replaces the document, except for its `_id`.
- **Queries:** filters, sorts, paging, counts, aggregates and windows run as `find` or aggregation
  pipelines. A condition with no Mongo form is checked in memory over the rows the rest narrowed to, and so are
  the computed ones beside it.
- **Search:** a `text` index is Mongo's text index, which `search(query, { index })` reads through as
  `$text` (one text index per collection: the first declared is built, and any other is searched the portable
  way and reported through `onProvisionError`). `nearest()` compares in the process. `$text` can't require several words, so each is searched for by itself, in one
  aggregation, and what all of them find is kept.
  - Words match in any form their `language` gives them, and its stop words are ignored. Without a `language`
    that is English, Mongo's default; `language: "none"` matches words as they are. A record's own `language`
    field changes nothing. (An index that 3.0.0-rc.9 or earlier built takes it for the language of the text, and
    Mongo refuses one it doesn't know, such as `"de-DE"`. A model with such a field is told so through
    `onProvisionError`: drop the index and add it again in a migration.)
  - A `"phrase"` is its words in a row, whatever stands between them: Mongo looks for the words, and the records it
    finds are read in turn and compared here, until the `limit` is reached.
  - An underscore, or a sign such as `€` or an emoji right at a word, is part of the word.
- **Limits:**
  - A unique index over an `array()` field is refused, because Mongo would enforce it per element.
  - TTL expiry (`expiresAt`) is the server's background job, which runs about once a minute.
  - Services with only partial Mongo compatibility (DocumentDB, Cosmos DB, Firestore) are listed in
    [CLOUD_DATABASES.md](CLOUD_DATABASES.md).

## Search without an engine's own index

Where a backend's section names no search of the engine's own, matching records are read and compared in the
process. Two index options keep that cheap, each a stored field the library writes with the record:

- `text: true, portable: true` keeps a record's words, so only records holding the query's words are read;
- `vector: { metric, portable: "compact" }` keeps a small copy of each vector, so full vectors are read
  only for the best candidates.

`nearest()` refuses to compare more than 20,000 full vectors, or 200,000 with the compact copies (`maxScan`
raises it). [VECTOR_SEARCH.md](VECTOR_SEARCH.md) has the details, and how to add an index to stored data.

## Over the network, and around any backend

- `RemoteBackend` runs the same API over HTTP or a WebSocket against a server's `BackendAdapter`
  ([deployment.md](deployment.md)). `SyncBackend` keeps an offline replica ([sync.md](sync.md)): filters,
  sorting, paging, counts, aggregates and searches run in its local store.
- Decorators wrap any backend and keep its push-down (aggregates, windows, joins, text and vector search):
  - `PolicyBackend` for access rules. A join, a semi-join or a recursion reads each model under its own
    rules, so those run as separate reads;
  - `observe()` for timings;
  - `HooksBackend`, whose `beforeSave` may change the record; the saved instance takes what was stored. A
    patch or an upsert is read and saved, so that the hooks see it. Two at once can interleave, but for patches over a
    `SyncBackend`. A save that changes nothing runs none. What a hook
    saves itself (an audit line) goes with the write it runs for: stored with it, or not at all. A `before…` hook has to be
    done when it returns: an `async` one, whose refusal would come too late, is an error. What an `async` `after…` hook
    fails with is logged;
  - `multiWriteBackend` for cutovers, with `copyBackend` to back-fill. Reads and searches are the primary's.

## Measuring

`pnpm bench` times the common operations on each engine it can reach: inserts, `get`, filtered and
sorted reads, keyset pages, counts, aggregates, patches, `join`, `nearest()` and `search()` through an index,
and sync (push, pull and a round trip, with the engine as the server's store). It always runs in memory and on
SQLite, and adds Postgres, MySQL and Mongo when `PG_URL`, `MYSQL_URL` or `MONGO_URL` is set. Compare
runs on the same machine; the numbers aren't portable across machines.
