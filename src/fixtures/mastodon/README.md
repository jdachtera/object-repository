# Mastodon on object-repository

A realism benchmark in the style of [`docs/QUERY_SURFACE.md`](../../../docs/QUERY_SURFACE.md): the hardest part
of Mastodon's schema rebuilt on this library's public API, and the application's own data-layer operations
replayed on every engine (in-memory reference, SQLite, IndexedDB, pg-mem, live Postgres, live MySQL 8, live Mongo)
through `src/testing/engines.testutil.ts`.

- **Source:** https://github.com/mastodon/mastodon at commit `230877f62396a1fdc0b0f71fa6fd56a0f56e1ef8`
  (2026-12-04, "Remove `errors.429` from unused ignores (#42150)"; shallow, sparse clone). Schema: `db/schema.rb`.
  Query code read, and cited above each case: `lib/mastodon/snowflake.rb`, `app/models/status.rb`,
  `concerns/status/{threading_concern,visibility,safe_reblog_insert}.rb`, `concerns/paginable.rb`,
  `account.rb`, `concerns/account/{finder_concern,counters,interactions,mappings,search}.rb`, `account_stat.rb`,
  `status_stat.rb`, `follow.rb`, `follow_request.rb`, `favourite.rb`, `mute.rb`, `concerns/expireable.rb`,
  `notification.rb`, `concerns/notification/groups.rb`, `notification_group.rb`, `account_conversation.rb`,
  `conversation.rb`, `tag.rb`, `public_feed.rb`, `tag_feed.rb`, `home_feed.rb`, `account_statuses_cleanup_policy.rb`,
  `app/lib/{account_statuses_filter,hashtag_normalizer,feed_manager}.rb`, `app/lib/admin/metrics/measure/tag_servers_measure.rb`,
  `app/services/{post_status,process_hashtags,favourite,reblog,remove_status,block,notify,update_status}_service.rb`,
  `activitypub/process_status_update_service.rb`.
- **Files:** [`models.ts`](./models.ts) (`defineMastodonModels`, the id helpers `sid`/`snowflakeAt`, `nullable()`;
  modeling decisions in its header), [`services.ts`](./services.ts) (Mastodon's write paths: PostStatusService and
  the Status callbacks, ReblogService, Favourite/UnfavouriteService, NotifyService, follow!/unfollow!/request_follow!,
  Account::Counters, Status#increment_count!, Tag.find_or_create_by_names), [`seed.ts`](./seed.ts) (a small
  instance: 7 accounts local/remote/suspended/silenced, 13 statuses with a reply thread, reblogs, media, tags,
  a DM, follows, a pending request, favourites, notifications), [`app.test.ts`](./app.test.ts) (24 operations,
  SUPPORTED / GAP, plus one reference-only GAP pin), [`bugs.test.ts`](./bugs.test.ts) (11 bugs: reproductions
  written as `it.fails`, plus one type-level pin; all fixed now, so plain `it`, mastodon-2 asserting the decided
  refusal).
- **Run:**
  ```sh
  PG_URL=postgres://test:test@127.0.0.1:5432/test MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
  MONGO_URL=mongodb://127.0.0.1:27017 REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/mastodon
  ```
  Last run: `Test Files 2 passed (2) · Tests 160 passed (160)`.
  `pnpm exec tsc --noEmit -p .` is clean, but the repository's `tsconfig.json` does not include `src/fixtures/**`;
  the fixture was also typechecked (clean) with a tsconfig extending the repo's that includes
  `src/fixtures/mastodon/*.ts` and `src/testing/*.ts`. `pnpm run typecheck:fixtures` (tsconfig.fixtures.json,
  run in CI) is that config for every fixture; it is what checks mastodon-9's type-level regression test.

## The slice

16 tables (prefix `ma_`):

