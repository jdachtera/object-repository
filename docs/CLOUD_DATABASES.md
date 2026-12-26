# Cloud databases

Which managed cloud databases work with which backend, what to set up, and the known limits.

Library behaviour below was read from the code. Vendor limits (parameter caps, row caps, token
lifetimes) come from research notes written in December 2026 and were mostly not checked against the
vendors' current documentation, so confirm them before relying on them.

## 1. Compatibility

| Database | Status | Backend | The one thing to know |
|---|---|---|---|
| MongoDB Atlas | Works | `MongoBackend` | The target `MongoBackend` was written for. |
| Aurora PostgreSQL, RDS for PostgreSQL | Works | `PostgresBackend` + `pg` | IAM tokens expire: give `pg` a password callback. |
| Cloud SQL for PostgreSQL, AlloyDB, PlanetScale Postgres, Azure Database for PostgreSQL | Works | `PostgresBackend` | Run migrations on the direct endpoint, not through the pooler. |
| Aurora MySQL v3, RDS / Cloud SQL for MySQL 8.x | Works | `MySqlBackend` + `mysql2` | Needs MySQL 8.0. On 5.7-compatible engines, renames and window queries fail. |
| Neon | Works | `PostgresBackend` + `pg` or Neon's WebSocket `Pool` | Don't wrap the HTTP `neon()` function: transactions would silently lose atomicity. |
| Supabase | Works, with care | `PostgresBackend` | Tables are created without Row Level Security. |
| Cloudflare D1 | Works | `D1Backend` | No interactive transactions. |
| CockroachDB | Needs a library option | `PostgresBackend` | v24.3 refuses the tables the library makes: it doesn't know their `COLLATE "C"`. |
| PlanetScale (Vitess MySQL) | Works, with caveats | `MySqlBackend` + `mysql2` over TLS | Filters that don't push down read the whole table and hit Vitess's row cap. |
| Turso / libSQL | Needs a small adapter | `SQLiteBackend` | Map `rowsAffected` to `changes`; supply `batchWrite`. |
| Amazon DocumentDB, Firestore with MongoDB compatibility | Needs a library option | `MongoBackend` | Unique indexes use a `$type` partial filter these services reject. |
| Azure DocumentDB (Cosmos DB for MongoDB vCore) | Probably works; test first | `MongoBackend` | One text index per collection. |
| Azure Cosmos DB for MongoDB (RU-based) | Only for schemas fixed up front | `MongoBackend` | Unique indexes only on empty collections; throttling needs retries. |
| AWS DynamoDB | New backend needed | none | See [section 6](#6-dynamodb). |
| Google Firestore (native), Azure Cosmos DB for NoSQL | New backend needed | none | See section 5. |
| Google Cloud Spanner (PostgreSQL interface) | New dialect variant | `SqlBackend` | No DDL inside transactions. |
| Azure SQL Database | New T-SQL dialect | `SqlBackend` | Use Azure's managed Postgres or MySQL instead. |

## 2. Why some databases fit and others don't

A backend must apply `where`, `order` and paging itself; the Repository never filters a backend's
result. Engines that speak the Postgres or MySQL 8 dialect reuse `SqlBackend`, which compiles nearly
the whole query AST to SQL. Engines that speak the MongoDB wire protocol reuse `MongoBackend`, and are
blocked mostly by index options. Anything else needs a new backend: it can narrow candidates natively
and re-run the shared in-memory `scan()` over them, as `IndexedDBBackend` does, so correctness is easy
and speed depends on how much the store can narrow.

## 3. Works today

### 3.1 Managed PostgreSQL

`new PostgresBackend(new Pool({ connectionString }))`. Filters, sorts, paging, counts and grouped
aggregates push down to SQL.

- **Use a client with `connect()`.** Transactions run BEGIN and COMMIT on a checked-out connection. A
  client without `connect()` sends them through `query()`, which is atomic only if that client keeps
  one session. Neon's HTTP `neon()` does not; use `pg` or Neon's WebSocket `Pool`/`Client`.
- **Schemas.** The catalog probes look only in `current_schema()`. Put the schema that holds your
  tables first on the `search_path`, or the library creates new, empty tables. A same-named table in
  another schema (Supabase's `auth.users`) is not mistaken for the model's table.
- **Restricted DDL.** If provisioning fails for any reason other than "already exists", `ready()` and
  every operation on that model reject until the DDL succeeds. On a service that restricts DDL, create
  the schema through its own process.
- **Poolers.** Neon's `-pooler` endpoint, Supabase's Supavisor (port 6543) and PlanetScale Postgres's
  port 6432 are transaction-mode poolers. Runtime transactions work through them; run migrations over
  the direct endpoint.
- **IAM authentication** (Aurora/RDS, Cloud SQL and AlloyDB connectors). Tokens are short-lived (15
  minutes on RDS), so pass `pg` a password callback rather than a fixed token.
- **Failover.** Turn on the `resilience` option. Its default retryable codes are Postgres 08xxx and
  57P01, socket errors, and MySQL's `PROTOCOL_CONNECTION_LOST`, `ER_LOCK_DEADLOCK` and
  `ER_LOCK_WAIT_TIMEOUT`. They do not include 40001.
- **Supabase.** Tables are created with plain SQL and RLS off. On projects that expose `public` to the
  Data API, they are readable and writable with the anon key until you enable RLS or revoke the grants.
- **CockroachDB.** Tried with v24.3: it refuses the library's own `CREATE TABLE` (`invalid locale C`), because text columns
  are declared `COLLATE "C"` and there is no option to leave that out. What else is to be known once there is one:
  `transactionalDdl` is `true` for every non-MySQL dialect, and the migration runner
  puts DDL and the journal insert in one transaction; CockroachDB doesn't make schema changes in
  explicit transactions fully atomic. Keep one schema change per migration. Column type changes need
  an experimental setting and can't run in a transaction, so `retypeField` may fail. Pass an
  `isRetryable` that adds SQLSTATE 40001 so contended transactions are retried.

### 3.2 Managed MySQL 8

`MySqlBackend` with a `mysql2/promise` pool.

- **MySQL 8.0 is required:** `RENAME COLUMN` for `renameField`, window functions for `windowed()`
  (no fallback), and `utf8mb4_0900_bin` (8.0.17) plus functional key parts (8.0.13) for unique indexes
  over text and JSON and for partial unique indexes. MariaDB and 5.7-compatible engines (Aurora MySQL
  v2) lack them.
- **DDL commits implicitly.** The library handles this (`transactionalDdl: false`).
- **PlanetScale (Vitess).**
  - A filter the SQL compiler can't push down reads every row the compilable part of the filter
    allows (the whole table if none) and finishes in memory. Vitess caps a query at 100,000 rows and a
    transaction at 20 seconds, so such queries, large persists and migration phases can fail on big
    tables.
  - Branches with safe migrations reject direct DDL. Create the schema through deploy requests and
    don't rely on auto-provisioning or `migrate()` DDL there.
  - Use `mysql2` over TLS. The `@planetscale/database` driver doesn't match `MySqlConnection`, and its
    errors may lack mysql2's `errno`, which some error handling depends on.

### 3.3 MongoDB Atlas

`MongoBackend` with the official driver.

- **TTL indexes fire.** Dates are stored as epoch ms, which TTL ignores, so each write keeps a BSON
  date copy under `__ttl.<field>` and the TTL index is built over it. Every process writing the model
  must run a version that keeps that copy.
- **Persist is all or nothing.** On a replica set or sharded cluster, Atlas included, a persist runs
  as one multi-document transaction; on a standalone server the backend undoes what it wrote when a
  write fails.
- **Change feed and text.** The change feed is process-local. `search(query, { index })` reads through
  a declared text index with `$text`; filters such as `includesText` compile to `$regex`.

### 3.4 Cloudflare D1

`D1Backend`, a `SQLiteBackend` preset. `persist()` is atomic through `db.batch`.

- **Parameter limit.** D1 allows 100 bound parameters per query. An `in`/`nin` list binds as one JSON
  parameter read back with `json_each`, so long lists and relation loads fit. One string value is
  capped at 2 MB, about 50,000 uuids in one list.
- **No interactive transactions.** Manager transactions only batch writes (one that a concurrent write has
  overtaken is refused). Two `upsert()` calls at once that find no record both insert one: match by `uuid`, or
  make the key `unique`. Databases are capped at 10 GB.

## 4. Works with small changes

| Target | Change | Size |
|---|---|---|
| Turso / libSQL | An adapter onto `@libsql/client`: map `rowsAffected` to `changes` (otherwise `insert: 'ignore'` reports nothing saved and `patchMany` returns 0), and supply `batchWrite` via `client.batch(stmts, 'write')` (otherwise BEGIN and COMMIT are separate calls). `upsert()` stays non-atomic, as on D1. | about 1 day |
| DocumentDB, Firestore with MongoDB compatibility, Azure DocumentDB, Cosmos DB for MongoDB | A `MongoBackend` option to turn off the automatic partial filter on unique indexes | about 1 day |
| the same services | A suite that checks each service's error codes (11000, 85, 86, `IndexNotFound`) and the aggregation operators the backend uses (`$expr`, `$toDate`, `$dateToString` with a time zone, `$switch`, `$split` and `$replaceAll` for a number in a `concat`, pipeline updates). An unsupported operator throws; it doesn't fall back. | 1–2 days per service |
| CockroachDB | An option to leave out `COLLATE "C"` (its texts are in byte order anyway), and to override `capabilities.transactionalDdl` | about 1 day |
| PlanetScale serverless driver | A `SqlExecutor` around `@planetscale/database` that maps its errors to mysql2 `errno` values | 1–2 days |

**MongoDB-compatible services.** `MongoBackend` gives every unique, non-sparse index without an
explicit `where` a `partialFilterExpression` of `{ field: { $type: [non-null types] } }`, so a missing
or null value isn't enforced, as in SQL. DocumentDB doesn't accept `$type` there, and Firestore's
MongoDB compatibility doesn't support partial indexes, so `registerModel` fails on both. Until the
option exists, declare unique indexes `sparse: true`: that skips the filter, but two explicit `null`s
then collide.

- **Cosmos DB for MongoDB (RU-based).** A unique index can be created only on an empty collection, so
  declare every unique index before data arrives; a unique `addIndex` on a populated model fails.
  Throttling surfaces as error 16500 and `MongoBackend` has no retry wrapper (`resilientExecutor` is
  SQL-only): enable Server Side Retry or wrap the driver. Multi-field sorts need a matching compound
  index. Prefer the vCore service (Azure DocumentDB).
- **Firestore with MongoDB compatibility.** Indexes over arrays need multikey enabled at creation,
  which `MongoBackend` never requests. Test `contains`/`any` over array fields.
- **Azure DocumentDB.** Partial unique indexes are enforced only under some filter conditions: test
  that duplicates are rejected. As on Mongo, only one text index per collection is allowed: of two `text: true`
  indexes the first declared is built.

## 5. Needs a new backend or dialect

A new backend implements `query`, `queryUuids`, `save`, `remove`, `persist`, `changes` and
`discardPending`, plus `SchemaAwareBackend.registerModel` (the only way unique constraints reach a
store) and `LeasingBackend` (a compare-and-set for the migration lease). `CheckingBackend` (`queueCheck`) lets a
`PolicyBackend` hold a write to the record it was judged by. Everything else has a
Repository fallback. `IndexedDBBackend` is the structural template, `MongoBackend` the template for an
injected cloud client, and `InMemoryBackend` the semantics to match. A new backend joins the
migration conformance, property and crash suites, the fixture engines list
(`src/testing/engines.testutil.ts`) and the repository suites.

- **Firestore (native).** `!=` and `not-in` skip documents that lack the field, while the library
  matches them (and sync's tombstone filter depends on that), so don't push those down. Composite
  indexes can't be created from the client: fall back to a full read on `FAILED_PRECONDITION`. No
  substring or case-insensitive matching; aggregation is count, sum and average only. Transactions
  can't read their own writes. Uniqueness needs guard documents.
- **Cosmos DB for NoSQL.** Its query language covers most of the AST, so push-down would be good.
  Compile `!=` as `(NOT IS_DEFINED(c.x) OR c.x != @v)`. Unique keys are set only at container creation
  and are scoped to one partition, so global uniqueness needs guard items. A transactional batch is one
  partition, 100 operations and 2 MB, so a persist across models isn't atomic.
- **Cloud Spanner (PostgreSQL interface).** Spanner doesn't support DDL in transactions (PGAdapter's
  docs), while the migration runner wraps DDL and the journal insert in one; the variant needs its own
  dialect name and capability. `ON CONFLICT DO UPDATE` must set every inserted column, but
  `SqlBackend` sets only the changed ones. Commits have a mutation cap, and aborted transactions must
  be retried.
- **Azure SQL Database.** `SqlBackend` treats every non-MySQL dialect as Postgres syntax. T-SQL needs
  MERGE, `OFFSET … FETCH`, JSON_VALUE, `bit` for booleans and bounded `nvarchar(n)` index keys. Azure's
  managed Postgres and MySQL work today.

## 6. DynamoDB

DynamoDB needs a backend of its own: PartiQL has no DDL, aggregates, OFFSET or ad-hoc ORDER BY, so
`SqlBackend` can't target it. A prototype outside the repository met the backend contract against
DynamoDB Local; making it correct is estimated at 10–14 engineer-weeks. It fits apps whose reads are
mostly by id, through relations, or by equality on a declared field. Any other filter, sort or
aggregate is a full-table Scan.

The hard parts:

- **Transaction size.** TransactWriteItems allows 100 actions and 4 MB. A persist costs one action per
  record plus one per unique value, so about 25 records with three unique fields. The core needs a
  "max records per persist" capability so the migration runner and `copyBackend` size their pages
  (default `batchSize` is 500); larger units of work must be refused, not split.
- **Indexes.** Indexes become GSIs over shadow attributes (a GSI key can't be null, boolean, `''` or
  nested). GSI reads are eventually consistent, so index hits must be re-fetched with a consistent
  read, and the migration journal must never be read through a GSI. Index plans and backfill state
  must be stored in the database so every process, including ones that never called `define()`,
  writes the same shadows.
- **Unique constraints** need a sentinel table written in the same transaction, backfilled when a
  unique index is added.
- **Atomic patches** on indexed fields must update the shadow in the same expression; other ops need a
  revision-conditioned retry loop.
- **Value limits.** Items are capped at 400 KB, numbers at about 1e-130 to 1e126, nesting at 31 levels,
  and empty map keys are rejected; each needs a clear error.

Before building, decide: whether the app may create tables at runtime or tables come from
infrastructure-as-code; whether a unit of work over the cap fails or commits in chunks; which lookups
must be strongly consistent; how range-only filters and sorts are indexed; and whether a cross-process
change feed (DynamoDB Streams) is in scope. Test against real AWS: DynamoDB Local reproduces neither
GSI lag, nor transaction conflicts, nor throttling.
