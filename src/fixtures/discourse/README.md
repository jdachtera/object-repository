# Discourse fixture

Discourse's forum data layer ported to object-repository and run on every engine the test harness has: the
in-memory reference, SQLite, IndexedDB, Postgres via pg-mem, and live Postgres, MySQL and Mongo.

**Source:** https://github.com/discourse/discourse at commit `b69b9c02e63f78d44c1598919081d0e6406abf4f`. The
schema comes from the "== Schema Information" annotations in `app/models/*.rb`. The queries come from
`lib/post_creator.rb`, `lib/post_destroyer.rb`, `lib/topic_view.rb`, `lib/topic_query.rb`,
`lib/discourse_tagging.rb`, `lib/search.rb`, `app/queries/notification/feed.rb` and the models they call.

## What it covers

- `models.ts`: 16 tables. They are users, user_options, categories, topics, posts, post_replies, post_actions,
  topic_users, user_actions, notifications, tags, topic_tags, post/topic custom fields, bookmarks and
  topic_embeds.
- `seed.ts`: a small forum with seven categories in a three-level tree, nine topics and a reply graph. The
  topics include pinned, closed, private, unlisted and trashed ones. The seed also has likes and flags, per-user
  topic state, notifications with bigint ids and JSON data, bookmarks, tags and custom fields. Counters are
  seeded the way Discourse leaves them, so the recount operations must reproduce them.
- `app.test.ts`: cases that each port one Discourse code path, which is named in the case's title and
  comment. Every case runs on every engine, is held to the reference's answer, and asserts the answer Discourse
  gives for the seed. The code paths are PostCreator, PostDestroyer, TopicView, TopicQuery (latest, unread and
  new), TopicUser, category positions and slug paths, `Category.update_stats`, tagging, custom fields,
  UserAction, likes and flags, Notification::Feed, bookmarks, user search, reports, Unicode and bigint ids.
- `bugs.test.ts`: minimal reproductions of library bugs found while porting (discourse-1 to discourse-11).
  All of them are fixed, and the cases are now regression tests.

## Modeling decisions

- Every table keeps its integer `id` as an `integer()` column, because Discourse orders by it. The record's
  `uuid` is that id in decimal. `post_replies` has no id, so its uuid is the natural key `"post_id:reply_post_id"`.
- Trashable (`deleted_at`) on topics and posts is the library's soft delete, with the marker named
  `deleted_at`. `post_actions.deleted_at` is a plain date because PostActionCreator revives trashed rows.
- Discourse's own `username_lower` and `categories.name_lower` shadow columns are kept. Discourse also has
  expression indexes: `lower(tags.name)`, `COALESCE(parent_category_id, -1), name` and `lower(embed_url)`. The
  library has no expression indexes, so these become the shadow columns `name_lower`, `parent_key` and
  `embed_url_lower`.
- The partial unique indexes on post_custom_fields and post_actions are not declared. The app checks them
  before inserting, which is not race-safe. `IndexDecl.where` now supports them, so they could be declared.
- `notifications.data` is `embedded()`, so the `data ->> 'display_username'` filters are dotted-path
  filters. `user_options.theme_ids` is an `array()`.

## Running

The live engines are skipped when their server is unreachable, unless `REQUIRE_LIVE_DBS=1` is set. The URLs
below are the defaults.

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test \
MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 \
REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/discourse
```

## Gaps

Cases labelled **GAP** in `app.test.ts` pin the workaround that does work.
The list records the state when the port was written, and the port keeps its workarounds, which
still work. Several of these gaps have since been built: `bigint()` and `decimal()`, sorting by an
expression with `nulls` placement, case-insensitive unique keys, `fold()` matching, string functions
and text aggregates, `topPerGroup`, correlated `existsIn` and related aggregates, `HAVING`, `join`
(both sides), `recurse` (trees and threads), `search` / `textSearch`, `removeWhere`, sequences and
`inc` with `returning`. [REAL_WORLD_GAPS.md](../../../docs/REAL_WORLD_GAPS.md) lists what is
expressible today and what is still missing.

- **Joins.** TopicQuery's unread and new lists compare `topic_users.last_read_post_number` with
  `topics.highest_post_number`. The port does this as two queries and a comparison in JS.
- **Set-based updates inside a transaction.** `next_post_number` is an `UPDATE … RETURNING` inside
  `Post.transaction`. It works on Postgres but is refused on the write-batching engines. The port queues
  read-modify-write saves instead. Ids come from `max(id) + 1` because there is no auto-increment.
- **Recursive queries.** `Post#reply_ids`, `Category.subcategory_ids` and `with_ancestors` run one query per
  level.
- **ORDER BY an expression, and NULLS LAST.** This affects `get_sort_order`, the prioritized notification menu
  and BookmarkQuery's `reminder_at` order. The port uses bucketed or nearest-neighbour queries.
- **Expression unique indexes.** These use the shadow columns listed above. (A case-insensitive one is
  `caseInsensitive: true`, ASCII folding; the tag test uses it, the port keeps `name_lower` elsewhere.)
- **CAST.** Sorting by a custom field `::integer` is done in JS, so that list can't be paged in the database.
- **Full-text search and Unicode case folding.** Search is a case-insensitive substring match with no
  ranking, and the folding is ASCII-only.
- **Dotted-path JSON updates.** UpdateUsername reads, rewrites and saves each notification.
- **Integers beyond 2^53.** These are stored as zero-padded text keys and handled as BigInt in the app.
