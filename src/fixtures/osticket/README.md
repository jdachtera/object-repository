# osTicket on object-repository

A realism benchmark in the style of [`docs/QUERY_SURFACE.md`](../../../docs/QUERY_SURFACE.md): the hardest part of
osTicket's MySQL schema rebuilt on this library's public API, and the application's own data-layer operations
replayed on every engine (in-memory reference, SQLite, IndexedDB, pg-mem, live Postgres, live MySQL 8, live Mongo)
through `src/testing/engines.testutil.ts`.

- **Source:** https://github.com/osTicket/osTicket at commit `c0cb19a46003b4891ee56e54bb01b0ae83a2938d`
  (2026-12-02, "Add Release Notes for v1.18.5"; shallow, sparse clone). Schema:
  `setup/inc/streams/core/install-mysql.sql`. Query code read (and cited above each case): `include/class.ticket.php`
  (create, loadDynamicData, acquireLock/releaseLock, getSLADueDate, checkOverdue, setStatus/reopen, merge/manageMerge/
  setMergeType, getChildTickets, isTicketNumberUnique, registerCustomData), `class.thread.php` (Thread joins,
  getEntries, render, getNumAttachments, setExtra, ThreadEntry::create/createAttachment, ThreadEvent, ThreadEvents::
  log/annul), `class.dynamic_forms.php` (getCrossTabQuery, buildDynamicDataView, updateDynamicDataView, saveAnswers,
  addMissingFields, DynamicForm::delete), `class.queue.php` (getHierarchicalQueues, buildPath, save/move_children,
  getCriteria, flags), `class.search.php` (MysqlSearchBackend::update/find, SavedQueue::counts), `class.sequence.php`,
  `class.lock.php`, `class.dept.php`, `class.topic.php`, `class.sla.php`, `class.attachment.php`, `class.file.php`,
  `class.model.php`.
- **Files:** [`models.ts`](./models.ts) (`defineReference` / `defineForms` / `defineTickets` /
  `defineOsticketModels`), [`seed.ts`](./seed.ts) (a small deterministic helpdesk), [`app.test.ts`](./app.test.ts)
  (32 operations, SUPPORTED / GAP), [`bugs.test.ts`](./bugs.test.ts) (reproductions of 10 bugs, written as `it.fails`; all 10 are fixed and now run as plain `it`).
- **Run:**
  ```sh
  PG_URL=postgres://test:test@127.0.0.1:5432/test MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
  MONGO_URL=mongodb://127.0.0.1:27017 REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/osticket
  ```
  Last run: `Test Files 2 passed (2) · Tests 205 passed | 1 expected fail (206)`.
  `pnpm exec tsc --noEmit -p .` is clean, but the repository's `tsconfig.json` does not include `src/fixtures/**`;
  the fixture was also typechecked (clean) with a tsconfig that extends the repo's and includes
  `src/fixtures/osticket/*.ts` and `src/testing/*.ts`.

## The slice

