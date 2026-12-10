# Zammad on object-repository

A realism benchmark in the style of [`docs/QUERY_SURFACE.md`](../../../docs/QUERY_SURFACE.md): the hardest part
of Zammad's schema rebuilt on this library's public API, and the application's own data-layer operations replayed
on every engine (in-memory reference, SQLite, IndexedDB, pg-mem, live Postgres 16, live MySQL 8, live Mongo 8)
through `src/testing/engines.testutil.ts`.

- **Source:** https://github.com/zammad/zammad at commit `dbc79b82a02c2b9000096b57fb1321af11228218`
  (2026-12-05, "Fixes #6644 - Docker images: …"; shallow, sparse clone). Schema:
  `db/migrate/20120101000001_create_base.rb`, `20120101000010_create_ticket.rb` (Zammad squashes its schema into
  these two; no later migration adds a `bigint`). Query code read, and cited above each case: `app/models/ticket.rb`
  (process_pending, process_escalation, process_auto_unassign, merge_to, compute_articles_count),
  `ticket/number.rb`, `ticket/number/increment.rb`, `ticket/counter.rb`, `ticket/article.rb` (scopes,
  last_customer_agent_article, check_body/check_subject/check_message_id_md5), `ticket/time_accounting.rb`,
  `ticket/escalation.rb` + `lib/escalation.rb`, `ticket/overviews.rb`, `ticket/search.rb`,
  `application_model/can_query_case_insensitive_where_or_sql.rb`, `tag.rb`, `tag/item.rb`, `tag/object.rb`,
  `history.rb` (+ `history/{type,object,attribute}.rb`), `online_notification.rb`, `object_lookup.rb`,
  `group.rb`, `concerns/has_recursive_cte_query.rb`, `concerns/has_groups.rb`, `user/permissions.rb`, `role.rb`,
  `object_manager/attribute.rb` (add, migrations, migration_execute), `lib/selector/sql.rb`.
- **Files:** [`models.ts`](./models.ts) (`defineAccounts` / `defineTicketing` / `defineTickets` / `defineTags` /
  `defineHistory` / `defineObjectManager` / `defineZammadModels`; modeling decisions in its header),
  [`seed.ts`](./seed.ts) (Zammad's seeded lookups — states, state types, senders, article types, permissions,
  roles — plus a small helpdesk), [`app.test.ts`](./app.test.ts) (27 operations, SUPPORTED / GAP),
  [`bugs.test.ts`](./bugs.test.ts) (reproductions of 15 bugs, plus one control case; the 14 fixed ones now run as plain `it`, zammad-13 stays `it.fails`).
- **Run:**
  ```sh
  PG_URL=postgres://test:test@127.0.0.1:5432/test MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
  MONGO_URL=mongodb://127.0.0.1:27017 REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/zammad
  ```
  Last run: `Test Files 2 passed (2) · Tests 177 passed | 2 expected fail (179)`.
  `pnpm exec tsc --noEmit -p .` is clean, but the repository's `tsconfig.json` does not include `src/fixtures/**`;
  the fixture was also typechecked (clean) with a tsconfig extending the repo's that includes
  `src/fixtures/zammad/*.ts` and `src/testing/*.ts`.

## The slice

17 tables (prefix `zm_`) plus the 9 `(id, name)` lookup tables Zammad resolves them through:

