# Cloud databases for object-repository

**Question:** could object-repository use cloud databases like DynamoDB?
**Date:** 2026-12-06. File and line references are to commit `2200c2e`.
**Basis:** a reading of the backend contract and the existing backends, a research pass over 21 cloud databases, a DynamoDB backend spike run against DynamoDB Local 3.3.2, and an independent review of that spike. The spike was written outside this repository.

## Summary table

| Database | Verdict | Through | The one thing to know | Vendor facts |
|---|---|---|---|---|
| MongoDB Atlas | Works today | `MongoBackend` + `mongodb` driver | The reference target for MongoBackend. TTL indexes fire (over a BSON date copy the backend keeps), and a persist that spans models is one multi-document transaction on a replica set. | unverified |
| Aurora PostgreSQL, RDS for PostgreSQL | Works today | `PostgresBackend` + `pg` Pool | This is real Postgres. The catalog probes look only in `current_schema()`, and IAM tokens expire, so use a password callback. | unverified |
| Cloud SQL for PostgreSQL, AlloyDB, PlanetScale Postgres, Azure Database for PostgreSQL flexible server | Works today | `PostgresBackend` | Run migrations on the direct endpoint, not through the pooler. | unverified |
| Aurora MySQL v3, RDS for MySQL 8.0/8.4, Cloud SQL for MySQL 8.x | Works today | `MySqlBackend` + `mysql2` | Needs MySQL 8.0 semantics. On 5.7-compatible engines, renames and window queries throw. | unverified |
| Neon | Works today; the driver choice matters | `PostgresBackend` + `pg` or Neon's WebSocket `Pool`/`Client` | Don't wrap the HTTP `neon()` function. BEGIN and COMMIT would go out as separate requests, and atomicity would be lost silently. | unverified |
| Supabase | Works today, with care | `PostgresBackend` | Tables go in `current_schema()`, so a model named like one of Supabase's own tables in another schema (`auth.users`) gets its own table. Tables are created without RLS. | unverified |
| Cloudflare D1 | Works today | `D1Backend` | An `in` list binds as one `json_each` parameter, so relation loads and long lists fit the 100-parameter limit; one string value is capped at 2 MB (about 50,000 uuids). | unverified |
| CockroachDB | Works at runtime; migrations need care | `PostgresBackend` | The library assumes transactional DDL. Pass an `isRetryable` that adds SQLSTATE 40001. | unverified |
| PlanetScale (Vitess MySQL) | Works, with caveats | `MySqlBackend` + `mysql2` over TLS | Filters the SQL compiler can't push down fall back to `SELECT *`, which hits a per-query row cap on large tables. Safe-migration branches reject runtime DDL. | unverified |
| Turso / libSQL | Small adapter (about 15 lines) | `SQLiteBackend` | Map `rowsAffected` to `changes`, and supply `batchWrite` via `client.batch(..., 'write')`. | unverified |
| Amazon DocumentDB | Small library option | `MongoBackend` | The automatic `$type` partial filter on unique indexes is rejected, so `registerModel` throws. | unverified |
| Firestore with MongoDB compatibility | Small library option | `MongoBackend` | Partial indexes are unsupported, so it fails the same way. Multikey must be enabled when an index is created. | unverified |
| Azure DocumentDB (Cosmos DB for MongoDB vCore) | Probably works; test first | `MongoBackend` | Check that the partial unique index really rejects duplicates. Only one text index is allowed per collection. | unverified |
| Azure Cosmos DB for MongoDB (RU-based) | Only for schemas fixed up front | `MongoBackend` | Unique indexes can be created only on empty collections, so a unique `addIndex` on a populated model fails. Throttling (16500) needs a retry layer. | unverified |
| **AWS DynamoDB** | **New backend needed (spike exists)** | none | Feasible. Reads by key are cheap, everything else is a full-table Scan, and a transaction holds at most 100 actions / 4 MB. About 10–14 engineer-weeks. | limits observed on Local; docs unverified |
| Google Firestore (native) | New backend needed | none | `!=` and `not-in` skip documents that lack the field. Composite indexes can't be created from the client. Transactions can't read their own writes. | unverified |
| Azure Cosmos DB for NoSQL | New backend needed | none | The query language covers most of the AST. Unique keys can be set only at container creation and are scoped to one partition. | unverified |
| Google Cloud Spanner (PostgreSQL interface) | New SQL dialect variant | `SqlBackend` + PGAdapter | No DDL inside transactions (verified). `ON CONFLICT` must SET every inserted column. | 1 verified, rest unverified |
| Azure SQL Database | New T-SQL dialect | `SqlBackend` + an mssql executor | Neither existing dialect fits: it needs MERGE, OFFSET/FETCH and JSON_VALUE. Azure's managed Postgres and MySQL work today instead. | unverified |

