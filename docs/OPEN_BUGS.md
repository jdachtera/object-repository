# Open bugs and gaps

From an audit of `5240191` (rc.9 plus vector search, #41, and the field-level patch fix, #44) on 2026-12-22.
Every entry was reproduced by a second, independent probe on the engines it names. Fixes are proposals unless they say they were tried. Remove an entry with the change that fixes it.

| | Bugs | Gaps |
| --- | --- | --- |
| critical | 4 | 0 |
| high | 10 | 1 |
| medium | 16 | 6 |
| low | 12 | 6 |

critical: data loss, wrong results without a warning, or a read-rule leak. high: a documented feature fails in ordinary use. medium: a plausible edge case. low: the rest.

## Critical

### With a portable index, an in-place edit of an embedded or array field is silently not stored on SQL and Mongo

`writes-3`, bug. src/repository/Repository.ts:2787-2791 (write), 2990-3010 (computeDirty); src/repository/QueryCache.ts:96 (setBaseline copies shallowly)

Index over title and meta.note, portable. Load a record, set r.meta.note = 'second', save, persist. The baseline shares the meta object with the instance, so meta doesn't count as changed. Without portable, nothing is dirty, the whole record is written and the edit is kept. With portable, only __words_x differs, so only that column is written: the edit is lost while the word list already holds the new text. The same aliasing loses in-place edits WITHOUT portable whenever another field changes in the same save (also when timestamps stamp updatedAt), which is older than PR #41.

**Fix:** S/M: don't share non-primitive values between baseline and instance (structuredClone object and array values in setBaseline or on decode). That fixes both halves.

### Field-level sync drops one of two concurrent edits on every third or newly set-up device

`access-field-sync-third-device-loses-edit` (also `writes-1`), bug. src/sync/SyncBackend.ts:592-601 (pullPage), 939-976 (applyIncoming)

Phone edits the title and laptop edits the body of one record offline, and both sync. A tablet that was away, or a device set up later, pulls both changes in one page. Each change is merged with the record as it stood before the page, so the second merge overwrites the first. The cursor has moved on, so the loss is permanent. The tablet's next title edit then pushes the old title to everyone. This is the documented client setup (docs/sync.md uses fieldLevel: true). The same code breaks plain sync with two hub processes over one store: the client ends on the LOWER version, although docs/sync.md says it ends on the higher one. The bug predates PRs #41 and #44 (commit 4ae3f78).

**Fix:** In pullPage, put the record applyIncoming stored back into localByKey, so a page's later change of a record is merged into the result of its earlier ones. About 10 lines, S. I tried it: all four devices are equal, the two-hub client ends on "later", and divergence falls from 70/120 to 5/120. The remaining 5 are access-cleared-field-returns. All my prototype changes to SyncBackend.ts are in protofix.py. With them applied, the existing src/sync suite passes 118 of 119; the one failure is a side effect of my crude key change for access-based-mode-sqlite.

### Field-level sync: undoing a delete, or recreating a record under the same uuid, loses the record (PR #44 bug 2)

`access-recreate-after-remove-lost`, bug. src/sync/SyncBackend.ts:377-390 (remove keeps the cached field versions), 332-341 (stamp), 965-971 (a pulled tombstone keeps them too)

Ordinary: an "Undo" after a delete, or records with fixed ids (settings, one per day, a tag by name). The new save has no dirty list and finds the old cached field versions, so no version moves. The record is pushed with a version below its own tombstone. If remove and recreate happen before a sync, the record vanishes everywhere, including on the device that made it. If a sync lies between, or the recreate is on another device, the replicas stay different for good. Plain and based mode do NOT have this bug.

**Fix:** On a local remove and on a received tombstone, set the record's cached field versions to {} (remembered in `unflushed` for rollback), and let stamp() treat an empty map as an insert that versions every field. S. Tried in the prototype: all cases replicate.

### create() over a SyncBackend overwrites an existing record, and onConflict: "ignore" reports inserted: true

`access-sync-create-overwrites`, bug. src/sync/SyncBackend.ts:298 (save has no `insert` parameter), 233 (capabilities copied from the local store, insertOnly: true included)

An offline-first app seeds default records with create({uuid}, {onConflict:"ignore"}) at start. The user's edited record is overwritten with the defaults, and the overwrite is pushed to every device. README ("Inserts") promises that create never overwrites an existing uuid on every engine. All three sync modes are affected. A PolicyBackend over a SyncBackend (an edge server) also skips its check of the stored row, because insertOnly is advertised, so a client can take over another user's record. This predates PRs #41 and #44.

**Fix:** Stop-gap: report capabilities {...local.capabilities, insertOnly: false}, so create() refuses up front instead of overwriting. S. Real fix: take `insert` in save(), pass it to the local store, and queue the outbox entry only for saves that landed (a tombstone counts as absent). M.

## High

### During a field rename, search() through a text index reads the wrong field: new values are missed and old ones still match

`search-rename-window-index` (also `writes-10`), bug. src/repository/Repository.ts:1683 (runTextSearch) and src/repository/QueryCollection.ts:613 (searchWords); compare runNearest at Repository.ts:1696, which handles it

A model renames `name` to `title` with the documented window: name: text({ mirrors: 'title', deprecatedSince: 2 }), title: text(), and a text index over `title`. While the window is open, a process on the older build writes only `name`. Reads, filters and search() without `index` answer from `name`. search(q, { index }) on SQLite and Postgres searches the `title` column instead. After the older build changed 'stew' to 'goulash', searching 'goulash' finds nothing and searching 'stew' returns the record, whose text is now 'goulash'. Before the expand step has copied the values, no existing record is found at all. On MySQL and the reference with portable: true, the new value is also missed, because the word list is trusted although older builds don't update it. nearest() reads the legacy field and skips the compact copy in the same situation. The native half predates PR #41; the portable half is new.

**Fix:** While a field of the index is mirrored (this.mirrors has it), skip both the native text search and the word list, and use the portable textSearch filter, as runNearest does with `field !== property`. Add a test. S

### HooksBackend, multiWriteBackend and SyncBackend don't pass on the store's vector and text search

`search-decorators-drop-native`, gap. src/backends/decorators/HooksBackend.ts:45, src/backends/decorators/MultiWriteBackend.ts:61, src/sync/SyncBackend.ts:172 (none implements vectorSearch or textSearch); docs/backends.md says 'Decorators wrap any backend and keep its push-down', naming HooksBackend and multiWriteBackend

Postgres with pgvector and a declared HNSW index, wrapped in HooksBackend or in multiWriteBackend during a cutover. nearest() no longer reaches pgvector. It reads every matching vector into the application, and above 20,000 records it throws ScanLimitError. That error advises 'use Postgres with pgvector', which is already in use. search(…, { index }) becomes the portable substring search and reads the whole table. PolicyBackend and observe() do pass both on. VECTOR_SEARCH.md doesn't mention the difference.

**Fix:** Forward vectorSearch, textSearch and textScoresSpanTable in HooksBackend (reads pass straight through) and from the primary in multiWriteBackend, as ObservabilityBackend does. For SyncBackend, forward with the tombstone filter, which first needs that filter to compile (see search-uncompilable-filter-rescans). S for the two decorators, M for sync

### A portable index over several fields makes patchWhere non-atomic: lost increments and double claims

`writes-2`, bug. src/repository/Repository.ts:1166-1194 (patchWhere fallback), 1403-1407 (nativePatchable)

Index { fields: [title, body], text: true, portable: true }. patchWhere(filter, { hits: inc(1), title: 'x' }) sets only one source field, so nativePatchable answers false. patchWhere then reads the rows and saves them with no compare-and-set. Concurrent callers overwrite each other's inc, and a guard such as isNull('owner') lets both claimants through. docs/VECTOR_SEARCH.md promises the checked read-and-compare path; UPGRADING.md and REAL_WORLD_GAPS.md call patchWhere atomic on every engine. patch(uuid) is not affected.

**Fix:** M: where the backend has patchMany, write each row as patchChecked and BackendAdapter.patchMany already do: a compare-and-set on the filter, the read sources and the inc fields, retried on a miss.

### Any save by a remote client with an outdated copy overwrites the word list and compact vector with values from its old text

`writes-4` (also `access-portable-copy-stale-after-concurrent-edit`), bug. src/transport/BackendAdapter.ts:473-484 (checkSave)

A client loads a record (body 'alpha'). Another writer sets body to 'beta' and a new embedding. The first client changes only `year` and saves with dirty ['year']. The server recomputes every derived field from the client's full record and always adds them to dirty. The stored body and embedding stay new, but __words_ and __vec_ describe the old ones. The record can no longer be found by its own words where the portable search runs (MySQL; SQLite under a read rule), and nearest() ranks it by its old vector. The save touched no indexed field, and single-field indexes are hit too.

**Fix:** S: add a derived field to dirty only when one of its sources is in dirty (derivedTouched(derived, dirty)). If only some of its sources are dirty, handle it as in writes-5.

### A migration that rewrites an indexed field leaves the word list and compact vector stale for good

`writes-6`, bug. src/migrations/execute.ts:171-181 (transform), 143-156 (copyField), rewrite() from 240; src/migrations/ops.ts:204-208

A portable index exists. A later migration runs m.transform over body or embedding (clean-up, re-embedding), or m.copyField(old, body, { overwrite: true }). The derived fields are not recomputed and nothing warns. The same happens inside one migration when addIndex comes before renameField: every record gets an empty word list, so the search finds nothing. The builder has no op to fill an index again except repeating addIndex, and the docs don't mention it.

**Fix:** M: after a phase's ops, queue a fillIndex for each portable index of the layout whose sources an op wrote (transform fields, copyField, addField fill, retype, rename), including natively lowered ops. Expose m.fillIndex().

### More than about 55 offline vector records can never be pushed over HTTP with the default settings

`access-sync-push-exceeds-body-limit`, bug. src/sync/SyncBackend.ts:101 (PUSH_CHUNK = 500), 757-764, 870-872; src/transport/http/createRequestListener.ts:32 and createFetchHandler.ts:38 (1 MiB default)

A device holds 60 new records with a 1,536-dimension vector (19 kB each). SyncBackend sends up to 500 changes in one request, the server refuses the body, and every later reconcile sends the same request again. The outbox never drains, in any sync mode. The example in docs/deployment.md also sets maxBodyBytes to 1 MiB.

**Fix:** Cut push chunks by bytes as well as by count (for example at most 500 changes or about 512 kB), and on PAYLOAD_TOO_LARGE halve the chunk and try again, down to one change. S.

### Field-level sync: one edit refused as VERSION_AHEAD blocks that record for good and gets later edits of other records refused too (PR #44 bug 3, worse than stated)

`access-version-ahead-never-resent`, bug. src/sync/SyncBackend.ts:895-909 (adoptRejected), 361-369 (stampWaiting moves the clock to the stored future stamp)

A device clock runs more than five minutes fast for one edit and is then corrected: uncommon, but it happens on phones and in VMs. The refused edit goes to an in-memory waiting list, and its outbox entry is deleted. Another persist() does NOT send it successfully. The save has no dirty list, so the future stamp is kept, and reading it moves the clock ahead again. The edit is refused again, and so are later edits of other records and new records. Those were never pushed in the probe, and the outbox is empty. docs/sync.md says such an edit "is pushed again under a new stamp". Plain and based mode do that correctly.

**Fix:** In adoptRejected (field-level), give a new stamp only to the fields whose stamp lies in the future, and queue the record and its outbox entry straight away instead of going through save(). After the clock reset, move the clock past the stamps that are kept. S. The prototype does all but the last part: both sides end equal after one refusal and nothing spreads. In the restart case the prototype still lost the edit, because everything happened within one millisecond and it lacks that last step.

### Field-level sync: saving a record under an existing uuid without having loaded it changes only this device (PR #44 bug 1)

`access-blind-save-not-replicated`, bug. src/sync/SyncBackend.ts:334-341 (no dirty list is read as "nothing changed"); src/repository/Repository.ts:2993-3003 (no baseline and no change both give undefined)

Ordinary: after a page load, an import or API response is saved with save(createInstance({uuid, ...})), or a settings record with a fixed id is written at start. This device shows the new values, no field version moves, and the other devices keep the old ones for good, without any error. If the record was already pulled in the same session, the repository has a baseline and the save does replicate. Plain and based mode do NOT have this bug.

**Fix:** In field-level mode, hold a save without a dirty list until persist (the existing `unstamped` list), read the stored record, and version the fields that differ. S to M. Tried in the prototype: both sides BLIND.

### Based mode does not work with SQLite or Postgres as the local store

`access-based-mode-sqlite`, bug. src/sync/SyncBackend.ts:55 (key is model + NUL + uuid), 716-730 (stored as a uuid in _sync_base)

A desktop or CLI app syncs with based: true over a SQLiteBackend. node:sqlite cuts the stored key at the NUL character, so all records of a model share one base row that is never found again. In the probe, an edit of a record that had already been synced came back as a conflict with the device's own earlier version and stayed on the device. On Postgres the first sync throws. docs/sync.md says "`local` can be any backend". In-memory, IndexedDB, MySQL and Mongo work. The existing based-mode tests only use an in-memory local store.

**Fix:** Store the base row under a key without NUL, and convert at the four places that write, read or split it (setBase, both uses in bases, migrationApplied). Read old NUL keys too, for existing IndexedDB clients. S. Tried with "/": SQLite and Postgres replicate, 0/40 diverged. migrationApplied still has to be adapted: that is the one existing test my prototype broke.

### With the write policy from README and deployment.md, PolicyBackend refuses every hard removal, so a document's chunks can't be deleted

`gaps-policy-refuses-every-remove`, bug. src/repository/Repository.ts:631, 1123, 1132, 2833 (sends only { uuid }); src/backends/decorators/PolicyBackend.ts:350-358, 495-499; README.md:264; docs/deployment.md:20

Policy as documented: `write: (model, record, ctx) => record.tenant === ctx.identity?.tenant`. A tenant deletes its own records with remove()+persist(), removeWhere(eq('doc', id)), removeWhere in a transaction, or a removal that would cascade. The Repository passes `{ uuid }` only, PolicyBackend.remove() calls `write` with that object, `record.tenant` is undefined, and it throws PolicyError. The same happens through RemoteBackend + BackendAdapter. patchWhere works, and a removal through SyncTargetAdapter works. The obvious workaround, allowing `record.tenant === undefined`, also lets a save without a tenant pass the check on the record as sent. The three non-cascade send sites are identical at 11df8eb, so this predates PR #41 and #44. The existing tests call backend.remove() with a full record, which the Repository never sends.

**Fix:** In PolicyBackend.remove(), keep the uuid check but don't call policy.write on the bare uuid. authorizeExisting() at persist already checks that the stored row is visible and writable. Document that `write` receives the stored record for a removal, and test it through a Repository. Effort S. Do it before 3.0.0, since it settles what `write` receives.

### On pgvector with an HNSW index, nearest() with limit 100 scans the whole table: about 7 to 9 s instead of 36 ms at 100,000 chunks

`gaps-pg-hnsw-skipped-for-larger-limits`, bug. src/backends/sql/SqlBackend.ts, vectorSearch(), the `approximate` closure (SET LOCAL hnsw.ef_search / iterative_scan)

100,000 chunks of 1,536 dimensions with a declared vector index, `nearest('embedding', q, { limit: 100 })`, the usual size for a rerank step. Postgres prices the text-to-vector cast and the de-TOASTing as almost free, so from some limit on it picks a parallel sequential scan plus sort over the HNSW index. VECTOR_SEARCH.md says a declared index 'goes through HNSW'. Nothing warns. At 10,000 rows it happens at limit 200. With a 5% tenant filter at 100,000 rows, limit 100 takes 1.1 s instead of 92 ms.

**Fix:** Add `SET LOCAL enable_seqscan = off` to the approximate transaction; the exact fallback for too few hits stays. Add a test that EXPLAINs limit 100 or 200. Effort S.

## Medium

### Index names that are otherwise legal break the model once `portable` is set; on IndexedDB they break the whole database

`search-derived-field-name` (also `writes-7`), bug. src/repository/derived.ts:29-31 (derivedFieldName); src/backends/indexeddb/IndexedDBBackend.ts:697 (createIndex); RepositoryManager.indexSpecs has no check

physicalIndexName folds a developer-supplied name such as `songId-userId` to a valid identifier, so kebab-case index names work today. The precomputed field is `__words_` or `__vec_` plus the raw name, with no folding, length limit or check at define(). With { name: 'content-text', fields: ['title'], text: true } everything works. Adding portable: true makes every read and write of the model fail on SQLite, Postgres and MySQL. On IndexedDB the version upgrade aborts, and other models in the same database, which worked before, then fail too, with an opaque AbortError. Memory and Mongo accept the name, so tests against the reference pass. Further cases: MySQL refuses index names over about 57 characters, including the default name over seven text fields. Postgres truncates two long names to the same column. Names that differ only in case collide on MySQL and SQLite.

**Fix:** In derivedFieldName, fold characters outside [A-Za-z0-9_] and shorten with the hash physicalIndexName already uses (names that are valid today stay unchanged). In indexSpecs, refuse two portable indexes whose derived names are equal ignoring case. S

### All-zero vectors can fill the compact search's candidate list, so it returns few or no hits although many records match

`search-compact-zero-vectors`, bug. src/repository/nearest.ts:98-139 (compact branch); src/core/vector.ts compactVector

Metric cosine, portable: 'compact', default options. Some applications store an all-zero vector as a placeholder for empty or failed embeddings. Under cosine these records never match, but their compact copy (all bits 0) is ranked like a real vector. For a query whose values sum to less than zero they rank at the top. With 200 or more of them among the matching records they can take all default candidates and are then dropped by the exact scoring. The result is short or empty, with no warning. The HNSW path runs again exactly when it has fewer than `limit` hits; the compact path does not.

**Fix:** When the exact step leaves fewer than `limit` hits and more records were ranked than taken, continue with the next candidates (or do the full scan). Alternatively give an all-zero vector a marker copy and skip it under cosine. S

### A beforeSave hook that changes a searched field leaves the word list or compact copy of the old value

`search-hook-stale-copy` (also `writes-13`), bug. src/backends/decorators/HooksBackend.ts:84; the precomputed fields are set earlier, in Repository.storedRecord

HooksBackend documents beforeSave as 'mutate the record in place to derive fields'. The repository computes __words_* and __vec_* before the hook runs. A hook that strips markup, normalizes text or fills in the field therefore stores a list for text that is no longer there. search(…, { index }) then doesn't find the record at all, while search() without the index does. For vectors, a stale compact copy can cost the hit. VECTOR_SEARCH.md lists the writers that leave a copy stale, but not hooks. PolicyBackend, BackendAdapter and SyncBackend recompute these fields; HooksBackend doesn't.

**Fix:** HooksBackend keeps derivedFields(indexes) from registerModel and calls applyDerived for each after beforeSave. S

### nearest() under a filter the SQL engine can't compile reads the table again for every page; on a synced SQL replica that is every search

`search-uncompilable-filter-rescans`, bug. src/repository/nearest.ts:149-172 (pages); src/sync/SyncBackend.ts:978 (excludeTombstones adds a filter on an undeclared field); src/backends/sql/SqlBackend.ts:845 (scan fallback)

pages() reads once only where the backend lacks sortPushdown. A SQL backend has it, but for a filter it can't compile, SqlBackend.query reads all candidate rows with all columns and sorts in memory, once per page of 500. (1) .filter(textSearch(['title'], 'refund')).nearest(…), a natural combination, on Postgres with pgvector and an HNSW index: pgvector isn't used, 451,000 rows are read for 21,000 records, and the call then fails telling the user to use pgvector. (2) Behind SyncBackend over SQLite, the replica case portable: 'compact' is meant for, every plan has the tombstone filter. The compact search therefore reads all full vectors anyway, and an exact one grows with the square of the records. This contradicts principle 5, 'No silent slowness'.

**Fix:** Register the tombstone field as a column of synced models, or compile `!= true` on an undeclared field against the overflow, so sync plans push down. Let nearestRows read once when the store can't compile the filter, for example through an optional 'can page this plan' check. Make the ScanLimitError advice name the filter when the store is Postgres. M

### The compact copy is useless for vectors without negative values, and nothing says so

`search-compact-non-negative` (also `gaps-compact-copy-all-positive-vectors`), gap. src/core/vector.ts compactVector (bit = value > 0); docs/VECTOR_SEARCH.md 'Compact vectors'

With portable: 'compact' and embeddings whose values are all positive (histograms, count features, topic weights), every copy has all bits set. The ranking is then a tie, and the 200 candidates are simply the first by uuid. nearest() returns records that are close to arbitrary, with correct scores and no warning. The docs call the result approximate but don't state this requirement.

**Fix:** State in the docs that values must be of both signs. Better: detect it at search time (many ranked copies tied at the candidate cut) and compare in full or throw with advice. S for docs, M for detection

### save() of an outdated instance leaves a multi-field word list that doesn't match the stored record

`writes-5`, bug. src/repository/Repository.ts:2775-2791 (storedRecord, write)

Portable text index over title and body, two app processes. A holds a record, B patches body to 'beta', A changes only the title and saves. The scoped write merges the fields (title from A, body from B), but writes the word list computed from A's old body. The stored list has 'alpha' while the body is 'beta', until something next writes a source field. By the same code path, a record without a derived value yet is affected with a single-field index as well.

**Fix:** S: in a scoped save where only some sources of a derived field are dirty, clear the derived field (a record without one is still found, only slower). Better, M: write it as a compare-and-set on the clean sources.

### Mongo: a full save doesn't replace the record, so cleared fields survive a sync, a repeated copy and a blind save (older than PR #41)

`writes-8`, bug. src/backends/mongo/MongoBackend.ts:1436-1442

Backend.save's contract says `record` is always the complete row. Without a dirty hint Mongo only $sets the keys that are there. With Mongo as a replica's local store, a title another replica unset never disappears. A second copyBackend into Mongo (which the multi-write docs recommend for reconciling) keeps cleared values. createInstance over an existing uuid plus save keeps the old body, and with portable the word list then lacks that body.

**Fix:** M: without `dirty`, use replaceOne with upsert, keeping _id and the backend's own shadow fields.

### A live write during the fill gets the old text's word list, permanently in a migration without schemaVersion

`writes-11`, bug. src/migrations/execute.ts:117-125 (fillIndex), 300-345 (rewrite saves unconditionally)

The fill reads a page. Before it writes the page, another instance on the new build patches one of those records and stores body and words correctly. The fill then writes the words it computed from the page. Without a schemaVersion (the form shown in the docs) there is no second pass, so it stays wrong. On IndexedDB the page's whole record is written back, so the other connection's edit itself is lost. The docs only name older builds as a cause of stale values.

**Fix:** M: write fillIndex pages with patchMany guarded by `sources unchanged` where the backend has it. Failing that, re-read and repair the page after writing.

### addIndex with portable fails when ensureSchema is false, though migrations do create columns for addField there

`writes-12`, bug. src/backends/sql/lower.ts:111-124, 129; src/migrations/execute.ts:211-214

An application that leaves DDL to migrations uses ensureSchema: false. m.addField and a plain m.addIndex work. m.addIndex with portable never creates the __words_/__vec_ column, because provisioning is off, and the fill then fails on a missing column. On Postgres the phase rolls back, so a retry fails again.

**Fix:** S: have addIndex record an addField for the derived column (or lower it to ALTER TABLE ADD COLUMN). Until then, document `m.addField(model, derivedFieldName(index), type)` first.

### On Postgres the fill is one transaction: it doesn't resume, and it blocks writes to every filled record until it ends

`writes-16`, gap. src/migrations/run.ts:431-449 (phasesAreTransactional); docs/VECTOR_SEARCH.md, Backfill

VECTOR_SEARCH.md says the fill runs page by page and resumes after an interruption. On Postgres a crash rolls everything back and the next run starts at the first record. While it runs, a live UPDATE of any record already filled waits for the whole backfill, which can be long with large vectors. MIGRATIONS.md mentions the one-transaction rule, but not this effect.

**Fix:** M: run fillIndex (idempotent, touches only its own field) outside the phase transaction on Postgres, journalled per page as on MySQL. S: until then, say so in VECTOR_SEARCH.md.

### Plain sync: after a page reload, an edit of a record last changed by a device with a faster clock is silently dropped

`access-plain-sync-edit-lost-after-reload`, bug. src/sync/SyncBackend.ts:307-324 (plain save stamps from a clock that restarted; only stampWaiting reads stored stamps)

B's clock is a minute fast, within the five minutes a server accepts. A pulls B's edit, reloads the page and edits what it sees within that minute. A's stamp is lower than the stored one, so the server answers with B's version and A's later edit disappears. Neither onRejected nor onConflict is called. Without the reload it works, because the clock has seen B's stamp. Plain mode is the default. Field-level and based mode handle it.

**Fix:** Not tried. Remember the highest stamp the clock has seen in the local store and load it before the first stamp of a session, or restamp queued plain saves at persist against the stored _version, as field-level does. S to M.

### A patch or upsert over the wire by a caller with a hidden field leaves the word list stale, and the record can't be found by its new words

`access-hidden-field-patch-leaves-words-stale`, bug. src/transport/BackendAdapter.ts:365 (drops copies hidden from the caller); src/backends/decorators/PolicyBackend.ts:172 (clears one only if it is among the ops)

A text index covers title and notes, and notes is hidden from guests. A guest whose model doesn't declare the index patches the title. The adapter leaves the word list out, so the policy never clears it. docs/VECTOR_SEARCH.md promises "A patch by such a context clears it instead". That holds in-process but not over the wire. An admin searching for the new title finds nothing until the record is next saved.

**Fix:** In policedPatch, work out the touched copies itself (derivedTouched over the op names) and add an unset for each hidden one, whether or not the caller listed it. S.

### A caller with a hidden field can't patch a record at all when its model declares the portable text index

`access-hidden-field-patch-refused`, bug. src/repository/Repository.ts:973-985 (patchChecked guards on the index's sources; RemoteBackend has no hiddenFields)

Server and client share the model definition, as usual, with a portable text index over title and the hidden field notes. The guest calls docs.patch(id, { title }) over the wire. The client adds a condition on notes to its guard, and the policy refuses the request. patchWhere, upsert and save work. Without `portable`, the patch would not need notes.

**Fix:** Not tried. The server recomputes the copies of every wire write anyway, so let a repository over RemoteBackend leave them out of a patch and send it as the one request it used to be. S. This also saves reading the whole record first.

### Field-level sync: a cleared field can come back on some devices

`access-cleared-field-returns`, bug. src/sync/SyncBackend.ts:1055-1080 (mergeByField looks only at fields one side still holds)

A clears the body and later edits the title; B pulls both. In the second merge neither side holds `body`, so B forgets the version of the clearing. C, offline all along, edits a tag and pushes its full record with the old body. B takes the old body back, while A and C keep it cleared. The replicas stay different, and text the user deleted is visible again.

**Fix:** Include the keys of both version maps in the set of fields mergeByField goes through. One line, S. Tried together with the third-device fix: random histories without removals fall from 70/120 diverged to 0/120.

### Field-level sync: a removal is undone when the record was saved earlier in the same persist

`access-field-remove-undone-in-same-persist`, bug. src/sync/SyncBackend.ts:309-313 and 374 (waiting saves are stamped at persist), 382-389 (the removal is queued at once)

In a new session the app edits a record and then removes it before one persist(), or creates a draft and discards it. The save waits for its stamp and is written after the tombstone with a higher version. The record is back, and it replicates. Plain and based mode are not affected.

**Fix:** When a save of the record is still waiting for its stamp, put the removal in the same waiting list, so both are applied in order. S. Tried in the prototype: A={} B={}.

### Field-level sync: an edit that beats a concurrent removal leaves the replicas with different records

`access-edit-vs-remove-diverges`, bug. src/sync/SyncBackend.ts:942-971 (a tombstone falls back to whole-record comparison)

B edits the body and then removes the record. A, offline, edits the title a little later. After syncing, both hold the record again with A's title, but A also has B's body edit and B doesn't. They never agree again. It needs an edit and a removal of the same record at about the same time.

**Fix:** Not tried. Treat the removal as one more versioned field: keep the record's data and stamps under the tombstone, and merge field by field, the record being live when any field is newer than the removal. M.

### nearest() over a remote backend fails outright when the server's maxRows is below its page size

`access-nearest-fails-below-maxrows`, bug. src/repository/nearest.ts:49-50 (pages of 500 and 5,000)

A server lowers maxRows to 1,000 to protect itself. Every nearest() through a compact index asks for 5,000 rows and is refused, whatever `limit` is. With maxRows below 500 the plain scan is refused as well. The caller can't set the page size.

**Fix:** Halve the page size and retry on TOO_MANY_ROWS, or have the handshake announce maxRows and page by it. S.

### nearest() from a remote client is correct but moves 7 to 193 MB per search over 10,000 vectors, even when the server could answer in the database

`access-remote-nearest-cost` (also `gaps-remote-nearest-transfer`), gap. src/repository/nearest.ts:86-145; src/transport/BackendAdapter.ts:207-240 (no nearest method on the wire)

10,000 records of 1,536 dimensions, limit 10. This is documented as "Not in this round". A server with pgvector doesn't help, because the wire has no way to ask for its search. A plain scan also stops at 20,000 records. search(..., {limit: 10}) downloads every matching record whole, vectors included.

**Fix:** Add a `nearest` method to the wire: the client sends model, filter, vector and options; the server runs its own search under the caller's read and hide rules and returns `limit` records. List it in the handshake, as patchMany is. M. Add `search` the same way.

Stated in the docs as a limit.

### A declared text index is not used by remote clients or through a SyncBackend, and the same search gives other results there

`access-remote-and-sync-skip-engine-text-search`, gap. src/transport/RemoteBackend.ts, src/transport/BackendAdapter.ts:207-240, src/sync/SyncBackend.ts:172 (none offers textSearch)

The server has Postgres with an English text index. search("refund handling", {index}) finds "Refunds are handled within ten days" in the server and nothing from a RemoteBackend client. The client falls back to a folded substring match that no index answers. A SyncBackend over SQLite hides the local FTS5 search in the same way. The VECTOR_SEARCH.md engine table doesn't mention either.

**Fix:** Send text searches over the wire together with nearest (M). In SyncBackend forward textSearch and vectorSearch with the tombstone filter added to the plan (S). Until then, say in the docs that remote and synced clients need `portable`.

### The migration example in VECTOR_SEARCH.md crashes on every engine, and on SQLite, MySQL and in memory it leaves the store blocked for later migrations

`gaps-documented-vector-migration-fails`, bug. docs/VECTOR_SEARCH.md:119-127; src/repository/derived.ts:45 (derivedField reads field.path); the addIndex recorder in src/migrations/ops.ts

The example passes `fields: ["embedding"]`. addIndex takes IndexSpec, whose fields are `{ path }` objects; define() is the one that accepts strings. From JavaScript or an `any` builder it throws `Cannot read properties of undefined (reading 'split')`. In TypeScript it doesn't compile. After the crash the migration counts as interrupted. Correcting the example and running again is refused with CHECKSUM_DRIFT ('Restore the version that started, let it finish'), and the version that started can never finish. Postgres and Mongo accept the corrected version.

**Fix:** Have the addIndex and createModel recorder accept strings as define() does, or refuse a malformed index before anything is journalled. Correct the example and typecheck the doc snippets. Effort S.

### search() requires every word, so a question typed by a user finds nothing on most engines and the documented 'run both and merge by rank' gets no text half

`gaps-question-finds-nothing-in-text-search`, gap. src/repository/QueryCollection.ts:593-626; src/expressions/textSearch.ts:61-69; docs/VECTOR_SEARCH.md 'Not in this round' (combined ranking)

A four-chunk corpus with a text index declared `language: "english", portable: true`, asked 'How long does it take until refunds are paid?', 'What does express shipping cost?' and 'How do I reset my password?'. In memory, on SQLite, IndexedDB, MySQL and Mongo all three return no hits. Postgres answers two of the three thanks to stop words. There is no 'any word' mode. The manual workaround is one search per word, and the portable score has no word-rarity weighting to merge those by.

**Fix:** Add `match: "any"` to search(): OR of the terms in tsquery, $text and FTS5, and `or(contains…)` on the word lists, ranked by matched words weighted by rarity among the read rows. Then a small helper that merges text and vector hits by rank. Additive, so it can follow 3.0.0, but it is the most useful next step for retrieval. Effort M.

### Storing vectors as text costs far more than size: an exact search on Postgres is about 26 times slower than over a native column. Decide the stored form before 3.0.0

`gaps-vector-text-form-costs-cpu`, gap. src/core/vector.ts:20-45 (float32Text, formatVector); src/properties/factories.ts vector(); docs/VECTOR_SEARCH.md ('The cost is size')

Every exact comparison in Postgres (no index, `exact: true`, more than 4,000 dimensions, or the fallback after a strict filter) parses 19 KB of text per row. At 10,000 rows it takes 2.1 s where a native vector column takes 0.08 s; at 100,000 rows it takes 10 s. Writing also pays: 1.2 ms per encode, and each insert encodes twice. After 3.0.0 the default form is stored data that old and new clients exchange through sync, so changing it is breaking. The same goes for the run-time type `number[]`, should Float32Array be wanted.

**Fix:** Either accept text as the permanent default and say what it costs, with a later opt-in such as `vector({ dimensions, storage: "native" })`, or switch now to base64 float32 with a real vector/halfvec column on Postgres. At the least, let the 3.0.0 reader accept a second form so a later one can be rolled out. The decision is S, a native column on Postgres M.

## Low

### nearest() through an HNSW index commits a transaction already open on a single-connection client

`search-single-client-commit`, bug. src/backends/sql/SqlBackend.ts:959-964 (vectorSearch opens a transaction for SET LOCAL); src/backends/sql/PostgresBackend.ts:37-51

PostgresBackend supports a client with only `query` ('a bare client runs BEGIN/COMMIT on itself'). With a vector index declared, each nearest() outside orm.transaction runs BEGIN, SET LOCAL and COMMIT on that connection. If another request's orm.transaction is open there, this read commits its unfinished work, and a later throw no longer rolls it back. The same happens to a transaction the application opened on its own client. Before this feature only writes did that. A pg.Pool is not affected.

**Fix:** On a client that isn't pooled, don't open a transaction for the search. Set the two options with set_config(…, true) inside the search statement, or queue transactions on such a client. S to M

### exact: true on Postgres returns wrong records for very large or very small vector values

`search-postgres-32bit-range`, bug. src/backends/sql/SqlBackend.ts:938-956 (vectorSearch read); src/core/vector.ts vectorIssue accepts the full 32-bit range

pgvector sums squares in 32 bits. In the probe, values around 1e-24 or smaller make sums underflow to zero and values around 1e20 or larger overflow. The distance is then NaN, 0 or infinity for most rows, and the order falls back to uuid. exact: true returns the wrong records although vector() accepted the values. The doc allows only for two records 'closer than its rounding' changing places. Scales from 1e-18 to 1e18 gave the reference's answer. Real embeddings don't have such values.

**Fix:** Document the usable range, or answer null from vectorSearch (use the portable path) when a returned distance is NaN or infinite, or when the query's norm squared leaves the 32-bit range. S

### With a vector index of 2,001 to 4,000 dimensions, Postgres refuses to save a value of 65,520 or more, and an index added over such data takes the model down

`search-halfvec-range`, bug. src/backends/sql/SqlBackend.ts:905-911 (halfvec index; createIndexOnce throws)

Above 2,000 dimensions the index is over halfvec, whose 16-bit range ends near 65,504. Saving a vector with the value 70000 fails on Postgres with an index and works without one and on every other engine. Declaring the index over stored data with such a value makes ready() and every read and write of the model fail. The comment on provisionVectorIndex says that what keeps the index from being built 'doesn't fail the model'. The same total failure happens for stored vectors of another length, where the docs announce only that comparing and indexing fail.

**Fix:** Turn a data error (SQLSTATE class 22) from the vector index build into a notice, as a missing extension is, and leave the index out. Document the halfvec range. S

### Two vector indexes over one field without names share one name, so the second is never built

`search-unnamed-vector-indexes`, bug. src/repository/RepositoryManager.ts:1064 (default index name)

indexes: [{ fields: ['embedding'], vector: { metric: 'cosine' } }, { fields: ['embedding'], vector: { metric: 'dot' } }]. Both are named embedding_idx. Postgres builds only the cosine one, so dot searches compare every row. Results stay right. The warning at start says the index 'was built with another metric … Drop it and add it again in a migration', which would not help.

**Fix:** Refuse two indexes of one name on a model at define(), or put the metric in a vector index's default name. S

### A query of exclusions alone ignores the portable text index and matches parts of words

`search-exclusion-only-query`, bug. src/repository/QueryCollection.ts:617 (searchWords returns null when there are no included words)

Documents 'soup with cream', 'soup from the creamery' and 'bread', with a portable text index. search('soup -cream', { index }) keeps 'creamery', since whole words are compared. search('-cream', { index }) drops 'creamery', because without an included word it falls back to the substring search. So the same exclusion means two things through one index.

**Fix:** With exclusions but no included words, still score through the index's rules: read the collection and drop records where wordScore finds an excluded term. S

### pgvector installed in a schema whose name needs quoting makes the model fail

`search-extension-schema-name`, bug. src/backends/sql/dialect.ts:541-545 (ident(schema))

The docs say the extension may be in any schema the role can use. With CREATE EXTENSION vector SCHEMA "my-ext", defining a model with a vector index and using it throws 'Invalid SQL identifier'. The schemas `extensions` and `Ext` work.

**Fix:** Quote the schema name read from pg_namespace by doubling its quotes instead of checking it with ident(). S

### During a rename window, patching another field of the index stores words of the outdated half of the renamed field

`writes-9`, bug. src/repository/Repository.ts:1451-1457 (checkComputed), 973-1002 (patchChecked)

Portable index over title and fullName, with `name` mirroring fullName in an open window. An older build sets name = 'zoe'. The new build runs patch(id, { title: 'two' }). The words are computed from the stored fullName ('ann'), not from the live value 'zoe'. If the index existed before the rename, the contract runs no fill afterwards, so it stays wrong. save() is correct because it goes through the mirror.

**Fix:** S: resolve sources through the active mirrors when computing, and in the compare-and-set `reads`. Filling again after a rename's contract (writes-6) would repair existing records.

### On Mongo, upsert stops being one atomic operation with a multi-field portable index

`writes-14`, bug. src/repository/Repository.ts:1330-1337 (nativeUpsertHalves returns null), 1248-1262

Two callers upsert the same new key and set only `title`, with an index over title and body. The docs say an upsert is one store operation on SQLite and Mongo. With portable it becomes read-then-write, so one caller gets a UniqueConstraintError. Without a unique key, nothing would stop two records.

**Fix:** M: keep the native upsert and let its update half clear the derived field (the insert half has the full value), or repair it after with a compare-and-set. At least document it.

### copyBackend with a transform copies the source's derived fields next to changed text

`writes-15`, bug. src/backends/util/copy.ts:81-86

A cutover copies a model with a portable index and changes body or embedding in `transform`. The target gets the new values with the old word list and compact vector. A plain copy is correct.

**Fix:** S: when a transform is given, drop fields where isDerivedName is true. The record is then found by the full check until it is filled; mention the fill in the docs.

### SyncTargetAdapter doesn't hide a precomputed field whose source is hidden

`access-sync-adapter-passes-word-lists`, bug. src/transport/SyncTargetAdapter.ts:229-263 (hidden() and visibleChange know nothing of the copies)

The library's own clients never send these fields, and with `models` set a push has them removed. If server code pushes a stored row into the log itself, or the adapter runs with models: null and a client sends them, a guest who may not see `notes` pulls __words_words with the words of notes in it.

**Fix:** Remove every precomputed field (isDerivedName) from pulled changes, conflicts and accepted pushes. S.

### Every edit of a record syncs its whole vector again

`access-sync-sends-whole-vector-per-edit`, gap. src/sync/SyncBackend.ts:324, 344 (changes carry full records)

Editing only the title of a record with a 1,536-dimension vector pushes 19 kB each time, also in field-level mode. Each edit is kept in the server's log, and compact() never removes field-level changes. Queued edits of one record are not combined in plain and field-level mode, so 20 offline title edits push 20 copies.

**Fix:** Combine the queued changes of one record into its latest before pushing, as based mode does (S to M). Sending only changed fields would change the wire format and the first pull (L). Meanwhile, note in the docs that vectors can live in a model of their own.

### The sync protocol has no feature list and no 'start over' answer, so tombstone retention and nested field merges can't be added safely after 3.0.0

`gaps-sync-protocol-cannot-grow`, gap. src/core/SyncTarget.ts (SyncPullResult, SyncChange.fieldVersions); src/transport/SyncTargetAdapter.ts:206-212; src/core/schema.ts:16-19; docs/STABILITY.md ('what it adds is listed in the handshake')

(1) A later server drops old tombstones and tells a client below the floor to resync. A 3.0 client ignores an unknown `reset` flag, or fails on an unknown error code, and in both cases keeps the deleted record. (2) A later server sends a per-path version such as `addr.city`. A 3.0 field-level client silently keeps its old value. (3) The sync handshake answer lists no methods or features, unlike BackendAdapter's, so neither side can tell what the other understands. STABILITY.md promises such a list for both protocols.

**Fix:** Before 3.0.0, add `features: string[]` in both directions of the sync handshake, and a `SyncPullResult.reset` flag that a client honours by dropping synced records the full pull doesn't bring back while keeping its outbox. The retention job and per-path merges can then come later. Effort S to M.

### `candidates` does nothing on pgvector, so an application can't trade time for recall there

`gaps-candidates-ignored-on-pgvector`, gap. src/repository/Repository.ts runNearest() (vectorSearch isn't given candidates); src/backends/sql/SqlBackend.ts (ef_search fixed at max(100, 4 × limit)); docs/VECTOR_SEARCH.md options table

With 100,000 chunks and the question's own document excluded, HNSW found 78% of the true top 10 over six questions. `candidates: 1000` is accepted and gives the same result. The only lever left is a larger `limit`, which then triggers the full scan described in gaps-pg-hnsw-skipped-for-larger-limits. The compact path does respond to `candidates`: 0.925 to 1.000 in a comparable test.

**Fix:** Pass `candidates` through VectorSearch and use min(1000, max(100, 4 × limit, candidates)) as ef_search. Say in the table what it means on each path. Effort S.

### Only `__vec_` and `__words_` are reserved, so the planned cluster numbers would take a name applications may already use

`gaps-reserve-derived-names`, gap. src/repository/derived.ts:27; src/repository/RepositoryManager.ts:974-992

An application on 3.0.0 defines a property named `__cluster_x` or `__ivf`. The next kind of precomputed field needs a new prefix, and refusing that prefix in a 3.x minor would break the application at define().

**Fix:** Refuse every property name that starts with `__` from 3.0.0 on, and add it to the reserved names in README and UPGRADING. Effort S, before 3.0.0.

### README and MIGRATIONS.md call migrations experimental, while STABILITY.md puts them under semver

`gaps-migrations-experimental-or-stable`, bug. README.md:339, 427; docs/MIGRATIONS.md:6; docs/STABILITY.md:8-26

STABILITY.md lists the `/migrations` entry point as public and excludes only what is marked experimental in its doc comment. A search of src finds no such mark. After 3.0.0 a user can't tell whether the migration API and journal format may change in a minor release.

**Fix:** Decide before 3.0.0: mark the API with @experimental and exclude it in STABILITY.md, or drop the label. Effort S.

### Four statements in UPGRADING, DECISIONS, README and CHANGELOG no longer match the code

`gaps-stale-statements`, bug. docs/UPGRADING.md:60-61 and 69-72; docs/DECISIONS.md §7; README.md:334-335; CHANGELOG.md:3

(1) UPGRADING says patch, patchWhere, upsert and create inside a transaction are refused on SQLite and D1; SQLite accepts them. (2) UPGRADING's list of reserved names lacks the new `__vec_` and `__words_` prefixes. (3) DECISIONS §7 says native push-down of joins and recursion and search from the engine's text index 'come next'; all are built. (4) README sends owners of old Postgres tables to UPGRADING.md for the collation change, which says nothing about it. Also, the changelog heading dates 3.0.0 to 2026-12-12 while the package is 3.0.0-rc.9.

**Fix:** Correct the sentences and date the changelog at release. Effort S.

### README shows nearest() in one line but never vector(), a vector index or the guide, and backends.md covers it only for Postgres

`gaps-vector-search-hard-to-find`, gap. README.md:60-100, 137; docs/backends.md:92-93

A reader of the README sees `chunks.all().nearest("embedding", …)` with no hint of how the field is declared and no link to docs/VECTOR_SEARCH.md. The SQLite, MySQL, Mongo and IndexedDB sections don't say that nearest() compares in the application, or that it refuses above 20,000 records without `portable: "compact"`. No example covers retrieval. The changelog, QUERY_SURFACE.md and MIGRATIONS.md do cover it.

**Fix:** Add vector() and an index to the README's model example, link the guide, and put one line per engine in backends.md. A short retrieval guide could cover the merge by rank, neighbouring chunks, select() without the vector, and re-embedding, all of which worked in the probe. Effort S.

### On SQLite the compact copy is stored behind the vector, which makes reading the copies two to three times slower

`gaps-sqlite-compact-column-order`, gap. src/repository/derived.ts withDerivedFields() (derived fields appended last); src/backends/sql/SqlBackend.ts selected() (always reads _extra, the last column)

SQLite has to follow the 19 KB overflow chain of `embedding` to reach `__vec_…` and `_extra`. Most of the roughly 1 s that nearest() takes at 100,000 chunks is reading. Column order is fixed when the table is created, so existing tables would not benefit from a later change.

**Fix:** When creating a table, put vector() columns last, after the derived fields and _extra. Effort S, best before 3.0.0.
