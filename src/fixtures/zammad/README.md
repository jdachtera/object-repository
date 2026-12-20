# Zammad fixture

The hardest part of Zammad's schema rebuilt on object-repository's public API. Zammad's own data-layer
operations run on every engine the test harness has: the in-memory reference, SQLite, IndexedDB, Postgres via
pg-mem, and live Postgres, MySQL and Mongo.

**Source:** https://github.com/zammad/zammad at commit `dbc79b82a02c2b9000096b57fb1321af11228218`. The schema comes
from `db/migrate/20120101000001_create_base.rb` and `20120101000010_create_ticket.rb`, which hold Zammad's
squashed schema. The queries come from `app/models/` (ticket and its number, counter, article, time accounting,
escalation, overviews and search; tag, history, online_notification, group, role, user permissions,
object_manager/attribute) and `lib/selector/sql.rb`. Each case cites the method it ports.

## What it covers

- `models.ts`: `defineAccounts`, `defineTicketing`, `defineTickets`, `defineTags`, `defineHistory`,
  `defineObjectManager` and `defineZammadModels`. Every model is prefixed `zm_`. They cover tickets, states,
  articles, the ticket counter, time accounting, tags, histories, online notifications, object-manager
  attributes, users, organizations, roles, permissions, groups and their join tables, and the `(id, name)`
  lookup tables Zammad resolves them through.
- `seed.ts`: Zammad's seeded lookups (states, state types, senders, article types, permissions, roles), plus
  a small helpdesk.
- `app.test.ts`: cases labelled SUPPORTED or GAP. Each runs on every engine and is held to the reference.
  Where given, each is also held to Zammad's own answer for the seed.
- `bugs.test.ts`: library bugs found while porting (zammad-1 to zammad-14). All of them are fixed and are
  now regression tests, except zammad-13. zammad-13 is a pg-mem planner defect that is still open, so it is
  written as `it.fails`.

## Modeling decisions

- Every table keeps its `int4` `id` as `integer({ unique: true })`. The record's `uuid` is `String(id)`, or
  the composite key of a join table (`"3:5:full"`). The app allocates ids as MAX+1.
- Foreign keys and polymorphic `o_id` references stay integer columns, because Zammad's queries are
  semi-joins on them. `relationToMany` is used for `roles_users` and `permissions_roles`, and
  `relationToOne` for `ticket_states.state_type`.
- `LOWER(name)` unique indexes become lower-cased shadow columns (`login_lower`, `name_lower`), as Zammad
  already does for `tag_items.name_downcase`.
- Nullable timestamps (`escalation_at`, `pending_time`, `close_at`, …) use the exported `ScalarProperty`
  class with a nullable epoch codec and the `"date"` stored-type tag. Other nullable columns are absent
  fields.
- `decimal(6,2)` `time_unit` is stored as integer hundredths (`time_unit_centi`).
- Serialized `preferences` are `json()`, and `jsonb` columns are `embedded()`.
- Runtime custom fields (`ObjectManager::Attribute`) are added with `orm.migrate()` and a re-`define`.

## Running

The live engines are skipped when their server is unreachable, unless `REQUIRE_LIVE_DBS=1` is set. The URLs
below are the defaults.

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test \
MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 \
REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/zammad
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

- **Row locks and atomic increment-and-return.** `Ticket::Number::Increment` advances a string counter under
  `with_lock`. The port uses a compare-and-set conditional `patch` with a retry. The conditional patch is
  atomic, so concurrent callers get distinct numbers.
- **Nullable scalars.** `date()` rejects `null`, so the port uses the `ScalarProperty` workaround above.
- **Case-insensitive unique keys.** These use shadow columns.
- **Portable insert-if-absent and a portable unique-violation error.** For
  `create_unless_added_concurrently`, the port catches any error and re-reads.
- **Delete by filter.** History.remove and OnlineNotification.remove_by_type are pinned as list-then-remove.
  `removeWhere` covers them outside a transaction.
- **A decimal type.** Time units are integer hundredths, parsed from the decimal string.
- **Unicode case-insensitive search.** The SQL search fallback folds ASCII only, so "müller" misses
  "MÜLLER".
