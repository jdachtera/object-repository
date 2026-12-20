# Gitea fixture

Gitea's data layer ported to object-repository and run on every engine the test harness has: the in-memory
reference, SQLite, IndexedDB, Postgres via pg-mem, and live Postgres, MySQL and Mongo.

**Source:** https://github.com/go-gitea/gitea at commit `922ae36e3da111ae82c870a503a4ff0129afaaab`. The schema
comes from the xorm structs. The queries come from `models/issues/*.go`, `models/db/{index,common,sequence}.go`,
`models/repo/*.go`, `models/user/*.go`, `models/organization/*.go`, `models/activities/user_heatmap.go` and
`services/repository/fork.go`.

## What it covers

- `models.ts`: 17 tables. They cover users, organizations and bots in one `user` table, org membership, teams
  with per-unit permissions, the per-user settings store, and repositories with forks. They also cover the
  per-repo issue index allocator, issues and pull requests (one table), repo- and org-scoped labels with
  exclusive scopes, milestones, the wide polymorphic `comment` table, reactions, tracked time and the
  activity feed.
- `seed.ts`: a small instance with a repo, a fork and a fork of that fork. Labels are archived and
  un-archived, and issues and PRs have deliberate timestamp ties and Unicode. The seed includes every comment
  type the timeline uses, reactions (including a retired type) and soft-deleted tracked time. Every
  denormalised counter follows Gitea's own rules.
- `services.ts`: Gitea's model functions ported onto the public API. Each one names the Go function it ports.
- `app.test.ts`: cases labelled SUPPORTED or GAP. Each runs on every engine, is held to the reference, and
  asserts the answer Gitea gives for the seed.
- `bugs.test.ts`: library bugs found while porting (gitea-1 to gitea-8), with controls. All of them are fixed,
  and the cases are now regression tests.

## Modeling decisions

- Every table is keyed by an int64 autoincrement id. The record's `uuid` is the decimal id, and `id` is also
  an `integer()` column, because Gitea orders by it. Ids come from `MAX(id) + 1` (there is no
  auto-increment). `issue_index` is keyed by `group_id`, which is the repo id.
- Gitea's int64 foreign keys and counters are `NOT NULL DEFAULT 0`, so they are `integer({ default: 0 })`.
  "No milestone" is `milestone_id = 0`. The one nullable column is `label.archived_unix`, so "not archived"
  means NULL or 0.
- Timestamps are unix seconds in `integer()` columns, set by the app. Date bucketing multiplies by 1000.
- Users, organizations and bots share one table with an `integer()` `type` discriminator, filtered explicitly.
- Case-insensitive identity uses Gitea's own `lower_name` columns and their unique indexes, so no collation
  is needed.
- Polymorphic references stay plain id columns. For example, a reaction targets an issue when
  `comment_id = 0`, and a comment otherwise.
- `tracked_time.deleted` is Gitea's boolean soft-delete flag, filtered explicitly.
- The exclusive label scope is a `computed()` field.
- Single-column boolean indexes are left out. The compound `(repo_id, is_closed, is_pull)` index is kept.

## Running

The live engines are skipped when their server is unreachable, unless `REQUIRE_LIVE_DBS=1` is set. The URLs
below are the defaults.

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test \
MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 \
REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/gitea
```

## Gaps

Cases labelled **GAP** in `app.test.ts` pin the workaround that works.
The list records the state when the port was written, and the port keeps its workarounds, which
still work. Several of these gaps have since been built: `bigint()` and `decimal()`, sorting by an
expression with `nulls` placement, case-insensitive unique keys, `fold()` matching, string functions
and text aggregates, `topPerGroup`, correlated `existsIn` and related aggregates, `HAVING`, `join`
(both sides), `recurse` (trees and threads), `search` / `textSearch`, `removeWhere`, sequences and
`inc` with `returning`. [REAL_WORLD_GAPS.md](../../../docs/REAL_WORLD_GAPS.md) lists what is
expressible today and what is still missing.

- **Atomic increment-and-return or a row lock.** Issue numbers come from `GetNextResourceIndex`, which is
  `UPDATE … RETURNING`. Concurrent `patch(inc(1))` callers can be handed the same number. The
  UNIQUE(repo_id, index) key refuses the loser of a race, so the request fails instead of being serialised.
- **Set-based counter updates inside a transaction.** `patch` and `patchWhere` are refused in a transaction
  on the batching engines. NewIssue, close, reopen and merge, labels and milestone status recount from the
  store and queue saves.
- **Joins, correlated subqueries and HAVING.** Label "has all of" or "none", org queries, and tracked time
  joined to issues all become semi-joins (`inList`/`notInList` of ids, with `groupBy` plus JS for `= N`).
- **ORDER BY an expression.** The nearduedate and farduedate sorts, priorityrepo, `scope-<label>` and labels
  sorted by open issues are all sorted in JS or paged in two segments by hand.
- **Integer division.** The heatmap groups by the exact second and folds the result into 15-minute buckets in
  JS. `sub(x, mod(x, 900))` also works on every engine. Milestone completeness uses `Math.trunc` in JS.
- **Unicode case folding.** Issue suggestions and milestone search fold ASCII only.
- **Auto-increment.** Ids come from `MAX(id) + 1`.
- **Portable insert-only writes.** Reactions use `save()` and treat any refusal as a possible duplicate.