| Mastodon table | Why it is in the slice |
| --- | --- |
| `statuses` | snowflake `bigint` id, self references `in_reply_to_id` / `reblog_of_id`, `conversation_id`, visibility enum int, `deleted_at` soft delete + partial indexes, tri-state `local`, `ordered_media_attachment_ids bigint[]`, UNIQUE `uri` WHERE NOT NULL |
| `accounts` | snowflake id, local vs remote (`domain IS NULL`), UNIQUE `(lower(username), COALESCE(lower(domain), ''))`, `fields jsonb`, `also_known_as string[]`, nullable `suspended_at`/`silenced_at`/`moved_to_account_id`, tsvector search |
| `account_stats`, `status_stats` | counter caches maintained by `INSERT … ON CONFLICT DO UPDATE SET x = x + 1`, `GREATEST(last_status_at, ?)`, clamped decrements, `ORDER BY last_status_at DESC NULLS LAST` |
| `follows`, `follow_requests`, `blocks`, `mutes` | UNIQUE `(account_id, target_account_id)`, payload columns (`show_reblogs`, `notify`, `languages string[]`, `hide_notifications`, `expires_at`) |
| `favourites`, `mentions` | UNIQUE `(account_id, status_id)`, pagination by the join row's own id, `silent` flag |
| `notifications` | polymorphic `(activity_type, activity_id)`, `group_key`, `filtered`, partial index `WHERE filtered = false` |
| `tags`, `statuses_tags` | UNIQUE `lower(name)`, Unicode hashtags, `ORDER BY LENGTH(name)`; composite primary key `(tag_id, status_id)` |
| `conversations`, `account_conversations` | partial unique `parent_status_id`; `bigint[]` participant set in a unique key, `status_ids` array, `lock_version` |
| `media_attachments` | snowflake id, nullable `status_id` re-pointed by `update_all`, `json` file_meta |

