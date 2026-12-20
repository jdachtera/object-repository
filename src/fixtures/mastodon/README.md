# Mastodon fixture

The hardest part of Mastodon's schema rebuilt on object-repository's public API. Mastodon's own data-layer
operations run on every engine the test harness has: the in-memory reference, SQLite, IndexedDB, Postgres via
pg-mem, and live Postgres, MySQL and Mongo.

**Source:** https://github.com/mastodon/mastodon at commit `230877f62396a1fdc0b0f71fa6fd56a0f56e1ef8`. The schema
comes from `db/schema.rb`. The queries come from `app/models/` (status, account and their concerns, follows,
notifications, conversations, tags, the feeds), `app/lib/` (account_statuses_filter, hashtag_normalizer,
feed_manager), `app/services/` (post_status, reblog, favourite, block, notify, update_status, process_hashtags)
and `lib/mastodon/snowflake.rb`.

## What it covers

- `models.ts`: 16 tables, prefixed `ma_`. They cover statuses, accounts and their stats, follows, follow
  requests, blocks, mutes, favourites, mentions, notifications, tags, statuses_tags, conversations,
  account_conversations and media attachments. It also defines the id helpers `sid`/`snowflakeAt` and
  `nullable()`.
- `services.ts`: Mastodon's write paths. These are PostStatusService and the Status callbacks,
  ReblogService, favourite and unfavourite, NotifyService, follow/unfollow/request, `Account::Counters` and
  `Tag.find_or_create_by_names`.
- `seed.ts`: a small instance. It has local, remote, suspended and silenced accounts, a reply thread,
  reblogs, media, tags, a DM, follows, a pending request, favourites and notifications.
- `app.test.ts`: cases labelled SUPPORTED or GAP. Each runs on every engine, is held to the reference, and
  is compared with the answer Mastodon gives for the seed.
- `bugs.test.ts`: library bugs found while porting (mastodon-1 to mastodon-11). All of them are fixed, and
  the cases are now regression tests. mastodon-9 is type-level and is checked by
  `pnpm run typecheck:fixtures`.

## Modeling decisions

- **Snowflake ids.** Snowflake ids are above 2^53, and the library has no 64-bit integer type. Every id and
  foreign key is therefore a 19-digit zero-padded decimal string (`sid()`). String order equals numeric
  order, so `sort("id", true)`, `lt("id", max_id)` and keyset paging push down unchanged. The record `uuid`
  is that id, and serial tables use the same encoding, so the polymorphic `notifications.activity_id` can
  point at either kind.
- **Scalar foreign keys.** Foreign keys are scalar columns rather than relations, so they can carry
  Mastodon's compound unique keys. Preloading is `inList` batches, as in Mastodon.
- **Nullable columns.** NULL is everywhere, for example `accounts.domain` (NULL means local), the tri-state
  booleans and the nullable timestamps. Factories have no `nullable` option, so `nullable()` wraps one.
- **Soft delete.** `deleted_at` (Discard) is `softDelete: { field: "deleted_at" }`.
- **Case-insensitive unique keys.** `lower(username), COALESCE(lower(domain), '')` and `lower(name)` become
  the shadow columns `acct_key` and `name_lower`. The ORDER BY `LENGTH(name)` sort becomes `name_length`.
- **Partial unique indexes.** `UNIQUE … WHERE x IS NOT NULL` indexes are plain unique indexes, because NULL
  keys are never enforced on any engine.
- **Participant sets.** The participant set of an account conversation is looked up and kept unique through
  a joined-text `participant_key` column.

## Running

The live engines are skipped when their server is unreachable, unless `REQUIRE_LIVE_DBS=1` is set. The URLs
below are the defaults.

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test \
MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 \
REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/mastodon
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

- **A 64-bit integer type.** `integer()` refuses snowflake ids, so ids are stored as padded text, and id
  arithmetic is done with BigInt in the app.
- **Upsert-with-increment.** `ON CONFLICT DO UPDATE SET x = x + 1` becomes get-or-create plus an atomic
  `patch(inc)`, which is two statements.
- **Recursive queries.** Thread context (ancestors and descendants, with path order and depth) is walked one
  level per query.
- **Recursive or LATERAL grouping, per-group LIMIT and array aggregates.** Grouped notifications are walked
  page by page in the app, with one query per group.
- **Expression and case-insensitive unique indexes.** These use shadow columns.
- **Full-text search with ranking, and Unicode case folding.** Account search uses OR'ed substring filters
  ranked in the app. "ZOË" does not find "Zoë".
- **A unique key over a whole array.** This uses `participant_key`.
- **ORDER BY an expression.** This uses the `name_length` column.
- **Conditional insert.** `SafeReblogInsert` (INSERT … SELECT … WHERE the original is live) is a read, then
  an insert, which leaves a race window.

Write operations on a soft-delete model are not narrowed by the live filter, which is what
`discard_with_reblogs` needs. A port of an `update_all` under the default scope must add
`isNull("deleted_at")` itself.
