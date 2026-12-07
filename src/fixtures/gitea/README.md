# Gitea on object-repository

A realism fixture: Gitea's data layer ported to this ORM and replayed on every engine the harness runs (in-memory
reference, SQLite, IndexedDB, Postgres via pg-mem, live Postgres, live MySQL 8, live Mongo). It answers one
question for an application author: **can Gitea's database be rebuilt on this library, and where does it break?**

- `models.ts` — `defineGiteaModels(orm)`: the 17 ported tables and the modeling decisions (header comment).
- `seed.ts` — a small deterministic instance: people, a bot and three organizations in one `user` table; teams with
  unit permissions; a repo with a fork and a fork-of-a-fork; repo- and org-scoped labels (two exclusive scopes, an
  archived label, one un-archived to 0); milestones (one closed, one without a deadline); issues and PRs with
  deliberate timestamp ties and Unicode; every comment family the timeline uses; reactions incl. a migrated one and a
  retired type; tracked time with a soft-deleted row; heatmap activity; user settings. Every denormalised counter is
  derived from the rows with Gitea's own rules.
- `services.ts` — Gitea's model functions ported onto the public API (each names the Go function it ports).
- `app.test.ts` — 29 Gitea cases on every engine (most port several related operations) + 2 engine-specific GAP
  pins, each labelled **SUPPORTED** or **GAP**, each also asserting the answer Gitea gives for the seed.
