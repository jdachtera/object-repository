# Discourse on object-repository

A realism fixture: Discourse's data layer ported to this ORM and replayed on every engine the harness runs
(in-memory reference, SQLite, IndexedDB, Postgres via pg-mem, live Postgres 16, live MySQL 8, live Mongo). It
answers one question for an application author: **can Discourse's database be rebuilt on this library, and where
does it break?**

- `models.ts` — `defineDiscourseModels(orm)`: the 16 ported tables and the modeling decisions.
- `seed.ts` — a small deterministic forum: six users (one with a non-ASCII name, one staged), a three-level
  category tree with positions and a definition topic, nine topics (pinned, tied `bumped_at`, closed, PM,
  unlisted, trashed), a reply graph with a trashed reply, a whisper and a post that quotes two posts, likes
  (one trashed) and a rejected flag, per-user topic state, user actions, bigint notifications with JSON data,
  polymorphic bookmarks, tags, post/topic custom fields (incl. an array-valued one), and a topic embed.
  Counters are seeded the way Discourse leaves them, so the recount operations must reproduce them.
- `app.test.ts` — 34 Discourse cases run on every engine (most port several related operations; one skips
  pg-mem, see discourse-6) plus 2 engine-specific GAP pins, each labelled **SUPPORTED** or **GAP**, and each also
  asserting the answer Discourse itself gives for the seed.
