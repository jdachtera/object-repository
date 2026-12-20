# Ghost fixture

The data layer of Ghost ported to object-repository and run on every engine the test harness has: the in-memory
reference, SQLite, IndexedDB, Postgres via pg-mem, and live Postgres, MySQL and Mongo. It covers publishing,
members, newsletters, Stripe MRR, email batching and comments.

**Source:** https://github.com/TryGhost/Ghost at commit `b7214070d59f11083ff8c1ace978f02ef12dc3eb`. The schema
comes from `ghost/core/server/data/schema/schema.ts` and `default-settings.json`. The queries come from
`server/models/*.js` and `server/services/` (members-api, stats, email-service, email-analytics, comments,
posts).

## What it covers

- `models.ts`: 20 tables. They cover posts, posts_meta, tags and users with their ordered pivots, settings,
  members with labels and newsletters, Stripe customers, subscriptions and MRR events, offers, emails with
  their batches and recipients, and comments. `objectId()` and `objectIds()` mint Ghost-shaped ObjectId keys.
- `seed.ts`: a small site. It has posts and pages in every status (some with tied publish times), and members
  imported in the same second. Newsletters include a paid-only one and an archived one. Stripe subscriptions
  come in two currencies, and there is a comment thread with tombstones.
- `services.ts`: Ghost's query code ported onto the models. This includes slug generation, ordered relations,
  NQL relation filters as semi-joins, settings, MRR stats, the newsletter audience and batch locking. Each
  function names the Ghost function it stands for.
- `app.test.ts`: Ghost operations, each labelled SUPPORTED or GAP. Each runs on every engine, is held to the
  reference, and is compared with the answer Ghost gives for the seed.
- `bugs.test.ts`: library bugs found while porting (ghost-1 to ghost-10). All of them are fixed, and the cases
  are now regression tests.

## Modeling decisions

- Every primary key is a 24-character hex ObjectId minted by the application, and it is used as the record's
  `uuid`. ObjectIds start with a timestamp, so `ORDER BY id` and `id < :other` follow creation order. Ghost
  relies on that for member lists and the newsletter audience.
- Ghost's own `uuid` columns (on members, posts, newsletters and emails) are renamed `ghost_uuid`, because
  `uuid` is the library's identity field.
- The ordered many-to-many tables (`posts_tags`, `posts_authors`, `members_labels`) are explicit pivot models
  with `sort_order`. The primary tag or author is the row with the lowest `sort_order`. `relationToMany` is
  shown as an alternative for the read side.
- Money is integer minor units plus a currency, as in Ghost. There is no decimal type.
- Nullable `dateTime` and `integer` columns are left absent for NULL and cleared with `unset()`, because
  `date()` and `integer()` refuse `null`.
- `created_at` and `updated_at` are plain `date()` fields stamped by the app. Ghost uses `updated_at` for
  edit-collision detection.
- `settings.value` is text typed by the `type` column, exactly as Ghost stores it.

## Running

The live engines are skipped when their server is unreachable, unless `REQUIRE_LIVE_DBS=1` is set. The URLs
below are the defaults.

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test \
MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 \
REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/ghost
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

- **ORDER BY an expression, and NULLS LAST.** This affects the admin posts list (`ORDER BY CASE status …`),
  members sorted by `email_open_rate` ascending, and pinned-first comments. The port runs one query per
  bucket and splits the offset by hand.
- **Ordering by another table's aggregate.** For tags `order=count.posts`, the counts are computed with
  `groupBy`, then sorted in the app.
- **Joins.** Every NQL relation filter becomes a semi-join (`inList` of ids), which costs one round trip per
  relation.
- **Case- and accent-insensitive collation.** On MySQL, Ghost's `labels.name` and `members.email` uniques are
  case-insensitive. The port uses a lower-cased shadow column, and member search folds ASCII only.
- **Recursive queries.** The comments' displayable set (tombstones kept for visible replies) is walked one
  level per query.
- **Nullable columns.** `published_at: null` is refused, so NULL is modeled as absent plus `unset()` and
  `isNull()`.
- **Column naming.** Ghost's `uuid` column is renamed `ghost_uuid`.
- **Foreign-key actions.** Member destroy cascades in the app, inside a transaction.

pg-mem's `LIKE` does not match across newlines, so the long-text case searches `html` rather than `plaintext`.