| Zammad table | Model | Why it is in the slice |
| --- | --- | --- |
| `tickets` | `zm_tickets` | the hub: unique `number`, 6 integer FKs, 11 nullable timestamps (escalation, pending, close), `decimal(6,2)` time_unit, serialized `preferences`, runtime custom columns |
| `ticket_states` (+ `ticket_state_types`) | `zm_ticket_states` | `state_type` relation behind every `by_category`, `next_state_id` (pending action), `ignore_escalation`, LOWER(name) unique |
| `ticket_articles` (+ `ticket_article_senders`, `ticket_article_types`) | `zm_ticket_articles` | sender/type lookups, `internal` flag, 20 MB `body`, 3000-char `message_id` + md5, serialized preferences |
| `ticket_counters` | `zm_ticket_counters` | the ticket-number counter: a *string* advanced under `with_lock` |
| `ticket_time_accountings` | `zm_ticket_time_accountings` | `decimal(6,2)` summed into the ticket |
| `tags`, `tag_items` (+ `tag_objects`) | `zm_tags`, `zm_tag_items` | polymorphic `(tag_object_id, o_id)`, composite unique key, `name_downcase`, recommended/rename/selector |
| `histories` (+ `history_types/objects/attributes`) | `zm_histories` | polymorphic audit log, `related_o_id`, nullable `id_from/id_to/value_from/value_to` |
| `online_notifications` (+ `object_lookups`, `type_lookups`) | `zm_online_notifications` | polymorphic related object with per-type access checks, `seen`, jsonb `meta`, cleanup job |
| `object_manager_attributes` | `zm_object_manager_attributes` | custom-field definitions; `migration_execute` adds/removes real columns at runtime |
| `users`, `organizations` | `zm_users`, `zm_organizations` | LOWER(login)/LOWER(name) unique, nullable org, serialized preferences, `active` |
| `roles` + `roles_users`, `permissions` + `permissions_roles` | `zm_roles`, `zm_permissions` | two many-to-many hops (`relationToMany`), dotted permission-name hierarchy |
| `groups` | `zm_groups` | `parent_id` tree with a materialized path in `name`, max depth 10, LOWER(name) unique, nullable `assignment_timeout` |
| `groups_users`, `roles_groups` | `zm_user_groups`, `zm_role_groups` | join tables with a payload (`access`), composite unique keys |

Folded: `links`/`link_types`/`link_objects` (merge re-points them like the articles; same patterns as tags),
`organizations_users` (secondary organizations), `online_notification_standalones` (the access rule only needs
the notifications table), `ticket_priorities` (an integer id), `mentions`, `taskbars`. Zammad's ids are `int4`
serials; the port keeps an `id` column and uses `String(id)` (or the composite key of a join table) as the
record `uuid`.

## Patterns → modeling → status