- `bugs.test.ts` — 11 bugs as minimal reproductions plus 5 controls. Written as `it.fails`; all 11 are now fixed, so they run as plain `it`.

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/discourse
# → Test Files 2 passed (2) · Tests 234 passed (234)
```

`pnpm exec tsc --noEmit -p .` passes, but the repository's `tsconfig.json` does not include `src/fixtures/**`, so
it does not see this fixture. The fixture was also typechecked with a scratch tsconfig that extends the repo's
and includes `src/fixtures/discourse/*.ts` and `src/testing/*.ts` (clean).

## Source

`https://github.com/discourse/discourse` at commit **`b69b9c02e63f78d44c1598919081d0e6406abf4f`** (2026-12-04,
"FIX: Keep the typed end hour in the rich editor event block (#47324)"), shallow sparse clone. Schema: the
"== Schema Information" annotations of `app/models/{topic,post,user,user_option,category,topic_user,user_action,
notification,tag,topic_tag,post_custom_field,topic_custom_field,post_reply,post_action,bookmark,topic_embed}.rb`.
Query code read: `lib/post_creator.rb` (`create`, `before_create_tasks`, `set_reply_info`, `update_topic_stats`,
`track_latest_on_category`, `track_topic`), `app/models/topic.rb` (`next_post_number`, `reset_highest`,
`reset_all_highest!`, `recalculate_like_counts!`), `app/models/post.rb` (`reply_to_post`,
`reply_notification_target`, `reply_ids`, `create_reply_relationship_with`, `save_reply_relationships`,
`recalculate_like_counts!`, `public_posts_count_per_day`), `lib/post_destroyer.rb` (`perform_delete`,
`make_previous_post_the_last_one`, `clear_user_posted_flag`, `remove_associated_replies`,
`remove_associated_notifications`, `trash_user_actions`, `recover`), `lib/topic_view.rb` (`filter_posts_near`,
`filter_posts_paged`, `get_sort_order`, `has_deleted?`), `lib/topic_query.rb` (`default_results`, `new_filter`,
`unread_filter`, `prioritize_pinned_topics`, `apply_ordering`), `app/models/topic_user.rb` (`change`,
`create_missing_record`, `track_visit!`, `auto_notification`, `update_last_read`, `update_post_action_cache`),
`app/models/category.rb` (`subcategory_ids`, `with_ancestors`, `height_of_ancestors`, `depth_of_descendants`,
`update_stats`, `find_by_slug_path`), `app/models/concerns/{positionable,trashable,has_custom_fields}.rb`,
`app/models/tag.rb` + `lib/discourse_tagging.rb` (`tag_topic_by_names`, `update_topic_counts`, `top_tags`, tag
search), `app/models/user_action.rb` (`log_action!`, `remove_action!`, `stats`, `stream`,
`last_action_in_topic`), `lib/post_action_creator.rb` (`create_post_action`), `app/models/post_action.rb`
(`update_counters`), `app/queries/notification/feed.rb` (`counted_rows`, `Counts`, `page`, `menu`),
`app/models/notification.rb` (`prioritized`, `read`, `mark_posts_read`, `purge_old!`), `app/models/user.rb`
(`normalize_username`, `username_available?`, `find_by_username`, `bump_last_seen_notification!`),
`app/models/user_search.rb`, `lib/search.rb` (`posts_query`, `user_search`), `app/models/bookmark.rb`,
`app/services/{post,topic}_bookmarkable.rb` (`cleanup_deleted`), `lib/bookmark_query.rb` (`list_all`),
`app/jobs/regular/update_username.rb` (`update_notifications`, `update_post_custom_fields`),
`app/models/post_timing.rb` (`record_new_timing`), `app/models/topic_view_item.rb` (`add`),
`app/models/topic_embed.rb` (`topic_id_for_embed`), `app/models/theme.rb` (`user_selectable_count`).

## The slice

| Discourse table | Model | Hard structure it carries |
| --- | --- | --- |
| `users` | `dc_users` | `username_lower` (Discourse's own case-folded key, UNIQUE), Unicode usernames, bigint `seen_notification_id` |
| `user_options` | `dc_user_options` | PK = `user_id`; `theme_ids integer[]` |
| `categories` | `dc_categories` | tree (`parent_category_id`, max nesting 3), `position`, `UNIQUE (COALESCE(parent_category_id, -1), name)`, denormalized counts, definition topic |
| `topics` | `dc_topics` | Trashable (`deleted_at`), counters (`highest_post_number`, `posts_count`, `reply_count`, `like_count`, `views`, `word_count`), pinning, archetype (regular/PM), `external_id UNIQUE WHERE NOT NULL` |
| `posts` | `dc_posts` | `UNIQUE (topic_id, post_number)`, `reply_to_post_number`, post types (whisper/small action), Trashable, counters, long `raw`/`cooked` |
| `post_replies` | `dc_post_replies` | composite key `(post_id, reply_post_id)` — the reply graph |
| `post_actions` | `dc_post_actions` | likes/flags; manual `deleted_at` + review dates; partial unique indexes |
| `topic_users` | `dc_topic_users` | per-user topic state, `UNIQUE (user_id, topic_id)`, `notification_level` ints |
| `user_actions` | `dc_user_actions` | 5-column UNIQUE over nullable columns |
| `notifications` | `dc_notifications` | bigint ids, `data` JSON queried with `->>`, read/high_priority booleans |
| `tags` / `topic_tags` | `dc_tags` / `dc_topic_tags` | `lower(name)` expression unique index; pivot with two unique indexes; counts |
| `post_custom_fields` / `topic_custom_fields` | `dc_post_custom_fields` / `dc_topic_custom_fields` | EAV (name/value text), array-valued fields, partial unique per name |
| `bookmarks` | `dc_bookmarks` | polymorphic `(bookmarkable_type, bookmarkable_id)`, `UNIQUE (user_id, type, id)`, reminders |
| `topic_embeds` | `dc_topic_embeds` | `embed_url string(1000) UNIQUE`, `lower(embed_url)` index |

## Patterns → modeling → status

| Pattern (Discourse feature) | How it is modelled here | Status |
| --- | --- | --- |
| Integer/bigint `id` PKs, `ORDER BY id` | uuid = decimal id **and** an `integer()` `id` column | SUPPORTED |
| AUTO_INCREMENT / sequences | `max(id) + 1` (`nextId`) | **GAP** (same as wordpress-16) |
| bigint ids (notifications/bookmarks past 2^31, up to 2^53 − 1) | `integer()` (bigint column on PG/MySQL) | SUPPORTED |
| ids beyond 2^53 | zero-padded 20-digit `text()` key + BigInt in the app | **GAP** (no bigint type) |
| `UNIQUE (topic_id, post_number)`, `UNIQUE (user_id, topic_id)`, `(post_id, reply_post_id)` | compound unique indexes; natural-key uuid for the id-less `post_replies` | SUPPORTED (error class differs per engine) |
| `Topic.next_post_number` (`max` incl. trashed, `UPDATE … RETURNING`), counters `+ 1` | `includeDeleted().aggregate(max)`, `patch()` with `inc()` (returns the row) | SUPPORTED sequentially |
| PostCreator's `Post.transaction` around the counter UPDATE | queued saves in `orm.transaction`; `patch` inside it only on PG/MySQL | **GAP** (+ Mongo non-atomic flush: **BUG** discourse-8 (fixed)) |
| Hot counters under concurrency (`reads = reads + 1`, `views = views + 1`) | `patchWhere(…, { reads: inc(1) })` | **GAP** — lost updates on reference/IDB/PG/MySQL |
| Trashable (`default_scope where(deleted_at: nil)`, `with_deleted`, `recover!`) | `softDelete: { field: "deleted_at" }`, `includeDeleted()`, `restore()` | SUPPORTED (marker typed as `deletedAt`: osticket-10) |
| Partial unique indexes (`WHERE name = 'notice'`, `WHERE deleted_at IS NULL AND …`) | not declared; existence check in the app | **BUG** discourse-1 (fixed) |
| `UNIQUE … WHERE external_id IS NOT NULL` | plain unique (NULLs distinct everywhere) | SUPPORTED |
| 5-column unique over nullable columns (`user_actions`) | compound unique; NULL parts unconstrained on every engine | SUPPORTED |
| Case-insensitive usernames (`username_lower`, NFC + downcase) | Discourse's own shadow column, unique | SUPPORTED |
| `lower(name)` / `COALESCE(parent, -1)` / `lower(embed_url)` expression indexes | `name_lower` / `parent_key` / `embed_url_lower` shadow columns | **GAP** |
| Unique long text keys on MySQL (`embed_url string(1000)`) | `text({ unique: true })` | **BUG** discourse-2 (fixed) (255-char prefix) |
| Reply graph (`Post#reply_ids` recursive CTE, `count = 1`) | one `inList` query per level + `groupBy` | **GAP** (no recursive query) |
| Category tree (`subcategory_ids`, `with_ancestors`, nesting validator) | one query per level | **GAP** (cheap: max_category_nesting ≤ 3) |
| `Positionable#move_to`, `position ||= count` | `patchWhere` range + `inc(±1)`, `patch` | SUPPORTED |
| `find_by_slug_path` (slug under parent / `IS NULL`) | chained lookups with `isNull` | SUPPORTED |
| TopicView stream (sort_order, OFFSET/LIMIT, near a post, whispers, trash) | `sort`/`slice`, `lt`/`gte` windows, `inList(post_type)` | SUPPORTED |
| `ORDER BY @(post_number - N)`, `ORDER BY (high_priority AND NOT read) DESC, …`, `reminder_at ASC` (NULLS LAST on PG) | nearest-neighbour pair / bucket queries | **GAP** (no ORDER BY expression / NULLS LAST) |
| `last_seen_at DESC NULLS LAST` | `sort("last_seen_at", true)` (DESC already puts NULLs last) | SUPPORTED |
| TopicQuery latest: pinned first, `bumped_at DESC` ties, OFFSET paging, category + subcategories | two queries as Discourse does; `id DESC` tie-break; `page()` agrees | SUPPORTED |
| TopicQuery unread/new (`tu.last_read_post_number < topics.highest_post_number`, LEFT JOIN + COALESCE) | user's topic_users + `inList` + JS compare; anti-join `notInList` | **GAP** (no join / cross-table compare) |
| `TopicUser.change` (update_all, create if 0 rows; RecordNotUnique race) | `patchWhere` count → `save`; unique index refuses the race | SUPPORTED |
| `update_last_read` (`LEAST`/`GREATEST`/`CASE` SET over a join) | prior reads + one `patch` of `cond`/`cmp`/`add`/`coalesce` | SUPPORTED |
| Boolean `update_all` (`read: true`, `posted = false`, `liked = …`) | read + save (`updateAllBoolean`) | SUPPORTED via workaround — `patchWhere` is **BUG** discourse-4 (fixed) on SQLite |
| Like counts (`COUNT(*) … deleted_at IS NULL`, `SUM(posts.like_count)`), `liked = EXISTS(…)` | `count()`, `aggregate(sum)`, semi-join | SUPPORTED |
| Revive a trashed post action (`with_deleted.where.not(deleted_at: nil)…first` → `recover!`) | filter + `patch(…, { deleted_at: unset() })` | SUPPORTED |
| `reset_highest` / `reset_all_highest!` (MAX/COUNT/SUM(COALESCE) per topic, `MAX(created_at)`) | `aggregate`/`groupBy`; newest post via sorted read | SUPPORTED (MAX of a date: **BUG** discourse-10 (fixed)) |
| `Category.update_stats` (GROUP BY category, `COUNT(*) FILTER (WHERE created_at >= …)`) | `groupBy` + one `count()` per window | SUPPORTED |
| Tags: `tag_topic_by_names`, `update_topic_counts`, `starts_with(LOWER(name), …)`, `top_tags` | `inList(name_lower)`, pivot diff, semi-join + `groupBy`, ci `startsWith`, `sort` | SUPPORTED (name order on PG: **BUG** discourse-11 (fixed)) |
| EAV custom fields: preload (arrays from repeated names), `upsert_custom_fields`, `save_custom_fields`, `create_singular` | `inList` + JS fold, `upsert()`, transaction of removes/saves, check-then-insert | SUPPORTED |
| ORDER BY a custom field `::integer` | parseInt + sort in JS | **GAP** (no CAST; text order is wrong) |
| UserAction log/remove/stats/stream (`find_by(target_post_id: nil)`) | `isNull`, `groupBy`, `sort`/`slice` | SUPPORTED |
| Notification::Feed counts (`GROUP BY type, high_priority, read, id > seen`), keyset `page`, `bump_last_seen` | `groupByMany` with a `cmp` key, `page()`, conditional `patch` | SUPPORTED (raw group keys: **BUG** discourse-5 (fixed)) |
| `purge_old!` (`rank() OVER (PARTITION BY user_id ORDER BY id DESC)`) | per-user sorted read + `remove()` | SUPPORTED (`windowed()` can't run on pg-mem) |
| `data::jsonb ->> 'display_username'` filters | `embedded()` dotted paths | SUPPORTED except pg-mem (**BUG** discourse-6 (fixed)) |
| `data = data::jsonb || jsonb_build_object(…)` | read + rewrite + save | **GAP** (no dotted-path update) |
| Polymorphic bookmarks (`bookmarkable_type/id`), `for_user_in_topic` LEFT JOINs | two plain columns; one semi-join per type | SUPPORTED |
| Pending reminders, `clear_reminder!` (NULLing dates), `cleanup_deleted` (DELETE … USING) | `lte` + `isNull`, `unset()`, semi-joins + `remove()` | SUPPORTED (no delete-by-filter: **GAP**) |
| Reports `GROUP BY date(created_at)` over date ranges | `between` + `groupByExpr(dateToString)` | SUPPORTED (near-epoch dates on Mongo: **BUG** discourse-9 (fixed)) |
| Search (tsvector, `ts_rank`, `unaccent`, ILIKE) | ci `includesText` + title semi-join, recency order | **GAP** (no full text; ASCII-only folding) |
| UserSearch (exact `username_lower`, then `LIKE 'term%'` escaped) | `eq`, `startsWith` (literal `_`) | SUPPORTED |
| Unicode (emoji ZWJ, flags, CJK, RTL, combining marks), 30,000-char posts | `text()` | SUPPORTED < 64 KB of UTF-8 (MySQL: **BUG** discourse-7 (fixed)) |
| `UserOption.where(theme_ids: [id])` (exact `integer[]`), `ANY(theme_ids)` | `size(1)` + `contains` | SUPPORTED via workaround — `eq(array, [id])` is **BUG** discourse-3 (fixed) |
| Money / DECIMAL | — | not applicable: Discourse's slice has no decimal columns (floats only for `percent_rank`/`score`) |

## Findings

### Bugs (reproduced in `bugs.test.ts`; each was run once as a plain `it` and fails for the stated reason)

**Status:** every bug below is **FIXED** in this release unless its row says otherwise; each row says what changed (C1, C2, … name the cross-fixture bug cluster the fix belongs to; the same cluster recurs across fixtures). Their repros in `bugs.test.ts` now run as plain `it` and assert the fixed behaviour.

| id | Severity | Engines | What happens (Discourse context) | What should happen / suspected cause |
| --- | --- | --- | --- | --- |
| discourse-1 **FIXED** | high | reference, SQLite, IndexedDB, pg-mem, Postgres, MySQL (Mongo correct) | A partial unique index (`IndexDecl.where`) is enforced as a full unique index. Declaring `post_custom_fields (post_id) UNIQUE WHERE name = 'notice'` makes a post with a notice unable to hold any other custom field; `post_actions` idx_unique_flags `WHERE deleted_at IS NULL AND disagreed_at IS NULL AND deferred_at IS NULL AND type IN (3,4,7,8)` refuses a re-flag after a rejected flag. Same root cause as wordpress-9. | Enforce uniqueness only over rows matching `where` (Postgres/SQLite `CREATE UNIQUE INDEX … WHERE`, a filtered check in the reference/IDB/MySQL), or refuse the declaration. `src/core/Backend.ts` (IndexSpec: "skip without loss of correctness" is false for unique), `src/backends/util/unique.ts:25` (`uniqueKeySets` ignores `where`), `src/backends/sql/SqlBackend.ts:980`, `src/backends/sqlite/SQLiteBackend.ts:146-152`. **Fixed (C12):** A partial unique index holds its key only on the rows its `where` matches, on every engine (native `WHERE` on SQLite/Postgres, `CASE WHEN` key parts on MySQL/pg-mem, a check in the write transaction on IndexedDB); an inexpressible predicate is refused at `ready()`. |
| discourse-2 **FIXED** | medium | MySQL | **New.** A unique index over a `text()` column is created with a `(255)` key prefix, so two different values sharing their first 255 characters collide ("Duplicate entry"). `topic_embeds.embed_url` is `string(1000) UNIQUE`: importing two articles whose URLs differ only in a long query string fails. | Uniqueness over the whole value (VARCHAR(n) from `text({ length })` when it fits the key limit, or a unique index on a stored hash). `src/backends/sql/dialect.ts:137-163` (`MYSQL_PREFIXED_TYPES`/`MYSQL_INDEX_PREFIX` applied to unique indexes too). **Fixed (C34):** A MySQL unique index over a text-backed column also keys `CAST(UNHEX(SHA2(col, 256)) AS BINARY(32))`, so it enforces the whole value. |
| discourse-3 **FIXED** | medium | reference, IndexedDB, pg-mem, Postgres, MySQL vs SQLite, Mongo | **New.** `eq(arrayField, [3])` (whole-array equality) matches nothing on the reference/IDB/PG/MySQL (`left === right` on arrays) but the exact row on SQLite/Mongo; `neq` likewise splits. `Theme#user_selectable_count` (`UserOption.where(theme_ids: [id]).count`) is 0 or 1 depending on the store. Documented as "still open" in QUERY_SURFACE.md, but nothing refuses it. | One semantics (exact array equality) or a loud error. `src/expressions/nodes.ts:68`, `src/repository/Repository.ts:859-864` (rewrite skips array comparands). **Fixed (C35):** Array and subdocument equality is exact, ordered and type-exact on every engine (`jsonEqual`); `inList` on an `array()` field means the `or` of the member `eq`s. |
| discourse-4 **FIXED** | medium | SQLite | `patch`/`patchWhere` setting a `boolean()` throws "Provided value cannot be bound to SQLite parameter 1". Notification.read / mark_posts_read / read_types, TopicUser `posted`/`liked` — Discourse's most frequent writes. Same root cause as magento-9 / redmine-8 / osticket-6. | Bind booleans as 0/1 as `save()` does. `src/backends/sqlite/SQLiteBackend.ts:650,661` (`setFieldsExpr`/`patchDataExpr`). **Fixed (C3):** SQLite/D1 send a boolean in a set-based write through `json(?)`, so `json_set` stores a JSON boolean, as `save()` does. |
| discourse-5 **FIXED** | medium | SQLite, MySQL (booleans and computed booleans → 0/1), Postgres (integers → strings) | Group keys are raw driver values: Notification::Feed's `GROUP BY notification_type, read, id > seen_notification_id` yields `[2, 0, 0]` on SQLite/MySQL and `['2', false, false]` on Postgres vs `[2, false, false]`. The computed-key facet (`cmp(...)` as a key) is new; the rest is wordpress-6 / redmine-2 / osticket-8. | Decode group keys by the property/expression type. `src/backends/sql/SqlBackend.ts:573`, `src/backends/sqlite/SQLiteBackend.ts:244`. **Fixed (C4):** The Repository decodes every group key to the field's runtime type (number, boolean, `Date`, codecs decoded) on every engine; computed keys take their expression's result type. |
| discourse-6 **FIXED** | low | pg-mem | **New facet of wordpress-10.** `eq`/`inList` on a dotted path into `embedded()` is pushed down as `("data"::jsonb #> '{display_username}') = ?::jsonb`, which pg-mem fails to parse (`gt` works; live Postgres fine). Jobs::UpdateUsername's `data::jsonb ->> 'display_username' = :old`. | Emit an operator pg-mem parses (`->`/`->>`), or decline push-down there. `src/backends/sql/dialect.ts:170` (`postgresDialect.jsonExtract`). **Fixed (C14):** Postgres JSON paths compile to `->` chains, which pg-mem parses. |
| discourse-7 **FIXED** | high | MySQL | `text()` is a 65,535-byte TEXT: a 32,000-character Chinese post (96 KB) — inside Discourse's default `max_post_length` (32,000; admins may raise it to 150,000) — is refused ("Data too long for column 'raw'"). Same root cause as wordpress-4 / redmine-5 / osticket-7. | LONGTEXT (or honour `text({ length })`). `src/backends/sql/dialect.ts:126` (`MYSQL_TYPES.text`). **Fixed (C2):** MySQL `text()` is `LONGTEXT`. |
| discourse-8 **FIXED** | high | Mongo | `orm.transaction` is not atomic: PostCreator's topic counter bump lands although the post insert in the same transaction hits UNIQUE (topic_id, post_number) and the transaction throws (per-collection bulkWrites). Same root cause as osticket-3. | All-or-nothing (pre-check unique keys, or a session transaction), or refuse `transaction()`. `src/backends/mongo/MongoBackend.ts:503-505`. **Fixed (C5):** A Mongo persist of several records is one multi-document transaction on a replica set, and is undone on failure on a standalone server (`MongoRestoreError` if the undo fails). |
| discourse-9 **FIXED** | low | Mongo | **New.** Date bucketing (`dateToString`, `month`, …) throws "Unsupported conversion from int to date in $convert" when a `date()` within ±24.8 days of 1970-01-01 is in the set: small epoch-ms numbers are stored as BSON int32 and `$toDate` rejects int. One such `users.date_of_birth` (discourse-cakeday's birthday lists group by month/day) breaks the query for everyone. | Store dates as long/Date, or `$toLong` before `$toDate`. `src/backends/mongo/MongoBackend.ts:824,828`. **Fixed (C37):** Mongo date parts compile to `{ $toDate: { $toLong: x } }`. |
| discourse-10 **FIXED** | medium | reference, IndexedDB | `max(field("created_at"))` is 0 (hydrated `Date`s dropped as non-numbers): `Topic.reset_highest`'s `last_posted_at = MAX(created_at)` would become 1970. Same root cause as redmine-1. | Reduce over stored values. `src/repository/QueryCollection.ts` (`aggregate` fallback over `fetchAll()`), `src/expressions/aggregateReduce.ts:19` (`numericValues`). **Fixed (C9):** Aggregates without push-down reduce the stored rows with `reduceAggregatePlan` (dates as epoch ms, codecs in stored form). |
| discourse-11 **FIXED** | medium | live Postgres | Text order follows the database collation: tags sorted by name put "featured" before "feature-request" (code-point order everywhere else) — /tags, the tag chooser, `top_tags`' `tag_name ASC` tie-break, any keyset cursor over names. Same root cause as wordpress-1 / redmine-6. | Code-point order (e.g. `COLLATE "C"`). `src/backends/sql/SqlBackend.ts:1054` (`orderClause`), `postgresDialect.createTable`. **Fixed (C1):** Postgres declares every text-backed column `text COLLATE "C"` (created, added or retyped), so sorts, ranges, keyset pages and MIN/MAX follow code-point order; tables from an earlier release need the ALTER in docs/UPGRADING.md. |

Also hit, not re-pinned: `softDelete: { field: "deleted_at" }` is typed as `deletedAt` (osticket-10 / wordpress-13), so
the seed and the trash path cast; `upsert(…, { setOnInsert: { uuid } })` ignores the uuid on SQLite/Mongo
(wordpress-5), so `upsert_custom_fields` rows are never read back by uuid; `UniqueConstraintError` is only raised by
the reference/SQLite (magento), so the port checks "the write was refused" rather than the error class; Mongo needs
`await orm.ready()` before the first write (redmine-4).

### Gaps (pinned in `app.test.ts` with the workaround that works)

| id | Severity for Discourse | Missing | Workaround pinned / cost |
| --- | --- | --- | --- |
| discourse-12 | high | Joins / cross-table column comparison. TopicQuery's unread/new filters (`tu.last_read_post_number < topics.highest_post_number` in a LEFT JOIN, `COALESCE(tu.notification_level, …)`) are the core of every topic list; also `for_user_in_topic`, `update_stats`, tag counts, `update_post_action_cache`, `public_posts`. | Load the user's topic_users, then the topics (`inList`), compare in JS; anti-joins as `notInList`. One extra round trip per joined table; IN-lists grow with the data. |
| discourse-13 | high | Atomic set-based update inside a transaction on write-batching engines: `next_post_number`'s `UPDATE … RETURNING` inside `Post.transaction` (refused there; works on PG/MySQL — pinned both ways). No row lock / advisory lock (DistributedMutex). | Read-modify-write `save()`s queued in `orm.transaction`: atomic on commit, no isolation against a concurrent poster. |
| discourse-14 | high | Atomic increments everywhere: `inc()` is read-modify-write on the reference, IndexedDB, Postgres and MySQL (documented), so concurrent `reads = reads + 1` / `views = views + 1` lose updates (5 → 1 on the reference; 2 seen on live Postgres). | None portable; pinned: reference loses, SQLite counts all 5. |
| discourse-15 | medium | Recursive queries: `Post#reply_ids` (up to 1000 levels), `Category.subcategory_ids`, `with_ancestors`, `height_of_ancestors`/`depth_of_descendants`. | One query per level (+ a `groupBy` for "replies to exactly one post"). |
| discourse-16 | medium | ORDER BY an expression / NULLS LAST: the notification menu (`(high_priority AND NOT read) DESC, …`), BookmarkQuery (`reminder_at ASC` = NULLS LAST on PG), `get_sort_order` (`@(post_number - N)`), tag search (exact match first). | Bucketed / nearest-neighbour queries concatenated in JS; paging across the seams by hand. |
| discourse-17 | medium | Expression (and case-insensitive) unique indexes: `lower(tags.name)`, `COALESCE(parent_category_id, -1), name`, `lower(embed_url)`. The natural declaration silently under-constrains (top-level duplicate categories accepted; "Bug" next to "bug"). | Shadow columns (`name_lower`, `parent_key`, `embed_url_lower`) maintained by every write path. |
| discourse-18 | medium | Full-text search (tsvector, `ts_rank_cd`, `unaccent`) and Unicode case folding (ci matching is ASCII-only, documented): "über" doesn't find "Über". | ci `includesText` + title semi-join, recency order; no relevance; Unicode folding needs a folded shadow column or a JS scan. |
| discourse-19 | medium | CAST over EAV text: `ORDER BY custom_fields.vote_count::integer` (topic voting), Feed's `substring(data->>'x' …)::bigint`. Text order puts "9" before "12". | parseInt and sort in JS; the list can't be paged in the database. |
| discourse-20 | low | Dotted-path JSON update (`data = data::jsonb || jsonb_build_object(…)` in UpdateUsername). | Read each matching notification, rewrite `data` in JS, save (one write per row). |
| discourse-21 | low | Delete by filter (`delete_all` on post_replies, notifications, `DELETE … USING` bookmark cleanup). | Query + `remove()` per row, one flush. |
| discourse-22 | low | AUTO_INCREMENT / sequences (every insert's id). | `max(id) + 1`; racy without a lock (same as wordpress-16). |
| discourse-23 | low | A bigint type beyond 2^53. Discourse's ids never get there (notifications passed 2^31 on large sites, hence bigint), but `integer()` would silently round. | Zero-padded 20-digit `text()` key, BigInt in the app. |

Not findings, but worth knowing: a relation names one model, so the polymorphic `bookmarkable` stays a
`(type, id)` pair with the type in every lookup; `notInList` matches NULL/missing values (documented) where SQL's
`NOT IN` doesn't — wherever the port uses it the column is non-null or the NULL-inclusive answer is the one
Discourse's LEFT JOIN gives (`categories.read_restricted IS NOT TRUE` for uncategorized PMs); Discourse
already keeps `username_lower`/`name_lower` shadow columns, so case-insensitive *usernames* port without a gap;
`windowed()` (the direct port of `purge_old!`'s `rank() OVER`) cannot run on pg-mem at all (it throws "OVER clause
is not implemented" instead of falling back); and pg-mem returns no rows for `"reminder_at" IS NOT NULL AND
"reminder_at" <= $1` over an indexed column (each half alone works; live Postgres is right) — an emulator bug, so
`pending_reminders` leaves out the redundant `IS NOT NULL`.

## Operation index

`app.test.ts` (SUPPORTED unless marked): PostCreator reply (next_post_number, reply info, counters, post_replies,
topic_users, user_actions) · UNIQUE (topic_id, post_number) race · GAP PostCreator transaction (+ natural port
refused on the reference / working on Postgres) · TopicView stream / paged / near / has_deleted? / reply_to_post ·
GAP get_sort_order · GAP Post#reply_ids · PostDestroyer trash + recover (+ reset_highest) · Topic.reset_all_highest!
· TopicUser.change / track_visit! / auto_notification + unique race · TopicUser.update_last_read · GAP TopicQuery
unread/new · TopicQuery#list_latest (pinned, ties, category, keyset) · GAP category recursion + nesting validator ·
Positionable#move_to + find_by_slug_path · GAP COALESCE(parent, -1) unique · Category.update_stats · GAP
lower(name) tag unique · tag_topic_by_names + update_topic_counts + search + top_tags · HasCustomFields (preload,
upsert, save, create_singular) · GAP ORDER BY custom field ::integer · UserAction log/remove/stats/stream ·
likes and flags · GAP concurrent counters (reference vs SQLite) · Notification::Feed counts/page/bump/read/purge
· GAP prioritized menu · UpdateUsername notifications (pg-mem skipped) + GAP nested update · bookmarks ·
GAP BookmarkQuery NULLS LAST · users + UserSearch · GAP search · public_posts_count_per_day · Unicode + 30,000-char
posts · bigint ≤ 2^53 − 1 · GAP ids > 2^53 · TopicEmbed lookup + Theme#user_selectable_count.

## Takeaway

Discourse's entity surface ports cleanly and agrees across seven engines: post numbering under a composite unique
key, reply relationships and their counters, trash and recovery with full counter recomputation, per-user topic
state (including the LEAST/GREATEST/CASE `update_last_read` as one patch of value expressions), the latest list with
pinning and tied bump dates, category positions and slug paths, tags, EAV custom fields, user actions, likes and
flags, the notification feed's grouped counts and keyset pages, polymorphic bookmarks, username identity and user
search, reports, Unicode and bigint ids. What Discourse leans on that the library cannot express is **joins** (its
unread/new lists compare columns of two tables), **recursive CTEs**, **ORDER BY expressions / NULLS LAST**,
**expression indexes**, **full-text search**, and — for correctness under load — **atomic increments and set-based
updates inside transactions**. The bugs that would bite a Discourse deployment first are **discourse-1** (its
partial unique indexes can't be declared without refusing valid data on six engines), **discourse-7** (long CJK
posts refused on MySQL), **discourse-8** (half-applied transactions on Mongo), **discourse-4** (marking
notifications read throws on SQLite) and the new **discourse-2** (long unique URLs collide on MySQL) and
**discourse-3** (whole-array equality answers differently per engine).
