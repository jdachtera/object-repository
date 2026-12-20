# Redmine fixture

Redmine's data layer ported to object-repository and run on every engine the test harness has: the in-memory
reference, SQLite, IndexedDB, Postgres via pg-mem, and live Postgres, MySQL and Mongo.

**Source:** https://github.com/redmine/redmine at commit `e0bcc67b0d3e763d7802b4a7fb4c8e6a9c4a47f7`. Redmine has no
`db/schema.rb`, so the schema was read from `db/migrate/*`. The queries come from `lib/redmine/nested_set/*.rb`,
`lib/redmine/acts/positioned.rb`, `lib/redmine/helpers/time_report.rb`, `lib/redmine/field_format.rb`,
`lib/plugins/acts_as_{customizable,watchable,searchable}` and `app/models/*.rb`.

## What it covers

- `models.ts`: 18 tables. They cover projects and issues (both nested sets), issue statuses, enumerations and
  workflows (STI), versions with sharing scopes, time entries, issue relations, journals and their details,
  custom fields and polymorphic custom values, polymorphic watchers, members and member roles, users and
  groups, and settings.
- `seed.ts`: a small instance. It has a project tree with an archived root, an issue tree with stand-alone
  issues, and versions in every sharing mode. Float time entries include one across an ISO-year boundary.
  It also has relations of every kind, journals with a private note, inherited roles and workflows of both
  STI types.
- `app.test.ts`: cases that each port Redmine code paths. Each runs on every engine, is held to the
  reference, and asserts Redmine's own answer for the seed. GAP cases are labelled. Two engine-specific pins
  sit at the end.
- `bugs.test.ts`: library bugs found while porting (redmine-1 to redmine-8). All of them are fixed, and the
  cases are now regression tests.

## Modeling decisions

- Every row's `uuid` is its decimal id, and `id` is also an `integer()` column, because Redmine orders by
  it. Ids are assigned by the caller.
- Foreign keys are plain `integer()` columns, as in Redmine. The only relation is `versions.project`, used
  for `preload(:project)`.
- Both nested sets keep Redmine's own columns (`root_id`, `lft`, `rgt`, `parent_id`). The set-based
  `update_all(CASE …)` statements port directly to `patchWhere` with `cond`/`switchExpr`.
- Polymorphic references (custom values, watchers, journals) are `(type, id)` column pairs. STI tables use
  a `text()` `type` column filtered explicitly.
- A watcher's `uuid` is its natural key (`"Issue:12:3"`), with a compound unique index.
- Custom values stay text, whatever the field format, as in Redmine.
- Case-insensitive `users.login` uses a lower-cased `login_key` shadow column that carries the unique index.
- The time report buckets (`tyear`, `tmonth`, `tweek`) are Redmine's real columns.

## Running

The live engines are skipped when their server is unreachable, unless `REQUIRE_LIVE_DBS=1` is set. The URLs
below are the defaults.

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test \
MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 \
REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/redmine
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

- **Set-based updates inside a transaction.** `Issue#save` shifts the nested set and inserts the issue and
  its journal in one transaction. `patchWhere` is refused there on the write-batching engines (reference,
  SQLite, IndexedDB, Mongo), but works on Postgres. The port queues read-modify-write saves. There is also no
  row lock (`lock_nested_set`).
- **Joins and EXISTS.** `shared_versions`, `joins(:status)`, `watched_by` and the custom-field filters
  become semi-joins (id sets, then `inList`).
- **NULLS LAST and ORDER BY an expression.** `Version.sorted` is two queries concatenated.
- **NULL from an aggregate over an empty scope.** `minimum` and `sum` return 0, not nil, so derived dates
  use ORDER BY … LIMIT 1 or an extra `count()`.
- **Case-insensitive equality and unique keys.** These use the `login_key` shadow column.
- **Unicode and accent folding in search.** Matching is ASCII-only, so non-ASCII tokens are folded in JS
  over the candidates.

Redmine needs no recursive queries, because nested sets cover the trees and its own `blocks?` BFS is one
query per level.
