# Redmine on object-repository

A realism fixture: Redmine's data layer ported to this ORM and replayed on every engine the harness runs
(in-memory reference, SQLite, IndexedDB, Postgres via pg-mem, live Postgres 16, live MySQL 8, live Mongo). It
answers one question for an application author: **can Redmine's database be rebuilt on this library, and where
does it break?**

- `models.ts` — `defineRedmineModels(orm)`: the 18 ported tables and the modeling decisions.
- `seed.ts` — a small deterministic instance: a project tree with an archived root, an issue tree (parent →
  child → grandchild) plus stand-alone issues, the six default statuses, priorities and activities (with a
  project-level override), versions in every sharing mode, float time entries (one across an ISO-year boundary),
  relations of every kind, journals with details and a private note, polymorphic custom values and watchers,
  memberships with inherited roles, workflows (both STI types) and settings.
- `app.test.ts` — 33 Redmine cases on every engine (most port several related operations) plus 2 engine-specific
  GAP pins, each labelled **SUPPORTED** or **GAP**, and each also asserting the answer Redmine gives for the seed.
- `bugs.test.ts` — 8 bugs as minimal reproductions plus one control (written as `it.fails`; all fixed now, so plain `it`).

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/redmine
# → Test Files 2 passed (2) · Tests 214 passed (214)
```

`pnpm exec tsc --noEmit -p .` passes, but the repository's `tsconfig.json` does not include `src/fixtures/**`,
so it does not see this fixture. The fixture was also typechecked with a tsconfig that extends the repo's and
includes `src/fixtures/redmine/*.ts` and `src/testing/*.ts` (clean).

## Source

`https://github.com/redmine/redmine` at commit **`e0bcc67b0d3e763d7802b4a7fb4c8e6a9c4a47f7`** (2026-12-06, "Add
"any" operator to the status filter of the projects list (#44832)"). There is no `db/schema.rb`; the schema
was read from `db/migrate/*` (`001_setup`, `007_create_journals`, `032_create_time_entries`, `039_create_watchers`,
`042_create_issue_relations`, `104_add_projects_lft_and_rgt`, `20100313132032_add_issues_nested_sets_columns`,
`20100313171051_add_index_on_issues_nested_set`, `20090503121501_create_member_roles`,
`20090704172358_add_member_roles_inherited_from`, `20101104182107_add_unique_index_on_members`,
`20091205124427_add_versions_sharing`, `20111201201315_add_unique_index_to_issue_relations`,
`20120714122000/122200_add_workflows_type/rule_fields`, `20090323224724_add_type_to_enumerations`,
`20221012135202_add_index_to_custom_values`, `20260319062845_add_index_to_users_lower_login…`,
`20161010081301/081600_change_issues_description/journals_notes_limit`, …). Query code read:
`lib/redmine/nested_set/{issue_nested_set,project_nested_set,traversing}.rb`, `lib/redmine/acts/positioned.rb`,
`lib/redmine/utils/date_calculation.rb`, `lib/redmine/database.rb` (`like`), `lib/redmine/field_format.rb`
(`Numeric#order_statement`, `#total_for_scope`), `lib/redmine/helpers/time_report.rb`,
`lib/plugins/acts_as_{customizable,watchable,searchable}`, and `app/models/{issue,project,version,time_entry,
issue_relation,journal,custom_value,watcher,member,member_role,enumeration,issue_status,user,query}.rb`.

## The slice

| Redmine table | Model | Hard structure it carries |
| --- | --- | --- |
| `projects` | `rm_projects` | nested set (`lft`/`rgt`, siblings ordered by **name**), status (archive/close), unique `identifier` |
| `issues` | `rm_issues` | nested set scoped by `root_id`; `lock_version`; float `estimated_hours`; date columns; nullable FKs |
| `issue_statuses` | `rm_issue_statuses` | `is_closed` — the other side of every `joins(:status)` |
| `enumerations` | `rm_enumerations` | STI (`type`), `acts_as_positioned` scope `(project_id, parent_id)`, project-level overrides |
| `workflows` | `rm_workflows` | STI (`WorkflowTransition` / `WorkflowPermission`), author/assignee boolean rules |
| `versions` | `rm_versions` | sharing scope (`none/descendants/hierarchy/tree/system`), nullable `effective_date`; `preload(:project)` |
| `time_entries` | `rm_time_entries` | float `hours`, report buckets `tyear/tmonth/tweek` (ISO `cweek`) |
| `issue_relations` | `rm_issue_relations` | `UNIQUE (issue_from_id, issue_to_id)`, normalized direction, `delay` |
| `journals` | `rm_journals` | polymorphic `journalized`, private notes |
| `journal_details` | `rm_journal_details` | property/prop_key/old_value/value history |
| `custom_fields` | `rm_custom_fields` | STI, `field_format` |
| `custom_values` | `rm_custom_values` | polymorphic `(customized_type, customized_id)`, value **text** whatever the format |
| `watchers` | `rm_watchers` | polymorphic; identity `(watchable_type, watchable_id, user_id)` → natural-key uuid |
| `members` | `rm_members` | `UNIQUE (user_id, project_id)` |
| `member_roles` | `rm_member_roles` | `inherited_from` (self-reference, cascading removal) |
| `users` | `rm_users` | STI User/Group; case-insensitive login → `login_key` shadow |
| `groups_users` | `rm_groups_users` | HABTM join with composite key |
| `settings` | `rm_settings` | name → value, upserted |

Trackers and roles are referenced by id only.

## Patterns → modeling → status

| Pattern (Redmine feature) | How it is modelled here | Status |
| --- | --- | --- |
| `integer` AUTO_INCREMENT ids, `ORDER BY id` | uuid = decimal id **and** an `integer()` `id` column; ids assigned by the caller | SUPPORTED (no sequence — see WordPress's wordpress-16) |
| ids past the int4 ceiling | `integer()` is bigint on PG/MySQL; tested at 3·10⁹ (filter, sort, IN, FK, group key) | SUPPORTED; > 2^53 not representable, never needed by Redmine |
| Issue nested set insert: `update_all("lft = CASE WHEN lft >= :lft THEN lft + 2 ELSE lft END, rgt = CASE …")` | `patchWhere` with `cond(cmp(…), add(…), field(…))` | SUPPORTED (native on SQLite/Mongo, read-modify-write elsewhere) |
| Subtree move (`remove_from_nested_set` + `move_to_nested_set`), literal + computed SET | `patchWhere({ root_id: 3, lft: sub(field("lft"), n) })` | SUPPORTED |
| Traversal: children/descendants/ancestors/leaves (`rgt - lft = 1`)/siblings/hierarchy | range filters; `eq(sub(field("rgt"), field("lft")), 1)` | SUPPORTED |
| `Issue.self_and_descendants(issues)` self-join | `or()` of one lft/rgt range per given issue | SUPPORTED (no join) |
| Project nested set by name; rename moves (`CASE … BETWEEN … THEN … WHEN … ELSE`) | `lt("name")` + `max(rgt)`; `switchExpr` over `allOf` ranges | SUPPORTED (live PG orders names by collation: redmine-6) |
| Project close/reopen/archive/unarchive/mark_for_deletion | `patchWhere` over lft/rgt ranges + status | SUPPORTED |
| Soft delete | Redmine has none: archived / scheduled-for-deletion are **status values** | not applicable (modelled as status) |
| `Project#shared_versions` (versions ⋈ projects, five sharing modes) | 4 project-id sets ORed into one versions filter; `relationToOne` for `preload(:project)` | SUPPORTED (semi-joins) |
| `Version.sorted`: `CASE WHEN effective_date IS NULL THEN 1 ELSE 0 END, effective_date, name, id` | two queries (dated, then undated) | **GAP** — no NULLS LAST / ORDER BY expression |
| Version progress (`group(:status).count`, `sum(:estimated_hours)`, weighted completion, `spent_hours` via join) | `groupBy` + status lookup, `sum`, semi-join | SUPPORTED |
| `count_and_group_by` (`group(:status_id, :is_closed, fk).count`) | `groupByMany([status_id, fk])` + `is_closed` lookup | SUPPORTED (boolean keys: redmine-2) |
| Derived parent dates `children.minimum(:start_date)` / `maximum(:due_date)` | `ORDER BY … LIMIT 1` over non-null values | SUPPORTED via workaround — direct `min(field("start_date"))` is **BUG** redmine-1 (fixed) |
| `minimum`/`sum` of an empty or all-NULL scope is nil | extra `count()` of non-null rows | **GAP** — aggregates reduce to 0 by design |
| Float hours: `group(:issue_id).sum(:hours)`, subtree totals (3-way self-join), hours per user per day | `groupBy`/`aggregate` + subtree semi-joins | SUPPORTED (decimal-fraction sums differ: wordpress-11) |
| TimeReport `group(criteria + tyear, tmonth, tweek, spent_on).sum(:hours)`, ISO weeks | `groupByMany` incl. `dateToString(spent_on, "%Y-%m-%d")`; `Number()` on keys | SUPPORTED (grouping by the date field itself: redmine-2) |
| Issue relations: reverse normalization, `UNIQUE (from, to)`, ordering by type then id, `load_relations` | compound unique index, JS ordering, `or(inList, inList)` | SUPPORTED (Rails' index name is dropped on MySQL: redmine-3) |
| `blocks?` / `would_reschedule?` BFS; precedes + delay rescheduling over working days | one `inList` query per level; date arithmetic in JS; guarded `patch` | SUPPORTED |
| Journals + details: `journalize_changes` in a transaction, `prior_assigned_to` (join + order), last journal per issue (`group(:journalized_id).maximum(:id)`) with private-note visibility | queued saves in `orm.transaction`; semi-join; `groupBy` + `max("id")` | SUPPORTED |
| Polymorphic `custom_values`, multi-valued list fields, `=`/`!`/`*` filters (EXISTS / NOT EXISTS) | `(type, id)` pair; `inList`/`notInList` of customized ids | SUPPORTED |
| Numeric custom fields: `CAST(CASE value WHEN '' THEN '0' ELSE value END AS decimal(30,3))` filter/order/sum | text kept; cast in JS over the field's values | **GAP** — no CAST; text compare is wrong ("5" ≥ "10") |
| Polymorphic watchers, `watched_by` (user + groups), idempotent `add_watcher`, `any_watched?` | natural-key uuid `"Issue:12:3"` + unique index; semi-joins | SUPPORTED |
| Members `UNIQUE (user_id, project_id)`, inherited roles to `inherit_members` subprojects, cascading removal | unique index; app-level callbacks as queries | SUPPORTED |
| Workflows (STI) `new_statuses_allowed` with author/assignee boolean rules | `eq("type")`, boolean `or`/`and`, distinct in JS | SUPPORTED |
| Enumerations (STI) default, `check_default` `update_all(is_default: false)` | load + save | SUPPORTED via workaround — direct `patchWhere` is **BUG** redmine-8 (fixed) on SQLite |
| `acts_as_positioned` insert/shift (row count checked)/remove, NULL scope values | `patchWhere(…, { position: inc(±1) })` with `isNull` scope; count = rows changed | SUPPORTED |
| `Project#activities` (system + project-level overrides) | `or(isNull, eq)` + `notInList` overridden | SUPPORTED |
| Case-insensitive `login` (uniqueness, `find_by_login`, `lower(login)` index), `named` scopes | `login_key` shadow with the unique index; JS fold | **GAP** — no ci equality / collation / expression index |
| `Setting[name] = value` | `upsert(eq("name"))` on a unique name | SUPPORTED |
| Search: tokens × columns (ci LIKE), journals notes, ranks `updated_on DESC, id DESC` | ci `includesText` in `and`/`or`; second query on journals; merge in JS | SUPPORTED (ASCII) |
| Search with Cyrillic/accents (`unaccent(x) ILIKE` on PG, ci collation on MySQL) | JS `toLocaleLowerCase` over candidates | **GAP** — ci matching folds ASCII only (documented) |
| Issue list: filters, `updated_on DESC, id DESC` with ties, OFFSET/LIMIT + COUNT | `sort().sort().slice()` + `count()`; keyset `page()` agrees | SUPPORTED |
| Query operators `!*`/`*`/`!` (NULL-aware), date ranges, overdue, float `=` as ±1e-5, clearing a date | `isNull`/`isNotNull`/`notInList`/`between`/`lt`; `unset()` | SUPPORTED |
| Optimistic locking (`lock_version`) — sequential | conditional `patch(…, { where: eq("lock_version", n) })` → null when stale | SUPPORTED |
| Optimistic locking — concurrent submits | same | **GAP** — read-then-write on reference/IDB/PG/MySQL: both writers win (documented) |
| `Issue#save` = nested-set `update_all` + INSERT + journal in one transaction (under `lock_nested_set`) | queued read-modify-write saves inside `orm.transaction` | **GAP** — `patchWhere` refused in write-batching transactions; no row lock |
| `Issue#destroy` dependents (`delete_all` on relations, journals, time entries, watchers, polymorphic custom values) | query + `remove()` per row in one transaction | SUPPORTED (no delete-by-filter: N removes) |
| Unicode (Cyrillic, CJK, emoji, combining marks, RTL), ~50 KB descriptions | `text()` | SUPPORTED < 64 KB (MySQL: redmine-5) |
| Unique indexes declared at boot, written immediately (`load_default_data`, importers) | `await orm.ready()` before the first write | SUPPORTED with `ready()` — without it, Mongo: **BUG** redmine-4 (fixed) |

## Findings

### Bugs (reproduced in `bugs.test.ts`; each was run once as a plain `it` and fails for the stated reason)

**Status:** every bug below is **FIXED** in this release unless its row says otherwise; each row says what changed (C1, C2, … name the cross-fixture bug cluster the fix belongs to; the same cluster recurs across fixtures). Their repros in `bugs.test.ts` now run as plain `it` and assert the fixed behaviour.

| id | Severity | Engines | What happens | What should happen |
| --- | --- | --- | --- | --- |
| redmine-1 **FIXED** | high | reference, IndexedDB | `aggregate`/`groupBy` without push-down reduce **hydrated instances** (`QueryCollection.fetchAll()` → `Date` objects), and `aggregateReduce.numericValues` drops non-numbers: `min(field("start_date"))` = 0, `sum(cond(cmp(field("due_date"), "<", today), 1, 0))` = 0. SQLite/PG/MySQL/Mongo push down over epoch ms and return the real value. Redmine's derived parent dates (`children.minimum(:start_date)`) become 1970-01-01, `Version#start_date`, overdue counts. | Reduce over stored rows (epoch ms), as the push-down engines do (cause: `src/repository/QueryCollection.ts` `aggregate`/`groupByKeys` fallback over `fetchAll()`; `src/expressions/aggregateReduce.ts` `numericValues`). **Fixed (C9):** Aggregates without push-down reduce the stored rows with `reduceAggregatePlan` (dates as epoch ms, codecs in stored form). |
| redmine-2 **FIXED** | medium | SQLite, MySQL, Mongo (date → number), Postgres (date → numeric string), SQLite (boolean → 1) | `groupBy` keys from the push-down engines are raw stored values, not decoded: `groupBy("spent_on")` (TimeReport's day column) gives a `Date` on the reference/IDB (the declared `T[K]`) and an epoch number or string elsewhere; `groupBy("is_closed")` gives 1 on SQLite. Extends wordpress-6 (PG ints, MySQL booleans). | Decode group keys through the property codec on every engine (cause: `SqlBackend.aggregate`, `SQLiteBackend` aggregate, `MongoBackend` `keyOf`). **Fixed (C4):** The Repository decodes every group key to the field's runtime type (number, boolean, `Date`, codecs decoded) on every engine; computed keys take their expression's result type. |
| redmine-3 **FIXED** | high | MySQL | An index whose physical name `<model>_<name>` exceeds 64 characters is never created: `CREATE INDEX` fails (ER_TOO_LONG_IDENT) and `SqlBackend.provision` swallows it (`.catch(() => {})`), not reporting it to `onProvisionError`/`ready()` (UPGRADING.md promises provisioning failures are reported). With Rails' own name `index_issue_relations_on_issue_from_id_and_issue_to_id` the UNIQUE constraint is silently missing and duplicate issue relations are accepted. Postgres truncates to 63 and builds it. | Shorten/hash long physical names (as Postgres-safe too) and surface DDL failures (cause: `src/backends/sql/dialect.ts` `physicalIndexName`, `src/backends/sql/SqlBackend.ts:980`). **Fixed (C11):** SQL provisioning builds a unique index over a relation/undeclared/embedded field as a JSON expression index, shortens long index names with a hash, and reports any other DDL failure (`ready()` rejects; the next operation retries). |
| redmine-4 **FIXED** | medium | Mongo | `define()` builds indexes asynchronously and `MongoBackend.persist()` does not wait for them (SQL backends gate writes on `ensure(model)`). Writes right after `define()` — the README quick start's pattern — race the unique-index build: duplicates are accepted, the build then fails on them (reported only via `onProvisionError`/`ready()`), and the collection never gets the constraint, so later duplicates pass too. Hits `redmine:load_default_data` / importers at boot. Workaround: `await orm.ready()`. | `persist()` (and reads) wait for that model's pending provisioning, as the SQL backends do (cause: `MongoBackend.registerModel` vs `persist`). **Fixed (C38):** Mongo writes wait for the model's index build and fail while it fails; the next write retries the build. |
| redmine-7 **FIXED** | medium | SQLite (> 32,766 values), Postgres (> 65,535) | Read-side IN-lists are one bound parameter per value and are never chunked (writes are chunked "to stay well under driver parameter limits"): SQLite throws "too many SQL variables"; Postgres's 16-bit count wraps ("bind message has 4464 parameter formats but 0 parameters"). IN-lists are the port's join strategy and the library's own relation-filter rewrite and batched relation loads produce them (`getMany` of 40,000 uuids also fails). Version#spent_hours, `watched_by`, custom-field filters on a 10⁵-issue instance. | Chunk (or use `= ANY($1)` / `json_each`) for large lists (cause: `compileIn` in `src/backends/sql/compile.ts` and the SQLite compiler; `Repository.loadMany`). **Fixed (C39):** SQLite/D1 bind an IN list as one `json_each` parameter, and Postgres binds a list over 1,000 values as one array (`= ANY`). |
| redmine-5 **FIXED** | high | MySQL | (same root cause as wordpress-4 / magento-3) `text()` is TEXT (65,535 bytes): a 70 KB journal note is refused ("Data too long"). Redmine makes `issues.description` and `journals.notes` 16 MB on MySQL for exactly this. | LONGTEXT (or honour `text({ length })`). **Fixed (C2):** MySQL `text()` is `LONGTEXT`. |
| redmine-6 **FIXED** | high | live Postgres | (same root cause as wordpress-1 / magento-1) text comparison/order follows the database collation: `lt("name", "OnlineStore")` includes "eCookbook" on Postgres only, so `ProjectNestedSet#target_lft` lays the same project tree out differently (and keyset cursors over names skip rows). | Code-point comparison everywhere (e.g. `COLLATE "C"`). **Fixed (C1):** Postgres declares every text-backed column `text COLLATE "C"` (created, added or retyped), so sorts, ranges, keyset pages and MIN/MAX follow code-point order; tables from an earlier release need the ALTER in docs/UPGRADING.md. |
| redmine-8 **FIXED** | medium | SQLite | (same root cause as magento-9) `patchWhere`/`patch` setting a `boolean()` throws "Provided value cannot be bound to SQLite parameter 1": `Enumeration#check_default`'s `update_all(is_default: false)`. | Bind booleans as 0/1 JSON values. **Fixed (C3):** SQLite/D1 send a boolean in a set-based write through `json(?)`, so `json_set` stores a JSON boolean, as `save()` does. |

Also hit, not re-pinned: `upsert(…, { setOnInsert: { uuid } })` ignores the uuid on SQLite/Mongo (wordpress-5) — the reason
`members`' `find_or_initialize_by` and `add_watcher` are ported as a read + `save()` of a natural-key uuid rather than an
upsert; `UniqueConstraintError` is only raised by the reference/SQLite (magento), so the port checks "the write was
refused", not the error class.

### Gaps (pinned in `app.test.ts` with the workaround that works)

| id | Severity for Redmine | Missing | Workaround pinned / cost |
| --- | --- | --- | --- |
| redmine-9 | high | Atomic set-based nested-set updates inside a transaction on write-batching engines (reference, SQLite, IndexedDB, Mongo): `patchWhere` is refused there; and no row/advisory lock (`lock_nested_set`). Every subtask create/move/delete in Redmine is this. | Read the affected rows, shift lft/rgt in JS, `save()` them as queued writes in `orm.transaction` — a read + N writes instead of one UPDATE, with no isolation against a concurrent tree change. Natural port works on Postgres/MySQL only. |
| redmine-10 | high | Concurrency-safe optimistic locking: a guarded `patch` is read-then-write on the reference, IndexedDB, Postgres and MySQL (documented), so two concurrent form submits both pass `lock_version = 0` and the second overwrites the first (SQLite/Mongo: exactly one wins). | None portable; pinned: 2 winners on the reference, 1 on SQLite. Sequential stale detection works everywhere. |
| redmine-11 | high | CAST in filters/order/aggregates over text: numeric custom fields (`int`/`float`) — every custom query on them. | Cast in JS over all of the field's values: filter, ORDER BY and SUM become full scans; the issue list can no longer page in the database. |
| redmine-12 | medium | Joins / EXISTS / correlated subqueries (shared_versions, cross_project_scope, `joins(:status)`, `watched_by`, custom-field EXISTS, `prior_assigned_to`, the total-spent-hours self-join). | Semi-joins: id sets → `inList` (one extra round trip per joined table; the lists grow with the data — see redmine-7). Pinned throughout `app.test.ts`. |
| redmine-13 | medium | NULLS LAST / ORDER BY an expression (`Version.sorted`, `Version#<=>`, sort by `enumerations.position` through a join). | Two queries concatenated; paging across the seam by hand. |
| redmine-14 | medium | NULL from an aggregate over an empty / all-NULL scope (`minimum`, `maximum`, `sum` → nil in Redmine; 0 here by design). Derived dates would become 1970-01-01; "no estimate" reads as 0 h. | A second `count()` of non-null rows, or ORDER BY … LIMIT 1. |
| redmine-15 | medium | Case-insensitive equality / unique index / expression index (`LOWER(login)`, `validates_uniqueness_of … case_sensitive: false`, `named` scopes). | Lower-cased `login_key` shadow carrying the unique index (every write path must maintain it); JS fold for `named`. |
| redmine-16 | medium | Unicode case/accent folding in text search (documented ASCII-only); Redmine uses `unaccent … ILIKE`. Redmine is heavily used in Cyrillic, CJK and accented languages. | JS fold over all candidate issues — a full scan per search. |
| redmine-17 | low | Delete by filter (`delete_all`) for cascades. | Query + one `remove()` per row, batched in one transaction. |

Not findings, but worth knowing: there is no recursive query, but Redmine doesn't need one (nested sets; its
own `blocks?` BFS is one query per level too); a relation names one model, so polymorphic references stay
`(type, id)` pairs and a type filter must be in every lookup (`customized_id = 1` alone matches Project 1's
value too — pinned); `patchWhere` returns the rows matched/changed consistently on every engine, which is what
`acts_as_positioned#shift_positions` checks; pg-mem has no `OVER`, so `windowed()` cannot run under the harness
(this port uses `groupBy`+`max` for "last journal per issue", as Redmine does); and on pg-mem, a write
`persist()`ed inside `orm.transaction` was not rolled back when the callback threw (observed while probing — an
emulator limitation; real Postgres and MySQL roll back).

## Operation index

`app.test.ts` (SUPPORTED unless marked): nested-set subtask + root insert · tree traversal · subtree move across
trees · Issue#destroy cascade · project nested set insert by name + rename move · project close/reopen/archive
guard/archive!/unarchive/mark_for_deletion · shared_versions + rolled_up_versions · GAP Version.sorted NULLS LAST ·
version progress (load_counts, estimated, completed %, spent) · count_and_group_by issue report ·
recalculate_attributes_for (derived dates/priority/done ratio) · GAP aggregate of empty scope = 0 · spent / total
spent hours / hours per day · TimeReport buckets · IssueRelation normalization + unique + ordering · blocks? +
precedes rescheduling · journals (journalize, prior_assigned_to, last_updated_by/notes, history) · custom field
values + list filters + multi-value save · GAP numeric custom field CAST · watchers · members + inherited roles ·
new_statuses_allowed · enumerations STI + positions + activities · GAP ci login / named · Setting upsert · search ·
GAP non-ASCII search · issue list paging (offset + keyset) · query operators / NULLs / dates · lock_version
(sequential) · GAP atomic subtask creation · Unicode + 50 KB text · ids past int4 · GAP concurrent lock_version
(reference vs SQLite) · GAP patchWhere inside a transaction (reference vs Postgres).

## Takeaway

Redmine's hardest structures port cleanly and agree across seven engines: both nested sets — including the
set-based `CASE`/`BETWEEN` moves, which map one-to-one onto `patchWhere` with `cond`/`switchExpr` — the sharing
rules of versions, polymorphic custom values and watchers, STI tables, positioned lists, inherited memberships,
journals, float time reports, relations and scheduling, search, and NULL-aware query operators. What Redmine
leans on that the library cannot express is **joins** (everything becomes semi-joins), **CAST** over text
custom values, **NULL-aware ordering and aggregates**, **case-insensitive identity**, and — most important for
correctness — **atomic, locked set-based updates inside transactions** on the write-batching engines and
**concurrency-safe optimistic locking**. The bugs that would bite a Redmine deployment first are **redmine-3**
(a declared unique key silently missing on MySQL), **redmine-1** (derived dates computed as 1970 on the
reference/IndexedDB), **redmine-5** (long descriptions refused on MySQL), **redmine-6** (Postgres lays out the
project tree by collation) and **redmine-7** (large semi-joins crash SQLite/Postgres).
