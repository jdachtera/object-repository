# Ghost on object-repository

A realism fixture: the data layer of [Ghost](https://github.com/TryGhost/Ghost) (publishing, members,
newsletters, Stripe MRR, email batching, comments) ported to this ORM and replayed on every engine the
harness runs (in-memory reference, SQLite, IndexedDB, Postgres via pg-mem, live Postgres 16, live MySQL 8,
live Mongo). It answers one question for an application author: **can Ghost's database be rebuilt on this
library, and where does it break?**

- `models.ts` — `defineGhostModels(orm)`: the 20 ported tables and the modeling decisions; `objectId()` /
  `objectIds()` mint Ghost-shaped ObjectId keys.
- `seed.ts` — a small deterministic site (staff, tags incl. an internal `#feature` and a Unicode name, posts
  and pages in every status with tied publish times, posts_meta, members imported in the same second,
  labels, newsletters incl. a paid-only and an archived one, Stripe subscriptions in two currencies with
  their MRR events, offers, settings, a comment thread with tombstones).
- `services.ts` — Ghost's query code ported onto the models (slug generation, eager-loading ordered
  relations, NQL relation filters as semi-joins, settings, MRR stats, the newsletter audience, batch
  locking…), each function naming the Ghost function it stands for.
- `app.test.ts` — 27 Ghost operations (most port several related calls), each labelled **SUPPORTED** or
  **GAP**, run with `onEveryEngine` and also held to the answer Ghost itself gives for the seed.
