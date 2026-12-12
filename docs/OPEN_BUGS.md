# Open bugs

These were found by an independent review of the fix release in this branch (the commits after `19579fc`, which fixed the bugs the [application fixtures](../src/fixtures/) found). Each area was read by one reviewer and then re-checked by a second agent that tried to refute every finding and reproduced it itself. Only the findings that survived are listed. Fixed entries are removed.

"New" says whether the fix release introduced the bug (a regression or a broken new feature) or it was already there. The design choices the fixed bugs needed are recorded in [DECISIONS.md](DECISIONS.md).

**Repros.** Most entries name a test under [`open-bugs/repros/`](open-bugs/repros/). Each asserts the correct behaviour, so it fails today. Its imports are relative to a directory one level under `src/`: copy it to, say, `src/openBugs/` and run it with `pnpm exec vitest run <file>`. The live-database cases need `PG_URL`, `MYSQL_URL` and `MONGO_URL`, and some Mongo cases need `MONGO_RS_URL` (a replica set; TTL cases want `ttlMonitorSleepSecs=1`). When a bug is fixed, move its repro into the test suite and delete its entry here.

6 bugs: 5 medium, 1 low. 1 is new in the fix release, 5 were already there. One more was known before the review and is listed [at the end](#known-before-the-review).

| ID | Severity | New | Engines | Bug |
|---|---|---|---|---|
| [M4](#m4) | medium | no | Mongo | C7 incomplete on Mongo: an upsert matched by contains() on an array() field stores a bare scalar in the array field, and isNull() seeds an explicit null |
| [M9](#m9) | medium | no | Mongo | Under objectIdIdentity, value-expression comparisons on uuid or reference fields never match |
| [L6](#l6) | medium | no | IndexedDB | IndexedDB doesn't enforce a unique index whose value isn't an IndexedDB key (a boolean, or an array holding a boolean, null or object) |
| [R7](#r7) | medium | no | RemoteBackend over HttpTransport | RemoteBackend's own-write reporting only covers transports with no subscribe(): over HttpTransport, list() never sees the client's writes (server with no feed) or sees them late (SSE) |
| [V4](#v4) | medium | no | Postgres, SQLite | C44 incomplete: NUL in a uuid, a relation comparand or a value-expression literal still reaches Postgres; SQLite truncates it in a concat key |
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


### M9

**Under objectIdIdentity, value-expression comparisons on uuid or reference fields never match**

- Area: Mongo
- Engines: Mongo
- New in the fix release: no
- Where: `src/backends/mongo/MongoBackend.ts:1418 (MONGO_VALUES.field: path => '$'+path, no identity/reference mapping)`; `src/backends/mongo/MongoBackend.ts:1067-1070 (expr)`
- Repro: [`open-bugs/repros/mongo/V_M9_objectIdExpr.test.ts`](open-bugs/repros/mongo/V_M9_objectIdExpr.test.ts)

The filter compiler maps uuid to _id and encodes ids for reference fields. The value-expression compiler does neither. With objectIdIdentity, field('uuid') reads a nonexistent '$uuid', and field('owner') reads an ObjectId that is compared with a hex-string literal. eq(field(...), id) and cmp(...) therefore never match, and groupByExpr/sort keys computed from them are wrong.

**Fix:** Make MONGO_VALUES a factory over (identity, refs) in MongoBackend.ts and thread it through compileMongoFilter.expr, groupId, aggregateAccumulator, pipelineUpdate and the sort compile. field('uuid') maps to '$'+identity.field. For objectId identity, wrap the uuid and reference fields in {$toString:...} so they compare with the hex-string literals. Then keep keyOf from decoding the group keys a second time.


### L6

**IndexedDB doesn't enforce a unique index whose value isn't an IndexedDB key (a boolean, or an array holding a boolean, null or object)**

- Area: SQLite, IndexedDB, in-memory
- Engines: IndexedDB
- New in the fix release: no
- Where: `src/backends/indexeddb/IndexedDBBackend.ts:757-766 (nativeUnique: a full unique index is left to IndexedDB)`; `src/backends/indexeddb/IndexedDBBackend.ts:301-303 (partialUniqueIndexes: only partial ones are checked in JS)`
- Repro: [`open-bugs/repros/local/L6-idb-unique-nonkey.test.ts`](open-bugs/repros/local/L6-idb-unique-nonkey.test.ts)

An IndexedDB index leaves out every record whose key-path value isn't a valid key. A native unique index therefore never sees a boolean field, or an array containing a boolean, null or object, and two records with the same such value are accepted. The reference and SQLite refuse them. checkPartialUnique, added for C12, already handles non-key values with a store scan, but only for partial indexes. UPGRADING says declaring boolean({ index: true }) is 'now harmless', and doesn't mention that boolean({ unique: true }) is silently not enforced. A side note: a full unique violation that IndexedDB does catch still surfaces as a raw DOMException 'ConstraintError', while partial violations now throw UniqueConstraintError. That is pre-existing and pinned by indexedDBBackend.test.ts:137.

**Fix:** In src/backends/indexeddb/IndexedDBBackend.ts, run checkPartialUnique's in-transaction JS check (rename it, e.g. checkUniqueInJs) for every unique index whose declared field type can hold non-key values: boolean, array, embedded, json or scalar. Either build those indexes non-unique, or keep native unique and JS-check only records whose key isn't valid (isValidKey false). Optionally map a native ConstraintError to UniqueConstraintError.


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