Folded: `bookmarks` and `status_pins` (same shape as `favourites`), `conversation_mutes`, `polls`, `preview_cards`,
`users` (the account ↔ user split doesn't add a pattern here). Mastodon's home timeline lives in Redis (a sorted set
keyed by status id); the DB side of it (`FeedManager#populate_home`, `build_crutches`) uses the same queries as the
account/public timelines ported here.

## Patterns → modeling → status

| Pattern (Mastodon source) | How it is modeled | Status |
| --- | --- | --- |
| Snowflake `bigint` ids > 2^53 (`Mastodon::Snowflake.id_at`) | 19-digit zero-padded decimal `text()` (`sid`), uuid = id; BigInt arithmetic in the app | **GAP** (no int64; `integer()` silently collapses ids — pinned); the documented `scalar()` BigInt route → **BUG** mastodon-6 (fixed) |
| Paging by id: `paginate_by_max_id` / `paginate_by_min_id` / `to_a_paginated_by_id`, `page()` keyset | `lt`/`gt` + `sort("id", true)` on the padded id; `page()` | SUPPORTED |
| Time windows by id (`Snowflake.id_at(1.year.ago)..`, `id BETWEEN id_at(a) AND id_at(b)`) | `gte`/`between` on padded ids | SUPPORTED |
| `in_reply_to_id` / `reblog_of_id` / `conversation_id` self references | scalar FK columns, `inList` semi-joins (Mastodon's preloader does the same) | SUPPORTED |
| Thread context: recursive CTE with path order, depth, cycle guard, `promote_by!` | one query per level, path order in the app | **GAP** (no recursive query) |
| `deleted_at` soft delete (Discard), `default_scope kept`, `with_discarded`, `discard_with_reblogs` | `softDelete: { field: "deleted_at" }`, `includeDeleted()`, `patchWhere` (not narrowed by the live filter, like `unscoped`) | SUPPORTED (`remove()` takes no timestamp → `patch`; row type is `never` / marker typed `deletedAt` → **BUG** mastodon-9 (fixed)) |
| Partial indexes `WHERE x IS NOT NULL` (unique `uri`, `parent_status_id`, `shortcode`) | plain `unique` (NULL-distinct on every engine) | SUPPORTED via workaround; literal `where: isNotNull` → **BUG** mastodon-1 (fixed) (Mongo) |
| Partial indexes `WHERE deleted_at IS NULL`, `WHERE filtered = false` | `where: isNull(…)`, `where: eq(…, false)` | SUPPORTED (Mongo builds them, others skip) |
| `UNIQUE (lower(username), COALESCE(lower(domain), ''))`, `UNIQUE lower(name)` | shadow columns `acct_key`, `name_lower` | **GAP** (no expression / case-insensitive index) |
| Compound unique keys `(account_id, target_account_id)`, `(account_id, status_id)` | model-level unique index | SUPPORTED (error class differs per engine without `uniquePreCheck` — documented) |
| Composite primary key `statuses_tags (tag_id, status_id)` | uuid `"<tag_id>:<status_id>"` + unique index | SUPPORTED |
| Visibility enum ints, `distributable_visibility`, `list_eligible_visibility`, `not_direct` | `integer()`, `inList`/`neq` | SUPPORTED |
| `without_replies`: `reply = false OR in_reply_to_account_id = account_id` | `or(eq, eq(field(a), field(b)))` | SUPPORTED |
| Tri-state booleans (`local`, `discoverable`, `usable`, `listable`): `where(x: [true, nil])` | `nullable(boolean())`, `or(eq(true), isNull)` | SUPPORTED (no `nullable` option → **GAP**, cheap) |
| Nullable timestamps (`suspended_at`, `last_status_at`, `expires_at`, `edited_at`) and `DESC NULLS LAST` | `nullable(date())`; `sort(…, true)` puts nulls last | SUPPORTED (no `nullable` option → **GAP**) |
| Counter caches: `upsert … ON CONFLICT DO UPDATE SET x = x + 1, GREATEST(…)` | get-or-create + `patch({ x: inc(1), last_status_at: cond(…) })` | **GAP** (no upsert-with-increment; read-modify-write on memory/IndexedDB — pinned); `cmp(x, "=", null)` → **BUG** mastodon-4 (fixed) |
| Clamped decrement `[x - 1, 0].max` | `cond(cmp(field, ">", 0), sub(field, 1), 0)` setExpr | SUPPORTED |
| Polymorphic `notifications.activity_type/activity_id` + per-type preload | text columns, one `inList` per type, dispatch in the app | SUPPORTED |
| Grouped notifications (recursive CTE + LATERAL, per-group LIMIT 8, `array()` aggregate) | page walk in the app + `groupBy` + one query per group | **GAP** |
| `bigint[]` columns: `ordered_media_attachment_ids` (ordering!), `also_known_as`, `languages` | `array<string>()`, `push`/`pull`/`addToSet`, `contains`, `size`, `isNull` | SUPPORTED |
| `find_or_initialize_by(participant_account_ids: [...])` + array in a unique index | `participant_key` text column | **GAP**; `eq(array, [...])` → **BUG** mastodon-3 (fixed); array unique → **BUG** mastodon-2 (fixed) (Mongo) |
| Optimistic locking (`lock_version`, `StaleObjectError` retry) | `patch(…, { where: eq("lock_version", v) })` + retry | SUPPORTED (boolean in the patch → **BUG** mastodon-5 (fixed) on SQLite) |
| `jsonb` profile fields (array of objects with NULLs) | `embedded<AccountField[]>()` | SUPPORTED |
| Account search: tsvector + `ts_rank_cd` × reputation boost | OR'ed `includesText`/`startsWith`, ranking in the app | **GAP** (no FTS/rank; ASCII-only case folding — "ZOË" ≠ "Zoë", pinned) |
| `Tag.search_for`: `lower(name) LIKE 'x%' ORDER BY LENGTH(name), name` | `startsWith` on `name_lower`, `sort("name_length").sort("name")` | **GAP** (no ORDER BY expression → `name_length` shadow) |
| Unicode hashtags (HashtagNormalizer: NFKC, downcase, ASCII folding) | normalizer in JS, stored normalized | SUPPORTED |
| HAVING / ORDER BY count (`Tag.recently_used`) | `groupBy` + filter/sort in the app | SUPPORTED |
| `count('distinct accounts.domain')` ignoring NULL | `countDistinct("domain")` | SUPPORTED (repeated IN values on pg-mem → **BUG** mastodon-7 (fixed)) |
| Correlated `NOT EXISTS` on two columns, `LEFT JOIN … COALESCE(x, 0) < n` (cleanup policy) | id lists from the joined table, `notInList` | SUPPORTED |
| `update_all` (media re-pointing, `mentions … update_all(silent: true)`) | `patchWhere` | SUPPORTED (booleans on SQLite → **BUG** mastodon-5 (fixed)) |
| Transactions: PostStatusService, AuthorizeFollowService, BlockService | `orm.transaction` + tx-scoped repositories, `save()` only inside | SUPPORTED (Mongo partial commit on a unique violation → **BUG** mastodon-10 (fixed)) |
| `rescue RecordNotUnique` → find (Tag, Favourite races) | catch, re-query | SUPPORTED, but the refused row stays in `get()` → **BUG** mastodon-11 (fixed) |
| Long remote text, mixed scripts, emoji ZWJ, astral plane | `text()` | SUPPORTED below 64 KB; MySQL above → **BUG** mastodon-8 (fixed) |
| Decimals / money | not used by Mastodon (`tags.max_score` is a float trend score) | n/a |
| Conditional insert (`Status::SafeReblogInsert`: INSERT … SELECT … WHERE original live) | read the original, then insert | **GAP** (minor, a race window) |

## Findings

### Bugs (reproduced in `bugs.test.ts` with `it.fails`; each was run once as a plain `it` and failed for the stated reason)

**Status:** every bug below is **FIXED** in this release unless its row says otherwise; each row says what changed (C1, C2, … name the cross-fixture bug cluster the fix belongs to; the same cluster recurs across fixtures). Their repros in `bugs.test.ts` now run as plain `it` and assert the fixed behaviour. mastodon-2 is fixed as decided for C36: Mongo refuses the index rather than enforcing it per element, and its repro now asserts that refusal.

| id | Severity | Engines | What happens (Mastodon context) | What should happen / cause |
| --- | --- | --- | --- | --- |
| mastodon-1 **FIXED** | high | Mongo | A partial index declared `where: isNotNull("uri")` — the literal port of `index_statuses_on_uri` (UNIQUE uri WHERE uri IS NOT NULL), `index_conversations_on_uri`, `…_parent_status_id`, `index_media_attachments_on_shortcode` — is compiled with the query compiler to `{ uri: { $ne: null } }`, which Mongo refuses ("Expression not supported in partial index: $not"). `ready()` rejects, the index doesn't exist, and a second delivery of the same status (same URI) is stored. | Compile `isNotNull` in a partial filter as `{ $exists: true }` / `{ $type: [...] }` (the backend already does this for plain unique indexes). `MongoBackend.provisionIndexes` (MongoBackend.ts:250) → `isNull()` (MongoBackend.ts:634). Related: Mastodon's timeline partial indexes (`… OR in_reply_to_account_id = account_id`) can't be a Mongo partial filter at all; for a non-unique, performance-only index the backend could drop the predicate rather than fail provisioning. **Fixed (C13):** MongoBackend compiles `where` with its own partial-filter compiler (`isNotNull` becomes a `$type` list) and refuses by name what a partial index can't hold. |
| mastodon-2 **FIXED** | medium | Mongo | `index_unique_conversations` UNIQUE (account_id, conversation_id, participant_account_ids): on Mongo an index over an array is multikey, so uniqueness is per element — alice's second participant set in a conversation ([bob, frank] after [bob, carol]) is refused. The reference and every other engine compare the whole array. | Don't build a Mongo unique index over an `array()` field as multikey (refuse it loudly, or index a canonical serialization). **Fixed (C36):** MongoBackend refuses a unique index over an `array()` field at `define()` (`ready()` rejects naming the field and the `text()` workaround) instead of enforcing it per element; every other engine compares the whole array. |
| mastodon-3 **FIXED** | medium | SQLite, Mongo vs reference + IndexedDB, pg-mem, Postgres, MySQL | `eq("participant_account_ids", [ids])` (AccountConversation `find_or_initialize_by`): SQLite (JSON text equality) and Mongo (exact array match) find the row; the reference compares with `===` (object identity), so it and the other engines never match — elsewhere each DM creates a new conversation row. | One semantics everywhere (structural array equality, or refuse an array comparand). `compareJson` (nodes.ts:12). **Fixed (C35):** Array and subdocument equality is exact, ordered and type-exact on every engine (`jsonEqual`); `inList` on an `array()` field means the `or` of the member `eq`s. |
| mastodon-4 **FIXED** | medium | SQLite, Mongo | `cond(cmp(field("last_status_at"), "=", null), t, …)` (GREATEST over a NULL `account_stats.last_status_at`): reference true for null and absent; SQLite `(x = NULL)` is SQL-NULL → false for both; Mongo `$eq: ["$x", null]` is false for a missing field. A first post leaves `last_status_at` NULL. | Compile `= null` / `!= null` in value expressions as IS [NOT] NULL (and missing-as-null on Mongo). SQLiteBackend.ts:718, MongoBackend.ts:830. **Fixed (C29):** Value-expression comparisons with a null or missing operand follow the reference on every engine (`=`/`<=`/`>=` hold for two nulls, `!=` is the negation, `<`/`>` are false). |
| mastodon-5 **FIXED** | high | SQLite | Any `patch`/`patchWhere`/guarded `patch` carrying a boolean throws "Provided value cannot be bound to SQLite parameter N": `mentions.update_all(silent: true)` on edit, `Trends::StatusBatch` `update_all(trendable:)`, AccountConversation `unread`, tag review `listable: false`. (Same as zammad-7 / osticket-6, still present.) | Bind booleans as 0/1 as `save()` does. `SQLiteBackend.patch` / `patchMany` (SQLiteBackend.ts:273, 318). **Fixed (C3):** SQLite/D1 send a boolean in a set-based write through `json(?)`, so `json_set` stores a JSON boolean, as `save()` does. |
| mastodon-6 **FIXED** | high for this app | Postgres, MySQL, pg-mem | The documented BigInt route (`scalar()` with a bigint ↔ text codec) stores JSON text (`"0117…"` with quotes) but binds filter comparands raw: `eq("id", id)` finds nothing (Status.find) and `lt("id", max_id)` returns every row (paginate_by_max_id), while the reference, SQLite, IndexedDB and Mongo are right. (Same as zammad-9, still present.) | Encode comparands like the column, or store string scalars raw. `encodeValue` (dialect.ts:289) vs `compileCompare` (compile.ts:133). **Fixed (C22):** `=`/`!=`/`IN`/`NOT IN` on a `scalar()` column compare its JSON encoding; ranges, sorts and value expressions over it scan. |
| mastodon-7 **FIXED** | low (test engine) | pg-mem | `inList("id", [a, a, b, a])` — semi-joins built from `pluck`ed ids repeat (`Account.where(id: statuses.map(&:account_id))`) — returns one row per repeated value in `list()`, `count()` and aggregates (TagServersMeasure's account count 5 for 3 accounts). Live Postgres and every other engine return each row once. | A pg-mem defect; the library could dedupe IN values before binding (`inList`, builders.ts:53), which also shrinks the parameter list. **Fixed (C33):** IN lists are deduplicated before binding. |
| mastodon-8 **FIXED** | high | MySQL | A federated status over 64 KB (long-form articles from WriteFreely/Lemmy/raised-limit servers; StatusLengthValidator only limits local posts) fails with "Data too long for column 'text'" — the status is dropped. (Same as zammad-6 / osticket-7, still present.) | LONGTEXT for `text()` (or honour `text({ length })`). `MYSQL_TYPES.text` (dialect.ts:126). **Fixed (C2):** MySQL `text()` is `LONGTEXT`. |
| mastodon-9 **FIXED** | low (typing) | all | `Model<typeof repo>` (the README's way to name a model type) is `never` for any repository defined with `softDelete` or `timestamps` — every Mastodon status. And (9b) `softDelete: { field: "deleted_at" }` stores/reads `deleted_at` while the type says `deletedAt` (always undefined). Pinned with `@ts-expect-error`, not `it.fails` (a compile-time bug). | Infer through the intersection (`Model<R> = R extends Repository<infer P>` at Repository.ts:65 fails on `Repository<P & SoftDeleteProperties>`), and type the marker under its configured name (`SoftDeleteProperties`, RepositoryManager.ts:32). **Fixed (C20):** `Model<>` resolves for `timestamps`/`softDelete` repositories, and `softDelete: { field }` types the marker under that name (the `@ts-expect-error` pins were removed). |
| mastodon-10 **FIXED** | high | Mongo | ActivityPub Create in a transaction (conversation + status + mention) whose status hits the unique URI (two deliveries racing): the transaction throws, but the conversation row written before the status stays — an orphan whose `parent_status_id` points at nothing. Every other engine stores nothing. (Same as zammad-14 / osticket-3, still present.) | All-or-nothing on Mongo (a session transaction, or pre-check unique keys like the reference), or refuse `transaction()` there. Write-batching fallback (RepositoryManager.ts:284–296) + `MongoBackend.persist` (MongoBackend.ts:459). **Fixed (C5):** A Mongo persist of several records is one multi-document transaction on a replica set, and is undone on failure on a standalone server (`MongoRestoreError` if the undo fails). |
| mastodon-11 **FIXED** | medium | all (reference included) | After a refused `save()`+`persist()` (a racing duplicate favourite; the Tag/Favourite `rescue RecordNotUnique` paths), `get(uuid)` still returns the new instance from the identity map although the store never accepted it; a query for the same uuid returns nothing. A ghost favourite/status then drives counters and notifications. | Evict instances whose write failed, as `create()`/`queueCreate()` already do (`evictPendingCreates`); `Repository.persist` (Repository.ts:395) only evicts `pendingCreates`. **Fixed (C23):** A failed flush drops every instance it carried from the identity map (`PendingWrites`): `get()` returns null for a refused insert and re-reads a refused update. |

### Gaps (pinned in `app.test.ts`; each test keeps the working workaround green on every engine)

| Severity for Mastodon | Missing | Workaround pinned / cost |
| --- | --- | --- |
| high | **A 64-bit integer type.** Every status/account/media id is a snowflake above 2^53; `integer()` (a JS number, validator accepts unsafe integers) collapses two ids minted in the same millisecond. | 19-digit zero-padded decimal text everywhere (`sid`): string order = numeric order on every engine, so sort/range/keyset push down. The app pads every comparand and does id arithmetic in BigInt; 19-byte keys. The documented `scalar()` BigInt route is broken on SQL (mastodon-6). |
| high | **Atomic upsert-with-increment** (`ON CONFLICT DO UPDATE SET x = x + 1`) and atomic increments on every engine. | get-or-create + `patch(inc)`: two statements; on the in-memory store and IndexedDB `patch` is read-modify-write, so concurrent likes/follows lose updates (pinned on the reference: two concurrent `inc(1)` → +1). |
| medium | **Recursive queries** (thread context: ancestors/descendants with path order and depth). | One query per thread level; path order, depth and cycle guard in the app. Long threads cost one round trip per level. |
| medium | **Recursive/LATERAL grouping, per-group LIMIT, array aggregates** (grouped notifications, `/api/v2/notifications`). | Walk id-descending pages in the app until N groups, `groupBy` for counts, one query per group for the 8 sample accounts — reads are unbounded for an account with long groups. |
| medium | **Expression / case-insensitive unique indexes** (`lower(username), COALESCE(lower(domain), '')`, `lower(name)`). | Shadow columns maintained by the app (`acct_key`, `name_lower`). |
| medium | **Full-text search with ranking** (`to_tsvector`/`ts_rank_cd`) and Unicode case folding. | OR'ed substring/prefix filters, ranking in the app; "ZOË" doesn't find "Zoë" (pinned). |
| medium | **Whole-array equality and a unique key over an array** (`account_conversations.participant_account_ids`). | A joined-text `participant_key` column for the lookup and the unique key. |
| low | **Nullable scalars** (`nullable` option). | `nullable()` in models.ts wraps a factory in the exported `ScalarProperty` class (same as Zammad's). |
| low | **ORDER BY an expression** (`ORDER BY LENGTH(name)`). | `name_length` shadow column. |
| low | **Conditional insert** (`SafeReblogInsert`: INSERT … SELECT … WHERE original not deleted). | Read, then insert (race window). |
| low | **`remove()` with a timestamp** (one `discard_time` for a status and its reblogs). | `patch(id, { deleted_at })`. |

Semantics notes, not findings: `patchWhere`/`patch`/`upsert` on a soft-delete model are not narrowed by the live
filter (the docs promise it for reads only) — that is what `discard_with_reblogs`' `unscoped` needs, but a port of
`Status.where(id: ids).update_all(trendable: true)` (Trends::StatusBatch, default scope `kept`) must add
`isNull("deleted_at")` itself. Unique violations surface as a different error class per engine unless
`uniquePreCheck` is enabled (documented). The filter builders accept a `Date` comparand at runtime (folded to epoch
ms) but their signature (`ValueInput`) rejects it at compile time, so the port passes `.getTime()`. A
`relationToOne` names one model, so the polymorphic `activity` stays two columns (as in Mastodon). Also relevant to
Mastodon but not re-reproduced here: Puma and Sidekiq are separate processes on one database, so zammad-12 (a second
process's `get()`/`list()` stayed stale; now fixed by reading through) applied.

## Takeaway

Mastodon's relational core ports and agrees across seven engines: posting (status, conversation, mentions, tags
and media in one transaction, counters after commit), the account/public/tag timelines with max_id/since_id/min_id
paging over snowflake ids, the relationship maps, favourites and reblogs with their unique keys and clamped
counters, soft deletion of a status with its reblogs, follow requests, blocks and expiring mutes, polymorphic
notifications, the DM inbox with optimistic locking, Unicode hashtags, the cleanup policy's anti-joins, and edits.
What it can't express is a **64-bit integer** (worked around with padded text — which every Mastodon id needs),
**atomic upsert-increments**, **recursive queries** (thread context, grouped notifications), **expression/
case-insensitive unique keys**, **full-text search**, and **array equality/array unique keys**. The bugs that would
bite a real deployment first are **mastodon-1** (no unique URI index on Mongo — duplicate statuses from federation),
**mastodon-10** (half-written Creates on Mongo), **mastodon-8** (long federated posts lost on MySQL), **mastodon-5**
(boolean updates fail on SQLite), **mastodon-6** (the documented BigInt route can't be queried on SQL), and
**mastodon-11** (ghost rows after a refused insert, on every engine).

## Operation index

`app.test.ts` (SUPPORTED unless marked): PostStatusService + callbacks (conversations, carried-over reply account,
mentions, tags, media order, counters) · GAP 64-bit snowflake ids · GAP find_remote/find_local + lower() unique ·
Account scopes (local/remote, suspended/silenced, matches_username, dormant, by_recent_status NULLS LAST) · GAP
Account.search_for · profile fields/note/also_known_as · GAP AccountStat upsert-increment + GREATEST · GAP concurrent
increments (reference) · AccountStatusesFilter + Paginable · PublicFeed#get · TagFeed#get any/all/none · GAP status
context (ancestors/descendants) · relationship maps · favourite/unfavourite + favourites list · reblogs +
discard_with_reblogs · follow!/unfollow!/authorize!/reject! · BlockService + expiring mutes · Notification.browserable +
polymorphic targets · GAP grouped notifications · GAP AccountConversation add/remove_status · GAP
Tag.find_or_create_by_names + Tag.search_for · Tag.recently_used + TagServersMeasure · AccountStatusesCleanupPolicy ·
status edit (edited_at, media swap, silenced mentions) · long Unicode remote text.