20 models (prefix `ost_`, which is also osTicket's default `TABLE_PREFIX`) — the tables osTicket's query code joins
over for tickets, threads, dynamic forms, trees, locks, queues and search:

| osTicket table | Model | Why it is in the slice |
| --- | --- | --- |
| `ticket` | `ost_ticket` | the hub: formatted `number`, merge `flags` + `ticket_pid`, nullable due/closed dates, `lock_id` |
| `ticket_status` | `ost_ticket_status` | `state` (open/closed/…) behind every `status__state` filter; JSON `properties` |
| `thread` | `ost_thread` | **polymorphic owner** `(object_type 'T'/'A'/'C', object_id)`, JSON `extra` |
| `thread_entry` | `ost_thread_entry` | M/R/N entries, reply tree via `pid`, bit `flags`, long Unicode `body`, recipients JSON |
| `thread_event` | `ost_thread_event` | the audit log: `annulled`, `(timestamp, event_id)` stats, JSON `data` |
| `attachment` | `ost_attachment` | **polymorphic** `(type 'H'/'E', object_id)`, `inline` flag, two composite UNIQUE keys |
| `file` | `ost_file` | dedupe by `(signature, size)`, `size` bigint, orphan cleanup |
| `form`, `form_field` | `ost_form`, `ost_form_field` | dynamic form definitions; form soft delete |
| `form_entry`, `form_entry_values` | `ost_form_entry`, `ost_form_entry_values` | **EAV**: polymorphic owner, PK `(entry_id, field_id)`, `value` + `value_id` |
| `ticket__cdata` (runtime) | `ost_ticket__cdata` | the materialized **crosstab** of the ticket form |
| `help_topic` | `ost_help_topic` | **tree** by `topic_pid` (0 = root), custom number formats, ci `UNIQUE (topic, topic_pid)` |
| `help_topic_form` | `ost_help_topic_form` | **ordered many-to-many** with JSON payload |
| `department` | `ost_department` | **tree** twice (`pid` NULL-able + materialized `path`), `UNIQUE (name, pid)` |
| `sla` | `ost_sla` | grace period, bit flags |
| `lock` | `ost_lock` | expiring agent locks |
| `sequence` | `ost_sequence` | ticket-number counters (`next` bigint) advanced under `FOR UPDATE` |
| `queue` | `ost_queue` | queue/saved-search **tree** (`parent_id`, `path`), bit flags, JSON criteria |
| `_search` (runtime) | `ost__search` | MysqlSearchBackend's FULLTEXT index, PK `(object_type, object_id)` |

Folded: the `event` table (names → ids) is the `EVENT` constant (osTicket caches it in PHP); `queue_columns`,
`task`, `user`, `staff` are referenced by id only. Modeling decisions are listed at the top of `models.ts`.

## Patterns → modeling → status

| Pattern (osTicket source) | How it is modeled | Status |
| --- | --- | --- |
| `int unsigned auto_increment` keys | `integer()` id column + deterministic natural-key `uuid` (`"t:12"`, `"12:20"`) | SUPPORTED (no AUTO_INCREMENT: `MAX(id)+1` or app-allocated) |
| Ticket numbers: `Sequence::next` + `format` + `isTicketNumberUnique`, per-topic formats | counter row `patch(inc)`, `count()` loop, format in TS | SUPPORTED |
| `Sequence::__next` under `SELECT … FOR UPDATE` | compare-and-set `patch(…, { where: eq("next", seen) })` + retry, re-read via `select()` | **GAP** (no row lock / atomic increment-and-return) |
| `bigint(20) unsigned` (`sequence.next`, `file.size`) | `integer()` up to 2^53 (5 GiB size round-trips); 20-digit text + BigInt beyond | **GAP** beyond 2^53 (low for osTicket) |
| Polymorphic owner `(object_type, object_id)`: thread, attachment, form_entry, _search | two columns + compound index, dispatch per type in the app | SUPPORTED (a relation names one model) |
| `flags__hasbit` / `setFlag` / `clearFlag` everywhere | IN-list over the flag domain; set/clear = `patchWhere(lacksBit/hasBit, flags ± B)` | **GAP** (no bitwise op; `mod` form crashes pg-mem → **BUG** osticket-9 (fixed)) |
| `Thread::getEntries` (exclude hidden, ORDER BY created, id; client view; has_attachments) | filters + sort; annotation = `groupBy` on attachments of the entry ids | SUPPORTED |
| Reply tree `thread_entry.pid` (parent/children, ancestors) | one query per level | SUPPORTED |
| Long Unicode bodies (`mb_strlen < 65000` stays inline) | `text()` | SUPPORTED below 64 KiB *bytes*; multibyte body on MySQL → **BUG** osticket-7 (fixed) |
| Audit log: `ThreadEvents::log` + `annul`, `getEvents`, ticket_stats by type over a date range | save + annul (load + save), `between` + `groupBy` | SUPPORTED (boolean `patchWhere` → **BUG** osticket-6 (fixed); Postgres group keys → **BUG** osticket-8 (fixed)) |
| `AttachmentFile::create` dedupe, UNIQUE `file-type` / `file_object`, `lookupByFileHash`, inline split | composite unique indexes, semi-joins | SUPPORTED |
| `staffCanDownloadFromParents` keyset scan `ORDER BY object_id, id` + seek | hand-written seek + `slice`, and `page()` | SUPPORTED |
| `AttachmentFile::deleteOrphans` (anti-join + delete) | `notInList(all referenced ids)` + `remove()` each | **GAP** (no anti-join, no delete-by-filter) |
| EAV read `loadDynamicData` (entry → answers, keyed by field name, `ordering field__sort`) | semi-join + eager `field` relation, order applied in memory | SUPPORTED (no ORDER BY a joined column) |
| EAV write `saveAnswers` / `addMissingFields` (PK `(entry_id, field_id)`, value + value_id) | save by natural uuid, or `upsert` on the key | SUPPORTED |
| `getCrossTabQuery` pivot → `ticket__cdata`, `updateDynamicDataView` ON DUPLICATE KEY | numeric columns: `groupBy` + `max(cond(…))`; text columns pivoted in app + `upsert` | **GAP** (no string aggregate; text `max` → **BUG** osticket-4 (fixed); upsert key seeding → **BUG** osticket-5 (fixed)) |
| Ordered many-to-many with payload (`help_topic_form`) | explicit pivot model, `sort("sort")`, eager `form` relation | SUPPORTED |
| `DynamicForm::delete` soft delete, hidden from listings | `softDelete: { field: "deleted_at" }`, `includeDeleted()`, `restore()` | SUPPORTED (marker typing → **BUG** osticket-10 (fixed)) |
| A deleted form still renders old entries (`$entry->form`) | `get()`/relations hide it; re-read with `includeDeleted()` | **GAP** |
| Help-topic tree `getHelpTopics` (full names, cascading disabled, public) / `getIdByName` | one sorted read, resolved in TS | SUPPORTED |
| `Topic::delete` (re-parent children, detach tickets) + `updateSortOrder` bulk upsert | `patchWhere` ×2, one persist of many saves | SUPPORTED |
| Department tree: full names, `path__contains` access, subtree, ancestors, cycle check | `includesText` / `startsWith` on `path`, `inList` of path ids | SUPPORTED |
| `UNIQUE (name, pid)` with NULL `pid` (NULLs distinct) | compound unique index | SUPPORTED (Mongo builds it partial) |
| utf8_general_ci unique names and lookups | lower-cased shadow `topic_key` with the unique key | **GAP** |
| `getHierarchicalQueues` (bit visibility, `ORDER BY parent_id, CASE sort=0 THEN 999, title`) | filter pushed down, CASE ordering in memory | **GAP** (no ORDER BY expression) |
| Queue move: `buildPath` + recursive `move_children` | level-by-level saves in `orm.transaction` | SUPPORTED (osTicket also rewrites row by row) |
| `SavedQueue::counts`: `COUNT(DISTINCT CASE WHEN <criteria> THEN ticket_id END)` per queue, one row | `aggregate` of `countDistinct(cond(criteria, ticket_id, null))` from the JSON config | SUPPORTED |
| Queue listing `-lastupdate` with ties, Pagenate + count | `sort(…, true).sort("ticket_id", true)`, `slice`, `page()`, `count()` | SUPPORTED |
| Ticket locks: acquire / renew / expired replace / release, LockDecoration | date compares, semi-join through `lock_id` | SUPPORTED |
| `Lock::cleanup` / `removeStaffLocks` (delete by filter) | list + `remove()` | **GAP** |
| SLA `getSLADueDate` + `checkOverdue` (NULL-aware due-date OR) + `markOverdue` | `isNull`/`isNotNull`/`lt` on epoch ms, `slice(0, 100)` | SUPPORTED |
| Nullable columns set to NULL (`closed`, `duedate`, `ticket_pid`) | absent field: `unset()` patch, `isNull` | **GAP** (no nullable scalar; `date()` throws on null) |
| `Ticket::merge` (combine): flags, `ticket_pid`, entries moved + FLAG_CHILD, thread 'C' + JSON extra, `extra__contains` | saves, `patchWhere` with bit filter, `includesText` on a `json()` column | SUPPORTED |
| `MysqlSearchBackend` REPLACE INTO + MATCH … AGAINST relevance, polymorphic hit mapping | save by natural uuid; OR of ci `includesText`; ranking in app | **GAP** (no full-text/relevance; ASCII-only folding) |
| `Ticket::create` as one unit (sequence, ticket, thread, entry, EAV, cdata, event, index) | `orm.transaction` with tx-scoped reads + saves | SUPPORTED (Mongo partial commit → **BUG** osticket-3 (fixed)) |
| Repeated reads across requests/processes | — | **BUG** osticket-1 (stale caches; fixed), osticket-2 (SQLite/Mongo patches not published; fixed) |
| Decimals / money | — | not used by osTicket (no DECIMAL columns) |

## Findings

### Bugs (reproduced in `bugs.test.ts` with `it.fails`; each was run once as a plain `it` and failed for the stated reason)

**Status:** every bug below is **FIXED** in this release unless its row says otherwise; each row says what changed (C1, C2, … name the cross-fixture bug cluster the fix belongs to; the same cluster recurs across fixtures). Their repros in `bugs.test.ts` now run as plain `it` and assert the fixed behaviour. osticket-1 is still OPEN (C26, cross-process cache staleness, an open design decision) and stays pinned as `it.fails`.

| id | Severity | Engines | What happens (osTicket context) | What should happen / cause |
| --- | --- | --- | --- | --- |
| osticket-1 **FIXED** | high | any engine shared by two processes (shown on live Postgres; same on MySQL and Mongo) | Two app workers on one database: worker B lists the open queue, worker A closes ticket #1, worker B's `list()` still returns #1 and `get("t:1")` still says status 1 — while `count()` on the same query says 4. Every Repository keeps a query-result cache and identity map invalidated only by the in-process change feed; nothing in the public API bypasses or expires them. Breaks lock checks, Sequence::next's CAS retry (loops forever), queue listings, the SLA cron. | Reads should reflect the store (re-query, or bound caching to a unit of work, or document a per-request manager — which re-provisions every model). `Repository.runQuery()` / `get()` cache, invalidated only in the `backend.changes()` listener. **Fixed (C26):** over a store other processes write to (`capabilities.sharedStore`: Postgres, MySQL, Mongo), `get()` and `list()` read through to the store by default and update the cached instances in place (`RepositoryManagerOptions.readThrough`; `false` keeps the caches). Records reached through a relation are still served from the identity map once loaded. |
| osticket-2 **FIXED** | high | SQLite, Mongo | Native `patch`/`patchWhere`/`upsert` write without emitting change events, so a `liveQuery` (e.g. a live queue badge) never re-runs after `markOverdue`/assign done with patch, and another manager on the same backend keeps its cached `list()` (CAS retry re-reads the old counter). The reference, IndexedDB, Postgres and MySQL notify (their patch goes through `persist`). | Emit a `saved` event per patched record. `SQLiteBackend.patch/patchMany/upsert`, `MongoBackend.patch/patchMany/upsert` (no `emit`); `Repository.patch()` only clears its own cache. **Fixed (C27):** Native `patch`/`patchWhere`/`upsert` on SQLite/D1 and Mongo emit a `saved` event per record written, with the stored record. |
| osticket-3 **FIXED** | high | Mongo | `Ticket::create` in `orm.transaction` with an attachment link that violates UNIQUE `file-type`: the transaction throws, but the ticket and thread are already stored (unordered bulkWrite applies every other write). Reference, SQLite, IndexedDB, Postgres and MySQL store nothing; the README promises "commits together … or rolls back … nothing is persisted". | All-or-nothing (pre-check unique keys like the reference, or a session transaction), or refuse `transaction()` there. `MongoBackend.persist()` via the write-batching fallback. **Fixed (C5):** A Mongo persist of several records is one multi-document transaction on a replica set, and is undone on failure on a standalone server (`MongoRestoreError` if the undo fails). |
| osticket-4 **FIXED** | medium | SQLite, MySQL, Mongo, pg-mem (NaN); Postgres (throws) | The crosstab's `MAX(IF(field.id = 20, value, NULL))` ported as `max(cond(field_id = 20, value, null))`: the reference ignores non-numeric values (documented) → 0; pushed down, MAX returns the string and `Number()` makes it NaN; live Postgres rejects the query ("COALESCE types text and integer cannot be matched"). | One result everywhere (reject a non-numeric operand or ignore it in the push-down). `compile.ts` `compileAggregate` (`COALESCE(MAX(x), 0)`), `Number(row.aN)` in the backends' `aggregate()`. **Fixed (C30):** `sum`/`avg`/`min`/`max` ignore non-numeric values on every engine: SQL pushes down only provably numeric operands, Mongo guards each with `$type`. |
| osticket-5 **FIXED** | medium | Mongo vs all others | `updateDynamicDataView`'s INSERT … ON DUPLICATE KEY ported as `upsert(eq("ticket_id", id), { set: { subject } })`: Mongo seeds the inserted row with the match's equality fields (one row, updated next time); every other engine inserts a row *without* `ticket_id`, so each later upsert inserts another orphan row. | One semantics (seeding equality fields makes repeated upserts idempotent). `Repository.upsert()` builds the insert from `setOnInsert + set` only; `MongoBackend.upsert` adds the filter's fields. **Fixed (C7):** Every engine seeds a new record with the match's equality fields (`eq` on uuid or a declared top-level scalar, `and()` of those, a one-value `inList`); `setOnInsert`, then `set`, take precedence. |
| osticket-6 **FIXED** | medium | SQLite | `ThreadEvents::annul()` (`update(['annulled' => 1])`), `isoverdue`/`isanswered` flips: `patch`/`patchWhere` with a boolean throws "Provided value cannot be bound to SQLite parameter". | Bind booleans as `save()` does. `SQLiteBackend` `patchDataExpr()`. **Fixed (C3):** SQLite/D1 send a boolean in a set-based write through `json(?)`, so `json_set` stores a JSON boolean, as `save()` does. |
| osticket-7 **FIXED** | high | MySQL | `text()` is MySQL TEXT (65,535 bytes): a 25,000-character CJK message (75 KB) — under osTicket's own 65,000-*character* inline threshold — fails with "Data too long for column 'body'". | LONGTEXT (or honour `text({ length })`). `dialect.ts` `MYSQL_TYPES.text`. **Fixed (C2):** MySQL `text()` is `LONGTEXT`. |
| osticket-8 **FIXED** | medium | Postgres (int → string); SQLite, MySQL (boolean → 0/1) | ticket_stats `groupBy("event_id")` returns `"1"` on Postgres; `groupBy("isanswered")` returns `0/1` on SQLite/MySQL, so `key === EVENT.created` misses. | Decode group keys through the column codec. `SqlBackend.aggregate()` / `SQLiteBackend.aggregate()`. **Fixed (C4):** The Repository decodes every group key to the field's runtime type (number, boolean, `Date`, codecs decoded) on every engine; computed keys take their expression's result type. |
| osticket-9 **FIXED** | low | pg-mem | `flags__hasbit` as `flags % 2B >= B` agrees on six engines, but every `%` value expression fails on pg-mem: the Postgres dialect emits `trunc(x * 1.0 / y)`, which pg-mem lacks. | A formula pg-mem runs, or no push-down there. `valueSql.ts` mod formula + `postgresDialect.truncate`. **Fixed (C15):** Postgres `mod()` truncates with a corrected `CAST(… AS bigint)`, not `trunc()`. |
| osticket-10 **FIXED** | low (types) | all | `softDelete: { field: "deleted_at" }` stores and reads `deleted_at`, but the model type declares `deletedAt` (undefined at runtime) and not `deleted_at`. | Type the marker under its configured name. `RepositoryManager.define()` overloads (`SoftDeleteProperties`). **Fixed (C20):** `Model<>` resolves for `timestamps`/`softDelete` repositories, and `softDelete: { field }` types the marker under that name (the `@ts-expect-error` pins were removed). |

Not a library finding, but worth knowing about the harness: pg-mem does not roll back a transaction after a failed
statement (a raw `BEGIN; INSERT; failing INSERT; ROLLBACK` keeps the first row), so a unique violation inside
`orm.transaction` leaves earlier rows behind on pg-mem only; live Postgres rolls back correctly.

### Gaps (pinned in `app.test.ts`; each test keeps the working workaround green on every engine)

| Severity for osTicket | Missing | Workaround pinned / cost |
| --- | --- | --- |
| high | **Bitwise operators** (`flags & B`, `|=`, `&= ~`): osTicket's `flags__hasbit` is in nearly every query (hidden entries, active depts/topics/SLAs, queue visibility, merge state). | IN-list over the column's value domain (2^(width-1) literals, 1,024 for thread entries); set/clear as `patchWhere(bit filter, flags ± B)`. The `mod` form is shorter but crashes pg-mem. |
| high | **Row locks / atomic increment-and-return** (`Sequence::__next` runs `SELECT … FOR UPDATE`). | Compare-and-set conditional patch + retry, re-reading with `select()`; the guard is atomic only on SQLite/Mongo (patchMany). |
| high | **Nullable scalars**: no `Date \| null` model type; `date()` throws on null, `integer()` rejects it; `closed`/`duedate`/`ticket_pid` are routinely set to NULL. | NULL = absent: `unset()` / delete the key, `isNull`/`isNotNull`; the TS model type lies (`Date` that can be undefined). |
| medium | **Pivot / string aggregates** (`MAX(IF(field.id=…, value))` for `ticket__cdata`). | Numeric columns via `groupBy` + `max(cond(…))`; text columns pivoted in the app and upserted per answer. |
| medium | **Case-insensitive collation** (ci unique keys and lookups on topic/dept/SLA/status names, user emails). | Lower-cased shadow column carrying the unique key; folding in JS also covers Unicode. |
| medium | **Full-text search with relevance** (`MATCH … AGAINST`), Unicode case/accent folding. | OR of ASCII-case-insensitive substrings, ranking in the app; "café" does not find "CAFÉ". |
| medium | **ORDER BY an expression / a joined column** (`CASE sort WHEN 0 THEN 999`, `field__sort`, `cdata__subject`). | Sort in memory (so no `slice`/`page` on that order), or sort on the other side and reorder. |
| medium | **Delete by filter / anti-join** (`Lock::cleanup`, `removeStaffLocks`, `deleteOrphans`). | List + `remove()` each; `notInList(every referenced id)`. |
| low | **Soft-deleted rows behind live references**: `get()`, `getMany()` and relations hide them with no opt-out; a deleted form must still render old entries. | `all().includeDeleted().filter(eq("id", …))` per null relation. |
| low | **bigint beyond 2^53** (`sequence.next`, `file.size` are bigint(20) unsigned). | 20-digit zero-padded text + BigInt in the app. |

Not findings: there is no AUTO_INCREMENT (ids are allocated as `MAX(id)+1` or by the app, which is racy without
the sequence workaround above); a `relationToOne` names one target model, so polymorphic owners stay two columns
with dispatch in the app; trees are walked one level per query (osTicket does the same in PHP).

## Takeaway

The entity/CRUD surface osTicket needs ports cleanly and agrees across seven engines: ticket numbering, polymorphic
threads and attachments, the EAV forms (read and write), ordered many-to-many, all three trees (topics, departments,
queues including moves), locks with expiry, the SLA/overdue cron, merge, queue badge counts in one aggregate, and a
whole `Ticket::create` as one `orm.transaction` (a failure inside the callback leaves nothing on every engine; a
failure during the final flush leaves a partial ticket on Mongo — osticket-3). What osTicket leans on that the library cannot
express is **bitwise flags**, **row locking for sequences**, **nullable columns**, **pivots over text**, and
**case-insensitive collation**. The bugs that would have bitten a real osTicket deployment first were **osticket-1** (a
second worker served stale queues, locks and counters; fixed), **osticket-3** (a failed ticket creation leaves a
half-written ticket on Mongo), **osticket-7** (a long Chinese/Japanese email fails on MySQL) and **osticket-2**
(patches invisible to live queries and other managers on SQLite/Mongo).

## Operation index

`app.test.ts` (SUPPORTED unless marked): ticket numbers · GAP Sequence::__next FOR UPDATE · GAP bigint sequence ·
polymorphic thread owner · Thread::getEntries · GAP flags__hasbit · ThreadEntry::create + reply tree + long body ·
ThreadEvents log/annul/stats · attachments + files + keyset scan · GAP deleteOrphans · loadDynamicData ·
saveAnswers · GAP ticket__cdata crosstab · help_topic_form ordered m2m · DynamicForm soft delete · GAP soft-deleted
form behind an entry · getHelpTopics · Topic::delete + updateSortOrder · department tree · composite unique with
NULL · GAP ci uniqueness · GAP getHierarchicalQueues · queue move · SavedQueue::counts · queue listing with ties ·
ticket locks · GAP lock cleanup · SLA + checkOverdue · GAP nullable columns · Ticket::merge · GAP full-text search ·
Ticket::create in a transaction.