- `bugs.test.ts` — 10 bugs as minimal reproductions (written as `it.fails`; all fixed now, so plain `it`), each confirmed failing as a plain `it`
  for the stated reason.

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/ghost
# → Test Files 2 passed (2) · Tests 180 passed (180)
```

`pnpm exec tsc --noEmit -p .` passes, but the repository's `tsconfig.json` does not include `src/fixtures/**`.
The fixture was also typechecked with a scratch tsconfig that extends the repo's and adds
`src/fixtures/ghost/*.ts` and `src/testing/*.ts` (clean).

## Source

`https://github.com/TryGhost/Ghost` at commit **`b7214070d59f11083ff8c1ace978f02ef12dc3eb`** (2026-12-06,
"Changed signing keys to check keys in start instead of create (#33578)"), shallow sparse clone. Schema:
`ghost/core/server/data/schema/schema.ts` and `schema/default-settings/default-settings.json`. Query code
read: `server/models/post.js` (filterTransforms `primaryTag`/`primaryAuthor`/`publishedForPublic`/
`postsByDefault`, `filterRelations`, `tags`/`authors` relations, `orderDefaultOptions`, `orderDefaultRaw`,
`orderRawQuery`, `onSaving` tag dedupe + posts_meta handling, `findOne`, `countRelations`),
`models/relations/authors.js` (`matchAuthors`, `reassignByAuthor`, `primary_author`), `models/tag.js`
(`countRelations.posts`, `destroy`), `models/base/plugins/generate-slug.js`, `models/settings.js` (`format`,
`parse`, `edit`, `populateDefaults`), `models/member.js` (`filterRelations`, label `onSaving`, `searchQuery`,
`orderRawQuery`, `newsletters`/`labels` relations), `models/label.js` (`findCandidatesByName`),
`models/newsletter.js` (`getNextAvailableSortOrder`, order), `models/comment.js`
(`getDisplayableCommentIdsQuery`, `countRelations.replies`/`direct_replies`, pinned ordering),
`services/comments/comments-controller.js`, `services/members/members-api/repositories/member-repository.js`
(`create`, `getSubscribeOnSignupNewsletters`, `destroy`, `bulkEdit`/`#bulkEditChunk`, `linkSubscription`),
`members-api/repositories/linked-subscription.ts` (`getMRR`, `subscriptionRow`), `members-api/members-api.js`
(EmailSuppressedEvent handler), `services/stats/mrr-stats-service.js` (`getCurrentMrr`, `fetchAllDeltas`,
`getHistory`), `services/email-service/batch-sending-service.js` (`#selectPreparationAudience`,
`createBatch`, `#lockBatch`, `updateStatusLock`, `#markBatchProcessed`, `getBatchMembers`),
`email-service/email-segmenter.js` (`getMemberFilterForSegment`), `email-service/recipient-preparation.ts`
(`selectPreparationCandidates`), `email-service/newsletter-email-event-storage.js` (`handleDelivered`/
`handleOpened`/`handlePermanentFailed`), `services/email-analytics/lib/queries.ts` (`aggregateEmailStats`,
`aggregateMemberStats(Batch)`), `services/posts/post-scheduling.js` (`publishNow`),
`frontend/helpers/prev_post.js` (`buildApiOptions`).

## The slice

20 tables: Ghost's publishing core, the members/newsletter/Stripe side, email batching and comments. That is
more than the suggested 8–15, because the hard structures are spread across all four areas.

| Ghost table | Model | Hard structure it carries |
| --- | --- | --- |
| `posts` | `gh_posts` | ObjectId PK, its own `uuid` column, LONGTEXT lexical/html/plaintext, status/type/visibility, nullable `published_at`, `UNIQUE (slug, type)`, `(type, status, updated_at)` index |
| `posts_meta` | `gh_posts_meta` | 1:1 side table, `post_id UNIQUE`, filterable as a LEFT JOIN |
| `tags` / `posts_tags` | `gh_tags` / `gh_posts_tags` | `slug UNIQUE`, internal `#` tags; ordered m2m with `sort_order` + pivot id tie-break, primary tag |
| `users` / `posts_authors` | `gh_users` / `gh_posts_authors` | ordered m2m, primary author, reassign-on-delete |
| `settings` | `gh_settings` | key/value rows, `key UNIQUE`, typed-as-text values, `group`, comma-list `flags` |
| `members` | `gh_members` | `uuid`/`transient_id`/`email` UNIQUE, status enum, counters, nullable `email_open_rate`, `(created_at, id)` order |
| `labels` / `members_labels` | `gh_labels` / `gh_members_labels` | `name UNIQUE` (case-insensitive on MySQL), ordered pivot |
| `newsletters` / `members_newsletters` | `gh_newsletters` / `gh_members_newsletters` | `sort_order`, paid-only visibility, archived status; relation ordered by the target's column |
| `members_stripe_customers` / `members_stripe_customers_subscriptions` | `gh_members_stripe_customers` / `gh_members_stripe_customers_subscriptions` | `customer_id` / `subscription_id` UNIQUE, money in integer cents + currency, `mrr` |
| `members_paid_subscription_events` | `gh_members_paid_subscription_events` | signed `mrr_delta`, the MRR history |
| `offers` | `gh_offers` | `code` UNIQUE, nullable UNIQUE `stripe_coupon_id`, amount vs percent discounts |
| `emails` / `email_batches` / `email_recipients` | `gh_emails` / `gh_email_batches` / `gh_email_recipients` | `post_id UNIQUE`, batch status lock, nullable event timestamps, six compound indexes |
| `comments` | `gh_comments` | two-level tree (`parent_id` + `in_reply_to_id`), status tombstones, `pinned_at` |

## Patterns → modeling → status

| Pattern (Ghost feature) | How it is modelled here | Status |
| --- | --- | --- |
| 24-char ObjectId primary keys, app-minted; `ORDER BY id` = creation order; audience `id < email.id` | `uuid` = the ObjectId hex (`generateId: objectIds(...)` on the manager); `sort("uuid", true)`, `lt("uuid", emailId)` | SUPPORTED (keyset `page()` over it: **BUG ghost-1** (fixed) on Mongo) |
| Ghost's own `uuid` columns (members.uuid UNIQUE = unsubscribe-link key) | renamed `ghost_uuid` | **GAP** ghost-16 (declaring `uuid`: **BUG ghost-3** (fixed)) |
| `created_at`/`updated_at` (snake_case) | explicit `date()` fields stamped by the app; now `timestamps: { createdAt: "created_at", updatedAt: "updated_at" }` | **GAP** ghost-16 (timestamp names fixed since) |
| LONGTEXT lexical / mobiledoc / html / plaintext, Unicode (ZWJ, CJK, RTL, combining marks) | `text()` | SUPPORTED < 64 KB (**BUG ghost-4** (fixed) MySQL) |
| `posts_tags` / `posts_authors` ordered m2m (`sort_order`, then pivot id) | explicit pivot model; `sort("sort_order").sort("uuid")` + `getMany` | SUPPORTED |
| `primary_tag` / `primary_author` (serialize: tags[0] if public; filter: pivot `sort_order:0` + public) | `serializePost`; semi-join on the pivot's sort_order 0 row | SUPPORTED (Ghost's own filter/serialize inconsistency after a tag delete reproduced) |
| Ordered m2m as `relationToMany` (alternative) | stored uuid array keeps order on every engine; `inList("tags.slug", …)` relation filter | SUPPORTED (no first-element filter; empty match: **BUG ghost-2** (fixed)) |
| NQL relation filters (`tag:[a,b]`, `label:`, `subscribed:true`, `primary_tag:`) + enforced/default filters | NQL translated in the app to builders; relations → semi-joins (`inList`/`notInList` of ids) | SUPPORTED (one round trip per relation; IN-lists grow with the data — ghost-12) |
| Content API browse: `published_at DESC, updated_at DESC, id DESC`, limit/page, `meta.pagination.total` | `sort()` chain, `slice()`, `count()` | SUPPORTED |
| prev/next post (`published_at:<='…'` to the second, `slug:-x`, `in="primary_tag"`) | `lte`/`gt` on epoch ms, `neq`, semi-join | SUPPORTED |
| Admin posts `ORDER BY CASE status …, CASE … published_at END DESC, …` | one query per CASE bucket, offset split by hand | **GAP** ghost-11 |
| `generateSlug` (-2/-3 probes, protected slugs, Unicode) + `UNIQUE (slug, type)` | `count()` probes; compound unique index | SUPPORTED |
| posts_meta 1:1, upsert, "no row" = NULL in filters | own model, `upsert(eq("post_id"))`, anti-join | SUPPORTED |
| Tag counts `count.posts` (public: published only) | semi-join + `groupBy("tag_id", countDistinct)` | SUPPORTED |
| Tags `order=count.posts DESC` | counts, then sorted in the app | **GAP** ghost-12 |
| Post tag edit (ci dedupe, create, reorder) + Tag.destroy detach | queued pivot rewrite in `orm.transaction` | SUPPORTED |
| `reassignByAuthor` (UPDATE … WHERE post_id IN … in a transaction) | read, then queued saves/removes in `orm.transaction` | SUPPORTED (`patchWhere` inside it: **GAP** ghost-18) |
| Scheduling `publishNow` + edit-collision detection (`updated_at` must match) | `patch(id, set, { where: and(status, updated_at) })` | SUPPORTED |
| Settings: `key UNIQUE`, typed text values, `populateDefaults`, edit-if-changed, `flags` "PUBLIC,RO" | model + `parseSetting`; `includesText("flags", "PUBLIC")` | SUPPORTED |
| Member create: labels matched case-insensitively, first-wins dedupe, slugged new labels, signup newsletters, one transaction | JS ci match over candidates; queued writes in `orm.transaction` | SUPPORTED |
| `labels.name` / `members.email` UNIQUE under MySQL `_ci`; accent-insensitive member search | exact unique (accepts "vip" next to "VIP"); shadow `name_lower` column works | **GAP** ghost-14 |
| Members browse: label/status/subscribed filters, `name/email LIKE` search, `created_at DESC, id DESC` ties, offset pages | semi-joins, ci `includesText`, `slice()` | SUPPORTED (ASCII folding only) |
| `ORDER BY email_open_rate IS NOT NULL DESC, email_open_rate` (NULLS LAST) | DESC native; ASC as non-null + null queries | **GAP** ghost-11 |
| `bulkEdit` addLabel / unsubscribe / removeLabel, chunked transactions | per-chunk `orm.transaction`, existing-pivot diff | SUPPORTED |
| Member destroy: cancel subs (`upsert` by `subscription_id`, `mrr_delta: -mrr`), ON DELETE CASCADE / SET NULL | `upsert`; cascades queued by the app in a transaction | SUPPORTED (no FK actions, no delete-by-filter: **GAP** ghost-17) |
| `linkSubscription`: getMRR in cents (yearly ÷12 floor, forever % coupon), add-or-edit by unique `subscription_id`, typed events, member → paid | `tx.repository(...)` reads + writes in `orm.transaction` | SUPPORTED (outer repository stale afterwards: **BUG ghost-6** (fixed)) |
| Money: integer minor units + currency; MRR `SUM(mrr) GROUP BY plan_currency`; history `GROUP BY DATE(created_at), currency` of signed deltas | `integer()`; `groupBy`; `groupByMany([dateToString(…), field("currency")])` | SUPPORTED (exact on every engine) |
| Offers: `code` UNIQUE, nullable UNIQUE `stripe_coupon_id`, redemption counts | unique (absent values distinct everywhere); `groupBy("offer_id")` | SUPPORTED |
| Newsletters: next `sort_order`, order with ties, member's newsletters by `newsletters.sort_order` | sorted queries; pivot ids + target sort | SUPPORTED |
| Email audience: `newsletters.id + email_disabled:0 + recipient filter + paid-only + segment + id < email.id`, `id DESC`, dedupe | semi-joins + `lt("uuid", …)` | SUPPORTED |
| `createBatch` (batch + recipients in one transaction), `updateStatusLock` (FOR UPDATE + allowed statuses), `markBatchProcessed` | `orm.transaction`; guarded `patch(…, { where: inList("status", …) })`; `patchWhere` | SUPPORTED (the guard is atomic only on backends with `patchMany` — SQLite, Mongo; documented) |
| Event storage `UPDATE … WHERE x_at IS NULL` (first event wins) | `patch(id, …, { where: isNull(x_at) })` | SUPPORTED |
| `aggregateMemberStatsBatch`: `JOIN emails`, `SUM(CASE WHEN opened_at IS NOT NULL …)`, `UPDATE … CASE id …` | semi-join on tracked email ids, filtered `groupBy` counts, one patch per member | SUPPORTED via workaround (`sum(cond(cmp(date)))`: **BUG ghost-7** (fixed); joins: ghost-12) |
| Suppression → `email_disabled: true` | `save()` of the boolean | SUPPORTED (`patch()` of a boolean: **BUG ghost-5** (fixed) SQLite) |
| Comments: displayable set via `WITH RECURSIVE` (tombstones kept for visible descendants) | one query per level up the tree | **GAP** ghost-13 |
| Comments: `count__replies` / `count__direct_replies`, replies `created_at ASC` | `groupBy("parent_id")` over `notInList("status", …)` | SUPPORTED |
| Comments: `CASE WHEN status = 'published' THEN pinned_at END DESC` | pinned-published query + the rest | **GAP** ghost-11 |
| Nullable `dateTime` / `integer` columns written as NULL | absent + `unset()`; `isNull()` | **GAP** ghost-15 |
| Ids beyond 2^53, DECIMAL | — | not applicable: Ghost has no integer ids (ObjectIds compare as fixed-width hex) and keeps money in integer cents |
| Soft delete | — | not applicable: Ghost hard-deletes; deleted comments are status tombstones that stay displayed, which `softDelete` (hidden by default) doesn't model |
| Polymorphic references (`members_created_events.attribution_type/id`) | — | outside the slice |

## Findings

### Bugs (reproduced in `bugs.test.ts`; each was run once as a plain `it` and fails for the stated reason)

**Status:** every bug below is **FIXED** in this release unless its row says otherwise; each row says what changed (C1, C2, … name the cross-fixture bug cluster the fix belongs to; the same cluster recurs across fixtures). Their repros in `bugs.test.ts` now run as plain `it` and assert the fixed behaviour. ghost-16 is a gap, partly closed by C47 (see its row).

| id | Severity | Engines | What happens (Ghost context) | What should happen / suspected cause |
| --- | --- | --- | --- | --- |
| ghost-1 **FIXED** | high | Mongo | **New.** Keyset `page()` over a sort that includes `uuid` (`.sort("created_at", true).sort("uuid", true)` — Ghost's members `created_at DESC, id DESC`, or the audience's `id DESC`) returns duplicate rows and skips others: three members imported in the same second page as [m7,m6,m5] [m1,m2,m3] [m1,m2] (m4 never). `page()` appends `uuid ASC`; Mongo's sort object is built with `Object.fromEntries`, so the second `_id` key overwrites the first's direction in place → Mongo sorts `_id ASC` while the cursor seeks `_id <`. Also `.sort("x").sort("x", true)` sorts DESC on Mongo, ASC elsewhere. | Honour the first occurrence of a repeated sort key (drop later duplicates), as SQL's `ORDER BY` does. `src/backends/mongo/MongoBackend.ts` `findOptions`. **Fixed (C45):** MongoBackend keeps the first occurrence of a repeated sort key. |
| ghost-2 **FIXED** | medium | Mongo | **New.** A relation-path filter on a `relationToMany` whose target side matches nothing (`eq("tags.slug", "podcast")` before the tag exists — a theme's `{{#get "posts" filter="tag:podcast"}}`) is rewritten by the library into an `or()` with no terms, which Mongo rejects: "$or argument must be a non-empty array" (`list`, `count`, `patchWhere`). An explicit `or()`/`and()` with no terms fails the same way. Every other engine returns [] / 0. | Compile an empty `$or` to "match nothing" and an empty `$and` to "match all" (or have `preprocessWhere` emit a false predicate). `MongoBackend.ts` `or()`/`and()` visitor; `Repository.ts` `preprocessWhere`. **Fixed (C46):** On Mongo an empty `and()` compiles to `{}` and an empty `or()` to a match-nothing filter. |
| ghost-3 **FIXED** | medium | all (differently) | **New.** `define()` accepts a property named `uuid` — Ghost's members.uuid / posts.uuid / newsletters.uuid. On Postgres/MySQL/pg-mem provisioning fails (`orm.ready()` rejects: 'column "uuid" specified more than once' / "Duplicate column name 'uuid'"); on the reference, SQLite, IndexedDB and Mongo the property silently becomes the identity. | Refuse the reserved name at `define()` with a clear error (or support mapping the identity to another field). `RepositoryManager.define`; `dialect.ts` `columnDefs`. **Fixed (C47):** `define()` refuses reserved property names (`uuid`, `_extra`, `_id`, `_version`, `_deleted`, `_fieldVersions`, any case; `.` or a leading `$`). |
| ghost-4 **FIXED** | high | MySQL | `text()` is TEXT (65,535 bytes): a 100 KB lexical document is refused ("Data too long for column 'lexical'"). Ghost's lexical/mobiledoc/html/plaintext and `emails.html` are LONGTEXT. Same root cause as wordpress-4 / discourse-7. | LONGTEXT (or honour `text({ length })`). `dialect.ts` `MYSQL_TYPES.text`. **Fixed (C2):** MySQL `text()` is `LONGTEXT`. |
| ghost-5 **FIXED** | medium | SQLite | `patch`/`patchWhere` setting a `boolean()` throws "Provided value cannot be bound to SQLite parameter 1" — Ghost's suppression handler `update({ email_disabled: true })`, archiving an offer (`active: false`). Same root cause as discourse-4 / magento-9. | Bind booleans as 0/1, as `save()` does. `SQLiteBackend.ts` `setFieldsExpr`/`patchDataExpr`. **Fixed (C3):** SQLite/D1 send a boolean in a set-based write through `json(?)`, so `json_set` stores a JSON boolean, as `save()` does. |
| ghost-6 **FIXED** | high | all 7 | **New.** After a transaction commits writes made through `tx.repository(...)`, the outer repository's `get()` returns the pre-transaction instance from its identity map; saving that instance (an Admin edit of the member's note) writes the stale fields back, because the dirty diff is taken against the baseline the change feed did refresh. linkSubscription flips a member to `paid` in a transaction; the next member edit reverts them to `free`. | Refresh or evict the cached instance when a change event for its uuid arrives (the handler already refreshes the baseline). `Repository.ts` constructor's `backend.changes(...)` handler. **Fixed (C28):** Cached instances adopt writes committed through another Repository (a three-way merge that keeps local edits), and SQL transaction scopes announce their events only after COMMIT. |
| ghost-7 **FIXED** | medium | reference, IndexedDB | `sum(cond(cmp(field("opened_at"), ">", 0), 1, 0))` — the port of `SUM(CASE WHEN opened_at IS NOT NULL THEN 1 ELSE 0 END)` — is 0: the in-memory reduce evaluates value expressions over hydrated `Date`s (unordered against numbers), while SQLite/pg-mem/Postgres/MySQL/Mongo push it down over the stored epoch ms and count right. Every member's open rate would be 0%. Same root cause as redmine-1 / discourse-10; new facet (comparisons in value expressions). | Reduce over stored rows. `QueryCollection.ts` `aggregate`/`groupByKeys` fallback over `fetchAll()`. **Fixed (C9):** Aggregates without push-down reduce the stored rows with `reduceAggregatePlan` (dates as epoch ms, codecs in stored form). |
| ghost-8 **FIXED** | medium | SQLite, Mongo | `upsert(…, { setOnInsert: { uuid } })` inserts under a newly minted id: a setting / subscription row whose ObjectId the application minted (and that other rows reference) can't be found by it. Same root cause as wordpress-5. | Keep a caller-supplied uuid on the native-upsert path. `Repository.ts` `upsert`. **Fixed (C6):** Native upsert builds its insert like `createInstance` + `save`: it keeps the caller's uuid and `createdAt`, fills defaults, and checks `required`. |
| ghost-9 **FIXED** | medium | live Postgres | Text `ORDER BY` follows the database collation: labels (`Label.orderDefaultOptions` `name ASC`) come back "Ärzte, beta, Import 2024-02, import-legacy, VIP" vs "Import 2024-02, VIP, beta, import-legacy, Ärzte" on every other engine. Same root cause as wordpress-1 / discourse-11. | Code-point order (e.g. `COLLATE "C"`). `SqlBackend.ts` `orderClause`. **Fixed (C1):** Postgres declares every text-backed column `text COLLATE "C"` (created, added or retyped), so sorts, ranges, keyset pages and MIN/MAX follow code-point order; tables from an earlier release need the ALTER in docs/UPGRADING.md. |
| ghost-10 **FIXED** | high | Mongo | `orm.transaction` is not atomic: a member signup whose insert fails on `email` UNIQUE still writes its members_labels / members_newsletters rows (orphans). Same root cause as discourse-8 / osticket-3. | All-or-nothing, or refuse `transaction()`. `MongoBackend.ts` `persist`. **Fixed (C5):** A Mongo persist of several records is one multi-document transaction on a replica set, and is undone on failure on a standalone server (`MongoRestoreError` if the undo fails). |

### Gaps (pinned in `app.test.ts` with the workaround that works)

| id | Severity for Ghost | Missing | Workaround pinned / cost |
| --- | --- | --- | --- |
| ghost-11 | high | ORDER BY a value expression and NULLS FIRST/LAST control. Ghost's Admin posts list (`CASE status …`, `CASE WHEN status != 'draft' THEN published_at END DESC`), members `email_open_rate IS NOT NULL DESC`, comments `CASE WHEN status = 'published' THEN pinned_at END DESC`. | One query per bucket (+ a count per bucket) and LIMIT/OFFSET split by hand; keyset paging across the seams is the application's job. |
| ghost-12 | medium | Joins: ordering or filtering by another table's column/aggregate. Tags `order=count.posts`, posts `order=email.open_rate` (`emails.opened_count * 1.0 / emails.email_count`), aggregateMemberStatsBatch's `JOIN emails`, and every NQL relation filter (tags, labels, newsletters, posts_meta). | Semi-joins (`inList`/`notInList` of ids, one round trip per relation; IN-lists grow with the site), aggregates computed then sorted in the app (not pageable in the database). |
| ghost-13 | medium | Recursive queries. Comments' displayable set is a `WITH RECURSIVE` walk up `in_reply_to_id`/`parent_id`. | One query per level (cheap: Ghost threads are two levels deep, but reply chains via `in_reply_to_id` can be longer). |
| ghost-14 | medium | Case-/accent-insensitive collation. On MySQL (Ghost's production database) `labels.name`, `members.email`, `tags.slug` uniques are case-insensitive and `name LIKE '%angstrom%'` finds "Ångström"; the library's unique/equality are exact and `caseInsensitive` folds ASCII only (documented). | Lower-cased shadow column carrying the unique index (every write path must maintain it); Unicode folding in the app over a full scan. |
| ghost-15 | medium | Nullable scalars: `date()`/`integer()` refuse `null`; Ghost writes NULL to `published_at`, `email_open_rate`, `*_at` event columns. | Leave absent, clear with `unset()`, query with `isNull()`; the model type says `Date`/`number` where the value may be `undefined`, and `{ …row, published_at: null }` can't be saved. |
| ghost-16 **PARTLY FIXED** | low | Fixed identity name `uuid` (Ghost has its own `uuid` columns) and camelCase-only `timestamps` (Ghost uses `created_at`/`updated_at`, and relies on `updated_at` for collision detection). | Rename to `ghost_uuid`; declare the timestamps as `date()`s and stamp them in every save and patch. **Partly fixed (C47):** `define()` now refuses a property named `uuid` (and the other reserved names) instead of mis-provisioning it; the identity name itself is unchanged (still a gap). `timestamps` takes the names since: `{ createdAt: "created_at", updatedAt: "updated_at" }`. |
| ghost-17 | low | Foreign-key actions (ON DELETE CASCADE / SET NULL) and delete-by-filter. Member destroy cascades to five tables and nulls `comments.member_id`; Tag.destroy detaches posts_tags; bulk unsubscribe deletes pivots. | Load the rows and `remove()`/`save()` each inside `orm.transaction`. |
| ghost-18 | low | Set-based update inside `transaction()` on write-batching engines (reference, IndexedDB, Mongo): `patchWhere` is refused there (works on SQL). reassignByAuthor's `UPDATE posts_authors … WHERE post_id IN (…)`. Same as discourse-13. | Read, then queue `save()`s — atomic on commit, not isolated against a concurrent writer. |

Not findings, but worth knowing:

- **pg-mem's `LIKE` does not match across newlines** (`'x\nneedle y' LIKE '%needle%'` is false there; live
  Postgres is right). Ghost's `plaintext` is full of newlines, so the long-text case searches `html`. An
  emulator quirk, not the library's; pg-mem also doesn't roll back a failed transaction (as other fixtures note).
- A conditional `patch(…, { where })` is a single atomic `UPDATE … WHERE` only on backends with `patchMany`
  (documented; SQLite and Mongo) — on the reference, IndexedDB, Postgres and MySQL, Ghost's `updateStatusLock`
  and edit-collision check are read-then-write, so two workers can both claim a batch (the race nextcloud-10
  pins; not re-pinned here).
- `notInList` matches absent values (documented); the port only uses it on non-null columns or where Ghost's
  LEFT JOIN gives the same answer (`meta_title:null` must include posts without a meta row — it does).
- The ordered many-to-many tables are explicit pivot models, exactly as in Ghost's schema; `relationToMany`
  (whose stored id array is ordered) covers the read side but not the pivot's own id/payload or a
  "first element" filter.

## Operation index

`app.test.ts` (SUPPORTED unless marked): Content API posts.browse (tag semi-join, ties, page 2, ordered
tags/authors, primary_tag) · prev_post/next_post (+ in=primary_tag / primary_author) · GAP admin posts
ORDER BY CASE · generateSlug + UNIQUE (slug, type) · long Unicode lexical/html/plaintext · posts_meta 1:1
(upsert, LEFT JOIN anti-join) · GAP tags order=count.posts (counts SUPPORTED) · post tags edit + Tag.destroy ·
reassignByAuthor · post scheduling + collision detection · relationToMany ordered m2m (alternative) · settings
(populateDefaults, edit, PUBLIC flags, group) · MemberRepository.create (labels, newsletters) · GAP
case-/accent-insensitive unique and search · members browse (NQL, subscribed, search, ties, page) · GAP
email_open_rate NULLS LAST · members bulkEdit · member destroy (cancel + cascades + MRR) · linkSubscription
(getMRR in cents, events) · MRR stats (totals + daily history) · offers · newsletters (sort_order, member
newsletters) · email batching (audience, batches, status lock, processed_at) · email analytics (first event
wins, email/member stats, suppression) · GAP comments thread (recursive tombstones, reply counts, pinned
order) · GAP nullable columns · GAP column naming (`uuid`, snake_case timestamps).

## Takeaway

Ghost's data layer ports cleanly and agrees across seven engines: ObjectId keys and the ordering Ghost
derives from them, ordered many-to-many pivots with primary tag/author semantics, the Content API's filtered
and paged browse, slug generation under a compound unique key, posts_meta, settings, member signup with
case-insensitive label reuse, bulk member edits, Stripe linking and MRR in integer cents (exact everywhere),
offers, newsletters, the newsletter audience and batch locking, email analytics and comment counts. What
Ghost leans on that the library cannot express is **ORDER BY expressions / NULLS LAST** (its admin lists),
**joins** (every NQL relation filter becomes a semi-join round trip), **recursive queries** (comment
tombstones), **MySQL's case-/accent-insensitive collation**, and **nullable columns**. The bugs that would
bite a Ghost deployment first are **ghost-6** (a committed transaction undone by the next save through the
outer repository — on every engine), **ghost-1** (members/posts pagination duplicating and skipping rows on
Mongo), **ghost-4** (long posts refused on MySQL) and **ghost-10** (half-applied signups on Mongo), followed
by the new **ghost-2** (a filter on a tag that doesn't exist crashes on Mongo) and **ghost-3** (Ghost's own
`uuid` columns break table creation on SQL).
