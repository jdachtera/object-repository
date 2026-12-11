# Open bugs

These were found by an independent review of the fix release in this branch (the commits after `19579fc`, which fixed the bugs the [application fixtures](../src/fixtures/) found). Each area was read by one reviewer and then re-checked by a second agent that tried to refute every finding and reproduced it itself. Only the findings that survived are listed. Fixed entries are removed.

"New" says whether the fix release introduced the bug (a regression or a broken new feature) or it was already there. The design choices the fixed bugs needed are recorded in [DECISIONS.md](DECISIONS.md).

**Repros.** Most entries name a test under [`open-bugs/repros/`](open-bugs/repros/). Each asserts the correct behaviour, so it fails today. Its imports are relative to a directory one level under `src/`: copy it to, say, `src/openBugs/` and run it with `pnpm exec vitest run <file>`. The live-database cases need `PG_URL`, `MYSQL_URL` and `MONGO_URL`, and some Mongo cases need `MONGO_RS_URL` (a replica set; TTL cases want `ttlMonitorSleepSecs=1`). When a bug is fixed, move its repro into the test suite and delete its entry here.

13 bugs: 12 medium, 1 low. 3 are new in the fix release, 10 were already there. Two more were known before the review and are listed [at the end](#known-before-the-review).

| ID | Severity | New | Engines | Bug |
|---|---|---|---|---|
| [M4](#m4) | medium | no | Mongo | C7 incomplete on Mongo: an upsert matched by contains() on an array() field stores a bare scalar in the array field, and isNull() seeds an explicit null |
| [M8](#m8) | medium | no | Mongo | Mongo date buckets now throw on any non-numeric string ($toLong), where the reference returns null |
| [M9](#m9) | medium | no | Mongo | Under objectIdIdentity, value-expression comparisons on uuid or reference fields never match |
| [SQL-3](#sql-3) | medium | yes | MySQL | MySQL renameField rebuilds functional key parts from information_schema with half-done unescaping: a quote breaks the DDL, a backslash or non-ASCII literal silently changes a partial index's predicate |
| [SQL-6](#sql-6) | medium | yes | MySQL | MySQL retypeField integer→text of a field keyed by a partial unique index keeps the bigint functional key part: non-numeric values are refused and '1.0' collides with '1' |
| [L6](#l6) | medium | no | IndexedDB | IndexedDB doesn't enforce a unique index whose value isn't an IndexedDB key (a boolean, or an array holding a boolean, null or object) |
| [R5](#r5) | medium | no | SQLite, Mongo | Native computed patches into float() and date() skip range validation on SQLite and Mongo, storing Infinity or an invalid date that every other engine refuses |
| [R7](#r7) | medium | no | RemoteBackend over HttpTransport | RemoteBackend's own-write reporting only covers transports with no subscribe(): over HttpTransport, list() never sees the client's writes (server with no feed) or sees them late (SSE) |
| [V4](#v4) | medium | no | Postgres, SQLite | C44 incomplete: NUL in a uuid, a relation comparand or a value-expression literal still reaches Postgres; SQLite truncates it in a concat key |
| [V6](#v6) | medium | no | SQLite | SQLite select(): an absent date() field comes back as 1970-01-01 (and booleans as 1/0), changing computed fields too |
| [V8](#v8) | medium | no | SQLite, Mongo | A date() computed natively past the Date range is stored as an unreadable Invalid Date on SQLite and Mongo |
| [MIG-1](#mig-1) | medium | no | MySQL | A migration interrupted around an addIndex and run again can fail with "Duplicate key name" on MySQL (found once by the crash-injection property test) |
| [DOCS-5](#docs-5) | low | yes |  | Fixture bug files in seven apps still title passing regression tests with the bug they used to show |

## Medium



### M4

**C7 incomplete on Mongo: an upsert matched by contains() on an array() field stores a bare scalar in the array field, and isNull() seeds an explicit null**

- Area: Mongo
- Engines: Mongo
- New in the fix release: no
- Where: `src/backends/mongo/MongoBackend.ts:641-674 (updateOne with upsert: Mongo seeds the filter's equality fields)`; `src/backends/mongo/MongoBackend.ts:1091-1095 (contains compiles to {f:{$eq:v}})`; `src/backends/mongo/MongoBackend.ts:1102-1106 (isNull compiles to {f:null})`; `src/repository/Repository.ts:826-857 (upsertSeed only walks compare/in)`; `docs/UPGRADING.md:178-182`
- Repro: [`open-bugs/repros/mongo/V_M4_upsertSeed.test.ts`](open-bugs/repros/mongo/V_M4_upsertSeed.test.ts)

The C7 decision is that an upsert's insert seeds only uuid and declared top-level scalars, the same on every engine. The Repository builds that seed and sends the whole record as $setOnInsert. Mongo's server still seeds any equality in the filter that $setOnInsert does not override. Two shapes on declared top-level fields fall outside UPGRADING's documented exceptions (dotted paths and undeclared fields): (1) contains('tags','x') compiles to {tags:{$eq:'x'}}, and with tags absent from the insert half the server inserts tags:'x', a string in an array<string>() field, which reads back as a string; (2) isNull('nick') compiles to {nick:null}, so the server inserts an explicit nick:null and exists('nick') then matches.

**Fix:** In MongoBackend.upsert, collect the top-level paths the compiled filter's equality leaves would seed (compare '=', isNull, contains, single $in) that are not in mappedInsert or mappedSet. When result.upsertedId is set, $unset them in a follow-up updateOne({_id:upsertedId}) before emitWritten. Or compile those leaves under $expr only for the upsert filter, so the server does not seed from them. Fix the UPGRADING wording.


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


### SQL-3

**MySQL renameField rebuilds functional key parts from information_schema with half-done unescaping: a quote breaks the DDL, a backslash or non-ASCII literal silently changes a partial index's predicate**

- Area: SQL (Postgres, MySQL)
- Engines: MySQL
- New in the fix release: yes
- Where: `src/backends/sql/SqlBackend.ts:364`; `src/backends/sql/SqlBackend.ts:315-345`
- Repro: [`open-bugs/repros/sql/v-mysql-rename-partial-literal.test.ts`](open-bugs/repros/sql/v-mysql-rename-partial-literal.test.ts) (all 3 cases fail on MySQL)

mysqlIndexes() reads STATISTICS.EXPRESSION and only replaces `\'` with `'`. The catalog text is escaped twice: the literal is MySQL-escaped and then the whole expression is escaped again (`'it\'s'` is stored as `\'it\\\'s\'`). Non-ASCII text also comes back as mojibake through mysql2: `'é'` reads as `'Ã©'`. withoutFunctionalDependents() puts the expression back verbatim when a rename rebuilds a dependent index. A partial unique index is all functional `CASE WHEN <predicate> THEN col END` parts (the fix release), so its predicate literal is rebuilt wrong.

**Fix:** SqlBackend.withoutFunctionalDependents(): rebuild dependent indexes from the IndexSpec in this.indexes, recomputing partialIndexWhere/mysqlIndexColumns with the column renamed, instead of re-emitting catalog text. If the catalog must be used, read CAST(expression AS BINARY), decode it as UTF-8, and unescape \\ and \' in a single pass in mysqlIndexes(). keepingIndexes() has the same exposure.



### SQL-6

**MySQL retypeField integer→text of a field keyed by a partial unique index keeps the bigint functional key part: non-numeric values are refused and '1.0' collides with '1'**

- Area: SQL (Postgres, MySQL)
- Engines: MySQL
- New in the fix release: yes
- Where: `src/backends/sql/SqlBackend.ts:273`; `src/backends/sql/SqlBackend.ts:262-306`
- Repro: [`open-bugs/repros/sql/v-mysql-retype-partial.test.ts`](open-bugs/repros/sql/v-mysql-retype-partial.test.ts) (fails on MySQL only)

keepingIndexes rebuilds only indexes with a part where `part.name === op.field`. A MySQL partial unique index (the fix release) has only functional parts (`name` null), so it is not rebuilt. After `MODIFY code longtext` its hidden key column is still bigint. The fix release's keepingIndexes and its CASE parts were merged without covering this combination.

**Fix:** SqlBackend.keepingIndexes(): also treat an index as covering when any part.expr reads the column (`part.expr?.includes(this.dialect.column(op.field))`). Rebuild such an index from its IndexSpec (partialIndexWhere plus the MySQL partial key parts for the new type, hashing a TEXT part), not from the catalog text.



### L6

**IndexedDB doesn't enforce a unique index whose value isn't an IndexedDB key (a boolean, or an array holding a boolean, null or object)**

- Area: SQLite, IndexedDB, in-memory
- Engines: IndexedDB
- New in the fix release: no
- Where: `src/backends/indexeddb/IndexedDBBackend.ts:757-766 (nativeUnique: a full unique index is left to IndexedDB)`; `src/backends/indexeddb/IndexedDBBackend.ts:301-303 (partialUniqueIndexes: only partial ones are checked in JS)`
- Repro: [`open-bugs/repros/local/L6-idb-unique-nonkey.test.ts`](open-bugs/repros/local/L6-idb-unique-nonkey.test.ts)

An IndexedDB index leaves out every record whose key-path value isn't a valid key. A native unique index therefore never sees a boolean field, or an array containing a boolean, null or object, and two records with the same such value are accepted. The reference and SQLite refuse them. checkPartialUnique, added for C12, already handles non-key values with a store scan, but only for partial indexes. UPGRADING says declaring boolean({ index: true }) is 'now harmless', and doesn't mention that boolean({ unique: true }) is silently not enforced. A side note: a full unique violation that IndexedDB does catch still surfaces as a raw DOMException 'ConstraintError', while partial violations now throw UniqueConstraintError. That is pre-existing and pinned by indexedDBBackend.test.ts:137.

**Fix:** In src/backends/indexeddb/IndexedDBBackend.ts, run checkPartialUnique's in-transaction JS check (rename it, e.g. checkUniqueInJs) for every unique index whose declared field type can hold non-key values: boolean, array, embedded, json or scalar. Either build those indexes non-unique, or keep native unique and JS-check only records whose key isn't valid (isValidKey false). Optionally map a native ConstraintError to UniqueConstraintError.


### R5

**Native computed patches into float() and date() skip range validation on SQLite and Mongo, storing Infinity or an invalid date that every other engine refuses**

- Area: Repository and transactions
- Engines: SQLite, Mongo
- New in the fix release: no
- Where: src/repository/Repository.ts nativePatchable() / BUILTIN_ACCEPTS (float takes any "number", date takes "integer"); src/repository/Repository.ts safeIntegerGuard() (guards type === "integer" only); src/repository/patch.ts valueKinds() ("number" is described as 'any finite one', but arithmetic can overflow)
- Repro: [`open-bugs/repros/repository/patchFloat.test.ts`](open-bugs/repros/repository/patchFloat.test.ts) (fails on SQLite and Mongo) and [`open-bugs/repros/repository/patchRange.test.ts`](open-bugs/repros/repository/patchRange.test.ts) (dateOverflow; fails on SQLite and Mongo)

The computed-patch validation promises ValidationError on every engine when a computed value fails the field's schema. nativePatchable treats float arithmetic and integer arithmetic into date() as always valid, and only integer() gets an in-store range guard. So on SQLite and Mongo: mul(10) on a float holding 1e308 stores Infinity (float's schema requires a finite number), and inc(9e15) on a date() stores an epoch past ±8.64e15 ms, which reads back as Invalid Date. The reference, IndexedDB, pg-mem, Postgres and MySQL throw ValidationError and write nothing. The integer cases are correct: inc/mul/setExpr overflow and patchWhere overflow are refused natively on SQLite and Mongo and on the checked path.

**Fix:** Repository.safeIntegerGuard -> a general rangeGuard. Keep the existing ±MAX_SAFE_INTEGER bounds for integer(). Add -8.64e15 <= v <= 8.64e15 for date(), and -Number.MAX_VALUE <= v <= Number.MAX_VALUE for float() (this also rejects Infinity and NaN, since NaN fails both comparisons). Use it in patch, patchGuarded and patchWhere. Or make nativePatchable return false for float mul/arith and every computed date op, so they take patchChecked.

### R7

**RemoteBackend's own-write reporting only covers transports with no subscribe(): over HttpTransport, list() never sees the client's writes (server with no feed) or sees them late (SSE)**

- Area: Repository and transactions
- Engines: RemoteBackend over HttpTransport
- New in the fix release: no
- Where: `src/transport/RemoteBackend.ts:128-134 (`if (!this.subscription)`)`; `src/transport/http/HttpTransport.ts:44-56 (subscribe always returns a handle; `if (!response.ok) return;`)`
- Repro: [`open-bugs/repros/repository/remoteOwnWrites.test.ts`](open-bugs/repros/repository/remoteOwnWrites.test.ts) (rpc-only case fails; no DBs needed)

The fix reports the persist reply as change events only when no subscription is open. HttpTransport.subscribe always returns an unsubscribe handle, even when the server refuses or doesn't serve /changes (a stale client refused by a versioned server, or an rpc-only deployment). In that case RemoteBackend counts as subscribed, no events ever arrive, and the Repository's result cache keeps serving results from before the write indefinitely. That is the bug the change set out to fix, still reproducing on the most common transport. With a working SSE feed, events travel on a separate channel from the persist reply, so a list() straight after `await persist()` still returns the stale cached result. That breaks the Backend.changes contract this diff added: events must be reported before persist resolves.

**Fix:** src/transport/RemoteBackend.ts persist(): always fan out result.saved/removed from the reply, and suppress the server's echo of the same write (remember model/uuid/serialized record per delivered event and skip an identical incoming one). Or make HttpTransport.subscribe report a refused or ended feed (an onClose/onError callback) so RemoteBackend clears `subscription` and falls back to reporting from the reply.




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


### V6

**SQLite select(): an absent date() field comes back as 1970-01-01 (and booleans as 1/0), changing computed fields too**

- Area: Values, expressions and aggregates
- Engines: SQLite
- New in the fix release: no
- Where: `src/backends/sqlite/SQLiteBackend.ts:879-884 (selectExpr json_object emits JSON null for absent fields)`; `src/repository/Repository.ts:1430-1440 (decodeScalars decodes a null via the codec)`; `src/properties/factories.ts:27-30 (epochCodec.decode(null) = new Date(0))`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V6 (fails on SQLite only)

The projection builds json_object('day', json_extract(data,'$.day')), which turns an absent field into JSON null. decodeScalars decodes every value that isn't undefined, and epochCodec.decode(null) is new Date(0). So select({ day: true }) returns 1970-01-01 for a row without a date, where every other engine returns nothing. Computed fields then see that Date: cmp(field("day"), "=", null) is false on SQLite and true elsewhere. The roadmap lists only the boolean 1/0 half of this bug.

**Fix:** In Repository.decodeScalars, treat a stored null like an absent value unless the property is null-tolerant (as materialize does). Or, in SQLiteBackend selectExpr, keep absent paths absent and booleans typed: json_remove the null pairs, or use json(json_extract(...)) / CASE json_type(...).


### V8

**A date() computed natively past the Date range is stored as an unreadable Invalid Date on SQLite and Mongo**

- Area: Values, expressions and aggregates
- Engines: SQLite, Mongo
- New in the fix release: no
- Where: src/repository/Repository.ts patch/patchWhere native computed path (the C19 safe-range guard covers integer() only); `src/properties/factories.ts:27-30 (epochCodec.decode gives Invalid Date)`
- Repro: [`open-bugs/repros/values/valuesVerified.test.ts`](open-bugs/repros/values/valuesVerified.test.ts) -t V8 (fails on SQLite and Mongo)

The reference, IndexedDB, Postgres and MySQL refuse inc(8.64e15) on a date() with 'Expected a valid Date'. SQLite and Mongo compute it in the store and store 8.64e15 + epoch, past ±8.64e15 ms. It then reads back as Invalid Date and can't be saved again.

**Fix:** Generalize Repository.safeIntegerGuard to date() fields: for inc/mul/setExpr into a date(), add expr bounds value <= 8.64e15 and >= -8.64e15 to the native update's WHERE. Excluded rows then finish on the checked path, which refuses them. This applies to SQLite and Mongo native patches and to upsert's native path if it computes.

### MIG-1

**A migration interrupted around an addIndex and run again can fail with "Duplicate key name" on MySQL**

- Area: Migrations
- Engines: MySQL (real)
- New in the fix release: no (found while committing an unrelated change; the same test passed on the runs before and after)
- Where: `src/migrations/crash.test.ts` ("MySQL (real) ends exactly where an uninterrupted run does"); MySQL commits each DDL statement at once, so the runner journals its progress page by page (`runPhase`), and the index's `CREATE UNIQUE INDEX` can land before the crash without the journal knowing
- Repro: the property test's shrunk counterexample and seed, in [`open-bugs/repros/migrations/mysql-crash-addindex.counterexample.txt`](open-bugs/repros/migrations/mysql-crash-addindex.counterexample.txt). Replay it with `fc.assert(..., { seed, path, endOnFailure: true })` in `crash.test.ts`.

The failure: `index "i_h" could not be created on "Prop": Duplicate key name 'Prop_i_h'` (`CREATE UNIQUE INDEX \`Prop_i_h\` ON \`Prop\` (\`h\`)`), after a crash injected inside a run whose intents add, rename and drop indexes and transform records. The rerun creates an index the interrupted run had already created.

**Fix:** make MySQL's `addIndex` idempotent on rerun: before `CREATE INDEX`, look the name up in `information_schema.statistics`, and if an index of that name is there with the same columns and uniqueness, treat the step as done (a different definition still fails). Then replay the counterexample to confirm no other step has the same window.

## Low

### DOCS-5

**Fixture bug files in seven apps still title passing regression tests with the bug they used to show**

- Area: Docs and tests
- Engines: all
- New in the fix release: yes
- Where: `src/fixtures/{discourse,ghost,gitea,magento,nextcloud,osticket,zammad}/bugs.test.ts` (test titles)

The headers of all ten bugs.test.ts files now say the cases are regression tests, and the mastodon, redmine and wordpress cases are retitled to the behaviour they assert. The other seven files still title plain `it` cases with the bug as current behaviour, many prefixed `BUG`. Examples: `it("discourse-4: Notification.read — update_all(read: true) as patchWhere throws on SQLite [SQLite]")`, `it("ghost-5 BUG: patching a boolean (email_disabled on suppression) throws [SQLite]")`, `it("BUG: MySQL throws 'Data too long' for an 80 KB product description")` (magento), `it("BUG zammad-7: SQLite patchWhere({ seen: true }) throws …")`. Each passes because the behaviour named does not happen. A reader of the test report sees claims that are the opposite of what is asserted. The remaining `it.fails` (osticket's Postgres cache case, zammad-12, zammad-13) are correctly titled as bugs.

**Fix:** Retitle each passing case in those seven files to the behaviour it asserts (e.g. 'zammad-7: SQLite patchWhere({ seen: true }) writes the boolean'), and drop the `BUG` prefix from them.

## Known before the review

The review reproduced these again but didn't count them, because they were already recorded.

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