**Tags used in this document:**
- **[code]**: read in this repository; file:line is given.
- **[Local]**: observed in the spike against DynamoDB Local 3.3.2 (AWS's emulator), not on real AWS.
- **[verified]**: confirmed against the vendor's page when this was written. Only one claim reached this status.
- **[unverified]**: a vendor fact from research notes. The vendor page could not be fetched when this was written, so treat the fact as a lead to check, not as established (section 7).

## 1. Short answer and recommendation

- **If the goal is "run on a managed cloud database", you can do it today with no code.** Use one of the "works today" rows. On AWS, that means Aurora PostgreSQL or RDS for PostgreSQL through `PostgresBackend`. Every query feature is pushed down to SQL, and persist and migrations stay atomic.
- **A week of small library changes widens that list.** The changes are a MongoBackend option for the unique-index partial filter, a Turso preset and a CockroachDB capability override (section 4). Schema-qualified Postgres catalog probes and single-parameter `in` lists for D1 are done. With them, DocumentDB, Firestore's MongoDB compatibility, Supabase and Turso move into the "works" column with fewer caveats.
- **DynamoDB is possible but needs its own backend.** No existing backend can target it. A spike (`DynamoBackend.ts`, 1,502 lines) shows the contract can be met. It passes CRUD, indexed filters, unique constraints, races, leases, relations and migrations on DynamoDB Local. The review, however, found seven high-severity ways it silently returns wrong data or loses writes, so it is not shippable as is. Section 6 gives the corrected design. Building it to the repository's quality bar is about **10–14 engineer-weeks**, plus a small real-AWS test stage.
- **Choose DynamoDB only if all three of these hold:**
  - The app's reads are mostly by id, through relations, or by equality on a declared field (tenant, owner, status, email).
  - The team accepts eventually consistent index queries and units of work capped at about 100 writes (fewer with unique fields).
  - Reporting and search go to another store.

  Every other read pattern costs a full-table Scan.

## 2. Why some databases fit and others don't

A backend implements a small contract: `query`, `queryUuids`, `save`, `remove`, `persist`, `changes`, `discardPending`, plus optional interfaces. There is no central query planner. The Repository passes the `QueryPlan` straight to `backend.query` and never filters the result afterwards (Repository.ts:737-745) [code]. Each backend must therefore apply `where`, `order` and `paging` itself.

That one fact decides the landscape:

- **Engines that speak the Postgres or MySQL 8 dialect** reuse `SqlBackend`, which compiles nearly the whole AST to SQL.
- **Engines that speak the MongoDB wire protocol** reuse `MongoBackend`. They are blocked mostly by index options, not by queries.
- **Everything else needs a new backend.** Correctness is reachable from day one, because a backend can fetch a superset of candidates and re-run the shared in-memory engine `scan()` (util/scan.ts:14-19). That is exactly what the IndexedDB backend does: "Push-down only narrows; re-apply the full filter, then order + page" (IndexedDBBackend.ts:131-147) [code]. What a native store adds is speed. Whatever it can't narrow, it pays for in reads.

## 3. Works today, with no library code

### 3.1 Managed PostgreSQL

**Applies to:** Aurora PostgreSQL, RDS for PostgreSQL, Cloud SQL for PostgreSQL, AlloyDB, PlanetScale Postgres, Azure Database for PostgreSQL flexible server, Neon, Supabase, and CockroachDB (with the extra notes at the end of this section).

**Setup:** `new PostgresBackend(new Pool({ connectionString }))` (PostgresBackend.ts:7-8) [code]. Filters, sort, paging, COUNT and grouped aggregates are pushed down to SQL. Transactional DDL is assumed: `transactionalDdl: dialect.name !== "mysql"` (the `SqlBackend` constructor's capabilities) [code].

**Things to get right:**

- **Use a driver with `connect()`.** `transaction()` runs BEGIN and COMMIT on a checked-out connection. A client without `connect()` sends BEGIN and COMMIT through its own `query()`, which is atomic only if that client keeps one session [code].
  - Neon's HTTP `neon()` function is stateless [unverified]. Wrapping it would make persist() and migrations non-atomic without any error.
  - Use `pg`, or Neon's WebSocket `Pool`/`Client`, which are drop-in compatible with node-postgres [unverified].
  - The header comment at PostgresBackend.ts:3 lists "a serverless Neon client". Read that as the WebSocket client.
- **The catalog probes look only in `current_schema()`.** `columnsQuery`, `columnTypesQuery` and `indexesQuery` filter `table_schema` / `schemaname = current_schema()`, which is where an unqualified CREATE TABLE puts the table [code].
  - A table with the same name in another schema (Supabase keeps users in `auth.users`) is not taken for the model's table.
  - `SELECT current_schema();` must name the schema that holds your tables; otherwise the library creates new, empty ones in `current_schema()`. Put that schema first on the `search_path`.
- **Provisioning failures are reported.** Only "already there", checked by a catalog read of the name, is ignored; anything else rejects `ready()` and every operation on that model until the DDL succeeds [code]. On a service that restricts DDL, create the schema through its own process and expect `ready()` to report what it couldn't build.
- **Poolers.** Neon's `-pooler` endpoint, Supabase's Supavisor (port 6543) and PlanetScale Postgres's port 6432 are PgBouncer-style transaction-mode poolers [unverified].
  - The library's BEGIN…COMMIT on one checked-out connection works through them.
  - Run migrations over the direct endpoint.
  - Supavisor's transaction mode does not support prepared statements [unverified]. node-postgres's unnamed statements generally work.
- **IAM authentication** (Aurora/RDS, and the Cloud SQL and AlloyDB connectors). Tokens are short-lived: 15 minutes on RDS [unverified]. Give `pg` a password callback rather than a fixed token. The Cloud SQL and AlloyDB Node.js connectors produce ordinary `pg` connection options [unverified].
- **Turn on the `resilience` option** to ride out failovers. Its default retryable codes are 08xxx, 57P01, socket errors, PROTOCOL_CONNECTION_LOST, ER_LOCK_DEADLOCK and ER_LOCK_WAIT_TIMEOUT. They do not include 40001 [code].
- **Supabase security.** The library creates tables with plain SQL and never enables Row Level Security [code].
  - On projects that still expose the `public` schema to the Data API automatically, those tables are readable and writable with the anon key until RLS is enabled or the grants are revoked.
  - Newer projects no longer expose new public tables automatically [unverified].
- **CockroachDB:**
  - The library reports `transactionalDdl: true` for every non-MySQL dialect, and the migration runner puts DDL and the journal insert in one transaction [code]. CockroachDB lacks full atomicity for schema changes inside explicit transactions [unverified]. Keep one schema change per migration until the capability can be overridden (section 4).
  - Changing a column's type is a preview feature: it needs `enable_experimental_alter_column_type_general` and can't run inside a transaction [unverified]. `retypeField` migrations may fail.
  - Contention returns SQLSTATE 40001 [unverified]. Pass an `isRetryable` that adds it, so whole transactions are retried.

### 3.2 Managed MySQL 8

**Applies to:** Aurora MySQL version 3, RDS for MySQL 8.0/8.4, Cloud SQL for MySQL 8.0/8.4, and PlanetScale (Vitess) with the notes below. **Setup:** `MySqlBackend` with a `mysql2/promise` pool [code].

- **MySQL 8.0 semantics are required:**
  - `ALTER TABLE … RENAME COLUMN`, for the `renameField` lowering;
  - window functions (`windowed()` has no fallback, so errors propagate);
  - `utf8mb4_0900_bin` (8.0.17+) and functional key parts (8.0.13+), for unique indexes over text, JSON keys and partial unique indexes [code]. MariaDB has neither.

  Aurora MySQL v3 is MySQL 8.0-compatible [unverified]. Whether PlanetScale/Vitess accepts functional key parts in unique indexes is unverified. A 5.7-compatible engine (Aurora MySQL v2, a legacy Cloud SQL 5.7 instance) breaks renames and window queries.
- **DDL commits implicitly.** The library already handles this: `transactionalDdl: false`, provisioning outside transactions, and a migration journal written page by page [code].
- **PlanetScale (Vitess):**
  - When the SQL compiler can't push a filter down (exists, size, contains, any, case-insensitive text, date parts), `SqlBackend` runs an unbounded `SELECT * FROM <table>` and filters in memory [code]. Vitess caps a single query at 100,000 rows and a transaction at 20 seconds [unverified]. Those queries therefore fail on large tables, and large persists or migration phases can time out.
  - Branches with safe migrations enabled reject direct DDL [unverified]. Runtime CREATE TABLE throws, and so does a failed ADD COLUMN or CREATE INDEX: `ready()` and every operation on that model fail until it succeeds [code]. Create the schema through deploy requests, and don't rely on auto-provisioning or `migrate()` DDL there.
  - Use `mysql2` over TLS. The `@planetscale/database` serverless driver doesn't match `MySqlConnection`, and its errors may not carry mysql2's `errno` [unverified]. Provisioning tells "already there" by a catalog read, not the errno; SqlBackend's other 1062/1091 handling still depends on that field [code].

### 3.3 MongoDB Atlas

- **Setup:** `MongoBackend` with the official driver. Atlas is the target the backend was written for.
- **TTL indexes fire.** The library stores a `date()` as epoch ms, which TTL ignores, so every write keeps a BSON date copy under `__ttl.<field>` and the TTL index is built over it [code]. Every process writing the model must run a release that keeps the copy. Expiry was observed on a replica set.
- **Persist is all or nothing.** On a replica set or sharded cluster, Atlas included, a persist of several records runs as one multi-document transaction; on a standalone server the backend undoes what it wrote when a write fails [code]. The migration runner journals page by page, and each page commits whole.
- **Change feed and text indexes.** The change feed is process-local [code]. Text indexes are created but never used, because `textmatch` compiles to `$regex` [code].

### 3.4 Cloudflare D1

- **Setup:** `D1Backend`, a `SQLiteBackend` preset [code]. persist is atomic through `db.batch`, which runs as one transaction [unverified].
- **The bound-parameter limit.** D1 allows 100 bound parameters per query [unverified]. An `in`/`nin` list binds as one JSON parameter read back by `json_each`, and a filter across a to-many relation as one `EXISTS` over it, so relation loads and long lists fit [code]. D1 caps one string value at 2 MB [unverified], about 50,000 uuids in one list.
- **No interactive transactions.** With `batchWrite`, `upsert()` is a non-atomic read-then-write [code], and manager transactions only batch writes. Databases are capped at 10 GB [unverified].

## 4. Works with small changes

| Target | Change | Where | Size |
|---|---|---|---|
| Turso / libSQL | An adapter onto `@libsql/client`. Map `rowsAffected` to `changes`; otherwise `insert: 'ignore'` reports nothing saved and `patchMany` returns 0. Supply `batchWrite` via `client.batch(stmts, 'write')`; otherwise remote BEGIN and COMMIT are separate calls and atomicity is lost. `upsert()` stays non-atomic, as on D1. | a `TursoBackend` preset next to `D1Backend`, or in the app | about 15 lines + tests; about 1 day |
| DocumentDB, Firestore with MongoDB compatibility, Azure DocumentDB, Cosmos DB for MongoDB | An option that turns off the automatic partial filter on unique indexes | `MongoBackend.planIndex` | about 1 day + tests |
| the same services | Tests for the error-code paths: duplicate key 11000 (`acquireLease`, `upsert`), IndexOptionsConflict 85 and IndexKeySpecsConflict 86 (`provisionIndexes`), `IndexNotFound` (`lowerMigrationOp`); error codes may differ from MongoDB [unverified]. Per-engine checks of `$expr`, `$toDate` over `$convert`, `$dateToString` with timezone, `$switch`, `$mul`, `$pullAll` and pipeline updates; an unsupported operator throws rather than falling back. | a suite run against each service | 1–2 days per service |
| Supabase, and any Postgres with several schemas | Filter the catalog probes by `table_schema = current_schema()` (`schemaname` on `pg_indexes`) | done | — |
| D1, and any SQLite with a bound-parameter limit | Bind `in`/`nin` value lists as one `json_each` parameter (done by single-parameter binding rather than chunking) | done | — |
| CockroachDB | Let callers override `capabilities.transactionalDdl`, and document `isRetryable` with 40001 | the `SqlBackend` constructor | under 1 day |
| PlanetScale serverless driver | A `SqlExecutor` around `@planetscale/database` that maps its errors to mysql2 `errno` values | `src/backends/sql/` | 1–2 days |

**Why the MongoDB-compatible services fail today.**
- MongoBackend adds `partialFilterExpression: {field: {$type: [non-null types]}}` to every unique, non-sparse, non-text index that has no explicit `where`. This makes a missing or null field unenforced, as in SQL (`MongoBackend.planIndex`) [code].
- When `createIndex` fails with 85 or 86 because an index of that name is already there with another definition, `provisionIndexes` keeps the existing one and reports it as a `ProvisionWarning`; writes go on. A unique index an earlier release built with another filter is kept the same way. Any other `createIndex` error (an unsupported `partialFilterExpression`, say) fails provisioning, and `ready()` and writes to that model fail until it succeeds [code].
- DocumentDB's `partialFilterExpression` doesn't accept `$type`, and partial indexes need a 5.0+ instance-based cluster [unverified]. Firestore's MongoDB compatibility lists partial indexes as unsupported [unverified].
- The no-code workaround is to declare unique indexes `sparse: true`. That skips the partial filter, but two explicit nulls then collide (two records with `email: null` conflict), unlike on every other backend (code comment in `planIndex`).

**Cosmos DB for MongoDB (RU-based) has limits no library change fixes:**
- **Unique indexes on populated collections.** A unique index can be created only while the collection is empty, and on continuous-backup accounts only at collection creation [unverified]. Declare every unique index before data arrives. A unique `addIndex` on a populated model will fail.
- **Throttling.** RU throttling surfaces as error 16500 [unverified]. MongoBackend has no retry wrapper, because `resilientExecutor` is SQL-only [code]. Enable Server Side Retry or wrap the driver.
- **Sorting.** Multi-field sorts need a matching compound index [unverified], so arbitrary `sort()` calls can fail.

Prefer the vCore service, renamed Azure DocumentDB [unverified].

**Firestore with MongoDB compatibility.** Indexes over arrays need multikey enabled at creation [unverified], and MongoBackend never asks for it [code]. `contains`/`any` queries over array fields need testing.

**Azure DocumentDB.**
- Partial indexes support UNIQUE only under certain conditions on the filter [unverified]. Test that duplicates are really rejected.
- Only one text index is allowed per collection [unverified], so a model that declares two `text: true` indexes fails at `registerModel`.

## 5. Needs a new backend

### 5.1 What any new backend must implement

| Member | What it must do | The trap |
|---|---|---|
| `capabilities` | A descriptor. Only `insertOnly`, `transactions` and `transactionalDdl` are ever read (Repository.ts:386; run.ts:470, :504). | `transactions: true` promises that ONE persist spanning two models and up to `batchSize` records (default 500, run.ts:61) is all-or-nothing, because the runner stages its resume marker in the page's flush. |
| `query(plan)` | Apply `where`, then `order`, then `paging` `[start, end)`. Return fresh copies with a string `uuid`. | The Repository never post-filters, and callers mutate the returned rows (Repository.ts:482-485, :959). |
| `queryUuids(plan)` | The same plan, returning ids only. | Every built-in implements it as `query().map(uuid)`. |
| `save(model, record, ctx, dirty?, insert?)` | Synchronous; it only queues. Whole-record replace. | Ignoring `dirty` is always correct. A partial write must also remove dirty fields that are absent from the record (Mongo uses `$unset`, MongoBackend.ts:480-496). |
| `remove` | Queues a delete. Removing a missing record is a no-op. | The record may be just `{uuid}`. |
| `persist` | Mint missing ids; resolve insert modes; check unique constraints before mutating anything; apply saves in order, then removes; emit events after commit. | Reference behaviour: InMemoryBackend.ts:101-163, :197-259. |
| `changes(listener)` | Emit one `saved` event with the full record per save, and one `removed` event per removal, once the write commits (never for one rolled back). | Required for the backend's own writes; only other processes' writes may be missing (`capabilities.changeFeed`). The Repository's query cache, identity map and write baselines are maintained only from these events (the Repository constructor's handler), so a backend that doesn't report its own writes leaves every cached query stale. |
| `discardPending()` | Drop queued writes. | Optional in the type, required by every backend without an interactive `transaction()`: without it, a failed migration page or a rolled-back transaction would be committed by the next persist, so `transaction()`, `migrate()` and `rollback()` refuse such a backend. A decorator must forward it. |
| `SchemaAwareBackend.registerModel` | Receive index specs, including unique constraints. Must be idempotent and cheap. | It is the only route by which unique constraints reach a store, and it is called on every journal write (journal.ts:167-171). |
| `LeasingBackend` | An atomic compare-and-set for the migration lease. | Without it, the read-back fallback does not survive a true race (journal.ts:321-325). |

**Everything else is optional, because the Repository has a fallback:**
- `count` falls back to `query().length`.
- `aggregate`, `groupBy`, `window` and `distinct` reduce in memory, with a warning above 50,000 rows (QueryCollection.ts:13-14).
- `patch`, `patchWhere` and `upsert` fall back to read-modify-write, which is not atomic.
- `transaction()` becomes write-batching: each transaction gets a unit of work of its own, committed as one `persist` (needs `discardPending`).
- Migrations use the reference executor on `query`/`save`/`persist`.
- `raw` throws.

**Templates:**
- **IndexedDBBackend** for structure: narrow with a key range, then run `scan()`.
- **MongoBackend** for the cloud-SDK side:
  - it injects a structural client, so it has no driver dependency;
  - it declares `transactions: false` honestly;
  - its lease is a compare-and-set;
  - its unit tests run against a fake client (mongoBackend.test.ts:183-298).
- **InMemoryBackend** for the semantics to reproduce.

**Suites a new backend joins** (each takes a factory):
- `migrations/conformance.test.ts:389` (re-run under PolicyBackend automatically), `property.test.ts:139`, `crash.test.ts:196` and `atomicity.test.ts:96`.
- `testing/engines.testutil.ts:113`, which runs every fixture app.
- The predicate parity suites (`nullParity`, `textSearch`, `arrayMatch`, `newFilters`, `computedFilters`).
- `uniqueConstraint`, `repository/create`, and the repository suites (`unknownFields`, `mirror`, `patch`, `upsert`, `softDelete`, `keysetPagination`, `transaction`, `transactionAtomicity`).
- `sync/durableSync.test.ts:31` and `copyMultiWrite`.

Live tests sit behind `REQUIRE_LIVE_DBS` (testing/liveDb.testutil.ts).

### 5.2 Google Firestore (native)

All vendor facts in this subsection are [unverified].

- **Parity trap.** Firestore's `!=` and `not-in` never match a document that lacks the field. The library matches missing fields (nodes.ts:69-70), and SyncBackend's tombstone filter `neq('_deleted', true)` depends on that [code]. So don't push those operators down, or always store explicit nulls.
- **Composite indexes.** Combinations of filters and `orderBy` on several fields need composite indexes. Firestore doesn't create these automatically, and the client SDK can't create them. Catch `FAILED_PRECONDITION` and fall back to a full read plus `scan()`.
- **Text search.** There is no substring, suffix or case-insensitive matching.
- **Aggregation.** Server-side aggregation offers count, sum and average only.
- **Transactions.** Reads must come before writes, and a transaction can't read its own writes. Don't implement `TransactionalBackend`; use batched writes for persist.
- **Uniqueness.** Only the document id is unique, so unique constraints need guard documents written in the same transaction.
- **Limits and what maps well.** Documents are capped at 1 MiB. Leases map onto a transaction. An `onSnapshot` listener could provide a cross-process change feed.
- **Effort.** Not estimated. Expect the same order as DynamoDB, because it needs the same unique-guard, batch-limit and fallback machinery.

### 5.3 Azure Cosmos DB for NoSQL

All vendor facts in this subsection are [unverified].

- **Query compilation.** A compiler like `sql/compile.ts` can target the Cosmos SQL query language. It covers comparisons, IN, ARRAY_CONTAINS, STARTSWITH/ENDSWITH/CONTAINS with an ignore-case flag, IS_DEFINED/IS_NULL, ORDER BY, OFFSET LIMIT, and COUNT/SUM/AVG/MIN/MAX with GROUP BY. That is far more push-down than DynamoDB allows.
- **Missing properties.** Compile `!=` as `(NOT IS_DEFINED(c.x) OR c.x != @v)`, because comparisons against an undefined property are undefined.
- **Sorting.** Multi-property ORDER BY needs composite indexes declared in the indexing policy.
- **Uniqueness.** Unique keys can be set only at container creation, and each is scoped to one logical partition. Unique `addIndex` migrations and global uniqueness therefore need guard items.
- **Atomicity.** A transactional batch must share one partition key and is limited to 100 operations and 2 MB. A persist across models or partitions is not atomic.
- **What maps well:**
  - `patch` maps onto Partial Document Update;
  - leases map onto ETag `If-Match`;
  - a change feed exists for cross-process events.

### 5.4 Google Cloud Spanner (PostgreSQL interface)

`PostgresBackend` through PGAdapter might handle basic reads, but several core paths break:

- **No DDL in transactions [verified].** The PGAdapter docs say: "Cloud Spanner does not support DDL statements in transactions." PGAdapter's `-ddl` mode decides what happens:
  - `Batch` (the default) and `Single` reject DDL in explicit transactions.
  - `AutocommitImplicitTransaction` allows DDL in implicit transactions only.
  - `AutocommitExplicitTransaction` lets a DDL statement commit the active transaction.

  The library's migration runner wraps DDL and the journal insert in one transaction, and `transactionalDdl` is hard-wired to `dialect.name !== "mysql"` [code]. The variant needs its own dialect name and capability.
- **Upserts.** `INSERT … ON CONFLICT DO UPDATE` must SET every inserted column [unverified], but SqlBackend narrows `DO UPDATE SET` to the dirty columns [code].
- **Retypes.** Column type changes are limited to a few conversions [unverified], so `retypeField` lowering fails.
- **Commit size and retries.** A commit is capped by a mutation limit (80,000 [unverified]), while persist writes 500-row chunks in one transaction [code]. Aborted read-write transactions must be retried, which the resilience defaults don't cover [code].

### 5.5 Azure SQL Database

- **Why neither dialect fits.** T-SQL matches neither existing dialect, and SqlBackend branches on `dialect.name === 'mysql'`, treating every other dialect as Postgres syntax; for example, the lease seed uses ON CONFLICT [code].
- **What a port needs** (vendor facts [unverified]):
  - MERGE instead of ON CONFLICT;
  - `OFFSET … FETCH` instead of LIMIT;
  - JSON_VALUE or OPENJSON instead of `#>` and `::jsonb`;
  - `bit` instead of boolean;
  - an existence check instead of `CREATE TABLE IF NOT EXISTS`;
  - CASE-based null ordering;
  - bounded `nvarchar(n)` instead of TEXT for index keys.
- **Alternative.** If "Azure" is the real requirement, Azure Database for PostgreSQL flexible server or Azure Database for MySQL works with the existing backends today [unverified that these are stock engines].

## 6. DynamoDB in detail

### 6.1 Where the evidence comes from

- **There is no path onto an existing backend.** DynamoDB's PartiQL has no DDL, aggregates, OFFSET or ad-hoc ORDER BY, so `SqlBackend` can't target it. A PartiQL SELECT without equality on the partition key can run as a full table scan [unverified].
- **The spike.** `DynamoBackend.ts`, 1,502 lines, written outside this repository against `@aws-sdk/client-dynamodb`.
  - Its test file ran every scenario against the in-memory reference and against DynamoDB Local, and compared the results.
  - Separate probe scripts recorded DynamoDB Local's raw limits.
- **The review.** An independent reviewer re-ran the spike's tests and added the scenarios the spike missed.

**Spike results:**
- **Passed:**
  - CRUD through `RepositoryManager`; equality and `in` filters on indexed fields, including nested paths; two-field index range queries.
  - Null versus absent handling; relations.
  - Unique constraints, including same-batch duplicates and swaps, plus a two-replica race over 10 rounds with exactly one winner each round.
  - The lease, with 1 winner of 10 replicas.
  - 25 concurrent `inc(1)` on an unindexed field, all applied (the reference's read-modify-write lost most of them). Guarded spends: 2 of 6 succeeded, correctly.
  - Migrations matching the reference when `batchSize ≤ 90`.
- **Failed:**
  - persist of 101 records in the default mode;
  - a migration at the default `batchSize` of 500;
  - a partial commit in `chunk` mode;
  - items over 400 KB, numbers out of range, empty map keys and nesting deeper than 31 levels;
  - the order of tied rows, which is not part of the contract.
- **Not attempted:** GSI read-after-write. Local updates GSIs synchronously, so it can't show lag.

**Review findings:** 7 high-, 6 medium- and 3 low-severity problems. All seven high-severity ones are silent: rows missing from results, lost updates, or migrations applied twice. Section 6.5 maps each one to a fix.

### 6.2 Recommended design

Keep the spike's layout and write path, and apply the review's corrections. Items marked **(change)** differ from the spike.

**Layout**
- **One table per model**, `<prefix><model>`, with partition key `uuid` (a string). Records are stored as native DynamoDB types (string, number, boolean, null, list, map). Internal attributes are prefixed `__or_` and stripped on read.
  - *Why per model rather than single-table:* the full-table fallback reads only that model. The 20-GSI budget applies per model. `dropModel` becomes DeleteTable.
  - Cross-model persist stays atomic, because TransactWriteItems spans tables [Local].
  - A single table keyed by model would put each model under one partition key, with throughput limits per partition of about 1,000 writes/s and 3,000 reads/s [unverified].
  - The cost is a CreateTable per model and IAM rights to create tables.
- **A shared unique-sentinel table**, `<prefix>__unique`. Its key `k` is `<model>`, `<index>` and the JSON of the values, joined with `|` and hashed above 1 KB. Its `owner` attribute holds the record's uuid.
- **(change) A metadata table**, `<prefix>__meta`, holding each model's index plan and the state of each index: `building`, `backfilling` (with a resume cursor) or `ready`. With it:
  - Every process writes the same shadows and sentinels, including processes that never called `define()`: a migration-only process, a script, a `copyBackend` target, or an older build that runs this backend version.
  - The planner uses only `ready` indexes.
  - `dropIndex` takes effect on every replica at once.
- **Declared indexes become GSIs on shadow attributes** (`__or_h_<index>`, `__or_r_<index>`), not on the fields themselves.
  - A shadow is written only when the value is a legal key: the right type, non-empty, and within the size and number limits.
  - The type mapping: text and json become S; integer, float and date become N. Boolean, array and embedded fields are not indexed.
  - Shadows are needed because a GSI key can't be NULL, a boolean, `''` or the wrong type [Local], and because a GSI key must be a top-level attribute, so nested paths such as `address.city` need them too [unverified].
- **(change) GSI names derive from the definition**: the fields plus the key types. Today a GSI is matched by name only, so changing an indexed field from text to integer made every later write fail with a ValidationError, per the review.
- **(change) GSIs project `KEYS_ONLY`, and hits are re-fetched with a strongly consistent BatchGetItem.** Every returned row is then current. A stale full copy can no longer be written back over a newer one, and each index stores less. The cost is one extra BatchGetItem per 100 hits.
- **The uuid-order index `__or_byuuid`** has a constant partition key and `uuid` as its sort key. It serves `pageByUuid`, the read shape of migrations, `copyBackend`, journal loads and unsorted `page()`.
  - Keep it. For 250 rows and 3 migration ops, it read 750 items, against 2,251 without it [Local].
  - **(change)** Re-fetch its hits consistently, as above.
  - Its single partition key is a write hot spot at scale (see the open decisions).
- **(change) Reserved models never read through a GSI.** These are `_object_repository_migration_log` and `_object_repository_schema_state`. They are small, so read them with a consistent Scan plus in-memory ordering. Otherwise, a second `runMigrations` started right after a first one can miss journal rows and apply migrations again (shown by the review).

**Reads (query/queryUuids).** The planner tries these in order, then always re-applies the full plan with `scan()`:
1. **uuid equality:** GetItem (consistent).
2. **uuid `in`**, including inside `and(...)` as produced by `liveWhere` and SyncBackend: BatchGetItem, 100 keys per call, deduplicated, with unprocessed keys retried.
3. **Equality or `in` on the first field of a ready index:** a GSI Query, with up to 25 Queries for an `in`. A condition on the second field (`=`, `<`, `<=`, `>`, `>=`, between, case-sensitive prefix) goes into the key condition. String bounds are pushed down only below U+D800, because DynamoDB orders strings by UTF-8 bytes and JS by UTF-16 units.
   - **(change)** A two-field index is used only when the predicate on its second field excludes items without a legal second-field shadow. Such items are not in the GSI at all, so a predicate on the first field alone silently lost rows in the review.
4. **Order by uuid ascending with a limit:** walk `__or_byuuid`.
5. **Otherwise:** a consistent full Scan.
   - **(change)** Stop early when the plan has no `order` and has an `end`. Unsorted order is not part of the contract (engines.testutil.ts:149-150), so `first()` and `limit(N)` without a sort need not read the whole table.

**Writes (persist).**
- **Coalesce the queue** to one operation per record, because a transaction rejects two operations on one item [Local].
  - **(change)** Preserve insert-mode semantics while coalescing, by porting InMemory's `applyInsertModes` (InMemoryBackend.ts:148-163). The spike's "last write wins" loses them: `save(X, 'fail')` then `save(X)` overwrote X, and `save(Y)` then `save(Y, 'ignore')` dropped both.
- **Send one TransactWriteItems** containing:
  - the record Puts and Deletes;
  - insert-only Puts conditioned on `attribute_not_exists(uuid)`;
  - one sentinel action per affected unique value. It is a conditional Put that allows "absent, or owned by the claimant, or owned by a record giving it up in this batch" (this handles swaps), or a conditional Delete when a value is freed.
- **Old versions** of records in models with unique fields are read first with a consistent BatchGetItem, and each record's Put checks that its unique fields haven't changed since.
- **Error mapping.** A cancelled transaction maps to `UniqueConstraintError` (on a sentinel or uuid conflict) or to a concurrent-write error. `TransactionConflict` is retried with backoff.
- **Oversized batches.** If a batch doesn't fit 100 actions and 4 MB, the default (`throw`) refuses it before sending anything and keeps `transactions: true` honest. The alternative (`chunk`) sends several transactions and must declare `transactions: false`.
- **(change, core library)** Add a capability for the maximum number of records per persist, so the migration runner and `copyBackend` size their pages to fit: `floor(100 / (1 + unique fields))`, minus the resume marker. Without it, users must hand-tune `batchSize`. At the default of 500, a migration on 250 rows failed with `TransactionTooLargeError` at 226 actions [Local].
- **Change events** are emitted only after the commit succeeds, in process.

**Other interfaces.**
- **Lease:** a conditional UpdateItem that succeeds if the lock row is absent, already ours, or expired. Release is a DeleteItem conditioned on `owner = me` (1 winner of 10 [Local]).
- **`patch`:**
  - set, unset, inc (`if_not_exists(#f,:0) + :n`) and push (`list_append`) become one UpdateItem with an existence condition, because an UpdateItem on a missing key creates the item [Local].
  - **(change)** For indexed fields, update the shadow in the same expression (`SET #f = if_not_exists(#f,:0)+:n, #sh = if_not_exists(#f,:0)+:n`). For unique fields, use a TransactWriteItems Update plus the sentinel.
  - **(change)** mul, addToSet, pull, computed sets and NULL operands go through a read-modify-write loop conditioned on a hidden revision attribute and retried. That loop is atomic in effect. The spike's fallback is not: 25 concurrent increments on an indexed field added 2, and six guarded spends of 5 credits against a balance of 12 all succeeded.
- **`patchMany`:** one UpdateItem per matching record, with the filter compiled to a ConditionExpression. That is atomic per record and not across records, like the Repository fallback.
- **`registerModel`:**
  - **(change)** Reconcile against the stored plan.
  - **(change)** Tolerate "Index is being created" and ResourceInUse and wait, because two replicas adding the same index made one `define()` reject in the review.
  - Create one GSI at a time [Local].
  - **(change)** Don't cap the wait at about 60 s; let the index stay `building` while the planner ignores it.
  - **(change)** Run a resumable shadow backfill with a completion marker. In the review, one throttled backfill write left the GSI missing 7 of 10 rows permanently, on every replica.
  - **(change)** When a unique index is added, backfill its sentinels and report duplicates as "unbuildable", like `assertUniqueBuildable` (execute.ts:395-402).
- **Migration lowering:** **(change)** lower `dropIndex` natively, as IndexedDB does (IndexedDBBackend.ts:282-288). Today, re-registering a model without its last unique index keeps enforcing it in the running process but not in fresh ones. Also lower `addIndex` through UpdateTable plus the backfill, and `dropModel` through DeleteTable.
- **Also implement:** `hasModel` (DescribeTable) and `raw` (PartiQL ExecuteStatement).
- **Don't implement:** aggregate, window, `TransactionalBackend` (DynamoDB has no interactive transactions, so manager transactions become write-batching) and `JournalSourceBackend`.
- **Capabilities:** `insertOnly: true`; `transactions: true` (in `throw` mode with batch capping); `transactionalDdl: false`; `changeFeed: true` (in process). `indexes` and `ranges` are informational only.
- **Provisioning modes.** Creating tables at runtime needs IAM CreateTable/UpdateTable rights. Also offer a verify-only mode with an infrastructure-as-code export, for teams that won't grant them.

### 6.3 What maps natively, what falls back, and what that costs

**Served by DynamoDB:**

| How the ORM asks | DynamoDB mechanism | Items read in the spike | Consistency |
|---|---|---|---|
| `get(uuid)`, `eq('uuid', x)` | GetItem | 1 | strong |
| `in('uuid', ids)`: relation loads, `loadMany`, baseline reloads, also inside `and(...)` | BatchGetItem (100 keys per call) | only the requested ids | strong |
| equality or `in` on the first field of an index | GSI Query (one per `in` value) | city = Berlin: 4 of 12; `in` with 2 values: 5 | which rows match: eventual; values: current after the re-fetch (change) |
| equality + range, between or prefix on a two-field index | GSI Query with both key conditions | 4 and 2 | same |
| unsorted `page()`, migrations, `copyBackend` | Query on `__or_byuuid` with Limit | first page: 6 items for 5 rows; next page: 2 | same |
| `count()` with no filter | Scan with Select=COUNT | every item; Local billed 145.5 units with or without COUNT | strong |
| `count()` with equality on a single-field index | GSI Query with Select=COUNT | 4 | eventual |
| create (insert-only), unique constraints | conditional Put / sentinel actions in the TransactWriteItems | old versions via consistent BatchGetItem | strong |
| migration lease | conditional UpdateItem / DeleteItem | 1 | strong |
| `patch` (set/unset/inc/push), guarded `patch`, `patchWhere` | UpdateItem with a ConditionExpression, per record | candidates via a GSI or a Scan | atomic per record |
| `orm.raw()` | PartiQL ExecuteStatement | a WHERE on a non-key attribute scans the whole table on the server | n/a |

**Full-table Scan, then in-memory `scan()`:**
- **Range-only filters on a single-field index** (`age > 30`), because a GSI Query needs equality on its partition key.
- **Unsupported filters:**
  - any filter on an unindexed field;
  - `or`, `not` and `neq`;
  - booleans, which can't be GSI keys;
  - `''` on an indexed field;
  - null and absent tests (`isNull`, `exists`).
- **Array membership and text search:** `contains`, `where({tags})`, substring, suffix and case-insensitive text, and `startsWith` without a two-field index.
- **Sorting and paging:** any sort other than uuid ascending, any offset or limit with a sort, and `page()` sorted by a non-key field, which costs one full Scan per page.
- **Counting and aggregation:** `count()` with any other filter, and `aggregate`, `groupBy`, `window` and `distinct`. DynamoDB has no aggregation, so the Repository reduces in memory.
- **Filters through relations** (`author.name`): one Scan of each table.

**Read-modify-write (atomic only once the revision loop exists):**
- `patch` with mul, addToSet, pull, computed sets or NULL operands;
- `upsert`, which is a read-then-write through a GSI;
- `orm.transaction()`, which becomes write-batching.

**What the fallbacks cost.**
- **Reads.** Every fallback reads and bills every item of the model's table, in 1 MB pages [Local]. For 300 rows of about 3 KB, three queries each read all 300 items (223 units each on Local):
  - `all().slice(0,1)`;
  - `filter(eq(level,'error')).slice(0,1)`, whose match was row 8;
  - `sort('at', desc).slice(0,20)`.

  The early-stop change fixes the first two. The third needs a GSI ordered by `at`, which only works with a constant or sharded partition key (an open decision).
- **Migrations.** A migration with 3 ops on 250 rows read 750 items with the uuid-order index and 2,251 items (11 full Scans) without it, so the cost grows with N²/batch.
- **Writes.**
  - On Local, a Put or Update cost 1 unit plus 1 per GSI the item is in, and twice that inside a transaction.
  - The spike sends every persist as a TransactWriteItems, so every write pays the transactional rate.
  - With projection ALL, every GSI also stores a full copy of the item.
  - Local reports the same units for a 10-item transaction as for a 1-item one, so it can't estimate transaction costs. Real AWS pricing is [unverified].
- **Aggregates.** In-memory aggregation warns above 50,000 rows (QueryCollection.ts:13-14) [code]. Beyond that, export to an analytics store.

**Rule of thumb.** DynamoDB fits apps whose reads are almost all by id, through relations, or by equality on a declared field, and whose occasional Scans run over small tables. It fits ad-hoc filtering, sorting, search and reporting over large tables poorly.

### 6.4 Hard limits

All of these were observed on DynamoDB Local 3.3.2 [Local]. The matching AWS documentation could not be fetched [unverified].

| Limit | Where the library hits it | Handling |
|---|---|---|
| TransactWriteItems: 100 actions; 101 → ValidationException | One persist is one transaction. Each record costs 1 action plus 1 per changed unique value. The default migration `batchSize` is 500 (run.ts:61). | Effective records per persist = `floor(100 / (1 + unique fields))`, so 25 with 3 unique fields (measured). Cap batches automatically (core change). Units of work above the cap fail fast. |
| Transaction payload 4 MB (11 × 390 KB was rejected at 4,290,111 bytes) | Large persists | Estimate the size before sending; raise a clear error |
| Two operations on one item in one transaction → ValidationException | A queue holding save+save or save+remove for one uuid | Coalesce while preserving insert modes |
| Item size 409,600 bytes, attribute names included; 409,601 rejected | Large records. Journal ops and BackendSyncTarget records are stored as JSON text (journal.ts:247-260). | Clear error; keep large blobs elsewhere |
| Numbers about 1e-130 to just under 1e126. 1e126, 1e300, `Number.MAX_VALUE` and 5e-324 are rejected; -0 is stored as 0. 2^53+2, 2^64, 1e21 and 0.1+0.2 round-trip exactly. | Out-of-range values fail the write; -0 doesn't round-trip. The conformance seeds (1e15, 1e-7) are fine. | Reject with a clear error, or store tagged strings (open decision) |
| `@aws-sdk/lib-dynamodb`'s `marshall()` throws on integers above `MAX_SAFE_INTEGER` | 2^60 and similar | Use the backend's own `String(n)` / `Number(s)` encoder, as the spike does |
| 31 nesting levels; 32 or more rejected. Empty map keys rejected. | `embedded()` values; the same data in `json()` passes, stored as a string | Clear error; point users to `json()` |
| GSI keys can't be NULL, a boolean, `''` or the wrong type | Indexing ordinary nullable fields | Shadow attributes |
| No strongly consistent reads on a GSI | Every index query | KEYS_ONLY plus a consistent re-fetch; consistent paths for reserved models |
| 20 GSIs per table; only one GSI created or deleted at a time per table | About 19 usable indexes per model (one goes to uuid order); index changes run one after another | Warn on extra indexes; reconcile one GSI at a time |
| Table and index names: 3–255 characters of `[A-Za-z0-9_.-]` | Short names or names containing `#` | An `ix_` prefix and a name mapping |
| BatchGetItem: 100 keys, no duplicates; BatchWriteItem: 25 | uuid `in` lists, relation loads | Chunk and deduplicate (done in the spike) |
| Query and Scan pages stop at 1 MB; there is no numeric offset | Offset paging | Page in memory after a full read |
| UpdateExpression has no `*`; ADD doesn't work on lists; `+` on NULL or a string fails; UpdateItem on a missing key creates the item | `patch` with mul/addToSet/pull, `inc` on a null value | Fallbacks; an existence condition on every UpdateItem |
| ConditionExpression rejects redundant parentheses and unused values | Compiling guards | The compiler normalizes its output |
| Not reproducible on Local: GSI lag, TransactionConflict (Local seemed to serialize transactions), throttling, real capacity | n/a | A real-AWS test stage |

Local 3.3.2 also accepted a GSI with two partition-key attributes. That was not used, and it is unverified on AWS.

### 6.5 Contract semantics at risk

| Contract point | Status in the spike | Fix in the recommended design | What remains |
|---|---|---|---|
| **Pushed-down candidates must be a superset of the true matches** (IndexedDBBackend.ts:144) | Violated in three ways, all silent (rows missing from `list()` and `count()`): a compound GSI used for a first-field-only predicate; a backfill interrupted by one throttle; a writer without the model's registration (a migration-only process, an old build during a rolling deploy), whose Puts drop items out of every GSI. | Exact use of compound indexes; an index state machine with a completion marker; the stored plan read by every writer | None expected; a conformance suite should cover all three |
| **Reads reflect committed writes** (the Repository builds write baselines from reads, Repository.ts:959) | GSI reads are eventually consistent. The review simulated GSI lag on Local: a job listing `status='open'` through an index saved a stale full copy and reopened a closed ticket; the second op of a migration read rows from before the first op (0 of 20 kept the new field); a re-run of `runMigrations` applied a migration twice (amount 500 became 50000); two sequential upserts by a non-unique key stored 2 rows. | KEYS_ONLY GSIs plus a consistent re-fetch, so values are always current; reserved models and migration paging read consistently; upserts by unique keys look up the strongly consistent sentinel | A record written moments ago can still be missing from an index query. Upsert by a non-unique indexed key can still duplicate under lag, so declare upsert keys unique. |
| **`transactions: true` means one persist of up to `batchSize` records across two models is atomic** (run.ts:504) | `throw` mode: any persist over 100 actions fails, including a migration at the default batch size, and the reference stores 101 records where DynamoDB stores 0. `chunk` mode: partial commits (a `PartialPersistError` left 200 records committed). | A core max-batch capability so the runner and `copyBackend` size pages to fit; keep `throw` as the default | An `orm.transaction()` with more than about 100 writes (fewer with unique fields or relation inverses) cannot be atomic and is refused |
| **Unique constraints are enforced at persist, against the store and within the batch** (unique.ts; InMemoryBackend.ts:197-259) | Correct, including swaps and a two-replica race, when every writer is registered. Wrong otherwise: a moved value could be claimed twice and a freed value stayed blocked. Sentinels are not backfilled when a unique index is added to existing data. `dropIndex` keeps enforcing in the running process only. | Stored plan; sentinel backfill with a duplicates report; native `dropIndex` | None expected |
| **An existing `patch`/`patchMany` is atomic** (Backend.ts:347-389; README "can't both pass it") | Atomic only for set/unset/inc/push on unindexed fields. On an indexed field, 25 concurrent increments added 2, and six guarded spends of 5 from 12 all succeeded (final balance 7 instead of 2). | Shadow updates in the same UpdateExpression; a transaction with the sentinel for unique fields; a revision-conditioned retry loop for everything else | None expected |
| **Insert modes**: `fail` throws `UniqueConstraintError` with nothing applied, `ignore` drops only that write (InMemoryBackend.ts:148-163) | Lost when a save and an insert-only create of the same uuid share one persist | Port `applyInsertModes` before coalescing | None |
| **Value fidelity** (conformance.test.ts:46-58) | Numbers outside about 1e-130 to 1e126, -0, nesting deeper than 31 levels, empty map keys, items over 400 KB and persists over 4 MB are rejected or altered; the reference stores them all | Clear, early errors; `json()` as the escape hatch; optionally tagged strings for numbers | These are hard limits: document them |
| **Ordering**: uuid order must match JS string `<` (paging.ts:44-46) | DynamoDB orders by UTF-8 bytes, JS by UTF-16 units. They agree for ASCII, so default 32-hex ids are safe. A custom `generateId` that mixes U+E000–U+FFFF with astral characters can make keyset pages skip rows. | Restrict push-down and early stop to safe strings (string bounds already are) | Document the limit for custom ids |
| **Type-exact equality; `!=`/`nin` match absent fields; `= null` matches only an explicit null** (nodes.ts:63-70) | Preserved: every predicate is re-evaluated by `scan()`, and null and absent stay distinct | Any future FilterExpression push-down must compile `!=` as `attribute_not_exists(a) OR a <> :v` (verify on Local) | None today |
| **Change events keep Repository caches fresh** (Repository.ts:141-170) | In process only, like every built-in. Other instances' writes aren't seen, so a long-lived Repository can serve stale cached results. Cloud deployments are usually multi-instance. | Optional consumer of DynamoDB Streams | Stale caches across instances until that exists |
| **Error vocabulary** | New error types that no other backend raises: `TransactionTooLargeError`, `PartialPersistError` and a concurrent-write error; the Repository doesn't retry any of them | Retry concurrent-write conflicts inside persist; document the rest | Callers must handle `TransactionTooLargeError` |
| **Lease compare-and-set** (atomicity.test.ts) | Correct: 1 winner of 10; renewal, expiry and stale release all behave | n/a | None |
| **BackendSyncTarget sequence numbering is single-process** (BackendSyncTarget.ts:44-47, :124-136) | Not DynamoDB-specific, but a shared cloud table makes several hub processes, and therefore overwrites, likely | Run one hub process | Same as on any backend |

### 6.6 Effort estimate

This is a judgement, not a measurement. It assumes one engineer who knows the codebase, starting from the spike. "Spike estimate" is the spike author's figure; "Adjusted" adds the work the review uncovered.

| # | Component | Spike estimate | Adjusted | What the adjustment covers |
|---|---|---|---|---|
| 1 | Encoding and limit guards | 2–3 days | 3–4 days | Clear errors for item size, nesting, empty keys and number range; handling -0; a decision on tagged strings |
| 2 | Provisioning and index lifecycle | 1–1.5 weeks | 2.5–3.5 weeks | Stored index plan; index state machine with a completion marker; resumable backfill; UpdateTable that is safe with several replicas; GSI names derived from definitions; no 60 s waiter cap; unique-sentinel backfill and a duplicates report; TTL mapping; a verify-only mode with an infrastructure-as-code export |
| 3 | Query planner | 1.5–2 weeks | 2–2.5 weeks | Exact compound-index use; KEYS_ONLY plus a consistent re-fetch; early Scan stop; consistent paths for reserved models; `or`/`in` fan-out; parallel Scan segments; a sharded uuid-order index |
| 4 | Writes | 1–1.5 weeks | 2–2.5 weeks | Coalescing that preserves insert modes; revision-conditioned read-modify-write; native `patch` on indexed and unique fields; native upsert by uuid; throttling and retry policy; error mapping |
| 5 | Migrations | 3–5 days | 1–1.5 weeks | Max-batch capability in the core (runner and `copyBackend`); native `dropIndex`, `addIndex` and `dropModel`; consistent journal reads; lease review |
| 6 | Cross-process change feed (DynamoDB Streams) | about 1 week | about 1 week, optional | Shards, checkpointing, mapping to change events |
| 7 | Conformance and real-AWS stage | 1–1.5 weeks | 1.5–2 weeks | Joining the suites listed in 5.1; new suites for several replicas, interrupted backfills, unregistered writers and simulated GSI lag; a small real-AWS job for GSI lag, TransactionConflict, throttling, hot partitions and cost |
| 8 | Documentation | 2–3 days | 2–3 days | A capability and cost matrix: what reads the whole table, and write amplification |
| | **Total** | **6–9 weeks** | **about 11–14.5 weeks with Streams; 10–13.5 without** | |

**Prerequisites outside the estimate:**
- an AWS account for the CI stage;
- a decision on runtime provisioning rights;
- review time from the core maintainers for the max-batch capability.

### 6.7 Decisions to make before building

1. **Provisioning.** May the app create and alter tables at runtime, with IAM CreateTable and UpdateTable rights? Or must tables come from infrastructure-as-code, with `registerModel` only verifying them? This decides the table-per-model layout and how index backfills run.
2. **Batch policy.** Should a unit of work over the transaction cap fail fast (`throw`, recommended, together with automatic batch capping)? Or should it commit in chunks, non-atomically (`chunk`, with `transactions: false`)?
3. **Consistency.** Is it acceptable that a record written moments ago may be missing from an index query? If not, which lookups must go through a strongly consistent path (the sentinel table for unique keys)?
4. **Range queries.** A range-only filter or sort on one field needs a GSI with a constant or sharded partition key. Should index declarations carry a DynamoDB hint that chooses the equality layout or the range layout?
5. **The uuid-order index.** Its constant partition key is a write hot spot at scale. Keep it, shard it, or page migrations with parallel Scans and client-side resume state?
6. **Numbers outside about 1e-130 to 1e126.** Reject them, or store them as tagged strings and lose native comparisons?
7. **Search and arrays.** Build an inverted-index table (more writes per save), or send array membership and text search to a search service?
8. **Change feed.** Is a Streams-based cross-process feed in scope for the first version?
9. **CI.** DynamoDB Local doesn't reproduce GSI lag, TransactionConflict, throttling or real capacity. Agree on the real-AWS stage up front.

## 7. Verification status and how to close it

- **Library-side statements** come from reading the repository and carry file:line references [code].
- **DynamoDB behaviour** comes from running the spike and its review against DynamoDB Local 3.3.2 [Local]. Local is AWS's emulator. It cannot show GSI lag, TransactionConflict, throttling or real billing, and on some details it behaved differently from what real DynamoDB is expected to do. For example, it put an item whose value had the wrong type into a newly built index.
- **Vendor documentation:** 75 claims were sent for checking, and 74 could not be checked. The documentation sites of AWS, Microsoft, Google, MongoDB, MySQL, PostgreSQL, Neon, Supabase, PlanetScale, Cloudflare, Turso and Cockroach Labs weren't reachable from the environment this was written in.

  Every vendor fact in this document except one is therefore marked [unverified]. The research notes say the AWS and Microsoft claims were checked only against web-search snippets, which does not count as confirmation here.
- **The one verified claim** is from PGAdapter's `docs/ddl.md` on GitHub: "Cloud Spanner does not support DDL statements in transactions." It was confirmed only in part. The original claim said PGAdapter rejects DDL inside explicit transactions, but that holds only in some `-ddl` modes. `AutocommitExplicitTransaction` lets DDL commit the active transaction instead (section 5.4).
- **To close the gap:**
  - Check each [unverified] fact against the vendor's current documentation before relying on it.
  - Before committing to DynamoDB, run the spike's suite and the review's suite once against a real AWS account. GSI lag, TransactionConflict and throttling are the behaviours most likely to change the conclusions in sections 6.5 and 6.6.
