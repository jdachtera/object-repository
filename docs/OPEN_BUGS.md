# Open bugs

These were found by an independent review of the fix release in this branch (the commits after `19579fc`, which fixed the bugs the [application fixtures](../src/fixtures/) found). Each area was read by one reviewer and then re-checked by a second agent that tried to refute every finding and reproduced it itself. Only the findings that survived are listed. None is fixed yet.

"New" says whether the fix release introduced the bug (a regression or a broken new feature) or it was already there. Decisions already recorded elsewhere are not repeated here: see [REAL_WORLD_GAPS.md](REAL_WORLD_GAPS.md) and the open decisions in [PRODUCTION_ROADMAP.md](PRODUCTION_ROADMAP.md).

**Repros.** Most entries name a test under [`open-bugs/repros/`](open-bugs/repros/). Each asserts the correct behaviour, so it fails today. Its imports are relative to a directory one level under `src/`: copy it to, say, `src/openBugs/` and run it with `pnpm exec vitest run <file>`. The live-database cases need `PG_URL`, `MYSQL_URL` and `MONGO_URL`, and some Mongo cases need `MONGO_RS_URL` (a replica set; TTL cases want `ttlMonitorSleepSecs=1`). When a bug is fixed, move its repro into the test suite and delete its entry here.

64 bugs: 11 high, 42 medium, 11 low. 24 are new in the fix release, 40 were already there. Three more were known before the review and are listed [at the end](#known-before-the-review).

| ID | Severity | New | Engines | Bug |
|---|---|---|---|---|
| [M1](#m1) | high | yes | Mongo | A TTL index left in the database after it is taken out of define() keeps deleting documents by a stale __ttl copy |
| [M2](#m2) | high | no | Mongo | A patch with a computed set (setExpr) silently drops push/addToSet/pull ops in the same patch |
| [SQL-1](#sql-1) | high | yes | MySQL | MySQL: a transaction that touches a model whose provisioning failed runs that model's DDL inside the transaction, and the implicit commit keeps writes the failed transaction should have rolled back |
| [L1](#l1) | high | yes | SQLite | SQLite: writes on one connection interleave. An overlapping persist, transaction commit or upsert fails and loses its rows; a patch is silently rolled back after reporting success and emitting an event; reads see uncommitted rows |
| [L2](#l2) | high | yes | reference, IndexedDB | A unique index over a dotted path is never enforced by the reference or by IndexedDB's new partial check (uniqueKey reads record[field]), including the README's paid_billing example |
| [R1](#r1) | high | no | InMemory, Postgres (pg-mem), every batching engine and SqlBackend with exec.transaction, by code path | A throwing transaction silently discards other requests' queued writes, and their persist() then resolves as if it succeeded |
| [R3](#r3) | high | no | reference, SQLite, IndexedDB, Postgres (pg-mem), Postgres, MySQL, Mongo | After patch(), an instance reached through a relation stays stale, and saving it writes the old values back over the patch (all 7 engines) |
| [V11](#v11) | high | no | reference, SQLite, IndexedDB, Postgres (pg-mem), Postgres, MySQL, Mongo | notInList across a reference relation ("owner.name") is never rewritten, so it excludes nothing |
| [V9](#v9) | high | no | reference, IndexedDB, decorators (Policy/Hooks/Sync), BackendAdapter, SQL in-memory reductions | min/max reduce with Math.min(...nums), which throws RangeError past about 200k values on every in-memory aggregate path |
| [DOCS-1](#docs-1) | high | yes | Mongo | Mongo: a partial unique index that 19579fc built makes ready() reject and blocks every write to that model after upgrade. UPGRADING says it is kept and that Mongo needs nothing. |
| [DOCS-2](#docs-2) | high | yes | InMemory, IndexedDB | README's flagship partial unique index over `billing.customerId` isn't enforced on the reference or IndexedDB, and IndexedDB regressed from refusing to accepting |
| [M12](#m12) | medium | no | Mongo | Dotted paths that pass through arrays match by element on Mongo, and positional segments (xs.0) index the array; the reference does neither |
| [M3](#m3) | medium | yes | Mongo | The fail-closed index gate blocks every write when a non-unique or TTL index changes under the same name (for example a new ttlSeconds) |
| [M4](#m4) | medium | no | Mongo | C7 incomplete on Mongo: an upsert matched by contains() on an array() field stores a bare scalar in the array field, and isNull() seeds an explicit null |
| [M6](#m6) | medium | no | Mongo | inList/notInList with a null member treat an absent field as null on Mongo; eq/neq(null) were fixed but the list forms were not |
| [M7](#m7) | medium | no | Mongo | C36 residual: a unique index over an embedded() (or scalar()) field that holds arrays is still enforced per element on Mongo |
| [M8](#m8) | medium | no | Mongo | Mongo date buckets now throw on any non-numeric string ($toLong), where the reference returns null |
| [M9](#m9) | medium | no | Mongo | Under objectIdIdentity, value-expression comparisons on uuid or reference fields never match |
| [SQL-11](#sql-11) | medium | no | Postgres, Postgres (pg-mem) | Postgres: a fractional or huge numeric comparand on an integer()/date() column throws 'invalid input syntax for type bigint' (inline and the new = ANY path) |
| [SQL-12](#sql-12) | medium | no | Postgres, Postgres (pg-mem), MySQL, SQLite | cond/switch with a non-boolean test: Postgres throws, MySQL/SQLite read text as false, and numericOperand's doc says the tests 'may be anything' |
| [SQL-13](#sql-13) | medium | no | MySQL | MySQL: div() over integers is DECIMAL with div_precision_increment digits, so group keys and value sums lose precision |
| [SQL-2](#sql-2) | medium | yes | Postgres | Postgres: a unique index whose first 63 characters equal another declared index's whole name is never built, and dropIndex of it drops the other index |
| [SQL-3](#sql-3) | medium | yes | MySQL | MySQL renameField rebuilds functional key parts from information_schema with half-done unescaping: a quote breaks the DDL, a backslash or non-ASCII literal silently changes a partial index's predicate |
| [SQL-4](#sql-4) | medium | yes | Postgres, Postgres (pg-mem), MySQL | Partial unique index predicates aren't folded for mistyped comparands: Postgres/MySQL coerce them, MySQL's `text = 0` puts every non-numeric string in scope, and Postgres refuses at ready() |
| [SQL-5](#sql-5) | medium | no | SQLite, Postgres, Postgres (pg-mem), MySQL | NOT over a nullable comparison drops absent rows on the SQL engines, in filters and now also in partial-unique-index scopes; vnot/vand/vor over a null field stay three-valued |
| [SQL-6](#sql-6) | medium | yes | MySQL | MySQL retypeField integer→text of a field keyed by a partial unique index keeps the bigint functional key part: non-numeric values are refused and '1.0' collides with '1' |
| [SQL-7](#sql-7) | medium | yes | MySQL, Postgres, Postgres (pg-mem) | orm.transaction() fails with an unrelated model's provisioning error whenever that model's retry is in flight |
| [SQL-8](#sql-8) | medium | no | Postgres, Postgres (pg-mem), MySQL | C41's type-exact rule doesn't cover value-expression comparisons: eq(field(n), '7') matches on every SQL engine, eq(field(label), 0) matches 'abc' on MySQL and throws on Postgres |
| [SQL-9](#sql-9) | medium | no | Postgres | uniquePreCheck still binds one placeholder per record: a persist of more than 32,767 records fails on Postgres (C39/cloud #3 not applied to the pre-check) |
| [L10](#l10) | medium | no | SQLite | SQLite integer() sum whose total passes 2^53 throws ERR_OUT_OF_RANGE (node:sqlite) where the reference returns a number |
| [L3](#l3) | medium | no | SQLite, D1 | SQLite inList/notInList with a null member disagrees with the reference, even on declared fields; SQLite is the only engine that diverges |
| [L4](#l4) | medium | no | SQLite, D1 | SQLite date parts and dateToString of a pre-1970 instant with milliseconds land a second late (year(-1 ms) is 1970), and the new near-epoch test deliberately steps around it |
| [L5](#l5) | medium | no | SQLite, D1 | SQLite orders values of different types by its storage-class order, so cross-type comparisons hold where the reference says false; on scalar() fields a boolean also equals the number 1 |
| [L6](#l6) | medium | no | IndexedDB | IndexedDB doesn't enforce a unique index whose value isn't an IndexedDB key (a boolean, or an array holding a boolean, null or object) |
| [L7](#l7) | medium | no | IndexedDB | IndexedDB count() uses the index range without the post-filter, so on a mixed-type indexed field it disagrees with list() |
| [L8](#l8) | medium | no | SQLite, D1 | SQLite returns raw group keys over embedded dotted paths: a boolean comes back as 1/0 and an object as JSON text |
| [L9](#l9) | medium | no | reference, SQLite, IndexedDB | The reference orders arrays and objects by their toString, so gt(x, x) holds for an array and every object is 'greater' than every other; the engines each disagree |
| [R2](#r2) | medium | no | InMemory, Postgres (pg-mem), every engine by code path | While any transaction is open, every outer patch()/patchWhere()/upsert()/create() on the manager is refused, including from unrelated requests |
| [R4](#r4) | medium | yes | reference, SQLite, IndexedDB, Postgres (pg-mem), Postgres, MySQL, Mongo | Regression: a refused or failed patch still evicts the instance, so get() and the cached list() return different objects for one uuid |
| [R5](#r5) | medium | no | SQLite, Mongo | Native computed patches into float() and date() skip range validation on SQLite and Mongo, storing Infinity or an invalid date that every other engine refuses |
| [R6](#r6) | medium | no | MySQL with a bare { query } executor, any SqlBackend whose executor has no transaction hook | orm.transaction over a SQL executor with no transaction hook commits a rolled-back transaction's writes |
| [R7](#r7) | medium | no | RemoteBackend over HttpTransport | RemoteBackend's own-write reporting only covers transports with no subscribe(): over HttpTransport, list() never sees the client's writes (server with no feed) or sees them late (SSE) |
| [R8](#r8) | medium | no | reference (InMemory) | The in-memory reference never enforces a unique index over a dotted path into embedded(); the other 6 engines do |
| [V1](#v1) | medium | yes | reference, SQLite, IndexedDB, Postgres (pg-mem), Postgres, MySQL, Mongo | jsonEqual treats any two Date objects as equal, so select() comparisons between date() fields give wrong answers on every engine |
| [V10](#v10) | medium | no | MySQL | MySQL arithmetic division yields a 4-digit DECIMAL, so groupByExpr keys and sums over div() differ from the reference |
| [V12](#v12) | medium | no | SQLite | groupByExpr(field("doc.flag")) over a dotted embedded boolean returns 0/1 on SQLite (C4 residual, undocumented) |
| [V2](#v2) | medium | no | Postgres, Postgres (pg-mem), MySQL, SQLite, Mongo | C41 fold skips value-expression comparisons: eq(field("n"), "7") still coerces in filters, patchWhere/patch guards, cond() aggregates and groupByExpr keys |
| [V3](#v3) | medium | yes | Postgres, Postgres (pg-mem), MySQL | Partial unique index predicates are not folded: a mistyped where makes Postgres/MySQL enforce a key the reference doesn't |
| [V4](#v4) | medium | no | Postgres, SQLite | C44 incomplete: NUL in a uuid, a relation comparand or a value-expression literal still reaches Postgres; SQLite truncates it in a concat key |
| [V5](#v5) | medium | no | SQLite | C41 incomplete on SQLite: dotted embedded paths and text matches on non-text fields still compare across types |
| [V6](#v6) | medium | no | SQLite | SQLite select(): an absent date() field comes back as 1970-01-01 (and booleans as 1/0), changing computed fields too |
| [V7](#v7) | medium | no | SQLite, Mongo | Null comparands bypass the fold and engines disagree: SQLite neq(x, null) drops present rows; Mongo lte/gte/in null match absent rows |
| [V8](#v8) | medium | no | SQLite, Mongo | A date() computed natively past the Date range is stored as an unreadable Invalid Date on SQLite and Mongo |
| [M10](#m10) | low | no | Mongo | Value-expression field paths are not checked for a leading $, so field('$ROOT') reaches Mongo's $$ROOT and returns whole documents |
| [M11](#m11) | low | yes | Mongo | Docs overstate Mongo guarantees: raw() returns __ttl although 'Reads never return it'; README calls the standalone flush atomic |
| [SQL-14](#sql-14) | low | yes | MySQL | The MySQL 'a migration renames and drops text columns a unique index covers' test never runs RENAME COLUMN, so withoutFunctionalDependents' rename branch is untested |
| [SQL-15](#sql-15) | low | yes | Postgres (pg-mem) | A custom dialect spread from postgresDialect loses its overrides on pg-mem for ADD COLUMN, every migration statement and every query with an IN list over 1,000 values (UPGRADING says 'for ALTERs') |
| [L11](#l11) | low | no | SQLite, D1 | A computed patch on an embedded dotted path stores 1/0 on SQLite, while the reference writes a literal top-level key |
| [R10](#r10) | low | yes | Postgres (pg-mem) (test only) | foreignWrite.test.ts skips pg-mem without a stated reason |
| [V13](#v13) | low | yes | all (type-level) | groupByExpr/groupByMany type key as JsonValue but return a Date for a bare date() field |
| [DOCS-3](#docs-3) | low | yes | Mongo, SQLite, MySQL | UPGRADING's Mongo command for finding NUL text fails, and none of the NUL finders reach array()/embedded() values |
| [DOCS-4](#docs-4) | low | yes | Postgres | UPGRADING's Postgres duplicate finder for a relation unique index lists missing and JSON-null keys as duplicates |
| [DOCS-5](#docs-5) | low | yes |  | Fixture bug files still describe their cases as it.fails / @ts-expect-error pins, and passing tests carry bug-describing titles |
| [DOCS-6](#docs-6) | low | yes | Mongo | The redmine-4 pin is a timing-dependent guard for Mongo's index-build gate, and it catches any error as success |

## High

### M1

**A TTL index left in the database after it is taken out of define() keeps deleting documents by a stale __ttl copy**

- Area: Mongo
- Engines: Mongo
- New in the fix release: yes
- Where: `src/backends/mongo/MongoBackend.ts:362-374 (registerModel recomputes ttlFields only from the declared indexes)`; `src/backends/mongo/MongoBackend.ts:814-820 (persist keeps copies only for ttlFields)`; `src/backends/mongo/MongoBackend.ts:1234-1254 (compileMongoUpdate, same)`; `docs/UPGRADING.md:632-648`
- Repro: [`open-bugs/repros/mongo/V_M1_ttlStaleCopy.test.ts`](open-bugs/repros/mongo/V_M1_ttlStaleCopy.test.ts)

The TTL index is now built over __ttl.<field>, and only writes made while the model declares that TTL index update the copy. Registration never drops an index. If a later deploy removes the TTL index from define() (to stop expiring), or a migration renames the TTL field without dropping the old index, the old index stays in the database. The copy is then frozen at its last value, and the TTL monitor deletes documents by that date, even after the application has moved the real field far into the future. With the old raw-field index, MongoDB's TTL followed the field. Before this change it deleted nothing. UPGRADING says only that every writing process must run this release 'with the TTL index declared'. It never says that removing the declaration also requires a dropIndex, and that without one live records are deleted.

**Fix:** In MongoBackend.registerModel/provisionIndexes, list the collection's indexes. For any index keyed on __ttl.<path> that the model no longer declares, either keep that path in ttlFields so writes keep the copy in step, or report it through onProvisionError and name the db.<model>.dropIndex to run. Have the dropIndex lowering in lowerMigrationOp also $unset the matching __ttl.<path>. In UPGRADING (TTL bullet), add that removing or renaming a TTL index needs an explicit dropIndex, or live records are deleted by the stale copy.

### M2

**A patch with a computed set (setExpr) silently drops push/addToSet/pull ops in the same patch**

- Area: Mongo
- Engines: Mongo
- New in the fix release: no
- Where: `src/backends/mongo/MongoBackend.ts:1236-1237 (computed branch returns pipelineUpdate only)`; `src/backends/mongo/MongoBackend.ts:1291-1317 (pipelineUpdate has no case for push/addToSet/pull)`; `src/repository/Repository.ts:924-934 (nativePatchable returns true for array ops)`
- Repro: [`open-bugs/repros/mongo/V_M2_setExprArrayOps.test.ts`](open-bugs/repros/mongo/V_M2_setExprArrayOps.test.ts)

When any op is setExpr, compileMongoUpdate emits an aggregation-pipeline update. pipelineUpdate's switch ignores push, addToSet and pull, so those ops are dropped. No error is raised and patch()/patchWhere() report success. The reference, and the read-modify-write path, apply them. The fix release added an 'after' follow-up update for the TTL-only case (array ops beside inc/mul on a TTL field) but left the computed branch unchanged.

**Fix:** In compileMongoUpdate (MongoBackend.ts), when the computed branch is taken, compile the array ops into the same $set stage, evaluated against the pre-update document. push becomes $concatArrays:[{$ifNull:['$f',[]]}, {$literal:values}]. addToSet becomes an ordered append of values not already in the array, via $reduce/$filter (not $setUnion, which reorders). pull becomes $filter with $not:$in. Or return them as an 'after' classic update, as the TTL path already does. A last resort is for Repository.nativePatchable to return false when setExpr is mixed with array ops.

### SQL-1

**MySQL: a transaction that touches a model whose provisioning failed runs that model's DDL inside the transaction, and the implicit commit keeps writes the failed transaction should have rolled back**

- Area: SQL (Postgres, MySQL)
- Engines: MySQL
- New in the fix release: yes
- Where: `src/backends/sql/SqlBackend.ts:911`; `src/backends/sql/SqlBackend.ts:993`; `src/backends/sql/SqlBackend.ts:1094-1104`
- Repro: [`open-bugs/repros/sql/v-provision-retry-transaction.test.ts`](open-bugs/repros/sql/v-provision-retry-transaction.test.ts) (cases '[MySQL] SQL-1: ...' and '[MySQL] SQL-1 after a passing failure ...'; fail on MySQL, pass on Postgres)

the fix release's retry, ensure() at line 1094, deletes a failed provisioning from `provisioned`. transaction() at line 911 only awaits the memos that are still present, and forTransaction() at line 993 copies only those memos to the scope. So a model whose provisioning failed has no memo in the scope. The scope's first read or write of that model calls `scoped.ensure()`, which calls `provision()` on the transaction's connection and runs CREATE INDEX or ALTER TABLE inside the open transaction. On MySQL any DDL commits implicitly, so the transaction's earlier writes are committed. The transaction then fails with the provisioning error, and its ROLLBACK has nothing left to undo. The comments at lines 770-771 and 909-910 say DDL must never run inside the transaction for exactly this reason. Before this change a provisioning failure was swallowed and memoized as resolved, so this path never ran.

**Fix:** SqlBackend.ts: a transaction scope must never provision. (1) In transaction(), before BEGIN, re-run this.ensure(model) for every registered model (this.schemas.keys()) with Promise.allSettled, so a passing failure is retried on the pool and outside the transaction. (2) In forTransaction(), give the scope an ensure() that does not call provision() when a model has no memo. Have it reject with that model's last provisioning error, kept in a lastProvisionError map filled by ensure()'s catch. Do not fall back to provisioning on txExec.

### L1

**SQLite: writes on one connection interleave. An overlapping persist, transaction commit or upsert fails and loses its rows; a patch is silently rolled back after reporting success and emitting an event; reads see uncommitted rows**

- Area: SQLite, IndexedDB, in-memory
- Engines: SQLite
- New in the fix release: yes
- Where: `src/backends/sqlite/SQLiteBackend.ts:443-459 (runAtomic: BEGIN, then an await per statement, then COMMIT)`; `src/backends/sqlite/SQLiteBackend.ts:352-362 (upsertRaw BEGIN IMMEDIATE)`; `src/backends/sqlite/SQLiteBackend.ts:319-326,365-377 (patch/patchMany emit right after the UPDATE)`; `src/backends/sqlite/SQLiteBackend.ts:100-106 (new comment that claims each persist is atomic)`; `src/repository/RepositoryManager.ts:366-377 (batching commit = replay + backend.persist)`
- Repro: [`open-bugs/repros/local/L1-sqlite-interleaved-writes.test.ts`](open-bugs/repros/local/L1-sqlite-interleaved-writes.test.ts)

runAtomic keeps a BEGIN…COMMIT open across awaits on the backend's single connection. With node:sqlite, a sync driver, each await still yields. Anything else on the same backend that runs in that window shares the open transaction. Four effects follow:
(1) A second persist() fails with 'cannot start a transaction within a transaction'. That includes another orm.transaction's commit and any upsert, whose BEGIN IMMEDIATE collides the same way. The queue was already taken, so its rows are lost.
(2) A native patch/patchWhere whose UPDATE lands inside another call's open persist is undone by that persist's ROLLBACK. The patch has already resolved, and since C27 it has also emitted a `saved` event carrying the new value.
(3) A query in the window sees uncommitted rows.
the fix release/C24 says concurrent transactions on batching engines no longer flush or discard each other's writes. On SQLite, two concurrent transaction commits still collide. The new CAPABILITIES comment rules out an interactive transaction because one connection would 'share its uncommitted state and its COMMIT/ROLLBACK with everything else running on it', but persist() already does exactly that. D1 is unaffected: its persist is one batch() call, and its upsert has no BEGIN.

**Fix:** In src/backends/sqlite/SQLiteBackend.ts, add a per-backend promise-chain mutex (for example a private `exclusive<T>(fn)`).
- Run runAtomic's BEGIN…COMMIT, upsertRaw's BEGIN IMMEDIATE block and migration DDL under it.
- Have patch, patchMany, acquireLease and query/count/aggregate wait on the same chain, or at least wait while a write transaction is open.
- Call emitWritten only after the statement is outside any open transaction (or committed).
- Skip the mutex when db.batchWrite is set (D1).
- Add regression tests for two concurrent orm.transaction commits and for a patch during a failing persist.

### L2

**A unique index over a dotted path is never enforced by the reference or by IndexedDB's new partial check (uniqueKey reads record[field]), including the README's paid_billing example**

- Area: SQLite, IndexedDB, in-memory
- Engines: reference, IndexedDB
- New in the fix release: yes
- Where: src/backends/util/unique.ts uniqueKey: `const value = record[field]`; `src/backends/memory/InMemoryBackend.ts:200-240 (checkUnique)`; `src/backends/indexeddb/IndexedDBBackend.ts:266-296 (checkPartialUnique; also `change.record[field]` for the index lookup)`; `src/migrations/execute.ts:401-410 (assertUniqueBuildable)`; `README.md:139-145`
- Repro: [`open-bugs/repros/local/L2-dotted-unique.test.ts`](open-bugs/repros/local/L2-dotted-unique.test.ts)

uniqueKey looks each key field up as a top-level property. A field such as 'billing.customerId' is therefore always undefined, so the record never holds a key. The README now advertises unique indexes 'also over ... an embedded field's dotted path', with the example `{ name: 'paid_billing', fields: ['billing.customerId'], unique: true, where: eq('tier','pro') }`. What happens with that example depends on the engine:
- The reference accepts duplicates, with or without `where`.
- IndexedDB's new checkPartialUnique (C12) uses the same uniqueKey and so accepts partial duplicates. A full index there is enforced natively.
- SQLite refuses both, through a native index on json_extract('$.billing.customerId').
The reference is the engine that's wrong here. assertUniqueBuildable has the same blind spot, so a migration adding such an index skips the friendly pre-check, and SQL then fails with its own error. No test in the diff covers a dotted unique key (partialUnique.test.ts and uniqueConstraint.test.ts use top-level fields only).

**Fix:** In src/backends/util/unique.ts uniqueKey, read each field with the dotted-path getter the expression layer uses (getPath) instead of record[field]. Do the same for `values` in IndexedDBBackend.checkPartialUnique and in assertUniqueBuildable (src/migrations/execute.ts). Add full and partial dotted-path cases to partialUnique.test.ts / uniqueConstraint.test.ts on every engine.

### R1

**A throwing transaction silently discards other requests' queued writes, and their persist() then resolves as if it succeeded**

- Area: Repository and transactions
- Engines: InMemory, Postgres (pg-mem), every batching engine and SqlBackend with exec.transaction, by code path
- New in the fix release: no
- Where: src/repository/RepositoryManager.ts transaction(): batching catch `this.backend.discardPending(); PendingWrites.drop(this.pending.take())`, interactive catch `PendingWrites.drop(this.pending.take())`; `src/backends/sql/SqlBackend.ts:925-930 (moves the whole outer queue into the tx at BEGIN) and :955-957 (discardPending on throw)`; `README.md:56-63 (quick-start example)`; `docs/UPGRADING.md:131-144`
- Repro: [`open-bugs/repros/repository/txShared.test.ts`](open-bugs/repros/repository/txShared.test.ts) (cases 2 and 3; fail on memory and pg-mem)

The outer repositories share one backend queue. When any transaction throws, the manager discards that whole queue: writes from an unrelated request that is not in a transaction, and writes the same caller queued before the transaction began. On Postgres/MySQL the earlier queue is moved into the transaction at BEGIN and rolled back with it. Nothing raises an error for the other request: its later persist() resolves normally, and PendingWrites.drop removes its instance from the identity map. The documentation understates this. UPGRADING says only that outer writes made "inside the callback" are discarded. The README's first transaction example writes through the outer `users` repository and says it is "kept apart from concurrent transactions", which it is not. The old code also discarded the queue, so this is pre-existing, but the new documentation describes it wrongly.

**Fix:** RepositoryManager.transaction: on a throw, stop calling backend.discardPending() for the whole queue. Either route outer-repository writes made during fn into the UnitOfWork, or snapshot the queue length at entry and discard only what came after it. SqlBackend.transaction: stop adopting the pre-BEGIN saveQueue/removeQueue into the scope, and stop discarding the outer queue in the catch. Change the README first example to use tx.repository(), and correct the UPGRADING wording.

### R3

**After patch(), an instance reached through a relation stays stale, and saving it writes the old values back over the patch (all 7 engines)**

- Area: Repository and transactions
- Engines: reference, SQLite, IndexedDB, Postgres (pg-mem), Postgres, MySQL, Mongo
- New in the fix release: no
- Where: src/repository/Repository.ts patch(): `this.cache.deleteInstance(uuid)` before the write; src/repository/Repository.ts change handler / adoptCommitted()
- Repro: [`open-bugs/repros/repository/patchIdentity.test.ts`](open-bugs/repros/repository/patchIdentity.test.ts) (first case; fails on all 7 engines)

patch() evicts the cached instance before it writes, so adoptCommitted never brings that instance up to date. Other cached instances still hold it through their relations: posts.get(p).author is the old object, and repeated get()s keep returning it. When that object is edited and saved, computeDirty diffs it against the new baseline the patch's change event set, so the patched field counts as dirty and its old value is written back. The patch is silently lost. The base commit behaves the same on every engine. But the new adoptCommitted exists to prevent exactly this (its comment: the next save "diffs them as edits against the new baseline — writing them back over the committed ones"), and patch opts out of it on purpose.

**Fix:** Repository.patch: don't evict. Let the change event's adoptCommitted bring the cached instance up to the committed values (its three-way merge keeps unsaved local edits), and return that instance. If a fresh 'before' object must stay, then when the evicted instance is saved, computeDirty has to diff it against the baseline it was loaded with: keep a per-instance baseline, e.g. a WeakMap keyed by instance, rather than the per-uuid one.

### V11

**notInList across a reference relation ("owner.name") is never rewritten, so it excludes nothing**

- Area: Values, expressions and aggregates
- Engines: reference, SQLite, IndexedDB, Postgres (pg-mem), Postgres, MySQL, Mongo
- New in the fix release: no
- Where: `src/repository/Repository.ts:1231-1236 (the nin case only does arrayMembership and foldComparand; no relation rewrite as for compare/in/contains/between)`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V11 (V11a and V11b fail on the reference and all 6 engines)

inList("owner.name", ["Ann"]) is rewritten through the owners repository and returns [i1]. notInList("owner.name", ["Ann"]) is passed through as is, and is evaluated against the stored uuid string, where the path is absent. So it matches every row, including i1, whose owner is Ann. The answer is wrong but the same on every engine.

**Fix:** In Repository.preprocessWhere's nin case, when the head of a dotted path is a reference relation: sub-query the target with in(rest, values) for the matching uuids. For a to-one, rewrite to nin(local, uuids), so rows with no owner still match as the reference's nin does. For a to-many, rewrite to and(...uuids.map(u => not(contains(local, u)))). Apply the same treatment to neq across a relation.

### V9

**min/max reduce with Math.min(...nums), which throws RangeError past about 200k values on every in-memory aggregate path**

- Area: Values, expressions and aggregates
- Engines: reference, IndexedDB, decorators (Policy/Hooks/Sync), BackendAdapter, SQL in-memory reductions
- New in the fix release: no
- Where: `src/expressions/aggregateReduce.ts:72-75`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V9 (fails on the in-memory path; no live DB needed)

reduceWithExpr spreads the whole value list into Math.min/Math.max, and V8 throws 'Maximum call stack size exceeded' at about 200k arguments. After C9 every non-push-down aggregate goes through reduceStored → reduceAggregatePlan → reduceWithExpr: the reference, IndexedDB, the decorators, and BackendAdapter's server-side reduction. So a.max("n") over 250k rows throws, while the push-down engines answer.

**Fix:** src/expressions/aggregateReduce.ts reduceWithExpr: replace the spreads with a loop (let m = nums[0]; for (const x of nums) if (x < m) m = x). Check windowReduce.ts and any other Math.min(...)/Math.max(...) over row-sized arrays too.

### DOCS-1

**Mongo: a partial unique index that 19579fc built makes ready() reject and blocks every write to that model after upgrade. UPGRADING says it is kept and that Mongo needs nothing.**

- Area: Docs and tests
- Engines: Mongo
- New in the fix release: yes
- Where: `src/backends/mongo/MongoBackend.ts:417-436`; `src/backends/mongo/MongoBackend.ts:479-487`; `docs/UPGRADING.md:411-412`; `docs/UPGRADING.md:649-655`; `src/backends/mongoBackend.test.ts:437`
- Repro: [`open-bugs/repros/docs/docs-verify-mongoUpgrade.test.ts`](open-bugs/repros/docs/docs-verify-mongoUpgrade.test.ts)

For `{ unique: true, where }`, 19579fc built `partialFilterExpression: <bare where>`. HEAD asks for `{ $and: [where, keyFilter] }` under the same name. The code keeps the old index only when createIndex fails with code 85 (`code === 85 && keyFilter`). Live MongoDB answers 86 (IndexKeySpecsConflict) instead, because a different partial filter counts as a different index. So the keep-it branch never runs. The error rejects provisionIndexes, and because of the new write gate (ensure/ensureAll), every persist, patch, patchWhere and upsert on that model then fails with "An existing index has the same name as the requested index". Mongo was the one engine that already honoured `where`, so any Mongo app with a partial unique index stops writing after the upgrade. Yet UPGRADING says "IndexedDB and Mongo need nothing … Mongo always honoured `where`" and "one an earlier release built with the bare filter is kept as it is". The only test of this branch (mongoBackend.test.ts:437) uses a fake collection that rejects with code 85, so it can't catch this. The same dead code-85 branch also covers a plain unique index built before the key filter existed; with the gate, that case now blocks writes too.

**Fix:** Two changes in src/backends/mongo/MongoBackend.ts provisionIndexes. (1) In the createIndex catch, treat code 86 like 85: read collection.indexes(), find the index with that name, and keep it if it has the same key, is unique, and its partialFilterExpression deep-equals the bare `where` (or, for a plain unique, has no filter or the old key filter). Otherwise rethrow, or dropIndex and rebuild. (2) Add a live test in mongoProvisioning.test.ts that seeds the 19579fc shape. If the keep behaviour is dropped instead, change UPGRADING (Unique indexes and Mongo > Partial indexes): tell Mongo users to db.<model>.dropIndex("<name>") before deploying, or run the dropIndex/addIndex migration, and remove 'Mongo needs nothing'. Run the repro from src/<dir>/ of the worktree.

### DOCS-2

**README's flagship partial unique index over `billing.customerId` isn't enforced on the reference or IndexedDB, and IndexedDB regressed from refusing to accepting**

- Area: Docs and tests
- Engines: InMemory, IndexedDB
- New in the fix release: yes
- Where: `README.md:140-145`; `src/backends/util/unique.ts:134-144`; `src/backends/indexeddb/IndexedDBBackend.ts:503-526`; `docs/UPGRADING.md:375-380`; `docs/UPGRADING.md:679-680`; `src/backends/sqlProvisioning.test.ts:241-257`
- Repro: [`open-bugs/repros/docs/docs-verify-dottedUnique.test.ts`](open-bugs/repros/docs/docs-verify-dottedUnique.test.ts)

README's model example declares `{ name: "paid_billing", fields: ["billing.customerId"], unique: true, where: eq("tier", "pro") }` and says unique indexes work "also over … an embedded field's dotted path". `uniqueKey()` reads `record[field]`, and `record["billing.customerId"]` is undefined, so the key is null and nothing is enforced. That breaks the reference (full and partial) and IndexedDB's partial path, which the fix release changed to rebuild the index non-unique and check it in JS. SQLite, pg-mem, Postgres, MySQL and Mongo refuse the duplicate. So the reference disagrees with every engine. On IndexedDB this is a regression: at 19579fc a native unique index over the keyPath refused the second 'pro' account, and HEAD accepts it. Because "the next open rebuilds the IndexedDB index as non-unique", an existing browser database also loses the constraint when it upgrades. The new sqlProvisioning test for an embedded-path unique runs only on Postgres/MySQL, with hard-coded expectations, and is never compared with the reference. Integration noted that the README example is not run by any test. The repository reviewer may report the reference half as well; the IndexedDB regression and the README claim are specific to this area.

**Fix:** In src/backends/util/unique.ts uniqueKey(), read each field with the reference's dotted-path getter (the getPath the InMemory filter evaluator uses) instead of record[field]. inUniqueScope already goes through parse().match. That one change fixes InMemoryBackend (lines 74/225/251/263), IndexedDBBackend's partial check (279/288) and the SQL/Mongo pre-checks. Add the README Account index to a cross-engine test that includes the reference and IndexedDB (e.g. partialUnique.test.ts).

## Medium

### M12

**Dotted paths that pass through arrays match by element on Mongo, and positional segments (xs.0) index the array; the reference does neither**

- Area: Mongo
- Engines: Mongo
- New in the fix release: no
- Where: `src/backends/mongo/MongoBackend.ts:1053-1066 (dotted property passed through as a Mongo path)`
- Repro: [`open-bugs/repros/mongo/V_M12_dottedArrayPath.test.ts`](open-bugs/repros/mongo/V_M12_dottedArrayPath.test.ts)

A filter on doc.items.sku, where doc.items is an array of subdocuments, matches on Mongo if any element has that sku. The reference's getPath gives undefined and does not match. gt('xs.0', 0) indexes the array on Mongo, and the reference does not. This is separate from C35, and every embedded() model that holds arrays of objects hits it.

**Fix:** Either compile dotted filter leaves on Mongo through a non-traversing form, an $expr over nested $getField with a $type:'object' guard at each step (this loses the index), or refuse a dotted path whose prefix is a declared array() field. At minimum, state the Mongo divergence in docs/QUERY_SURFACE.md §4 and add a cross-engine test.

### M3

**The fail-closed index gate blocks every write when a non-unique or TTL index changes under the same name (for example a new ttlSeconds)**

- Area: Mongo
- Engines: Mongo
- New in the fix release: yes
- Where: `src/backends/mongo/MongoBackend.ts:385-398 (ensure)`; `src/backends/mongo/MongoBackend.ts:415-438 (provisionIndexes: code 85 is tolerated only when keyFilter, code 86 rethrown)`; `src/backends/mongo/MongoBackend.ts:789 (persist awaits ensureAll)`; `docs/UPGRADING.md:612-619`
- Repro: [`open-bugs/repros/mongo/V_M3_indexRedefined.test.ts`](open-bugs/repros/mongo/V_M3_indexRedefined.test.ts)

Every Mongo write now waits for ensure(model), and a failed createIndex fails the write. createIndex fails with IndexOptionsConflict (85) or IndexKeySpecsConflict (86) when an index keeps its name but changes its options or keys. Changing ttlSeconds is an ordinary edit. So is adding a key to a plain index. After such an edit, every persist/patch/patchWhere/upsert to the model fails on Mongo until someone runs dropIndex by hand. On the SQL engines, CREATE INDEX IF NOT EXISTS keeps the old index and writes go on. Before this change the Mongo writes also went on; only ready() rejected. Failing closed protects nothing for a non-unique index. UPGRADING lists duplicates and 'an index refused as described here' as causes, but not a changed index definition.

**Fix:** In MongoBackend.ensure/provisionIndexes, gate writes only on indexes that carry a constraint (unique, including partial unique). For a non-unique or TTL index whose build fails, report it through onProvisionError and let writes proceed. For a TTL index whose only change is ttlSeconds (code 85 with an existing expireAfterSeconds), run collMod {index:{name, expireAfterSeconds}} in place. Document the behaviour for a changed definition in UPGRADING's 'Writes wait for the model's index build' bullet.

### M4

**C7 incomplete on Mongo: an upsert matched by contains() on an array() field stores a bare scalar in the array field, and isNull() seeds an explicit null**

- Area: Mongo
- Engines: Mongo
- New in the fix release: no
- Where: `src/backends/mongo/MongoBackend.ts:641-674 (updateOne with upsert: Mongo seeds the filter's equality fields)`; `src/backends/mongo/MongoBackend.ts:1091-1095 (contains compiles to {f:{$eq:v}})`; `src/backends/mongo/MongoBackend.ts:1102-1106 (isNull compiles to {f:null})`; `src/repository/Repository.ts:826-857 (upsertSeed only walks compare/in)`; `docs/UPGRADING.md:178-182`
- Repro: [`open-bugs/repros/mongo/V_M4_upsertSeed.test.ts`](open-bugs/repros/mongo/V_M4_upsertSeed.test.ts)

The C7 decision is that an upsert's insert seeds only uuid and declared top-level scalars, the same on every engine. The Repository builds that seed and sends the whole record as $setOnInsert. Mongo's server still seeds any equality in the filter that $setOnInsert does not override. Two shapes on declared top-level fields fall outside UPGRADING's documented exceptions (dotted paths and undeclared fields): (1) contains('tags','x') compiles to {tags:{$eq:'x'}}, and with tags absent from the insert half the server inserts tags:'x', a string in an array<string>() field, which reads back as a string; (2) isNull('nick') compiles to {nick:null}, so the server inserts an explicit nick:null and exists('nick') then matches.

**Fix:** In MongoBackend.upsert, collect the top-level paths the compiled filter's equality leaves would seed (compare '=', isNull, contains, single $in) that are not in mappedInsert or mappedSet. When result.upsertedId is set, $unset them in a follow-up updateOne({_id:upsertedId}) before emitWritten. Or compile those leaves under $expr only for the upsert filter, so the server does not seed from them. Fix the UPGRADING wording.

### M6

**inList/notInList with a null member treat an absent field as null on Mongo; eq/neq(null) were fixed but the list forms were not**

- Area: Mongo
- Engines: Mongo
- New in the fix release: no
- Where: `src/backends/mongo/MongoBackend.ts:1085-1090 (in/nin pass null through to $in/$nin)`; `src/backends/mongo/MongoBackend.ts:1059-1060 (compare uses $type:'null' for the same reason)`
- Repro: [`open-bugs/repros/mongo/V_M6_inListNull.test.ts`](open-bugs/repros/mongo/V_M6_inListNull.test.ts)

compare() maps eq/neq(null) to {$type:'null'} because Mongo's null equality also matches a missing field, which the reference does not. in() and nin() pass null straight into $in/$nin, where the same Mongo rule applies. inList(x,[null]) therefore matches absent fields, and notInList(x,[null]) drops them. The same compiled $in reaches partial index filters through PartialFilterVisitor.

**Fix:** In MongoVisitor.in (MongoBackend.ts), when the values include null, compile to {$or:[{f:{$in:nonNull}}, {f:{$type:'null'}}]}. In nin, compile to {$and:[{f:{$nin:nonNull}}, {f:{$not:{$type:'null'}}}]}, dropping the empty $in/$nin when nonNull is empty. Check that compilePartialFilter accepts the $or form, or refuse it there.

### M7

**C36 residual: a unique index over an embedded() (or scalar()) field that holds arrays is still enforced per element on Mongo**

- Area: Mongo
- Engines: Mongo
- New in the fix release: no
- Where: `src/backends/mongo/MongoBackend.ts:460-463 (planIndex refuses only types.get(path) === 'array')`; `src/backends/mongo/MongoBackend.ts:969-976 (refuseStoredArrays only for undeclared fields in a migration addIndex)`
- Repro: [`open-bugs/repros/mongo/V_M7_uniqueEmbeddedArray.test.ts`](open-bugs/repros/mongo/V_M7_uniqueEmbeddedArray.test.ts)

The refusal checks only the declared type 'array'. An embedded<string[]>() field, or a custom scalar() that stores arrays, builds a multikey unique index. Mongo then refuses two records that share any one element, and the same elements reordered, where the reference compares the whole value. The fix release listed this as a concern, but UPGRADING only says 'A unique index over an array() field is refused'.

**Fix:** In MongoBackend.registerModel/planIndex, for a unique index over an embedded or other non-array scalar field, run refuseStoredArrays at registration. In persist/patch/upsert (toStored), refuse writing an array value into a field covered by a declared unique index. Add to UPGRADING that unique over a field holding arrays is refused on Mongo.

### M8

**Mongo date buckets now throw on any non-numeric string ($toLong), where the reference returns null**

- Area: Mongo
- Engines: Mongo
- New in the fix release: no
- Where: `src/backends/mongo/MongoBackend.ts:1412-1414 (toMongoDate = {$toDate:{$toLong:x}})`; `src/expressions/values.ts:130-137 (reference: Number(value), non-finite -> null)`
- Repro: [`open-bugs/repros/mongo/V_M8_dateBucketText.test.ts`](open-bugs/repros/mongo/V_M8_dateBucketText.test.ts)

C37 changed datepart/datestring to $toDate($toLong(x)). $toLong raises ConversionFailure on a non-numeric string, so a single document whose operand is, say, an ISO date string or any text fails the whole aggregate, $expr filter or computed patch. The reference evaluates Number(value) and gives null for NaN. Before the change, an ISO string at least converted. Now the entire query throws. ttlStage guards with $type, but toMongoDate has no guard.

**Fix:** In toMongoDate (MongoBackend.ts:1412), use {$toDate:{$convert:{input:x, to:'long', onError:null, onNull:null}}}, so a value Number() can't read yields null, as in the reference.

### M9

**Under objectIdIdentity, value-expression comparisons on uuid or reference fields never match**

- Area: Mongo
- Engines: Mongo
- New in the fix release: no
- Where: `src/backends/mongo/MongoBackend.ts:1418 (MONGO_VALUES.field: path => '$'+path, no identity/reference mapping)`; `src/backends/mongo/MongoBackend.ts:1067-1070 (expr)`
- Repro: [`open-bugs/repros/mongo/V_M9_objectIdExpr.test.ts`](open-bugs/repros/mongo/V_M9_objectIdExpr.test.ts)

The filter compiler maps uuid to _id and encodes ids for reference fields. The value-expression compiler does neither. With objectIdIdentity, field('uuid') reads a nonexistent '$uuid', and field('owner') reads an ObjectId that is compared with a hex-string literal. eq(field(...), id) and cmp(...) therefore never match, and groupByExpr/sort keys computed from them are wrong.

**Fix:** Make MONGO_VALUES a factory over (identity, refs) in MongoBackend.ts and thread it through compileMongoFilter.expr, groupId, aggregateAccumulator, pipelineUpdate and the sort compile. field('uuid') maps to '$'+identity.field. For objectId identity, wrap the uuid and reference fields in {$toString:...} so they compare with the hex-string literals. Then keep keyOf from decoding the group keys a second time.

### SQL-11

**Postgres: a fractional or huge numeric comparand on an integer()/date() column throws 'invalid input syntax for type bigint' (inline and the new = ANY path)**

- Area: SQL (Postgres, MySQL)
- Engines: Postgres, Postgres (pg-mem)
- New in the fix release: no
- Where: `src/backends/sql/compile.ts:196-206`; `src/backends/sql/compile.ts:238-251`; `src/backends/sql/dialect.ts:365-369`
- Repro: [`open-bugs/repros/sql/v-in-lists-fractional.test.ts`](open-bugs/repros/sql/v-in-lists-fractional.test.ts) (fails on Postgres and pg-mem)

A number comparand is bound as text ('1.5', '1e+21'). Postgres infers the parameter's type from the bigint column and fails to parse it. The same happens to the array literal that anyOf binds for lists over 1,000 values. foldMistypedComparand does not fold these because the JSON type (number) fits.

**Fix:** compile.ts compare/in/between on a column whose type is integer or date, with a comparand that is not a safe integer: fold at compile time (eq/in members cannot match and are dropped; for ranges use Math.ceil/floor with the comparator adjusted; values past 2^53 become constant true/false), or cast the parameter explicitly (`col > ?::float8`, `= ANY(?::float8[])` in dialect.anyOf).

### SQL-12

**cond/switch with a non-boolean test: Postgres throws, MySQL/SQLite read text as false, and numericOperand's doc says the tests 'may be anything'**

- Area: SQL (Postgres, MySQL)
- Engines: Postgres, Postgres (pg-mem), MySQL, SQLite
- New in the fix release: no
- Where: `src/backends/sql/compile.ts:320-327`; `src/backends/sql/valueSql.ts:23-46`
- Repro: [`open-bugs/repros/sql/v-not-null-groupby-cond.test.ts`](open-bugs/repros/sql/v-not-null-groupby-cond.test.ts) (cases 'cond with a numeric test', 'cond with a text test')

compileValue emits `CASE WHEN <test> THEN ...` for any test. The reference's truthy() treats any non-empty string and any non-zero number as true. Postgres requires a boolean, and MySQL/SQLite convert text to a number ('x' becomes 0, false). The integration change makes more cond/switch sums push down, and numericOperand's doc says branch tests may be anything, but a non-boolean test doesn't match the reference.

**Fix:** valueSql.ts / compile.ts compileValue 'cond'/'switch': push down only when each test is provably boolean (vcompare/vand/vor/vnot or a boolean() field); otherwise return null so the reference evaluates it. Or wrap the test in a type-aware truthiness expression: `(col IS NOT NULL AND col <> 0)` for numbers, `(col IS NOT NULL AND col <> '')` for text. Fix the numericOperand doc.

### SQL-13

**MySQL: div() over integers is DECIMAL with div_precision_increment digits, so group keys and value sums lose precision**

- Area: SQL (Postgres, MySQL)
- Engines: MySQL
- New in the fix release: no
- Where: `src/backends/sql/valueSql.ts:89-100`
- Repro: [`open-bugs/repros/sql/v-mysql-division-precision.test.ts`](open-bugs/repros/sql/v-mysql-division-precision.test.ts) (fails on MySQL)

arithFragment writes `A * 1.0 / B`. On MySQL, bigint * 1.0 is DECIMAL, and dividing a DECIMAL adds only 4 digits of scale, so 1/3 becomes 0.33333. The compensated 'values' path for sums cannot recover precision that is already gone.

**Fix:** valueSql.ts arithFragment for '/' (and mod's truncate path): on MySQL force double arithmetic with `${A} * 1e0 / ${B}` or `CAST(${A} AS DOUBLE) / ${B}` (8.0.17+ is already required). Thread the dialect name in, or add a dialect hook for the float-division form.

### SQL-2

**Postgres: a unique index whose first 63 characters equal another declared index's whole name is never built, and dropIndex of it drops the other index**

- Area: SQL (Postgres, MySQL)
- Engines: Postgres
- New in the fix release: yes
- Where: `src/backends/sql/SqlBackend.ts:1200-1208`; `src/backends/sql/SqlBackend.ts:462`; `src/backends/sql/dialect.ts:541`
- Repro: [`open-bugs/repros/sql/v-pg-legacy-index-name.test.ts`](open-bugs/repros/sql/v-pg-legacy-index-name.test.ts) (both cases fail on live Postgres)

The provisioning step that reuses an index an earlier release built under its first 63 characters skips index A when `names.has(legacy) && !names.has(name)`. Its guard only counts other declared indexes whose *legacy* (truncated) name collides. It does not check whether `legacy` is another declared index's *physical* name. Take index B, whose physical name is exactly 63 characters, and index A, whose name begins with B's name and is longer. B is built first, and then A is taken to be B and skipped, on a fresh database. A unique constraint is silently missing while the reference enforces it. dropIndexNamed tries [physical, legacy, declared] in that order, so `m.dropIndex(model, A)` drops B.

**Fix:** SqlBackend.provision(): reuse `legacy` for index A only when no declared index of the model has physicalIndexName(model, other.name, limit) === legacy (in addition to today's legacy-collision check). Apply the same condition in dropIndexNamed() before trying the legacy name. Stronger option: before reusing the legacy index, compare its pg_indexes.indexdef columns and uniqueness with A's keys.

### SQL-3

**MySQL renameField rebuilds functional key parts from information_schema with half-done unescaping: a quote breaks the DDL, a backslash or non-ASCII literal silently changes a partial index's predicate**

- Area: SQL (Postgres, MySQL)
- Engines: MySQL
- New in the fix release: yes
- Where: `src/backends/sql/SqlBackend.ts:364`; `src/backends/sql/SqlBackend.ts:315-345`
- Repro: [`open-bugs/repros/sql/v-mysql-rename-partial-literal.test.ts`](open-bugs/repros/sql/v-mysql-rename-partial-literal.test.ts) (all 3 cases fail on MySQL)

mysqlIndexes() reads STATISTICS.EXPRESSION and only replaces `\'` with `'`. The catalog text is escaped twice: the literal is MySQL-escaped and then the whole expression is escaped again (`'it\'s'` is stored as `\'it\\\'s\'`). Non-ASCII text also comes back as mojibake through mysql2: `'é'` reads as `'Ã©'`. withoutFunctionalDependents() puts the expression back verbatim when a rename rebuilds a dependent index. A partial unique index is all functional `CASE WHEN <predicate> THEN col END` parts (the fix release), so its predicate literal is rebuilt wrong.

**Fix:** SqlBackend.withoutFunctionalDependents(): rebuild dependent indexes from the IndexSpec in this.indexes, recomputing partialIndexWhere/mysqlIndexColumns with the column renamed, instead of re-emitting catalog text. If the catalog must be used, read CAST(expression AS BINARY), decode it as UTF-8, and unescape \\ and \' in a single pass in mysqlIndexes(). keepingIndexes() has the same exposure.

### SQL-4

**Partial unique index predicates aren't folded for mistyped comparands: Postgres/MySQL coerce them, MySQL's `text = 0` puts every non-numeric string in scope, and Postgres refuses at ready()**

- Area: SQL (Postgres, MySQL)
- Engines: Postgres, Postgres (pg-mem), MySQL
- New in the fix release: yes
- Where: `src/backends/sql/indexPredicate.ts:47-49`; `src/backends/sql/indexPredicate.ts:60-71`; `src/backends/sql/SqlBackend.ts:1260`
- Repro: [`open-bugs/repros/sql/v-partial-index-predicates.test.ts`](open-bugs/repros/sql/v-partial-index-predicates.test.ts) (cases 'mistyped ...'; fail on Postgres, pg-mem, MySQL)

compileIndexPredicate passes a compare straight to compileWhere, and the Repository's foldMistypedComparand (C41) never sees IndexSpec.where. The reference never matches a mistyped comparand, so such an index has no scope. The SQL engines coerce the literal inlined into the DDL, and the bound parameter in the uniquePreCheck SELECT.

**Fix:** Fold the predicate once, before it reaches any backend. In RepositoryManager (where IndexSpecs are built from the declaration), run storedForm.foldMistypedComparand and foldNulComparand over each compare/in/nin/between node of decl.where, using the model's properties. Every backend then receives the reference's predicate. Alternative: compileIndexPredicate takes the column types and folds a comparand whose JSON type does not fit to FALSE (or TRUE for !=).

### SQL-5

**NOT over a nullable comparison drops absent rows on the SQL engines, in filters and now also in partial-unique-index scopes; vnot/vand/vor over a null field stay three-valued**

- Area: SQL (Postgres, MySQL)
- Engines: SQLite, Postgres, Postgres (pg-mem), MySQL
- New in the fix release: no
- Where: `src/backends/sql/compile.ts:100-103`; `src/backends/sql/compile.ts:304-319`; `src/backends/sql/indexPredicate.ts:36-39`
- Repro: [`open-bugs/repros/sql/v-not-null-groupby-cond.test.ts`](open-bugs/repros/sql/v-not-null-groupby-cond.test.ts) (the not()/negate/allOf/anyOf cases) and [`open-bugs/repros/sql/v-partial-index-predicates.test.ts`](open-bugs/repros/sql/v-partial-index-predicates.test.ts) (cases 'not eq (absent status)', 'not lt (absent n)'); both fail on SQLite, pg-mem, Postgres, MySQL

This is the lead the fix release left open. compileWhere emits `NOT (<inner>)`. When the inner comparison is NULL (field absent), the row is dropped, but the reference's not(eq(f,x)) keeps it. The fix release reuses this compile for partial-index predicates, so a row with the field absent is outside the index on SQL and inside it on the reference, and duplicates there are accepted. C29's compareFragment made vcompare two-valued but left vnot/vand/vor alone. `(NOT flag)` over a null flag is NULL, where the reference's !truthy(null) is true.

**Fix:** compile.ts compileWhere 'not' (and the SQLite compiler's) and indexPredicate.ts 'not': emit `NOT COALESCE((inner), FALSE)`, or push the negation down to the leaves (neq already handles NULL). In valueSql.ts, have vnot/vand/vor coalesce a maybe-null operand to the reference's truthiness (COALESCE(op, FALSE) for booleans).

### SQL-6

**MySQL retypeField integer→text of a field keyed by a partial unique index keeps the bigint functional key part: non-numeric values are refused and '1.0' collides with '1'**

- Area: SQL (Postgres, MySQL)
- Engines: MySQL
- New in the fix release: yes
- Where: `src/backends/sql/SqlBackend.ts:273`; `src/backends/sql/SqlBackend.ts:262-306`
- Repro: [`open-bugs/repros/sql/v-mysql-retype-partial.test.ts`](open-bugs/repros/sql/v-mysql-retype-partial.test.ts) (fails on MySQL only)

keepingIndexes rebuilds only indexes with a part where `part.name === op.field`. A MySQL partial unique index (the fix release) has only functional parts (`name` null), so it is not rebuilt. After `MODIFY code longtext` its hidden key column is still bigint. The fix release's keepingIndexes and its CASE parts were merged without covering this combination.

**Fix:** SqlBackend.keepingIndexes(): also treat an index as covering when any part.expr reads the column (`part.expr?.includes(this.dialect.column(op.field))`). Rebuild such an index from its IndexSpec (partialIndexWhere plus the MySQL partial key parts for the new type, hashing a TEXT part), not from the catalog text.

### SQL-7

**orm.transaction() fails with an unrelated model's provisioning error whenever that model's retry is in flight**

- Area: SQL (Postgres, MySQL)
- Engines: MySQL, Postgres, Postgres (pg-mem)
- New in the fix release: yes
- Where: `src/backends/sql/SqlBackend.ts:911`; `src/backends/sql/SqlBackend.ts:1094-1104`
- Repro: [`open-bugs/repros/sql/v-provision-retry-transaction.test.ts`](open-bugs/repros/sql/v-provision-retry-transaction.test.ts) (cases '[MySQL] SQL-7 ...' and '[Postgres] SQL-7 ...'; both fail)

transaction() starts with `await Promise.all([...this.provisioned.values()])`. Since the fix release, a model with a lasting provisioning failure re-attempts on every operation, and its attempt sits in `provisioned` while it runs. A transaction that starts meanwhile rejects with that other model's error, even if it never touches that model. Whether it fails depends on timing. Before, provisioning never rejected (failures were swallowed).

**Fix:** SqlBackend.transaction(): wait with Promise.allSettled instead of Promise.all, and fail the transaction only when its scope touches a model with no successful memo (the scoped ensure() from SQL-1).

### SQL-8

**C41's type-exact rule doesn't cover value-expression comparisons: eq(field(n), '7') matches on every SQL engine, eq(field(label), 0) matches 'abc' on MySQL and throws on Postgres**

- Area: SQL (Postgres, MySQL)
- Engines: Postgres, Postgres (pg-mem), MySQL
- New in the fix release: no
- Where: `src/backends/sql/valueSql.ts:187-195`; `src/backends/sql/compile.ts:350-354`
- Repro: [`open-bugs/repros/sql/v-mistyped-value-expr.test.ts`](open-bugs/repros/sql/v-mistyped-value-expr.test.ts) (fails on Postgres, pg-mem, MySQL)

foldMistypedComparand only rewrites compare/in/nin/between nodes. A comparison built with field() (an `expr` filter, or vcompare inside cond/groupByExpr/aggregates) reaches compareFragment, whose doc says 'Operands of different types still compare as the engine compares them'. UPGRADING.md:272 says 'A filter comparand of the wrong JSON type gets the reference's answer on every engine', and that is not true for these.

**Fix:** Option 1: extend Repository.foldComparand to Expr/vcompare nodes where one side is field(p) of a known stored JSON type and the other is a literal of another JSON type, folding to the constant false (true for !=). Option 2: in valueSql.compareFragment / compile.ts compileComparison, use the column types to emit that constant, including for two columns of different storage types. Either way, narrow UPGRADING.md:272 to string-property comparisons.

### SQL-9

**uniquePreCheck still binds one placeholder per record: a persist of more than 32,767 records fails on Postgres (C39/cloud #3 not applied to the pre-check)**

- Area: SQL (Postgres, MySQL)
- Engines: Postgres
- New in the fix release: no
- Where: `src/backends/sql/SqlBackend.ts:1262-1273`
- Repro: [`open-bugs/repros/sql/v-precheck-40k-postgres.test.ts`](open-bugs/repros/sql/v-precheck-40k-postgres.test.ts) (fails on Postgres)

precheckUnique builds `NOT (uuid IN (?, ...))` with one placeholder per saved uuid, plus `col IN (?, ...)` with one per key. That is 2N parameters for N records, and node-postgres writes the count in 16 bits. The fix release made read-side IN lists unbounded but left this path alone.

**Fix:** SqlBackend precheckUnique: on Postgres, bind the freed uuids as one array (`NOT (uuid = ANY(?))` through dialect.anyOf) and the single-column key list the same way. Chunk compound-key tuples so that each SELECT stays under about 30k parameters while keeping the full exclusion array as a single parameter.

### L10

**SQLite integer() sum whose total passes 2^53 throws ERR_OUT_OF_RANGE (node:sqlite) where the reference returns a number**

- Area: SQLite, IndexedDB, in-memory
- Engines: SQLite
- New in the fix release: no
- Where: `src/backends/sqlite/SQLiteBackend.ts:702-708 (aggregateSql: COALESCE(SUM(x), 0))`; `src/backends/sqlite/SQLiteBackend.ts:250-287 (aggregate pushes integer sums down)`
- Repro: [`open-bugs/repros/local/L10-sqlite-int-sum-overflow.test.ts`](open-bugs/repros/local/L10-sqlite-int-sum-overflow.test.ts)

SUM over INTEGER values yields an int64. node:sqlite refuses to read one above Number.MAX_SAFE_INTEGER. Each value can be a safe integer, which C19 now requires, while the group total is not: four rows of 3e15 bytes already overflow it. The aggregate fails outright instead of returning a float, as the reference and IndexedDB do.

**Fix:** In the SQLite aggregate compile (SQLITE aggregate map / aggregateSql in src/backends/sqlite/SQLiteBackend.ts), emit `TOTAL(x)` for sum. TOTAL returns a REAL, is 0.0 for an empty group and is compensated in 3.43+. Alternatively use `SUM(CAST(x AS REAL))`, or read the statement with setReadBigInts and convert to Number.

### L3

**SQLite inList/notInList with a null member disagrees with the reference, even on declared fields; SQLite is the only engine that diverges**

- Area: SQLite, IndexedDB, in-memory
- Engines: SQLite, D1
- New in the fix release: no
- Where: `src/backends/sqlite/SQLiteBackend.ts:576-588 (in/nin via valueList/jsonList)`; `src/backends/sqlite/SQLiteBackend.ts:663-669 (comment: 'A list holding NULL still matches nothing, and makes NOT IN match nothing, as before')`
- Repro: [`open-bugs/repros/local/L3-sqlite-in-null-member.test.ts`](open-bugs/repros/local/L3-sqlite-in-null-member.test.ts)

json_each yields SQL NULL for a JSON null member. `col NOT IN (…, NULL)` is therefore NULL for every present value, and `col IN (NULL)` never matches. The reference (jsonEqual) treats null as an ordinary member. So notInList('status', [null]) matches every row there, and notInList('status', [null, 'closed']) matches every row that isn't 'closed'. The new json_each code keeps the old behaviour on purpose and documents it as intended. foldComparand doesn't remove null members. Postgres and MySQL compileIn decline a list that isn't all-number or all-string, so they fall back to the reference scan and agree with it, which leaves SQLite and D1 as the only engines that disagree. inLists.test.ts never uses a null member.

**Fix:** In SqlVisitor.in/nin (src/backends/sqlite/SQLiteBackend.ts), split null out of the list:
- `in`: OR `json_type(data, path) = 'null'` when the list held null.
- `nin`: add `AND json_type(...) IS NOT 'null'` when the list held null, and drop null from the bound list so NOT IN isn't poisoned.
Apply the same to the inlineLists/placeholderList variant. Add a null-member case to src/backends/inLists.test.ts.

### L4

**SQLite date parts and dateToString of a pre-1970 instant with milliseconds land a second late (year(-1 ms) is 1970), and the new near-epoch test deliberately steps around it**

- Area: SQLite, IndexedDB, in-memory
- Engines: SQLite, D1
- New in the fix release: no
- Where: `src/backends/sqlite/SQLiteBackend.ts:808-821 (datepart/datestring: `(x) / 1000` integer division)`; `src/backends/dateBucketsNearEpoch.test.ts:57 (buckets 'to the minute' because of this)`
- Repro: [`open-bugs/repros/local/L4-sqlite-pre1970-ms.test.ts`](open-bugs/repros/local/L4-sqlite-pre1970-ms.test.ts)

`strftime(fmt, (x)/1000, 'unixepoch')` divides integers, which truncates toward zero. For a negative epoch with a non-zero millisecond part, that moves the instant into the next second. The error crosses minute, day and year boundaries: 1969-12-31T23:59:59.999Z reads as 1970-01-01 00:00:00. The bug affects filters, groupByExpr and computed patches alike. dateBucketsNearEpoch.test.ts, added in this diff, says outright 'SQLite truncates a pre-1970 instant's milliseconds toward zero, into the next second'. It then buckets to the minute so the test passes, instead of pinning or fixing the bug. Dividing by 1000.0 gives the right answer; strftime handles fractional unixepoch to the millisecond.

**Fix:** In src/backends/sqlite/SQLiteBackend.ts datepart and datestring, compile `(x) / 1000.0`. Then tighten src/backends/dateBucketsNearEpoch.test.ts to bucket to the second and add a -1 ms row.

### L5

**SQLite orders values of different types by its storage-class order, so cross-type comparisons hold where the reference says false; on scalar() fields a boolean also equals the number 1**

- Area: SQLite, IndexedDB, in-memory
- Engines: SQLite, D1
- New in the fix release: no
- Where: `src/backends/sqlite/SQLiteBackend.ts:857-859 (compareValues → compareFragment)`; `src/backends/sqlite/SQLiteBackend.ts:558-565 (compare)`; `src/backends/sqlite/SQLiteBackend.ts:933-940 (coerce: true→1)`
- Repro: [`open-bugs/repros/local/L5-sqlite-cross-type.test.ts`](open-bugs/repros/local/L5-sqlite-cross-type.test.ts)

The reference's relate() returns NaN (no match) for operands of different types. SQLite compares INTEGER < TEXT < BLOB, so ordering a number against a string is always true or always false. C41's fold covers only a plain filter on a declared field with a literal comparand. It doesn't cover:
- value-expression comparisons such as lt(field('n'), '5') or gt(field('label'), field('n')) on declared fields;
- cmp(...) inside cond, groupByExpr keys or patches;
- any comparison on a scalar() or other untyped field.
Because json_extract returns true as 1 and coerce binds true as 1, eq/inList with true also match a stored number 1, and the reverse.

**Fix:** In src/backends/sqlite/SQLiteBackend.ts compareValues/compareFragment and compare, guard ordering operators with a same-class test: json_type/typeof equal, with integer and real counted as one class. For eq/in where either side may be a boolean, also compare json_type ('true'/'false' vs 'integer'). Alternatively, decline untyped operands to the reference scan.

### L6

**IndexedDB doesn't enforce a unique index whose value isn't an IndexedDB key (a boolean, or an array holding a boolean, null or object)**

- Area: SQLite, IndexedDB, in-memory
- Engines: IndexedDB
- New in the fix release: no
- Where: `src/backends/indexeddb/IndexedDBBackend.ts:757-766 (nativeUnique: a full unique index is left to IndexedDB)`; `src/backends/indexeddb/IndexedDBBackend.ts:301-303 (partialUniqueIndexes: only partial ones are checked in JS)`
- Repro: [`open-bugs/repros/local/L6-idb-unique-nonkey.test.ts`](open-bugs/repros/local/L6-idb-unique-nonkey.test.ts)

An IndexedDB index leaves out every record whose key-path value isn't a valid key. A native unique index therefore never sees a boolean field, or an array containing a boolean, null or object, and two records with the same such value are accepted. The reference and SQLite refuse them. checkPartialUnique, added for C12, already handles non-key values with a store scan, but only for partial indexes. UPGRADING says declaring boolean({ index: true }) is 'now harmless', and doesn't mention that boolean({ unique: true }) is silently not enforced. A side note: a full unique violation that IndexedDB does catch still surfaces as a raw DOMException 'ConstraintError', while partial violations now throw UniqueConstraintError. That is pre-existing and pinned by indexedDBBackend.test.ts:137.

**Fix:** In src/backends/indexeddb/IndexedDBBackend.ts, run checkPartialUnique's in-transaction JS check (rename it, e.g. checkUniqueInJs) for every unique index whose declared field type can hold non-key values: boolean, array, embedded, json or scalar. Either build those indexes non-unique, or keep native unique and JS-check only records whose key isn't valid (isValidKey false). Optionally map a native ConstraintError to UniqueConstraintError.

### L7

**IndexedDB count() uses the index range without the post-filter, so on a mixed-type indexed field it disagrees with list()**

- Area: SQLite, IndexedDB, in-memory
- Engines: IndexedDB
- New in the fix release: no
- Where: `src/backends/indexeddb/IndexedDBBackend.ts:157-188 (count + coverableRange)`
- Repro: [`open-bugs/repros/local/L7-idb-count-mixed-index.test.ts`](open-bugs/repros/local/L7-idb-count-mixed-index.test.ts)

query() narrows candidates with the index range and then re-applies the full filter with scan(). count() trusts a 'covered' range as the exact answer. IndexedDB key order is Number < Date < String < Binary < Array. On an indexed field holding several types (a scalar(), an embedded path or an array), count(gt('v', 5)) therefore counts every string and array too, and count(lt('v', 'b')) counts every number. The reference treats cross-type comparisons as unordered (false). The C41 fold hides this only on declared single-type fields. The diff changed rangeFor/boundRange, which count uses, but this gap stayed. The array order also differs from the reference's own array order (see L9).

**Fix:** In IndexedDBBackend.count/coverableRange (src/backends/indexeddb/IndexedDBBackend.ts), treat a range as covering only when the comparand's type matches the declared single-type field: number/date with a number, text with a string. Otherwise count the post-filtered cursor, or clamp the range to the comparand's type class (upper bound below the first Date/String/Array key).

### L8

**SQLite returns raw group keys over embedded dotted paths: a boolean comes back as 1/0 and an object as JSON text**

- Area: SQLite, IndexedDB, in-memory
- Engines: SQLite, D1
- New in the fix release: no
- Where: `src/backends/sqlite/SQLiteBackend.ts:283-286 (key: row[g_i] as returned)`; `src/repository/storedForm.ts:209-216 (pushableGroupKey: an undeclared path is pushable)`; `src/repository/storedForm.ts:191-199 (decodeGroupKey can't type a dotted path)`
- Repro: [`open-bugs/repros/local/L8-sqlite-embedded-group-keys.test.ts`](open-bugs/repros/local/L8-sqlite-embedded-group-keys.test.ts)

pushableGroupKey treats a path with no declared property as pushable, and keyType can't find a type for 'addr.active' or 'addr.geo'. The SQLite push-down key therefore reaches the caller exactly as json_extract returned it. That is the open lead. Grouping by a declared embedded() field is routed to the stored-row reduction; its sub-paths are not.

**Fix:** In src/repository/storedForm.ts pushableGroupKey, return false for a dotted path whose root is an embedded/json/array property (or any path keyType can't type), so the key is reduced over stored rows. Alternatively, select json_type(...) alongside the key in the SQLite aggregate and decode by it.

### L9

**The reference orders arrays and objects by their toString, so gt(x, x) holds for an array and every object is 'greater' than every other; the engines each disagree**

- Area: SQLite, IndexedDB, in-memory
- Engines: reference, SQLite, IndexedDB
- New in the fix release: no
- Where: `src/expressions/nodes.ts:78-84 (relate: `return left < right ? -1 : 1` for objects)`
- Repro: [`open-bugs/repros/local/L9-reference-array-order.test.ts`](open-bugs/repros/local/L9-reference-array-order.test.ts)

relate() falls through to the JS `<` operator for arrays and objects. It compares [9] and [10] as the strings '9' and '10', and returns 1, not 0, for equal-but-distinct arrays, so gt('nums', [10]) matches a record whose nums is [10]. For objects, both sides are '[object Object]', so every gt/gte between objects holds. SQLite compares JSON text and IndexedDB compares element-wise, so all three engines give different answers. This was made more visible by the C35 work: it fixed array equality but not ordering.

**Fix:** In relate() (src/expressions/nodes.ts), return NaN when either operand is an object or array, the same as for cross-type operands. Have SQLite compare/compareValues and IndexedDB rangeFor/boundRange decline (match nothing / scan) ordering comparators with array or object comparands, so every engine returns [].

### R2

**While any transaction is open, every outer patch()/patchWhere()/upsert()/create() on the manager is refused, including from unrelated requests**

- Area: Repository and transactions
- Engines: InMemory, Postgres (pg-mem), every engine by code path
- New in the fix release: no
- Where: src/repository/RepositoryManager.ts enterTransaction()/leaveTransaction() (manager-wide txState.mode); src/repository/Repository.ts assertImmediateWriteAllowed(); `docs/UPGRADING.md:136-138`
- Repro: [`open-bugs/repros/repository/txShared.test.ts`](open-bugs/repros/repository/txShared.test.ts) (case 1; fails on memory and pg-mem)

txState.mode belongs to the whole manager, and openTransactions keeps it set until the last open transaction ends. So on a server where one manager handles several requests, one request's open transaction makes another request's patch()/upsert()/create() throw. On batching engines the error is "cannot run inside a transaction on a non-transactional backend". On Postgres/MySQL it is "on the outer repository inside a transaction would commit outside it". The other request is not inside any transaction and has no tx.repository() it could use. UPGRADING says only that these calls are refused "inside orm.transaction".

**Fix:** Scope the mode to the callback's async context. Have RepositoryManager.transaction run fn inside an AsyncLocalStorage, or a per-scope flag where ALS is unavailable, and have Repository.assertImmediateWriteAllowed check that context instead of the shared txState.mode. Otherwise, document that an open transaction blocks every immediate write on the manager.

### R4

**Regression: a refused or failed patch still evicts the instance, so get() and the cached list() return different objects for one uuid**

- Area: Repository and transactions
- Engines: reference, SQLite, IndexedDB, Postgres (pg-mem), Postgres, MySQL, Mongo
- New in the fix release: yes
- Where: src/repository/Repository.ts patch(): `this.cache.deleteInstance(uuid)` before `patchGuarded`/`patchChecked`, with no restore on the `return null` or throw paths
- Repro: [`open-bugs/repros/repository/patchIdentity.test.ts`](open-bugs/repros/repository/patchIdentity.test.ts) (second case, expect.soft on the guard and ValidationError paths; fails on all 7 engines)

patch() now drops the instance from the identity map before it knows whether the write will happen. Three cases leave the identity map wrong: a guarded patch whose guard fails (resolves null, writes nothing), a computed value refused with ValidationError, or a store error. In each, the result cache is not invalidated, so list() keeps returning the old object. get() loads a new object, and relations keep the old one. An edit to one is invisible through the other, and saving the two in turn overwrites one with the other. The base commit evicted only after a successful write, and its identity held in this scenario.

**Fix:** Repository.patch: keep `const evicted = this.cache.getInstance(uuid)` before deleteInstance. On every `return null` path and in a catch around the write, call cache.setInstance(uuid, evicted) and rethrow. Or evict only once patchGuarded/patchChecked/backend.patch has succeeded, and handle the echo-adoption concern another way (see R3).

### R5

**Native computed patches into float() and date() skip range validation on SQLite and Mongo, storing Infinity or an invalid date that every other engine refuses**

- Area: Repository and transactions
- Engines: SQLite, Mongo
- New in the fix release: no
- Where: src/repository/Repository.ts nativePatchable() / BUILTIN_ACCEPTS (float takes any "number", date takes "integer"); src/repository/Repository.ts safeIntegerGuard() (guards type === "integer" only); src/repository/patch.ts valueKinds() ("number" is described as 'any finite one', but arithmetic can overflow)
- Repro: [`open-bugs/repros/repository/patchFloat.test.ts`](open-bugs/repros/repository/patchFloat.test.ts) (fails on SQLite and Mongo) and [`open-bugs/repros/repository/patchRange.test.ts`](open-bugs/repros/repository/patchRange.test.ts) (dateOverflow; fails on SQLite and Mongo)

The computed-patch validation promises ValidationError on every engine when a computed value fails the field's schema. nativePatchable treats float arithmetic and integer arithmetic into date() as always valid, and only integer() gets an in-store range guard. So on SQLite and Mongo: mul(10) on a float holding 1e308 stores Infinity (float's schema requires a finite number), and inc(9e15) on a date() stores an epoch past ±8.64e15 ms, which reads back as Invalid Date. The reference, IndexedDB, pg-mem, Postgres and MySQL throw ValidationError and write nothing. The integer cases are correct: inc/mul/setExpr overflow and patchWhere overflow are refused natively on SQLite and Mongo and on the checked path.

**Fix:** Repository.safeIntegerGuard -> a general rangeGuard. Keep the existing ±MAX_SAFE_INTEGER bounds for integer(). Add -8.64e15 <= v <= 8.64e15 for date(), and -Number.MAX_VALUE <= v <= Number.MAX_VALUE for float() (this also rejects Infinity and NaN, since NaN fails both comparisons). Use it in patch, patchGuarded and patchWhere. Or make nativePatchable return false for float mul/arith and every computed date op, so they take patchChecked.

### R6

**orm.transaction over a SQL executor with no transaction hook commits a rolled-back transaction's writes**

- Area: Repository and transactions
- Engines: MySQL with a bare { query } executor, any SqlBackend whose executor has no transaction hook
- New in the fix release: no
- Where: `src/backends/sql/SqlBackend.ts:912-917 (bare branch: `await fn(this)`, no discardPending on throw)`; src/repository/RepositoryManager.ts transaction(): `isTransactional(this.backend)` (method presence, not capabilities.transactions)
- Repro: [`open-bugs/repros/repository/bareSqlTx.test.ts`](open-bugs/repros/repository/bareSqlTx.test.ts) (fails on live MySQL)

SqlBackend always defines transaction(), so isTransactional() is true even when the executor has no transaction hook and capabilities.transactions is false (for example, MySqlBackend over a bare `{ query }` shim). The manager then takes the interactive path and the tx repositories write straight to the outer backend. A tx persist() commits at once. When fn throws, the bare branch rethrows without discarding, so the tx writes still queued are committed by the next unrelated persist(). The manager's catch drops only the identity-map entries. This breaks the documented promise that 'if fn throws, nothing it wrote through the tx scope is stored'. The batching fallback, which would have handled this correctly, is never used.

**Fix:** RepositoryManager.transaction: take the interactive path only when `isTransactional(this.backend) && this.backend.capabilities.transactions`, or have SqlBackend expose transaction() only when exec.transaction exists, so the bare case uses the UnitOfWork path, which holds tx writes and drops them on a throw. At minimum, wrap the bare branch in try/catch and call this.discardPending() before rethrowing.

### R7

**RemoteBackend's own-write reporting only covers transports with no subscribe(): over HttpTransport, list() never sees the client's writes (server with no feed) or sees them late (SSE)**

- Area: Repository and transactions
- Engines: RemoteBackend over HttpTransport
- New in the fix release: no
- Where: `src/transport/RemoteBackend.ts:128-134 (`if (!this.subscription)`)`; `src/transport/http/HttpTransport.ts:44-56 (subscribe always returns a handle; `if (!response.ok) return;`)`
- Repro: [`open-bugs/repros/repository/remoteOwnWrites.test.ts`](open-bugs/repros/repository/remoteOwnWrites.test.ts) (rpc-only case fails; no DBs needed)

The fix reports the persist reply as change events only when no subscription is open. HttpTransport.subscribe always returns an unsubscribe handle, even when the server refuses or doesn't serve /changes (a stale client refused by a versioned server, or an rpc-only deployment). In that case RemoteBackend counts as subscribed, no events ever arrive, and the Repository's result cache keeps serving results from before the write indefinitely. That is the bug the change set out to fix, still reproducing on the most common transport. With a working SSE feed, events travel on a separate channel from the persist reply, so a list() straight after `await persist()` still returns the stale cached result. That breaks the Backend.changes contract this diff added: events must be reported before persist resolves.

**Fix:** src/transport/RemoteBackend.ts persist(): always fan out result.saved/removed from the reply, and suppress the server's echo of the same write (remember model/uuid/serialized record per delivered event and skip an identical incoming one). Or make HttpTransport.subscribe report a refused or ended feed (an onClose/onError callback) so RemoteBackend clears `subscription` and falls back to reporting from the reply.

### R8

**The in-memory reference never enforces a unique index over a dotted path into embedded(); the other 6 engines do**

- Area: Repository and transactions
- Engines: reference (InMemory)
- New in the fix release: no
- Where: src/backends/util/unique.ts:134-144 uniqueKey() (`record[field]` with field "address.city"); src/backends/util/unique.ts sameBatchConflict() (same blind spot; also used by the SQL/Mongo pre-checks)
- Repro: [`open-bugs/repros/repository/dottedUnique.test.ts`](open-bugs/repros/repository/dottedUnique.test.ts) (fails on reference only)

uniqueKey reads the key as a top-level property. For a key like "address.city" that is always undefined, so the record holds no key and the reference accepts every duplicate, both across batches and within one batch. SQLite, IndexedDB, pg-mem, Postgres, MySQL and Mongo all refuse the duplicate. So the reference, which every engine is held to, gives a different answer. The uniquePreCheck/sameBatchConflict paths have the same blind spot, so SQL with uniquePreCheck throws the driver's error instead of UniqueConstraintError.

**Fix:** unique.ts uniqueKey (and therefore sameBatchConflict and the SQL/Mongo uniquePreCheck callers): read each component with the dotted-path getter used by the scan/filter code (getPath(record, field)) instead of record[field]. Optionally map the expression-index violation name back to the index in the PG/MySQL error translation so it raises UniqueConstraintError.

### V1

**jsonEqual treats any two Date objects as equal, so select() comparisons between date() fields give wrong answers on every engine**

- Area: Values, expressions and aggregates
- Engines: reference, SQLite, IndexedDB, Postgres (pg-mem), Postgres, MySQL, Mongo
- New in the fix release: yes
- Where: `src/expressions/nodes.ts:36-46 (jsonEqual)`; `src/expressions/nodes.ts:9-25 (compareJson =, !=, >=, <=)`; `src/repository/projection.ts:128-141 (projectValue evaluates over decoded instances)`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t "cmp\(day" (fails on reference + all 6 engines)

jsonEqual replaced === in compareJson. Both arguments of a Date-vs-Date comparison are objects that are not arrays, so jsonEqual compares Object.keys(): both are [], so it returns true for any two Dates. select() evaluates computed fields over decoded instances, where a date() field is a Date. So cmp(field("day"), "=", field("day2")) is true for any two dates, "!=" is always false, and ">="/"<=" are always true. Before the change, relate() ordered Dates by valueOf, so these unequal-date cases were right. It is the same wrong answer on every engine, because select() computes in JS, and it disagrees with the filter path: eq(field("day"), field("day2")) matches only the rows where the dates really are equal. The same applies to any runtime class instance with no own enumerable keys, such as a Map, Set, or a custom scalar() runtime class.

**Fix:** src/repository/projection.ts projectValue: evaluate value expressions over the stored row (as reduceStored does for aggregates) and decode only the plain selected fields. At minimum, in src/expressions/nodes.ts compareJson, map a Date operand to getTime() before jsonEqual and relate, so equal Dates are equal and ordered by time. Also make jsonEqual return left === right for any non-plain object (prototype not Object.prototype).

### V10

**MySQL arithmetic division yields a 4-digit DECIMAL, so groupByExpr keys and sums over div() differ from the reference**

- Area: Values, expressions and aggregates
- Engines: MySQL
- New in the fix release: no
- Where: `src/backends/sql/valueSql.ts:94-97 (A * 1.0 / B: in MySQL 1.0 is DECIMAL, scale limited by div_precision_increment=4)`; `src/repository/storedForm.ts:164-171 (asStored parses the DECIMAL string, but the precision is already lost)`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V10 (fails on MySQL only)

The reference's div is a float division. On MySQL, x * 1.0 / y is DECIMAL arithmetic with 4 extra digits of scale. The decoded key is 2.33333 instead of 2.3333333333333335, and the C16 'values summed in JS' path sums the truncated decimals.

**Fix:** src/backends/sql/valueSql.ts arithFragment: for '/' (and the '%' truncation path), let the dialect supply the float coercion. On MySQL use A * 1e0 / B (1e0 is a DOUBLE literal) or CAST(A AS DOUBLE) (8.0.17+). Keep * 1.0 for Postgres/SQLite, or use * 1e0 / ::float8 there too.

### V12

**groupByExpr(field("doc.flag")) over a dotted embedded boolean returns 0/1 on SQLite (C4 residual, undocumented)**

- Area: Values, expressions and aggregates
- Engines: SQLite
- New in the fix release: no
- Where: src/repository/storedForm.ts:131-137, 191-200 (keyType/decodeGroupKey: a dotted path has no declared type, so the raw value passes through); `src/repository/storedForm.ts:209-216 (pushableGroupKey returns true for an undeclared dotted path)`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V12 (fails on SQLite only)

decodeGroupKey can't type a dotted path, and pushableGroupKey still pushes it down. So SQLite's json_extract 1/0 comes back as the key, where every other engine returns true/false. The fix release noted this, but neither the roadmap's open-bug list nor UPGRADING mentions it.

**Fix:** In src/repository/storedForm.ts pushableGroupKey, return false for a field node whose path contains '.' (or is undeclared), so the key is grouped over stored rows. Alternatively, have SQLite's group key select json(json_extract(...)) or a CASE on json_type, so booleans keep their JSON type.

### V2

**C41 fold skips value-expression comparisons: eq(field("n"), "7") still coerces in filters, patchWhere/patch guards, cond() aggregates and groupByExpr keys**

- Area: Values, expressions and aggregates
- Engines: Postgres, Postgres (pg-mem), MySQL, SQLite, Mongo
- New in the fix release: no
- Where: `src/repository/Repository.ts:1224-1307 (preprocessWhere has no case for type "expr")`; `src/repository/storedForm.ts:48-62 (foldMistypedComparand only takes compare/in/nin/between)`; `src/expressions/builders.ts:31-41 (comparison() builds an Expr node when left is a ValueExpr)`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V2 (V2a/d/e/f fail on PG, pg-mem, MySQL; V2b on SQLite, Mongo, PG, pg-mem; V2c/V2g on SQLite, MySQL, PG, pg-mem)

foldComparand runs only on plain property nodes. The Expr form (eq/neq/gt/... with field(...) on the left) and cmp() inside cond/switch/aggregates/groupByExpr reach the engines unfolded. Postgres, pg-mem and MySQL cast the string, SQLite and Mongo order across types, and Postgres throws 'operator does not exist'. This affects writes too: patchWhere updates rows that the reference leaves alone, and a patch guard passes. UPGRADING says a mistyped comparand "gets the reference's answer on every engine", including "the guards of patch, patchWhere and upsert", and the value-expression null section says such comparisons follow the reference.

**Fix:** Add an 'expr' case to Repository.preprocessWhere, and walk ValueNodes in aggregate plans (values and groupBy) and in setExpr patches. Where one side of a vcompare/expr is field(p) with storedJsonType(p) fixed and the other is a non-null lit of a different JSON type, fold: '=' and the orderings become lit(false) (an expr filter becomes the empty in), and '!=' becomes lit(true) (an expr filter becomes all). Put the helper next to foldMistypedComparand in src/repository/storedForm.ts.

### V3

**Partial unique index predicates are not folded: a mistyped where makes Postgres/MySQL enforce a key the reference doesn't**

- Area: Values, expressions and aggregates
- Engines: Postgres, Postgres (pg-mem), MySQL
- New in the fix release: yes
- Where: `src/backends/util/unique.ts:119-127 (inUniqueScope matches the raw predicate type-exactly)`; src/backends/sql/lower.ts / dialect.ts createIndex (native WHERE compiled from the raw predicate); `src/repository/Repository.ts:1339 (foldComparand is never applied to index specs)`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V3 (fails on Postgres, pg-mem, MySQL)

An index { fields:["code"], unique:true, where: eq("tier","1") } on an integer tier is out of scope for every row on the reference, SQLite, IndexedDB and Mongo (type-exact). The native Postgres and MySQL partial indexes compile tier = '1', which casts to 1, so they enforce the key over tier=1 rows. Two rows sharing a code with tier 1 are accepted by the reference and refused by Postgres, pg-mem and MySQL.

**Fix:** Fold index predicates with the same folds used for filters. Either do it in RepositoryManager where IndexDecl.where is serialized (around lines 594/717, indexSpecs), running foldMistypedComparand/foldNulComparand over each compare/in/nin/between node using the model's properties, or refuse a mistyped predicate at define(). Then compileIndexPredicate, Mongo's partialFilterExpression and uniqueKeySpecs all see the folded form.

### V4

**C44 incomplete: NUL in a uuid, a relation comparand or a value-expression literal still reaches Postgres; SQLite truncates it in a concat key**

- Area: Values, expressions and aggregates
- Engines: Postgres, SQLite
- New in the fix release: no
- Where: `src/repository/storedForm.ts:83-88 (foldNulComparand returns null unless properties[top] is a text/json/array/embedded scalar; uuid and relations fall through)`; `src/repository/Repository.ts:1224-1307 (no NUL fold for expr nodes or value literals)`; src/repository/Repository.ts:434 get(uuid)
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V4 (V4a-g fail on Postgres; V4h fails on SQLite and on Postgres via the known GROUP BY bug)

foldNulComparand covers only declared text/json/array/embedded scalars on plain filter nodes. The following still reach Postgres unfolded and throw:
- a uuid comparand (eq/inList on "uuid", get(uuid));
- a to-one relation comparand (eq("owner", …));
- an Expr-form literal (eq/neq(field("label"), "x\u0000"));
- a cmp literal inside an aggregate.
The reference answers. UPGRADING says a NUL comparand "now answers on Postgres instead of failing". Separately, groupByExpr(concat(field("label"), "\u0000")) on SQLite returns keys cut at the NUL.

**Fix:** Refuse U+0000 in a uuid in createInstance and save. Then treat 'uuid' and reference relationToOne/relationToMany paths as NUL-free in storedForm.ts foldNulComparand. Extend the NUL fold to expr/vcompare literals ('=' becomes false, '!=' true, orderings by NUL-free prefix) in preprocessWhere and the aggregate plan walk. For get/getMany, return null or empty for a NUL uuid before reaching the backend. For a NUL literal that is not compared (concat), refuse it with a clear error.

### V5

**C41 incomplete on SQLite: dotted embedded paths and text matches on non-text fields still compare across types**

- Area: Values, expressions and aggregates
- Engines: SQLite
- New in the fix release: no
- Where: `src/repository/storedForm.ts:29-33 (storedJsonType returns undefined for a dotted path)`; src/backends/sqlite/SQLiteBackend.ts:558-565, 616-620 (json_extract compare / LIKE on any type)
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V5 (fails on SQLite only)

The fold needs a fixed stored type, so dotted paths into embedded() are never folded. SQLite then shows the original C41 bug on them: TEXT sorts after INTEGER, so gt("doc.s", 9) matches every string. json_extract returns a boolean as 1, so eq("doc.flag", 1) matches true. Separately, startsWith/endsWith/includesText on an integer field uses LIKE, which coerces the integer to text. Every other engine gives the reference's answer.

**Fix:** In src/backends/sqlite/SQLiteBackend.ts compare/between/in (around lines 558-600), for a path with no declared type, AND a json_type(data, '$.path') check matching the comparand's JSON type: integer/real for a number, text for a string, true/false for a boolean (compare a boolean as json_type IN ('true','false') rather than to 1/0). In textmatch (line 616), guard with json_type(...) = 'text'.

### V6

**SQLite select(): an absent date() field comes back as 1970-01-01 (and booleans as 1/0), changing computed fields too**

- Area: Values, expressions and aggregates
- Engines: SQLite
- New in the fix release: no
- Where: `src/backends/sqlite/SQLiteBackend.ts:879-884 (selectExpr json_object emits JSON null for absent fields)`; `src/repository/Repository.ts:1430-1440 (decodeScalars decodes a null via the codec)`; `src/properties/factories.ts:27-30 (epochCodec.decode(null) = new Date(0))`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V6 (fails on SQLite only)

The projection builds json_object('day', json_extract(data,'$.day')), which turns an absent field into JSON null. decodeScalars decodes every value that isn't undefined, and epochCodec.decode(null) is new Date(0). So select({ day: true }) returns 1970-01-01 for a row without a date, where every other engine returns nothing. Computed fields then see that Date: cmp(field("day"), "=", null) is false on SQLite and true elsewhere. The roadmap lists only the boolean 1/0 half of this bug.

**Fix:** In Repository.decodeScalars, treat a stored null like an absent value unless the property is null-tolerant (as materialize does). Or, in SQLiteBackend selectExpr, keep absent paths absent and booleans typed: json_remove the null pairs, or use json(json_extract(...)) / CASE json_type(...).

### V7

**Null comparands bypass the fold and engines disagree: SQLite neq(x, null) drops present rows; Mongo lte/gte/in null match absent rows**

- Area: Values, expressions and aggregates
- Engines: SQLite, Mongo
- New in the fix release: no
- Where: `src/repository/storedForm.ts:49 ("A null comparand fits any field" — never folded)`; `src/backends/sqlite/SQLiteBackend.ts:563 ((col <> ? OR col IS NULL) with ? = NULL)`; `src/backends/mongo (compare/in compile {$lte:null}, {$in:[null]})`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V7 (V7a fails on SQLite; V7b-d fail on Mongo)

The reference compares type-exactly: neq("n", null) matches every row, because no stored value is null and an absent value isn't equal to null. lte/gte/in null match nothing. On SQLite, neq with a null comparand compiles to (col <> NULL OR col IS NULL), which keeps only the rows where the field is absent. On Mongo, {$lte:null}, {$gte:null} and {$in:[null]} match missing fields.

**Fix:** In Repository.preprocessWhere/foldComparand (or a new foldNullComparand in storedForm.ts), rewrite plain null comparands to forms every engine compiles identically:
- '!=' null: all, matching the reference, since no columnar store keeps a present null distinct;
- '<=', '>=' and between with a null end: match only a stored null (or the empty in when the field can't hold null);
- in/nin: drop null members, or turn them into an explicit-null test.
Alternatively, special-case null in SQLiteBackend.compare ('<>' with NULL) and in Mongo's compare/in compile ($type: 'null' instead of matching missing).

### V8

**A date() computed natively past the Date range is stored as an unreadable Invalid Date on SQLite and Mongo**

- Area: Values, expressions and aggregates
- Engines: SQLite, Mongo
- New in the fix release: no
- Where: src/repository/Repository.ts patch/patchWhere native computed path (the C19 safe-range guard covers integer() only); `src/properties/factories.ts:27-30 (epochCodec.decode gives Invalid Date)`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V8 (fails on SQLite and Mongo)

The reference, IndexedDB, Postgres and MySQL refuse inc(8.64e15) on a date() with 'Expected a valid Date'. SQLite and Mongo compute it in the store and store 8.64e15 + epoch, past ±8.64e15 ms. It then reads back as Invalid Date and can't be saved again.

**Fix:** Generalize Repository.safeIntegerGuard to date() fields: for inc/mul/setExpr into a date(), add expr bounds value <= 8.64e15 and >= -8.64e15 to the native update's WHERE. Excluded rows then finish on the checked path, which refuses them. This applies to SQLite and Mongo native patches and to upsert's native path if it computes.

## Low

### M10

**Value-expression field paths are not checked for a leading $, so field('$ROOT') reaches Mongo's $$ROOT and returns whole documents**

- Area: Mongo
- Engines: Mongo
- New in the fix release: no
- Where: `src/backends/mongo/MongoBackend.ts:1418 (field: (path) => `$${path}`)`; `src/backends/mongo/MongoBackend.ts:1038-1044 (filter properties are checked, value paths are not)`
- Repro: [`open-bugs/repros/mongo/V_M10_valuePathDollar.test.ts`](open-bugs/repros/mongo/V_M10_valuePathDollar.test.ts)

MongoVisitor.prop refuses '$'-prefixed filter properties because a plan can come from a client over a transport. Value-expression paths go straight into '$'+path. A path starting with '$' turns into an aggregation system variable ($$ROOT, $$CURRENT, $$USER_ROLES, …). groupByExpr(field('$ROOT')) returns every stored field of every matched document as group keys: _id, __ttl, and fields a projection or select would not return. The reference reads it as a field named '$ROOT' and gives null. Row-level policy still applies, so this exposes whole documents rather than other rows.

**Fix:** In MONGO_VALUES.field (and the sort and projection path compile in findOptions), apply the same check as MongoVisitor.prop: no segment starting with '$', and no NUL. Better, validate value-expression paths once in parseValue (src/expressions/values.ts) for every engine.

### M11

**Docs overstate Mongo guarantees: raw() returns __ttl although 'Reads never return it'; README calls the standalone flush atomic**

- Area: Mongo
- Engines: Mongo
- New in the fix release: yes
- Where: `docs/UPGRADING.md:632-634`; src/backends/mongo/MongoBackend.ts:176-178, 506-511; `README.md:56-59`; `docs/UPGRADING.md:622-630`

(1) UPGRADING and the TTL_FIELD comment say reads never return __ttl, but raw() passes documents through untouched, so any $match/$project pipeline returns the copy, and a $$ROOT key (M10) returns it too. (2) README says that outside a Mongo replica set the transaction is 'one atomic flush'. On a standalone server it is a best-effort undo: not isolated, it can overwrite concurrent writes, and it is not crash-safe. UPGRADING states the first two caveats but leaves out the crash window that flush()'s doc comment states.

**Fix:** In UPGRADING's TTL bullet and the TTL_FIELD comment: 'query/get/select/aggregate and change events never return it; raw() returns stored documents as they are, __ttl included.' In the README transaction comment, say that a standalone Mongo undoes a failed flush rather than committing atomically. Add the crash window to UPGRADING's 'A persist of several records is all or nothing' bullet.

### SQL-14

**The MySQL 'a migration renames and drops text columns a unique index covers' test never runs RENAME COLUMN, so withoutFunctionalDependents' rename branch is untested**

- Area: SQL (Postgres, MySQL)
- Engines: MySQL
- New in the fix release: yes
- Where: `src/backends/mysqlDialect.test.ts:218-252`; `src/backends/sql/SqlBackend.ts:315-345`
- Repro: [`open-bugs/repros/sql/v-mysql-rename-test-coverage.test.ts`](open-bugs/repros/sql/v-mysql-rename-test-coverage.test.ts) (fails: renamed false, slug column left)

The test defines the post-migration model (path: text({unique:true})) before orm.migrate. Provisioning therefore adds the `path` column and a new `<model>_path` unique index first. The rename then goes through the copy path, and no RENAME COLUMN is issued. The test's 'unique key still enforced after the rename' holds only because provisioning built a new index. The fix release's report claims this test covers the rename rebuild, and the rebuild is broken for literals (SQL-3).

**Fix:** src/backends/mysqlDialect.test.ts: add a case where the native rename actually runs. Have the migrating manager declare the pre-rename layout (or call backend.lowerMigrationOp), with a unique text index and a partial unique index whose predicate literals contain a quote, a backslash and non-ASCII text. Assert that RENAME COLUMN ran (SHOW CREATE TABLE has no old column) and that duplicates in scope are refused.

### SQL-15

**A custom dialect spread from postgresDialect loses its overrides on pg-mem for ADD COLUMN, every migration statement and every query with an IN list over 1,000 values (UPGRADING says 'for ALTERs')**

- Area: SQL (Postgres, MySQL)
- Engines: Postgres (pg-mem)
- New in the fix release: yes
- Where: `src/backends/sql/dialect.ts:456`; `src/backends/sql/SqlBackend.ts:1061-1085`; `docs/UPGRADING.md:712-714`
- Repro: [`open-bugs/repros/sql/v-custom-dialect-pgmem.test.ts`](open-bugs/repros/sql/v-custom-dialect-pgmem.test.ts) (both cases fail on pg-mem)

This settles the lead. withoutCollation() returns the stock collation-free dialect. alterDialect() feeds that dialect to provision's ADD COLUMN, lowerRecorded, migrate/rollback (runMigrations) and, through readDialect, to any query/count/aggregate/window whose filter holds a list over INLINE_LIST_MAX. On real Postgres the probe returns rows and the custom dialect is kept.

**Fix:** SqlBackend.alterDialect(): derive the collation-free variant from the dialect in use, e.g. `{ ...this.dialect, columnType: (t) => this.dialect.columnType(t).replace(' COLLATE "C"', ''), addColumn/alterColumnType from this.dialect, anyOf: undefined }`, instead of collation.withoutCollation(). Alternatively, widen UPGRADING.md:712-714 to name migrations and reads with IN lists over 1,000 values.

### L11

**A computed patch on an embedded dotted path stores 1/0 on SQLite, while the reference writes a literal top-level key**

- Area: SQLite, IndexedDB, in-memory
- Engines: SQLite, D1
- New in the fix release: no
- Where: `src/repository/Repository.ts:924-934 (nativePatchable: a target with no declared property goes native)`; `src/backends/sqlite/SQLiteBackend.ts:778-783 (setExpr: coerce(true)→1 into json_set)`; src/repository/patch.ts applyPatch (record[field] = …)
- Repro: [`open-bugs/repros/local/L11-undeclared-patch-key.test.ts`](open-bugs/repros/local/L11-undeclared-patch-key.test.ts)

This settles the 'computed booleans store 1/0' lead. For a declared boolean() field it is fixed: nativePatchable sends the patch to the checked path, and the result is stored as true/false on every engine. A computed patch whose key isn't a declared property, such as 'meta.on' or an undeclared name, still takes the native path. There SQLite writes json_set(data, '$.meta.on', (a > b)), which is the integer 1. The reference and IndexedDB instead write a separate top-level property literally named 'meta.on' and leave meta untouched. A read through an instance shows meta.on = 1 on SQLite and false (unchanged) on the reference. select() computed booleans are evaluated in JS and come back as true on every engine.

**Fix:** In Repository.patch/patchWhere (src/repository/Repository.ts), refuse keys that aren't declared properties (or not the model's overflow), or have nativePatchable return false for an undeclared key whose op may yield a boolean. In the SQLite setExpr compile, a boolean-kind result could be wrapped as CASE WHEN expr THEN json('true') ELSE json('false') END.

### R10

**foreignWrite.test.ts skips pg-mem without a stated reason**

- Area: Repository and transactions
- Engines: Postgres (pg-mem) (test only)
- New in the fix release: yes
- Where: `src/repository/foreignWrite.test.ts:119`

`it.skipIf(engine.name === "Postgres (pg-mem)")("a transaction that rolls back leaves the cached instance as it was", ...)` gives no reason in this file. The reason (pg-mem keeps rows after ROLLBACK) appears only in transactionIsolation.test.ts:25.

**Fix:** Add the one-line reason above the skip, or move `rollsBack(engine)` into src/testing/engines.testutil.ts and use it in both files.

### V13

**groupByExpr/groupByMany type key as JsonValue but return a Date for a bare date() field**

- Area: Values, expressions and aggregates
- Engines: all (type-level)
- New in the fix release: yes
- Where: `src/repository/QueryCollection.ts:349-355 (key: (key[0] ?? null) as JsonValue)`; `src/repository/QueryCollection.ts:362-368 (key as JsonValue[])`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V13. This is a type check: copy it with tsconfig.v13.json (renamed to tsconfig.json) into a src/<dir>/ and run tsc --noEmit -p <dir>. It fails with TS2322 on the 'admits' line.

decodeGroupKey decodes a bare field() key through the property codec, so a date() key is a Date. The public type still says JsonValue, via a cast. UPGRADING line 243 documents the runtime Date. But code typed against JsonValue (typeof key === 'number', arithmetic on the key) compiles and then breaks at runtime.

**Fix:** src/repository/QueryCollection.ts groupByExpr/groupByMany: declare key as JsonValue | Date (or unknown), and key[] likewise, instead of casting to JsonValue. Or keep bare-field keys in stored form there and document the difference from groupBy.

### DOCS-3

**UPGRADING's Mongo command for finding NUL text fails, and none of the NUL finders reach array()/embedded() values**

- Area: Docs and tests
- Engines: Mongo, SQLite, MySQL
- New in the fix release: yes
- Where: `docs/UPGRADING.md:343-358`
- Repro: [`open-bugs/repros/docs/docs-verify-nulFinders.test.ts`](open-bugs/repros/docs/docs-verify-nulFinders.test.ts)

`db.<collection>.find({ <field>: { $regex: "\u0000" } })` puts a real NUL in the pattern, which MongoDB refuses outright (BadValue, "Regular expression cannot contain an embedded null byte"). The same happens in mongosh, where "\u0000" is a NUL character. The section also says strings inside `array()` and `embedded()` values are refused now. Those are stored as JSON text with the `\u0000` escape on SQLite and MySQL, so `instr(json_extract(...), char(0))` and `LOCATE(CHAR(0), col)` never match them.

**Fix:** Edit docs/UPGRADING.md (text() refuses U+0000). For Mongo use { <field>: { $regex: "\\x00" } } (or /\x00/). For array()/embedded() fields, add a finder for the JSON escape: SQLite instr(json_extract(data,'$.<field>'), '\u0000') > 0, MySQL LOCATE('\\u0000', <col>) > 0. Or state that the finders cover text() fields only.

### DOCS-4

**UPGRADING's Postgres duplicate finder for a relation unique index lists missing and JSON-null keys as duplicates**

- Area: Docs and tests
- Engines: Postgres
- New in the fix release: yes
- Where: `docs/UPGRADING.md:426-429`
- Repro: [`open-bugs/repros/docs/docs-verify-pgDupFinder.test.ts`](open-bugs/repros/docs/docs-verify-pgDupFinder.test.ts)

The suggested `SELECT _extra::jsonb -> 'term', taxonomy, COUNT(*) … GROUP BY 1, 2 HAVING COUNT(*) > 1` groups every row whose term is missing (SQL NULL) and every row whose term is JSON null. Both groups show up as "duplicates". The index the library builds, `CASE WHEN (… ->> 'term') IS NOT NULL THEN … END`, accepts all of those rows. A reader cleaning up before the index build could delete or merge legitimate records.

**Fix:** In docs/UPGRADING.md (Unique indexes, 'A unique index over a field with no column…'), add WHERE _extra::jsonb ->> 'term' IS NOT NULL (and the other key columns IS NOT NULL) to the example. Give the MySQL form with JSON_TYPE(JSON_EXTRACT(_extra,'$.term')) <> 'NULL' as well.

### DOCS-5

**Fixture bug files still describe their cases as it.fails / @ts-expect-error pins, and passing tests carry bug-describing titles**

- Area: Docs and tests
- Engines: all
- New in the fix release: yes
- Where: `src/fixtures/*/bugs.test.ts:1-8 (all ten headers)`; `src/fixtures/mastodon/bugs.test.ts:5-6`; `src/fixtures/mastodon/bugs.test.ts:338-341`; `src/fixtures/wordpress/bugs.test.ts:7-8`; `src/fixtures/wordpress/bugs.test.ts:380`; `src/fixtures/redmine/bugs.test.ts:168`; `src/fixtures/mastodon/bugs.test.ts:107`

All ten bugs.test.ts headers still say each case "is written as `it.fails` so this file stays green while the bug exists … flip it to `it`". Every case except osticket-1, zammad-12 and zammad-13 is now a plain `it` asserting the fixed behaviour. The mastodon header and line 338 say mastodon-9 is "pinned with @ts-expect-error (the fixture's typecheck fails once it is fixed)", and the wordpress header and line 380 say the same about two type-level pins. No `@ts-expect-error` remains in either file, so nothing would catch a type regression the way the comments describe. Passing tests keep titles that state the bug as current behaviour. Examples: `it("redmine-7: inList with 40,000 issue ids throws on SQLite")` passes because it does not throw. `it("BUG mastodon-2: Mongo refuses a second participant set that shares one id")` now asserts that the declaration is refused. A reader of the test report sees claims that are the opposite of what is asserted.

**Fix:** Rewrite the header comment in each src/fixtures/<app>/bugs.test.ts to say the cases are regression tests for fixed bugs, and list the remaining it.fails. Retitle the fixed cases to the asserted behaviour (e.g. 'redmine-7: inList with 40,000 ids answers on SQLite'). Drop the '@ts-expect-error' wording in mastodon:6/338/341 and wordpress:7/380. Optionally add the fixtures to a typecheck (a tsconfig.fixtures.json in CI) so the type assertions guard something.

### DOCS-6

**The redmine-4 pin is a timing-dependent guard for Mongo's index-build gate, and it catches any error as success**

- Area: Docs and tests
- Engines: Mongo
- New in the fix release: yes
- Where: `src/fixtures/redmine/bugs.test.ts:142-160`
- Repro: [`open-bugs/repros/docs/docs-verify-redmine4.test.ts`](open-bugs/repros/docs/docs-verify-redmine4.test.ts)

The pin writes two duplicates right after define() and passes if persist() throws anything (`catch { outcome = "rejected" }`). It never checks that the error is a unique violation or that the index exists (the title says "then never builds it"). With persist's gate removed, which is the pre-fix behaviour, the outcome is a race: the build sometimes wins and the pin still passes. Deterministic coverage of the gate does exist in mongoProvisioning.test.ts:224 ("fails the writes of a model whose unique index can't be built"), so this is only a weak pin, not a gap.

**Fix:** In src/fixtures/redmine/bugs.test.ts redmine-4, assert the rejection is a UniqueConstraintError (or E11000), and after the write assert that db.collection('rm_members').indexes() contains members_user_project. Or point the pin at the deterministic mongoProvisioning.test.ts:224 case and keep it only as a smoke test.

## Known before the review

The review reproduced these again but didn't count them, because they were already recorded.

### SQL-10

**Postgres: `groupByExpr`/`groupByMany` over an expression with a bound parameter throws "must appear in the GROUP BY clause"**

- Area: SQL (Postgres, MySQL)
- Engines: Postgres, Postgres (pg-mem)
- New in the fix release: no
- Where: `src/backends/sql/compile.ts` (compileAggregate)
- Repro: [`open-bugs/repros/sql/v-not-null-groupby-cond.test.ts`](open-bugs/repros/sql/v-not-null-groupby-cond.test.ts) (the `concat` case)

`compileAggregate` repeats the key expression in GROUP BY with fresh placeholders (`$1` in the select list, `$3` in GROUP BY), which Postgres treats as different expressions. It hits `concat(field("label"), "!")`, `cmp(field("n"), "=", "7")` and `cond(field("flag"), "yes", "no")` as keys. The other engines match the reference.

**Fix:** GROUP BY ordinal positions, as `SQLiteBackend.aggregate` already does, or bind each key's parameters once and reference the select-list alias.

### M5

**Mongo: `$eq` with an array also matches a stored array that holds that array as an element**

- Area: Mongo
- Engines: Mongo
- New in the fix release: no
- Where: `src/backends/mongo/MongoBackend.ts` (MongoVisitor.compare)
- Repro: [`open-bugs/repros/mongo/V_M5_nestedArrayEq.test.ts`](open-bugs/repros/mongo/V_M5_nestedArrayEq.test.ts)

`eq(xs, [1, 2])` matches both `[1, 2]` and `[[1, 2], 3]` on Mongo; the reference matches only the first. The same holds for `neq`, `inList`, `notInList` and `contains` over nested arrays. Documented as a residual in [QUERY_SURFACE.md](QUERY_SURFACE.md).

**Fix:** add an `$expr` whole-value equality beside the `$eq` in `MongoVisitor.compare` when the comparand is an array.

### SEL-1

**`select()` computed fields evaluate over decoded instances, so a `date()` field is a `Date` there**

- Area: Values, expressions and aggregates
- Engines: all
- New in the fix release: no
- Where: `src/repository/projection.ts`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) (see V1 and V6, which share the cause)

`cmp(field("due"), "<", ms)` inside `select()` is never true on any engine, while the same comparison inside an aggregate (`sum(cond(cmp(...), 1, 0))`) is right, because aggregates now reduce stored values. V1 (two `Date`s always equal) and V6 (an absent date reads as 1970 on SQLite) come from the same path.

**Fix:** evaluate computed fields over the stored form, as aggregates do (`storedForm.ts`), then decode the result.