- `bugs.test.ts` — 8 bugs as minimal reproductions + 6 controls (written as `it.fails`; all fixed now, so plain `it`).

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/gitea
# → Test Files 2 passed (2) · Tests 206 passed (206)
```

`pnpm exec tsc --noEmit -p .` passes, but the repository's `tsconfig.json` does not include `src/fixtures/**`, so it
does not see this fixture. The fixture was also typechecked with a tsconfig that extends the repo's and includes
`src/fixtures/gitea/*.ts` and `src/testing/*.ts` (clean).

## Source

`https://github.com/go-gitea/gitea` at commit **`922ae36e3da111ae82c870a503a4ff0129afaaab`** (2026-12-06, "remove
duplicated func (#40669)"), shallow sparse clone. Schema read from the xorm structs; query code read from:
`models/issues/{issue,issue_update,issue_search,issue_stats,issue_list,issue_label,label,milestone,milestone_list,
comment,reaction,pull,pull_list,tracked_time,dependency,issue_user,issue_watch,assignees}.go`, `models/db/{index,
common,sequence}.go` (GetNextResourceIndex, BuildCaseInsensitiveLike), `models/repo/{repo,repo_list,fork}.go`,
`models/user/{user,setting}.go`, `models/organization/{org,org_list,org_user,team,team_unit,team_user,team_list}.go`,
`models/unit/unit.go`, `models/perm/access_mode.go`, `models/activities/{user_heatmap,action}.go`,
`services/repository/fork.go` (ConvertForkToNormalRepository), `modules/timeutil/timestamp.go`.

## The slice

| Gitea table | Model | Hard structure it carries |
| --- | --- | --- |
| `user` | `gt_user` | users, organizations and bots in one table (`type`), `lower_name` UNIQUE + `name` UNIQUE, visibility, counters |
| `user_setting` | `gt_user_setting` | key → value store, UNIQUE(user_id, setting_key), update-else-insert |
| `org_user` | `gt_org_user` | membership with public/private visibility, UNIQUE(uid, org_id) |
| `team` | `gt_team` | `authorize` access mode, UNIQUE(org_id, lower_name), includes_all_repositories / can_create_org_repo |
| `team_user` | `gt_team_user` | UNIQUE(team_id, uid) |
| `team_unit` | `gt_team_unit` | per-unit access mode, UNIQUE(team_id, type) |
| `repository` | `gt_repository` | UNIQUE(owner_id, lower_name), fork tree (`fork_id`), denormalised issue/pull/milestone counters, `topics` JSON |
| `issue_index` | `gt_issue_index` | db.ResourceIndex: per-repo issue number allocator (`group_id` pk) |
| `issue` | `gt_issue` | issues **and** pulls (`is_pull`), UNIQUE(repo_id, `index`), compound (repo_id, is_closed, is_pull), unix-second timestamps |
| `pull_request` | `gt_pull_request` | 1:1 with an is_pull issue, head/base repo+branch, merge state, `conflicted_files` JSON |
| `label` | `gt_label` | repo-scoped (`repo_id`) vs org-scoped (`org_id`), exclusive scopes (`scope/name`), counters, nullable `archived_unix` |
| `issue_label` | `gt_issue_label` | many-to-many, UNIQUE(issue_id, label_id) |
| `milestone` | `gt_milestone` | num_issues / num_closed_issues counters, integer `completeness` |
| `comment` | `gt_comment` | one wide table for every timeline event: `type` enum + ~35 mostly-zero columns, cross-reference columns, JSON meta |
| `reaction` | `gt_reaction` | UNIQUE over seven columns; targets an issue (`comment_id = 0`) or a comment |
| `tracked_time` | `gt_tracked_time` | soft delete by a `deleted` flag, summed through joins |
| `action` | `gt_action` | the activity feed the heatmap groups into 15-minute buckets |

Not ported: projects/boards, reviews, attachments, notifications, watches, stars, releases, packages, actions — none
adds a structure the slice doesn't already exercise.

## Patterns → modeling → status

| Pattern (Gitea feature) | How it is modelled here | Status |
| --- | --- | --- |
| `int64 pk autoincr` ids, `ORDER BY id` | uuid = decimal id **and** an `integer()` `id`; ids from `MAX(id)+1` (`idAllocator`) | GAP — no AUTO_INCREMENT (wordpress-16) |
| Unix-second timestamps (`timeutil.TimeStamp`, xorm `created`/`updated`) | `integer()` columns written by the app; range filters `gte/lte`; date parts via `mul(x, 1000)` | SUPPORTED |
| Users/orgs/bots in one table (STI on `type`) | `integer()` discriminator + explicit `inList("type", …)` | SUPPORTED |
| Case-insensitive identity (`lower_name` UNIQUE; repo `(owner_id, lower_name)`; team `(org_id, lower_name)`) | Gitea's own `lower_name` column + unique index; lookups by `toLowerCase()` | SUPPORTED (no collation needed — Gitea keeps the shadow itself) |
| `IsUserExist` / `GetUserByName(types…)` / `GetRepositoryByOwnerAndName` (JOIN user) | `neq("id")`+`eq("lower_name")`; two lookups instead of the join | SUPPORTED |
| CreateOrganization (org row + Owners team + all units + memberships, one tx) | queued `save()`s in `orm.transaction` | SUPPORTED |
| FindOrgOptions / GetOrgsCanCreateRepoByUserID (IN-subquery, double JOIN) | semi-join queries → `inList` | SUPPORTED (`ORDER BY name` follows PG collation: gitea-8) |
| Team unit permission (UnitAccessModeEx, AnyRepoUnitMaxAccess) | units by `team_id`, max/min rules in JS | SUPPORTED |
| Per-user settings store, GetSettings map, one key pivoted across users | `upsert` on (user_id, setting_key); `inList` + JS map/defaults | SUPPORTED (setOnInsert must name the key columns: osticket-5; uuid ignored: wordpress-5) |
| Issue number per repo: `GetNextResourceIndex` (`ON CONFLICT … DO UPDATE … RETURNING` / row lock) | read + queued save inside the issue's transaction; UNIQUE(repo_id, index) | SUPPORTED single-writer; **GAP** concurrent: no atomic increment-and-return / row lock |
| UNIQUE(repo_id, `index`), GetIssueByIndex, `MAX(index)` | compound unique index; `index` as a field name works on every SQL dialect | SUPPORTED |
| NewIssue: insert + milestone/label/repo counters + comments in one tx (`SET n = (SELECT COUNT(*) …)` after the insert) | counts from the store **adjusted for the row the tx changes** (reads never see the tx's queued writes; `patch` refused in batching tx) | SUPPORTED via workaround (redmine-9 / discourse-13 class) |
| Pulls as issues (`is_pull`) + 1:1 pull_request; PullRequests list sorted by issue columns | list driven from the issue side, pulls loaded by `issue_id`; `pull.issue` relationToOne for LoadIssues | SUPPORTED |
| Issues(): conditions × column sorts with ties × LIMIT/OFFSET; keyset | `filter`/`sort`×n/`slice`; `page()` agrees | SUPPORTED |
| Labels "has ALL of" (correlated `count(*) = N`), exclude (`= 0`), "no label" (`NOT IN (SELECT …)`) | `groupBy("issue_id")` on issue_label + JS `= N` (no HAVING) → `inList`/`notInList` | SUPPORTED (semi-joins) |
| GetIssueStats / CountIssuesByRepo (`GROUP BY repo_id`) | `count()`×2; `groupBy` + `Number(key)` | SUPPORTED (PG keys are strings: wordpress-6) |
| Sorts nearduedate/farduedate (`ORDER BY CASE` over issue ⟕ milestone, LEFT JOIN NULL ≠ 0) | key computed and sorted in JS | **GAP** — no ORDER BY expression / join (projecting the key: gitea-1) |
| Sorts priorityrepo (`CASE WHEN repo_id = ?`) and `scope-<label>` (`COALESCE((SELECT MIN(exclusive_order) …))`) | two-segment paging carried by hand; JS key | **GAP** |
| Label sort by open issues (`ORDER BY num_issues - num_closed_issues`) | JS sort | **GAP** |
| FindIssuesSuggestionByKeyword (`LOWER(name) LIKE`, `updated_unix DESC, index DESC`) | ci `includesText`; LIKE metacharacters match literally | SUPPORTED (ASCII) / **GAP** Unicode folding (documented ASCII-only) |
| Close / reopen / merge + updateIssueNumbers (labels, milestone, repo counters, timeline comment) | read-check + queued saves in one tx; recount queries re-run and agree | SUPPORTED via workaround (guarded boolean patch: gitea-6) |
| Milestone completeness `100*closed/(CASE …)` with INTEGER division | counts by `count()`, percentage `Math.trunc` in JS, literal `patch` | SUPPORTED via workaround (value-expression form: gitea-2) |
| ChangeMilestoneStatus guarded on `is_closed = !isClosed` + updateRepoMilestoneNum | conditional read + saves in one tx | SUPPORTED |
| Milestone list sorts / `UPPER(name) LIKE` stats / `GROUP BY repo_id` | `sort`, ci `includesText`, `count`, `groupBy` | SUPPORTED |
| Repo vs org labels (`repo_id = ? OR org_id = owner`), archived `NULL` vs `0` | `or(eq, eq)`, `or(isNull, eq(0))` | SUPPORTED |
| Many-to-many with ordering (GetLabelsByIssueID `ORDER BY label.name`; IssueList.LoadLabels) | link query → `inList` sorted by name → stitched in JS | SUPPORTED |
| Exclusive label scopes (`ExclusiveScope()`, RemoveDuplicateExclusiveIssueLabels) | `computed()` field + app logic in the tx | SUPPORTED |
| deleteLabel cascade (`DELETE … WHERE label_id = ?` ×2) | load + `remove()` per row in one tx | SUPPORTED (no delete-by-filter: wordpress-21) |
| Wide typed comment table; FindComments (since/before, ExcludeTypes, `created_unix, id`); num_comments recount; DISTINCT participants | `notInList`, `count`+`patch`, `distinct` | SUPPORTED |
| Optimistic lock `WHERE content_version = ?` (UpdateComment, ChangeIssueContent) | guarded `patch(…, { where })` → null = ErrCommentAlreadyChanged | SUPPORTED (sequential; concurrent is redmine-10) |
| Polymorphic refs: reaction on issue vs comment; comment `ref_repo/issue/comment_id`; JSON `comment_meta_data` | id columns with 0 = none; `json()` nullable | SUPPORTED |
| Reactions: 7-column UNIQUE, insert-or-detect duplicate, FindAndCount, `type IN (allowed)` | compound unique; `save()` + catch + lookup; `count()` + `slice` | SUPPORTED (`create()` insert-only exists on in-memory/SQLite only — **GAP**, documented) |
| Tracked time soft delete (`deleted` flag), SUM through `JOIN issue`, date ranges, per-milestone totals | `eq("deleted", false)` everywhere; semi-join on issue ids; `groupBy("issue_id")` folded per milestone | SUPPORTED (flag via `patchWhere` on SQLite: gitea-6) |
| Heatmap `created_unix / 900 * 900` GROUP BY | `groupBy("created_unix")` + JS fold | **GAP** — no integer division; `sub(x, mod(x, 900))` fails on pg-mem (osticket-9), string keys on PG/MySQL (gitea-5) |
| Fork tree (`fork_id`): forks, GetForkedRepo, ancestors, ConvertForkToNormalRepository | parent-pointer queries, one per level; detach in one tx | SUPPORTED (Gitea never recurses) |
| Unicode titles/bodies, 62 KB LONGTEXT bodies | `text()` | SUPPORTED < 64 KB (MySQL: gitea-4) |
| NUL in text (Gitea's `sanitizeDatabaseStringContent`) | port sanitizes like Gitea | SUPPORTED with the app's sanitizer; raw NUL: gitea-3 |
| int64 ids up to 2^53 − 1 | `integer()` (BIGINT on PG/MySQL) | SUPPORTED; > 2^53 not representable, not needed by Gitea (scalar BigInt route broken: mastodon-6) |
| Transactions: rollback of a failing NewIssue | `orm.transaction` | SUPPORTED (single request) — concurrent requests: **BUG** gitea-7 (fixed) |
| Decimal / money | — | not applicable (Gitea has no money; time is integer seconds) |

## Findings

### Bugs (reproduced in `bugs.test.ts`; each was run once as a plain `it` and fails for the stated reason)

**Status:** every bug below is **FIXED** in this release unless its row says otherwise; each row says what changed (C1, C2, … name the cross-fixture bug cluster the fix belongs to; the same cluster recurs across fixtures). Their repros in `bugs.test.ts` now run as plain `it` and assert the fixed behaviour.

| id | Severity | Engines | What happens | What should happen / suspected cause |
| --- | --- | --- | --- | --- |
| gitea-7 **FIXED** | high | reference, SQLite, IndexedDB, Mongo (Postgres/MySQL correct) | **New.** Concurrent `orm.transaction()` calls (two web requests) are not isolated on the batching engines: the callbacks' writes go into the backend's single write queue, and each transaction ends with `discardPending()` or `persist()` of the *whole* queue. (a) A transaction that throws discards a concurrent, still-running transaction's queued writes; that one then resolves successfully having committed nothing (`stored: []`). (b) A transaction that commits persists a concurrent transaction's half-done writes, which stay although that one then throws (`stored: ["A","B"]`). A manager per request doesn't help — the queue belongs to the backend. Gitea: NewIssue (awaits several reads mid-transaction) racing any failing request loses the issue, index bump, counters and comments while reporting success; SQLite is Gitea's default database. | Isolate each transaction's unit of work (a per-transaction queue/scope), or serialise transactions per backend. `RepositoryManager.transaction` (src/repository/RepositoryManager.ts:284-297) + `discardPending()` in each batching backend (e.g. InMemoryBackend.ts:165, SQLiteBackend.ts:413, MongoBackend.ts:429, IndexedDBBackend.ts:290). **Fixed (C25):** Each batching transaction has its own unit of work, committed in one synchronous flush, so concurrent transactions no longer flush or discard each other's writes. |
| gitea-1 **FIXED** | medium | all (reference included) | **New.** `select()` with a computed field built from `cond`/`switchExpr`/`cmp`/`allOf`/`anyOf`/`negate`/`datePart`/`dateToString` evaluates against rows missing the fields it reads: `cond(cmp(field("deadline_unix"), "=", 0), 253370764800, field("deadline_unix"))` → `[null, null]`; `year(mul(field("deadline_unix"), 1000))` → 1970 for every row; arithmetic works. Gitea: the nearduedate key, completeness CASE, heatmap date buckets — any projected computed column. | Walk every value node when collecting the projection's fields. `valueFieldPaths` in src/repository/projection.ts:69 only handles field/lit/arith/concat/coalesce/neg. **Fixed (C42):** `select()` fetches every field a computed field reads (every value-node type is walked). |
| gitea-2 **FIXED** | medium | reference, SQLite, IndexedDB, Mongo (66.67 stored); MySQL (67); Postgres, pg-mem (throws) | **New.** A computed write (`patch`/`patchWhere` with a value expression) into an `integer()` column is neither validated nor coerced: UpdateMilestoneCounters' `completeness = 100*closed/num` (2 of 3) stores 66.666… in an integer column on four engines, 67 on MySQL, and Postgres refuses the UPDATE ('invalid input syntax for type bigint'). Gitea means integer division (66). | One outcome: reject (or truncate) a non-integer for an integer() column on every engine; `Repository.encodePatchOps` (src/repository/Repository.ts:612) validates only literal `set`, and the SQL backends bind the computed value into BIGINT. **Fixed (C43):** Computed patches are checked against the field's schema: a fraction into `integer()` throws `ValidationError` on every engine and writes nothing. |
| gitea-3 **FIXED** | medium | live Postgres | **New.** A `text()` value with U+0000 is stored by six engines and refused by Postgres ('invalid byte sequence for encoding "UTF8": 0x00'), failing the whole write. Gitea shipped this bug itself (go-gitea/gitea#28890, #40003) and now strips NUL in `Issue.BeforeInsert/BeforeUpdate`; any app on this ORM tests on SQLite and 500s on Postgres. | Reject NUL in `text()` validation everywhere (or encode it) so the engines agree. **Fixed (C44):** Decided: `text()` refuses U+0000 on every engine (`ValidationError`), and a NUL comparand is folded to its exact answer. |
| gitea-5 **FIXED** | low | Postgres, MySQL | **New facet** of wordpress-6 / discourse-5: `groupByExpr` over a numeric value expression (`sub(x, mod(x, 900))`, the heatmap bucket) returns `"1767225600"` (string) on Postgres (numeric) and MySQL (DECIMAL), a number elsewhere. | Decode/normalise computed group keys like query rows (`SqlBackend.aggregate`, src/backends/sql/SqlBackend.ts:573). **Fixed (C4):** The Repository decodes every group key to the field's runtime type (number, boolean, `Date`, codecs decoded) on every engine; computed keys take their expression's result type. |
| gitea-6 **FIXED** | high (for Gitea) | SQLite | (same root cause as discourse-4 / mastodon-5 / redmine-8 / osticket-6 / zammad-7, still present) A `patch`/`patchWhere` carrying a boolean throws "Provided value cannot be bound to SQLite parameter 1": SetIssueAsClosed's guarded `UPDATE … SET is_closed = true … WHERE is_closed = false` (every close/reopen/merge) and deleteTimes' `SET deleted = true` — on Gitea's default database. | Bind booleans as 0/1 as `save()` does (`patchDataExpr`, src/backends/sqlite/SQLiteBackend.ts:661). **Fixed (C3):** SQLite/D1 send a boolean in a set-based write through `json(?)`, so `json_set` stores a JSON boolean, as `save()` does. |
| gitea-4 **FIXED** | high (for Gitea) | MySQL | (same root cause as wordpress-4 / redmine-5 / discourse-7 / mastodon-8) `text()` is TEXT (65,535 bytes): a 70 KB issue body is refused ("Data too long for column 'content'"). Gitea declares issue.content, comment.content and comment.patch LONGTEXT. | LONGTEXT, or honour `text({ length })` (src/backends/sql/dialect.ts:126). **Fixed (C2):** MySQL `text()` is `LONGTEXT`. |
| gitea-8 **FIXED** | medium | live Postgres | (same root cause as wordpress-1 / redmine-6 / discourse-11 / zammad-1) `sort("name")` follows the en_US collation: GetOrgsCanCreateRepoByUserID's `ORDER BY user.name` gives "acme, Go-Gitea" on Postgres, "Go-Gitea, acme" elsewhere. | Code-unit order everywhere (e.g. `COLLATE "C"`). **Fixed (C1):** Postgres declares every text-backed column `text COLLATE "C"` (created, added or retyped), so sorts, ranges, keyset pages and MIN/MAX follow code-point order; tables from an earlier release need the ALTER in docs/UPGRADING.md. |

Also hit, verified still present, not re-pinned: Mongo accepts writes before its unique indexes exist unless the app
`await orm.ready()` (redmine-4 — the fixture calls it); a single-column boolean index makes equality throw on
IndexedDB (zammad-8 — Gitea's `is_active`/`is_private`/`has_merged`/`is_public` indexes are left out); `upsert`'s
setOnInsert uuid is ignored on SQLite/Mongo (wordpress-5) and only Mongo seeds the match's equality fields into the
insert (osticket-5) — `setUserSetting` names the key columns in setOnInsert; `scalar()` BigInt-as-text filters are
wrong on Postgres/MySQL/pg-mem (mastodon-6); every `%` expression fails on pg-mem (osticket-9).

### Gaps (pinned in `app.test.ts` with the workaround that works)

| id | Severity for Gitea | Missing | Workaround pinned / cost |
| --- | --- | --- | --- |
| gitea-9 | high | Atomic increment-and-return / row lock (`GetNextResourceIndex`: `INSERT … ON CONFLICT DO UPDATE SET max_index = max_index + 1 RETURNING`). Every issue and PR number. `patch(inc(1))` re-reads (SQLite hands three callers `3,3,3`), loses increments on the read-modify-write engines (reference `1,1,1`), and is refused inside a batching transaction. | Read + queued save in the issue's transaction; UNIQUE(repo_id, index) refuses the loser of a race (pinned) — the request fails instead of being serialised. |
| gitea-10 | high | Set-based counter updates inside a transaction: `UPDATE … SET n = (SELECT COUNT(*) …)` after the insert, on the batching engines (`patch`/`patchWhere` refused; reads don't see the transaction's own queued writes). NewIssue, close/reopen/merge, NewIssueLabel, milestone status. | Recount from the store excluding the changed row, add its new state, queue saves (pinned across five cases; the recount queries re-run afterwards agree). No isolation against a concurrent writer. |
| gitea-11 | medium | Joins / correlated subqueries / HAVING: `issue_label` all-of/none (`count(*) = N`), FindOrgOptions, GetOrgsCanCreateRepoByUserID, tracked time `JOIN issue`, GetUnmergedPullRequest, PullRequests' `JOIN issue … ORDER BY issue.*`. | Semi-joins (`inList`/`notInList` of ids; `groupBy` + JS for `= N`); list driven from the side that carries the sort. One extra round trip per joined table; Gitea itself chunks IN-lists at 300. |
| gitea-12 | medium | ORDER BY an expression: nearduedate/farduedate (CASE over a LEFT JOIN), priorityrepo, `scope-<label>`, labels by open issues. | JS sort over the candidate set (no paging in the database), or two queries with hand-carried OFFSET (priorityrepo). |
| gitea-13 | medium | Integer division / FLOOR: heatmap buckets, completeness. | JS fold over `GROUP BY` the exact second; `Math.trunc` before a literal patch. |
| gitea-14 | medium | Unicode case folding in `LOWER(x) LIKE` (documented ASCII-only): "über" misses "Über…" in issue suggestions and milestone/label search. Gitea-on-SQLite has the same limit; on Postgres/MySQL Gitea folds Unicode. | Lower-cased shadow column, or JS fold over candidates. |
| gitea-15 | low | AUTO_INCREMENT (every insert). | `MAX(id) + 1`, allocated locally for several rows in one transaction; racy across requests. |
| gitea-16 | low | Insert-only write with a portable duplicate error (`db.Insert` → on failure `Get` → ErrReactionAlreadyExist): `create()` exists on the in-memory/SQLite backends only (documented); the error class differs per engine. | `save()` a fresh uuid, treat any refusal as "maybe duplicate", look up by the key. |
| gitea-17 | low | Delete by filter (deleteLabel's two `DELETE … WHERE label_id`, DeleteIssueReaction, DeleteCommentAllReactions). | Load + `remove()` per row in one transaction. |

Not findings, but worth knowing: Gitea maintains its case-insensitive `lower_name` shadow itself, so the absence of
collations/expression indexes (redmine-15, wordpress-19) costs this port nothing; `index`, `type`, `time`, `name`
work as column names on every dialect; a compound index containing booleans is fine on IndexedDB (only a
single-column boolean index breaks it); `patchWhere`'s count is "rows matched" on every engine (MySQL included),
which is what Gitea's `upsertUserSettingValue` expects; LIKE metacharacters in a search keyword (`100%`, `_`) match
literally everywhere; the same `persist()` flushes every queued write of the backend, so non-transactional
`save()`s from two concurrent requests also commit each other's (the root of gitea-7).

## Operation index

`app.test.ts` (SUPPORTED unless marked): GetUserByName/IsUserExist/UNIQUE(lower_name) · CreateOrganization +
FindOrgOptions + GetOrgsCanCreateRepoByUserID · UnitAccessModeEx/AnyRepoUnitMaxAccess · user_setting upsert/
GetSettings/pivot · GetRepositoryByOwnerAndName/UNIQUE(owner_id, lower_name)/topics · forks + ConvertForkToNormal ·
NewIssue (index, counters, comments, tx) · UNIQUE(repo_id, index)/GetIssueByIndex · GAP stale issue_index collides ·
GAP concurrent `inc` allocation (reference, SQLite) · Issues() filters × sorts × paging + keyset · label all-of/
exclude/none + GetIssueStats + CountIssuesByRepo · GAP nearduedate/farduedate · GAP priorityrepo + scope sort ·
FindIssuesSuggestionByKeyword (+ GAP Unicode) · close/reopen/merge counters · PullRequests/GetUnmergedPullRequest/
LoadIssues · UpdateMilestoneCounters + ChangeMilestoneStatus · FindMilestones/stats/CountMilestonesMap · labels repo
vs org/archived/GetLabelsByIssueID/LoadLabels · GAP labels by open issues · NewIssueLabel exclusive swap + deleteLabel
cascade · FindComments/recount/participants/content_version/refs/JSON meta · DeleteComment cascade · reactions ·
tracked time · GAP heatmap · Unicode + 62 KB body + NUL sanitizer · ids at 2^53 − 1 · transaction rollback.

## Takeaway

Gitea's hardest structures port cleanly and agree across seven engines: users/orgs/bots in one table, team unit
permissions, the settings store, the seven-column reaction key, repo- and org-scoped labels with exclusive scopes,
issues and pulls in one table with per-repo numbers, the wide typed comment table, soft-deleted tracked time, and
every column-list sort with its tie-breakers, OFFSET paging and keyset paging. Because Gitea keeps its own
`lower_name` shadows and stores time as integers, two classic pain points (case-insensitive identity, timezones) do
not arise. What Gitea leans on that the library cannot express is **atomic increment-and-return** (issue numbers),
**set-based counter maintenance inside transactions** on the batching engines, **joins/HAVING**, **ORDER BY
expressions** and **integer division** — all ported with semi-joins and JS at a cost in round trips and in-database
paging. The bug that would bite a Gitea deployment first is **gitea-7**: on SQLite — Gitea's default — two
concurrent requests' transactions commit or discard each other's writes. Then **gitea-6** (every issue close on
SQLite, if ported literally), **gitea-4** (long bodies on MySQL), **gitea-3** (NUL on Postgres) and the silent wrong
values of **gitea-1** and **gitea-2**.