| Pattern (Zammad source) | How it is modeled | Status |
| --- | --- | --- |
| `int4` serial ids, integer FKs, polymorphic `o_id` | `integer({ unique: true })` id + `String(id)` uuid; FKs stay integer columns; ids allocated as MAX+1 | SUPPORTED (no AUTO_INCREMENT) |
| Ticket::Number::Increment: string counter, `find_or_create_by`, `with_lock`, `Ticket.exists?` loop | `upsert` on the unique generator, CAS `patch(…, { where: eq("content", seen) })` + retry, `count()` | **GAP** (no row lock / atomic increment-and-return; CAS non-atomic on in-memory/IndexedDB — pinned) |
| `tickets.number` UNIQUE | `text({ unique: true })` | SUPPORTED |
| TicketsController#create (ticket + article + tags + history) | `orm.transaction` with tx-scoped repositories; ids allocated before it | SUPPORTED (Mongo partial commit on a flush-time violation → **BUG** zammad-14 (fixed)) |
| `has_many :articles, -> { reorder(:created_at, :id) }`, ties | `sort("created_at").sort("id")` | SUPPORTED |
| last_customer_agent_article, `non_system`, `without_system_notifications` (`preferences NOT LIKE '%…%'`, NULL) | `notInList`, `neq`, `or`/`not(includesText)` on a `json()` column, `isNull` | SUPPORTED |
| `internal` articles hidden from customers | `eq("internal", false)` | SUPPORTED (boolean index → **BUG** zammad-8 (fixed); group key → **BUG** zammad-5b (fixed)) |
| Ticket::State.by_category (`joins(:state_type)`) | `relationToOne` eager-load, filtered in the app | SUPPORTED (relation filter crashes pg-mem → **BUG** zammad-10 (fixed)) |
| process_pending (pending action → next state) | `patchWhere` per state with `lte("pending_time", now)` | SUPPORTED |
| Nullable timestamps (escalation reset to nil, `escalation_at: ..15.minutes.from_now`) | `ScalarProperty` + nullable epoch codec + `"date"` tag; `isNull`, `lte` | **GAP** (no `nullable` option; `date()` rejects null) |
| process_auto_unassign (`IS NOT NULL AND != 0`, LIMIT 600) | `isNotNull`, `neq`, `slice`; minutes in app | SUPPORTED |
| HasGroups#group_ids_access (join payload, `| [:full]`, role union, active flags) | two semi-joins + union in the app | SUPPORTED |
| User.with_permissions (users → roles → permissions), permission-name hierarchy | `relationToMany` + `contains`; `eq(name) OR startsWith(name, "x.")` | SUPPORTED (dotted two-hop path can't correlate `roles.active` with the same role — pinned) |
| Overviews: selector, `ORDER BY group_by, order_by LIMIT n`, count | `filter` + multi-key `sort` + `slice` + `count()`; `page()` over ties | SUPPORTED (`IS NOT NULL AND NOT IN` on pg-mem → **BUG** zammad-13) |
| Group tree: path names, all_parents/all_children (recursive CTE), cycle + depth checks, move + path rewrite | one query per level (≤ 10); rewrite in one transaction | SUPPORTED (no recursive query; Postgres text order → **BUG** zammad-1 (fixed)) |
| `LOWER(name)` UNIQUE indexes (users, groups, roles, orgs, states, …) | lower-cased shadow column with the unique constraint | **GAP** (no expression index / ci collation) |
| Tags: tag_add/list/remove/update/references (polymorphic, composite unique) | lookups-or-create, compound unique index, insertion-ordered `sort("id")` | SUPPORTED |
| `create_unless_added_concurrently` (rescue RecordNotUnique) | surrogate uuids + unique index, catch *any* error, re-read | **GAP** (`create({ onConflict })` only on memory/SQLite; unique error class differs per engine) |
| Tag::Item.recommended (LEFT JOIN + GROUP BY + ORDER BY COUNT DESC, name) | `groupBy` + merge with items + sort in app | SUPPORTED (Postgres string keys → **BUG** zammad-5 (fixed)) |
| Tag::Item.filter_by_name (`name_downcase LIKE`), rename with merge | `includesText` on the downcased column; transaction | SUPPORTED |
| Selector tags 'contains all' (GROUP BY … HAVING COUNT(*) = n) / one / … not | `groupBy("o_id")` + HAVING in app; `inList` / `notInList` | SUPPORTED |
| History.add / History.list (polymorphic OR, nullable diffs, lookups) | `or(and(…), and(inList, eq(related_o_id)))`, `sort(created_at, id)` | SUPPORTED |
| History.remove, OnlineNotification.remove/remove_by_type/cleanup (`destroy_all` / `delete_all`) | list + `remove()` each | **GAP** (no delete by filter) |
| OnlineNotification.list (polymorphic related object, three EXISTS, LIMIT 200) | per-type semi-joins OR-ed into one query | SUPPORTED |
| OnlineNotification.cleanup (`user_id = updated_by_id` column compare, thresholds, distinct users) | `eq(field("user_id"), field("updated_by_id"))`, `distinct` | SUPPORTED |
| mark_as_seen! (`update!(seen: true)`) | save each loaded row | SUPPORTED (set-based `patchWhere` on SQLite → **BUG** zammad-7 (fixed)) |
| ObjectManager::Attribute + migration_execute (`add_column`/`remove_column` at runtime, restart) | `orm.migrate([addField / dropField])` + re-`define` on a new manager | SUPPORTED (text, array, integer, boolean, nullable date columns; selectors on them) |
| Ticket#merge_to (articles re-pointed, histories, merge note, state, owner) | one `orm.transaction`, row-by-row saves | SUPPORTED |
| `decimal(6,2)` time_unit and its SUM | integer hundredths + decimal-string parsing | **GAP** (no decimal; float sums diverge → **BUG** zammad-4 (fixed); codec'd aggregates → **BUG** zammad-3 (fixed)) |
| SQL search fallback (`ILIKE` over ticket + article columns) | OR of `includesText(…, { caseInsensitive })` + article semi-join | **GAP** (ASCII-only case folding: "müller" ≠ "MÜLLER") |
| Long text (body ≤ 1.5 M chars in a 20 MB column), Unicode, 3000-char Message-ID + md5 | `text()`; md5 lookup column | SUPPORTED below 64 KB; MySQL beyond → **BUG** zammad-6 (fixed) |
| Multiple processes on one database | — | **BUG** zammad-12 (stale `list()`/`get()`; fixed) |
| Ids beyond 2^53 | not used by Zammad (all `int4`); the documented BigInt-as-text `scalar()` | n/a; **BUG** zammad-9 (fixed) if used |
| Soft delete | not used by Zammad (it deactivates with `active` and hard-deletes for data privacy) | n/a (`active` filters SUPPORTED) |

## Findings

### Bugs (reproduced in `bugs.test.ts` with `it.fails`; each was run once as a plain `it` and failed for the stated reason)

**Status:** every bug below is **FIXED** in this release unless its row says otherwise; each row says what changed (C1, C2, … name the cross-fixture bug cluster the fix belongs to; the same cluster recurs across fixtures). Their repros in `bugs.test.ts` now run as plain `it` and assert the fixed behaviour. zammad-12 (C26, cross-process cache staleness, an open design decision) and zammad-13 (C32, a pg-mem planner bug) are still OPEN and stay pinned as `it.fails`.

| id | Severity | Engines | What happens (Zammad context) | What should happen / cause |
| --- | --- | --- | --- | --- |
| zammad-1 **FIXED** | medium | Postgres | `sort("name")` and `gt("name", …)` follow the database collation (`en_US.utf8`): groups sort "äpfel, Ärger, archiv, Billing, Sales, sales intern …" vs the reference's code-unit "Billing, Sales, Zentrale, archiv, …". Group.sorted, Tag::Item.filter_by_name, overviews ordered by title, and keyset cursors over text all return different rows on Postgres. | Compare text with `COLLATE "C"` (column or ORDER BY/comparison). `dialect.ts` `postgresDialect.createTable` / `orderClause` / compare emit no collation. **Fixed (C1):** Postgres declares every text-backed column `text COLLATE "C"` (created, added or retyped), so sorts, ranges, keyset pages and MIN/MAX follow code-point order; tables from an earlier release need the ALTER in docs/UPGRADING.md. |
| zammad-2 **FIXED** | low | SQLite, MySQL, Mongo | Emoji (surrogate pairs) vs high-BMP characters such as fullwidth "！" (U+FF01): the reference/IndexedDB/pg-mem order by UTF-16 code unit ("🔥hot" first), SQLite/MySQL/Mongo by code point ("！bang" first). Tag names and titles with emoji sort differently. | One order everywhere (code-point order in the reference, or document it). **Fixed (C17):** The reference and every in-memory fallback order strings by code point (`compareText`); IndexedDB scans for a bound it orders differently. |
| zammad-3 **FIXED** | medium | reference + IndexedDB vs SQLite, Postgres, MySQL, Mongo | `sum`/`max`/`groupBy` over a field with a non-identity codec: the reference and IndexedDB reduce *decoded* instances, push-down reduces *stored* values. A decimal codec (runtime 1.15 ↔ stored 115) totals 1.75 vs 175; `max(field("close_at"))` on a `date()` is 0 vs the epoch; `groupBy("created_at")` keys are `Date` objects vs numbers (strings on Postgres). Filters compare stored values everywhere, so the reference contradicts itself. | Reduce stored values in the in-memory path too (`QueryCollection.aggregate/groupByKeys` → `fetchAll()` returns decoded instances). **Fixed (C9):** Aggregates without push-down reduce the stored rows with `reduceAggregatePlan` (dates as epoch ms, codecs in stored form). |
| zammad-4 **FIXED** | medium | SQLite, Mongo | `float()` SUM: 0.1 + 0.2 + 0.3 = 0.6 on SQLite (Kahan-Babuska-Neumaier `sum()`) and Mongo (`$sum` compensated), 0.6000000000000001 on the reference, IndexedDB, Postgres, MySQL. Time-accounting totals (compared with `to_d ==`) differ per engine. | One summation (e.g. compensated in the reference, or `total()`-style naive on SQLite) — and a decimal type (GAP). **Fixed (C16):** The reference and IndexedDB sum with compensation (SQLite's algorithm); Postgres/MySQL return each group's float values and the backend sums them the same way. |
| zammad-5 **FIXED** | medium | Postgres | `groupBy` on an integer column returns `key: "3"` (bigint through `pg`). Tag::Item.recommended / per-state ticket counts keyed by id miss on Postgres. (Same as osticket-8, still present.) | Decode group keys through the column type. `SqlBackend.aggregate()`. **Fixed (C4):** The Repository decodes every group key to the field's runtime type (number, boolean, `Date`, codecs decoded) on every engine; computed keys take their expression's result type. |
| zammad-5b **FIXED** | low | SQLite, MySQL | `groupBy` on a boolean returns 0/1 (articles grouped by `internal`). | Same fix (`SQLiteBackend.aggregate()`, `SqlBackend.aggregate()`). **Fixed (C4):** The Repository decodes every group key to the field's runtime type (number, boolean, `Date`, codecs decoded) on every engine; computed keys take their expression's result type. |
| zammad-6 **FIXED** | high | MySQL | `text()` is MySQL TEXT (65,535 bytes): an article body over 64 KB — Zammad allows 1,500,000 chars in a 20 MB column; HTML mails and forwarded threads routinely exceed it — fails with "Data too long for column 'body'". (Same as osticket-7, still present.) | LONGTEXT (or honour `text({ length })`). `dialect.ts` `MYSQL_TYPES.text`. **Fixed (C2):** MySQL `text()` is `LONGTEXT`. |
| zammad-7 **FIXED** | high | SQLite | `patch`/`patchWhere` with a boolean value throws "Provided value cannot be bound to SQLite parameter 1." — mark_as_seen!, `internal` toggles, deactivations. (Same as osticket-6, still present.) | Bind booleans as `save()` does (0/1). `SQLiteBackend` patch value binding. **Fixed (C3):** SQLite/D1 send a boolean in a set-based write through `json(?)`, so `json_set` stores a JSON boolean, as `save()` does. |
| zammad-8 **FIXED** | medium | IndexedDB | Any `eq()`/`count()` on a boolean field declared `index: true` throws "DataError: Data provided to an operation does not meet requirements." — booleans are not IndexedDB keys, and the planner pushes the equality to the index. Zammad indexes `seen`, `internal`, `default_create`, … (the port leaves those indexes out). | Don't serve boolean equality from an IndexedDB index (or index a 0/1 encoding). `IndexedDBBackend` index planning. **Fixed (C31):** IndexedDB takes no index range for a comparand that isn't a key (or a reversed `between`) and scans. |
| zammad-9 **FIXED** | medium | Postgres, MySQL, pg-mem | `scalar()` columns store JSON text (`"1789…"` with quotes) but equality binds the raw value, so `eq("source_id", "1789012345678901234")` on a BigInt-as-text external id (the use the factory docs name) matches nothing; the reference, SQLite, IndexedDB and Mongo find it. | Encode the comparand like the column (JSON) or store string scalars raw. `compile.ts` `compileCompare` + `dialect.ts` `encodeValue("scalar")`. **Fixed (C22):** `=`/`!=`/`IN`/`NOT IN` on a `scalar()` column compare its JSON encoding; ranges, sorts and value expressions over it scan. |
| zammad-10 **FIXED** | low (test engine) | pg-mem | Every filter on a `relationToOne` (dotted `state_type.name` or plain `eq("state_type", uuid)`) is pushed down as `("_extra"::jsonb #> '{state_type}')`, which pg-mem can't parse — the query throws. Live Postgres answers it (control case). | pg-mem lacks `#>`; the library could use `->`/`->>` chains, or not push down on pg-mem. **Fixed (C14):** Postgres JSON paths compile to `->` chains, which pg-mem parses. |
| zammad-11 **FIXED** | medium | Mongo vs all others | `upsert(eq("generator", "Increment"), { setOnInsert: { content: "0" } })` (find_or_create_by): Mongo copies the match's equality fields into the new row (1 row); every other engine inserts a row without `generator`, so each call adds a counter. (Same as osticket-5, still present.) | One semantics. `Repository.upsert()` builds the insert from `setOnInsert + set`; `MongoBackend.upsert` adds the filter's fields. **Fixed (C7):** Every engine seeds a new record with the match's equality fields (`eq` on uuid or a declared top-level scalar, `and()` of those, a one-value `inList`); `setOnInsert`, then `set`, take precedence. |
| zammad-12 **FIXED** | high | every engine shared by two processes (shown on live Postgres) | A web worker lists open tickets; the scheduler (another process, its own backend) closes ticket 1; the worker's `list()` still contains 1 and `get("1")` still says open, while `count()` of the same query is already one fewer. Within one process, two managers over one backend object refresh the listing but `get()` still serves the stale instance. (Same as osticket-1.) | Reads should reflect the store (or caching bounded to a unit of work). `Repository` result cache + identity map, invalidated only by its own backend's change feed. **Fixed (C26):** over a store other processes write to (`capabilities.sharedStore`: Postgres, MySQL, Mongo), `get()` and `list()` read through to the store by default and update the cached instances in place (`RepositoryManagerOptions.readThrough`; `false` keeps the caches). Records reached through a relation are still served from the identity map once loaded. |
| zammad-13 **OPEN** | low (test engine) | pg-mem | `and(isNotNull("owner_id"), notInList("owner_id", [1]))` → `owner_id IS NOT NULL AND (owner_id IS NULL OR owner_id NOT IN (1))` returns no rows on pg-mem (indexed column); correct everywhere else. | A pg-mem planner defect, not the library's SQL; reported because the harness holds pg-mem to the reference. **C32:** OPEN — out of scope: a pg-mem planner bug, not the library's (still pinned `it.fails` as a test-engine note). |
| zammad-14 **FIXED** | high | Mongo | TicketsController#create in `orm.transaction` with a tag row that violates the `(tag_item, tag_object, o_id)` key: the transaction throws, but the ticket is stored (the write-batching fallback's unordered bulkWrite applies the rest). Every other engine stores nothing. (Same as osticket-3, still present.) | All-or-nothing (pre-check unique keys like the reference, or a session transaction), or refuse `transaction()` on Mongo. **Fixed (C5):** A Mongo persist of several records is one multi-document transaction on a replica set, and is undone on failure on a standalone server (`MongoRestoreError` if the undo fails). |

### Gaps (pinned in `app.test.ts`; each test keeps the working workaround green on every engine)

| Severity for Zammad | Missing | Workaround pinned / cost |
| --- | --- | --- |
| high | **Nullable scalars**: Zammad's timestamps are `null: true` and routinely set to nil (escalation reset, pending_time, close_at); `date()` rejects null, no factory has `nullable`. | `new ScalarProperty({ codec: nullable epoch, type: "date" })` — the exported class plus an internal type tag; or "null = absent" with `unset()` (reads back `undefined`, the model type lies). |
| high | **Row locks / atomic increment-and-return** (`with_lock` on `ticket_counters`). | CAS conditional patch on the string + retry; atomic only on backends with `patchMany`. On the in-memory store two concurrent callers both get 31015 (pinned). |
| high | **Delete by filter** (`destroy_all`/`delete_all`: History.remove, OnlineNotification.remove/remove_by_type/cleanup). | List + `remove()` each: every row travels to the app; one delete per row. |
| medium | **Case-insensitive unique keys / lookups** (`LOWER(name)` unique on ~15 tables). | Lower-cased shadow column with the unique constraint, maintained by the app (JS `toLowerCase` folds Unicode too). |
| medium | **Decimal type** (`decimal(6,2)` time units). | Integer hundredths, converted from the decimal string (`Math.round(1.005 * 100)` = 100, not 101). |
| medium | **Portable insert-if-absent and a portable unique-violation error** (create_unless_added_concurrently). | Surrogate uuids + unique index, catch *any* error, re-read. Natural-key uuids are last-writer-wins instead (pinned). |
| medium | **Unicode case-insensitive text search** (`ILIKE` / ci collation on title, body, from, …). | ASCII folding only; "müller" misses "MÜLLER", "ZURÜCK" misses "zurücksetzen" (pinned). Shadow lower-cased columns or an external index (Zammad's production path is Elasticsearch). |
| low | **Recursive queries** (Group#all_parents/all_children are one recursive CTE). | One query per level; Zammad caps depth at 10, so ≤ 10 queries. |
| low | **ORDER BY an aggregate / a joined column; HAVING** (Tag::Item.recommended, 'contains all'). | `groupBy`, then filter/sort in the app (no paging on that order). |
| low | **Correlated many-to-many conditions** (`roles.active = true AND permission` on the *same* role). | Resolve the roles first, then `contains` per role uuid; the dotted two-hop path matches through any role (pinned). |

Not findings: there is no AUTO_INCREMENT (ids are app-allocated); a `relationToOne` names one model, so Zammad's
polymorphic `(object_lookup_id, o_id)` pairs stay integer columns with dispatch in the app (which is what Zammad
does too); set-based `patchWhere` can't run inside `orm.transaction` on a non-transactional backend
(documented — the port saves row by row, as Zammad's `.each(&:touch)` does anyway); unique violations differ
by error class per engine unless `uniquePreCheck` is enabled (documented; the pre-check is a racy read).

## Takeaway

The ticketing core ports cleanly and agrees across seven engines: ticket creation as one transaction, the
article thread with its system/internal filters, every scheduler job (pending, escalation, auto-unassign),
group access through users and roles, overviews with counts and keyset paging, the group tree including
moves, the polymorphic tag and history stores, online notifications with per-type access, runtime custom
fields through `orm.migrate()` + a re-define, and ticket merge. What Zammad leans on that the library cannot
express is **nullable columns**, **row locks for the number counter**, **delete by filter**,
**case-insensitive unique keys**, **decimals**, and **Unicode case-insensitive search**. The bugs that would bite
a real Zammad deployment first are **zammad-6** (a long HTML mail is lost on MySQL), **zammad-12** (a second
process served stale tickets; fixed), **zammad-7** (boolean updates fail on SQLite), **zammad-14** (a failed ticket
creation is half-stored on Mongo) and **zammad-1** (every text sort differs on Postgres).

## Operation index

`app.test.ts` (SUPPORTED unless marked): GAP Ticket::Number::Increment.generate · GAP Ticket::Number concurrency
(reference) · TicketsController#create in a transaction · Ticket#articles + scopes · by_category + process_pending ·
GAP process_escalation (nullable) · process_auto_unassign · group_ids_access · User.with_permissions ·
Overviews.index · group tree · GAP LOWER(name) unique · Tag add/list/remove/update/references · GAP
create_unless_added_concurrently · Tag::Item.recommended + filter_by_name · Tag::Item.rename · selector tag
operators · History.add/list · GAP History.remove / remove_by_type · OnlineNotification.list · OnlineNotification.cleanup ·
mark_as_seen! · ObjectManager::Attribute + migration_execute · Ticket#merge_to · GAP time accounting decimal · GAP
SQL search fallback · long Unicode body + Message-ID md5.
