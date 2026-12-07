# WordPress on object-repository

A realism fixture: WordPress core's data layer ported to this ORM and replayed on every engine the
harness runs (in-memory reference, SQLite, IndexedDB, Postgres via pg-mem, live Postgres 16, live
MySQL 8, live Mongo). It answers one question for an application author: **can WordPress's database
be rebuilt on this library, and where does it break?**

- `models.ts` — `defineWordPressModels(orm)`: the ported tables and the modeling decisions.
- `seed.ts` — a small deterministic site (posts/pages/revisions/attachments/nav items, EAV meta, a
  category tree, tags, a nav menu, threaded comments in every moderation state, users with roles,
  options and transients).
- `app.test.ts` — 33 WordPress cases (most port several related operations), each labelled **SUPPORTED** or **GAP**, run with
  `onEveryEngine` and also held to the result WordPress itself returns for the seed.
- `bugs.test.ts` — 14 bugs as minimal reproductions (written as `it.fails`, plus two type-level `@ts-expect-error` pins; all fixed now, so plain `it` and no `@ts-expect-error`).

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/wordpress
# → Test Files 2 passed (2) · Tests 232 passed (232)
```

The repository's `tsconfig.json` does not include `src/fixtures/**`, so `pnpm exec tsc --noEmit -p .`
does not see this fixture. It was typechecked with a tsconfig that extends the repo's and includes
`src/fixtures/wordpress/*.ts` and `src/testing/*.ts` (clean; that is also what checks the
`@ts-expect-error` pins of the two type-level bugs).

## Source

`https://github.com/WordPress/wordpress-develop` at commit
**`e357882fbe27a65b3d3458bc0a19f4a46be7bd96`** (2026-12-05, "Tests: Cover `wp_image_matches_ratio()`").
Read: `src/wp-admin/includes/schema.php` (`wp_get_db_schema`), `src/wp-includes/class-wp-query.php`
(`get_posts`, `parse_search`, `parse_search_order`, `parse_orderby`), `class-wp-meta-query.php`
(`get_sql_for_clause`, `get_cast_for_type`), `class-wp-tax-query.php` (`get_sql_for_clause`),
`class-wp-comment-query.php` (status/type clauses, `fill_descendants`), `class-wp-user-query.php`
(role / role__in / role__not_in), `option.php` (`wp_load_alloptions`, `add_option`, `update_option`,
`delete_expired_transients`), `meta.php` (`add_metadata`, `update_metadata`, `update_meta_cache`),
`taxonomy.php` (`wp_insert_term`, `term_exists`, `wp_set_object_terms`, `_get_term_hierarchy`,
`_update_post_term_count`), `post.php` (`get_post_ancestors`, `wp_count_posts`, `wp_unique_post_slug`,
`wp_delete_post`), `comment.php` (`wp_update_comment_count_now`), `user.php` (`count_users`,
`username_exists`), `general-template.php` (`wp_get_archives`), `nav-menu.php`
(`wp_get_nav_menu_items`), `revision.php`, `src/wp-admin/includes/comment.php`
(`get_pending_comments_num`).

## The slice

Eleven of WordPress's blog tables — the ones its query classes join over — plus one table the port needs:

| WordPress table | Model | Notes |
| --- | --- | --- |
| `wp_posts` | `wp_posts` | posts, pages, revisions, attachments, nav-menu items in one table; trash = soft delete |
| `wp_postmeta` | `wp_postmeta` | EAV; `meta_value` longtext + app-maintained numeric shadow `meta_value_num` |
| `wp_users` | `wp_users` | + lower-cased `user_login_key` / `user_email_key` carrying the unique indexes |
| `wp_usermeta` | `wp_usermeta` | roles as PHP-serialized `wp_capabilities` |
| `wp_terms` | `wp_terms` | |
| `wp_term_taxonomy` | `wp_term_taxonomy` | `UNIQUE (term_id, taxonomy)`; `parent` = category tree; `count`; eager `term` relation |
| `wp_term_relationships` | `wp_term_relationships` | pivot with payload (`term_order`); uuid = composite PK `object_id:term_taxonomy_id` |
| `wp_termmeta` | `wp_termmeta` | |
| `wp_comments` | `wp_comments` | threading via `comment_parent`; moderation states; types |
| `wp_commentmeta` | `wp_commentmeta` | |
| `wp_options` | `wp_options` | `UNIQUE option_name`, `autoload`, transients |
| — | `wp_sequences` | the AUTO_INCREMENT stand-in (GAP) |

## Patterns → modeling → status

| Pattern (WordPress feature) | How it is modelled here | Status |
| --- | --- | --- |
| `bigint unsigned AUTO_INCREMENT` ids | uuid = decimal id **and** an `integer()` id column (sorting "10" < "9" as strings is wrong) | SUPPORTED for ids < 2^53 |
| AUTO_INCREMENT (`$wpdb->insert_id`) | `wp_sequences` counter row + `patch(…, { next_id: inc(1) })` | **GAP** — no sequence; read-back is a 2nd statement |
| ids beyond 2^53 / up to 2^64-1 | uuid string + zero-padded 20-digit text key for order/ranges | **GAP** — no bigint type; see bug wordpress-12 (fixed) |
| Composite PK `(object_id, term_taxonomy_id)` | natural-key uuid `"16:108"`; re-link = same record | SUPPORTED |
| `UNIQUE (term_id, taxonomy)` | compound unique index over two scalar columns | SUPPORTED (over a relation: bug wordpress-8 (fixed)) |
| `UNIQUE option_name` + `INSERT … ON DUPLICATE KEY UPDATE` | unique index + `upsert(eq("option_name"), { set, setOnInsert })` | SUPPORTED (uuid in setOnInsert: bug wordpress-5 (fixed)) |
| autoload IN (…) | `inList("autoload", […])` | SUPPORTED |
| transients: self-join `DELETE a, b … CONCAT/SUBSTRING … option_value < time()` | two-step: load timeouts, cast in JS, `remove()` pairs | **GAP** — no self-join / string fns / cast / set delete |
| `LIKE '\_transient\_%'` (esc_like) | `startsWith` (treats `_` literally) | SUPPORTED |
| Main loop `ORDER BY post_date DESC` + LIMIT/OFFSET + found_posts | `sort().sort("ID", true).slice()` + `count()`; keyset `page()` agrees | SUPPORTED |
| `wp_count_posts` GROUP BY post_status (+ UNION ALL readable rule) | `groupBy("post_status")` over an `or()` | SUPPORTED |
| Search `LIKE %term%` across 3 columns, `-term` exclusion | `includesText(…, { caseInsensitive })` in `or`/`and`/`not` | SUPPORTED (ASCII folding) |
| Search relevance `ORDER BY CASE WHEN … LIKE … END` | ranked in JS over the whole match set | **GAP** — no ORDER BY expression, no LIKE in value exprs |
| Unicode/accent-insensitive LIKE (utf8mb4_unicode_520_ci) | JS fold over candidates (or a folded shadow column) | **GAP** — case folding is ASCII-only |
| Case-insensitive `user_login` / `user_email` identity | lower-cased shadow columns with the unique index | **GAP** — no ci collation / ci unique |
| `post_date` (local) + `post_date_gmt` pairs, zero date | two `date()` fields; local stored "as if UTC"; zero date = absent | SUPPORTED |
| Archives `GROUP BY YEAR(post_date), MONTH(post_date)` | `groupByMany([year(…), month(…)])`, `groupByExpr`, `dayOfMonth` | SUPPORTED |
| `date_query` after/before/inclusive | `between` / `lt` / `gte` on epoch ms | SUPPORTED (Date comparand typing: bug wordpress-14 (fixed)) |
| Page tree: `post_parent`, `menu_order`, ancestors, `child_of` subtree, move, re-parent on delete | level-by-level `inList("post_parent")`, `patch`, `patchWhere` | SUPPORTED (no recursive CTE; WordPress also walks in PHP) |
| Revisions / attachments / nav items as `post_type` | one model, filtered by `post_type`; mime `LIKE 'image/%'` → `startsWith` | SUPPORTED |
| Trash / untrash / scheduled purge | `softDelete: { field: "trashed_at" }`, `restore()`, `includeDeleted()` + `remove({ hard })` | SUPPORTED (typing: bug wordpress-13 (fixed)) |
| EAV read `post_id IN (…) ORDER BY meta_id`, multi-valued keys, NULL `meta_key` | `inList` + `sort("meta_id")`; `isNull` | SUPPORTED |
| `add_metadata(unique)` / `update_metadata` / `delete_metadata` | count → save / `patchWhere` / list + `remove` | SUPPORTED |
| `WP_Meta_Query` nested AND/OR, `=`, `!=`, IN, NOT IN, LIKE, EXISTS, NOT EXISTS | semi-join per clause (meta query → IN / NOT IN list of post ids) | SUPPORTED (N round trips; no join) |
| meta `type => NUMERIC / DECIMAL` + `orderby meta_value_num` | numeric shadow `meta_value_num`, sorted on the meta side | **GAP** — no CAST, no sort by joined column |
| meta `type => DATE` (ISO values) | plain text range | SUPPORTED for zero-padded ISO values |
| Money / DECIMAL totals | integer cents | **GAP** — no decimal type; float sums differ (bug wordpress-11 (fixed)) |
| `wp_insert_term` / `term_exists` (terms ⋈ term_taxonomy) | two-step by slug → term_id IN | SUPPORTED |
| `get_terms` join + ORDER BY t.name, termmeta | eager `relationToOne` for the join, sort on the terms side | SUPPORTED |
| Many-to-many with payload + `term_order`, replace semantics | explicit pivot model, `sort("term_order")`, `getMany` keeps order | SUPPORTED |
| Per-term counts (`_update_post_term_count`), `pad_counts`, counter bump | `groupBy("term_taxonomy_id")` + `patch`; `countDistinct`; `inc` | SUPPORTED (integer group keys: bug wordpress-6 (fixed)) |
| Hierarchical categories, `include_children` | `_get_term_hierarchy` in JS over `tt.parent` | SUPPORTED |
| `WP_Tax_Query` IN / NOT IN / AND (`COUNT(1) … = N`) / EXISTS / nested | IN / NOT IN lists; AND = `groupBy("object_id")` filtered in the app (no HAVING) | SUPPORTED |
| Polymorphic `object_id` / nav item targets (`_menu_item_type`) | integer + app dispatch, one `getMany` per target kind | SUPPORTED (a relation names one model) |
| Comment threading (`fill_descendants`), tie on date → ID | level-by-level `inList("comment_parent")` | SUPPORTED |
| `comment_count` recount, pending per post, counts per status | `count()` + `patch`, `groupBy`, `inc` | SUPPORTED |
| Comment query by post fields (`JOIN posts`) | semi-join on integer `comment_post_ID` | SUPPORTED (as a relation filter: bugs wordpress-7, -10 (fixed)) |
| Roles: `wp_capabilities LIKE '%"editor"%'`, role__in / role__not_in | `includesText` on usermeta → user ids | SUPPORTED |
| `count_users` one-pass `COUNT(NULLIF(meta_value LIKE …))` | one `count()` per role | **GAP** — no LIKE in value expressions |
| `wp_delete_post` cascade (relationships, counts, children, revisions, attachments, comments, meta) | one `orm.transaction` of saves/removes; rollback verified through a fresh manager | SUPPORTED |
| longtext + utf8mb4 (CJK, emoji, ZWJ, combining marks) | `text()` | SUPPORTED < 64 KB (MySQL: bug wordpress-4 (fixed)) |
| Sorting titles / names | `sort("post_title")` | SUPPORTED except live Postgres (bug wordpress-1 (fixed)) and astral chars (bug wordpress-2 (fixed)) |
| Partial unique (published slugs unique, drafts may share) | `unique: true, where: eq("post_status", "publish")` | **BUG** wordpress-9 (fixed) (WordPress itself checks in PHP) |

## Findings

### Bugs (all reproduced in `bugs.test.ts`; each was run once as a plain `it` and fails for the stated reason)

**Status:** every bug below is **FIXED** in this release unless its row says otherwise; each row says what changed (C1, C2, … name the cross-fixture bug cluster the fix belongs to; the same cluster recurs across fixtures). Their repros in `bugs.test.ts` now run as plain `it` and assert the fixed behaviour.

| id | Severity | Engines | What happens | What should happen |
| --- | --- | --- | --- | --- |
| wordpress-1 **FIXED** | high | live Postgres | Text `ORDER BY` and `<`/`>` use the database collation (`en_US.utf8`): `"apple" < "Banana"`, `"aboutface" < "about us"`, `gt("name","B")` drops lowercase names. Breaks get_terms/get_pages ordering and any keyset cursor over a title. | Match the reference (code-unit order) — e.g. `COLLATE "C"` on text columns/ORDER BY — as ARCHITECTURE.md §11 promises. pg-mem hides it. **Fixed (C1):** Postgres declares every text-backed column `text COLLATE "C"` (created, added or retyped), so sorts, ranges, keyset pages and MIN/MAX follow code-point order; tables from an earlier release need the ALTER in docs/UPGRADING.md. |
| wordpress-2 **FIXED** | low | SQLite, MySQL, Mongo (vs reference/IDB/PG) | Emoji (U+1F600) sorts before halfwidth katakana (U+FF71) on the reference (UTF-16 code units) but after it on the code-point engines. | One ordering for strings everywhere. **Fixed (C17):** The reference and every in-memory fallback order strings by code point (`compareText`); IndexedDB scans for a bound it orders differently. |
| wordpress-3 **FIXED** | medium | MySQL | `utf8mb4_bin` is PAD SPACE: `eq/IN("blue")` matches `"blue "`; a unique option name `"widget_text "` collides with `"widget_text"`. | Trailing spaces significant, as on every other engine (`utf8mb4_0900_bin` is NO PAD). **Fixed (C18):** MySQL tables are `COLLATE=utf8mb4_0900_bin` (NO PAD). |
| wordpress-4 **FIXED** | high | MySQL | `text()` maps to `TEXT` (65,535 bytes): an 80 KB `post_content` is refused ("Data too long"). The dialect comment claims "no length cap". | `LONGTEXT` (or honour `text({ length })`); WordPress `post_content`/`meta_value`/`option_value` are LONGTEXT. **Fixed (C2):** MySQL `text()` is `LONGTEXT`. |
| wordpress-5 **FIXED** | medium | SQLite, Mongo | `upsert(…, { setOnInsert: { uuid } })` inserts with a random uuid on the native-upsert path (`encodedInsert.uuid = this.generateId()`); `get(uuid)` then finds nothing. Reference/PG/MySQL/IDB keep it. | Honour a caller-supplied uuid on insert everywhere. **Fixed (C6):** Native upsert builds its insert like `createInstance` + `save`: it keeps the caller's uuid and `createdAt`, fills defaults, and checks `required`. |
| wordpress-6 **FIXED** | medium | Postgres (int keys → strings), MySQL (bool keys → 1/0) | `SqlBackend.aggregate()` returns `row["g<i>"]` raw, without `decodeValue()`. `get_pending_comments_num()`'s `GROUP BY comment_post_ID` yields `"10"`, so `map.get(10)` misses (term counts were all written as 0 before the port coerced). | Decode group keys like query rows. **Fixed (C4):** The Repository decodes every group key to the field's runtime type (number, boolean, `Date`, codecs decoded) on every engine; computed keys take their expression's result type. |
| wordpress-7 **FIXED** | medium | all but IDB | `groupBy` over a `relationToOne`: reference/IDB key = hydrated object, SQLite/Mongo = uuid string, Postgres/pg-mem/MySQL throw `column "post" does not exist`. | One key shape (the stored uuid or the instance) everywhere, and no crash. **Fixed (C10):** A relation group key is the related record's uuid on every engine; Postgres/MySQL/pg-mem group on its JSON value in `_extra` (`SqlDialect.jsonKey`). |
| wordpress-8 **FIXED** | high | Postgres, MySQL, pg-mem | A unique index including a relation field is silently skipped (`SqlBackend.provision`: "skip an index over a field with no column"; CREATE INDEX errors are also swallowed). Duplicate (term, taxonomy) accepted. | Build it (expression index on `_extra`) or refuse the declaration loudly. **Fixed (C11):** SQL provisioning builds a unique index over a relation/undeclared/embedded field as a JSON expression index, shortens long index names with a hash, and reports any other DDL failure (`ready()` rejects; the next operation retries). |
| wordpress-9 **FIXED** | medium | reference, SQLite, IDB, pg-mem, Postgres, MySQL | A partial unique index's `where` is dropped, so it is enforced as a full unique index: two drafts sharing a slug are rejected (and so is the first published one). Only Mongo honours the predicate. | Enforce uniqueness only over rows matching `where` (Postgres/SQLite support `CREATE UNIQUE INDEX … WHERE`); IndexSpec's "skip without loss of correctness" is false for unique. **Fixed (C12):** A partial unique index holds its key only on the rows its `where` matches, on every engine (native `WHERE` on SQLite/Postgres, `CASE WHEN` key parts on MySQL/pg-mem, a check in the write transaction on IndexedDB); an inexpressible predicate is refused at `ready()`. |
| wordpress-10 **FIXED** | low | pg-mem | Any relation-reference filter compiles to `"_extra"::jsonb #> '{post}'`, which pg-mem cannot parse. | Emit an operator pg-mem supports (`->`), or decline to scan. **Fixed (C14):** Postgres JSON paths compile to `->` chains, which pg-mem parses. |
| wordpress-11 **FIXED** | low | SQLite, Mongo | `sum` over `float()` of 0.1+0.2+0.3 is 0.6 there, 0.6000000000000001 on the reference/PG/MySQL/IDB (compensated vs naive summation). | Identical aggregates (§11) — or an exact decimal type. **Fixed (C16):** The reference and IndexedDB sum with compensation (SQLite's algorithm); Postgres/MySQL return each group's float values and the backend sums them the same way. |
| wordpress-12 **FIXED** | low | Postgres, MySQL | `integer()` accepts any `Number.isInteger` (2^64, unsafe ints): reference/SQLite/IDB/Mongo store it, PG/MySQL reject "out of range". | Reject non-safe integers in the validator on every engine. **Fixed (C19):** `integer()` holds safe integers only (|n| ≤ 2^53 − 1) and refuses larger ones on every engine, native computed patches included. |
| wordpress-13 **FIXED** | medium (types) | all | `Model<typeof repo>` is `never` for a repo defined with `softDelete` or `timestamps`; with `softDelete: { field }` the type still says `deletedAt` (always undefined at runtime). | `Model<>` works for every `define` overload; the marker field is typed by its real name. **Fixed (C20):** `Model<>` resolves for `timestamps`/`softDelete` repositories, and `softDelete: { field }` types the marker under that name (the `@ts-expect-error` pins were removed). |
| wordpress-14 **FIXED** | low (types) | all | Builders normalise a `Date` comparand at runtime, but their parameter types (`JsonValue`/`ValueInput`) reject `Date`, so `lt("post_date", new Date())` doesn't compile. | Accept `Date` in builder signatures. **Fixed (C21):** Filter builders accept a `Date` (`Comparand`). |

### Gaps (pinned in `app.test.ts` with the workaround that works)

| id | Severity for WordPress | Missing | Workaround pinned / cost |
| --- | --- | --- | --- |
| wordpress-15 | high | CAST in comparisons/ordering: `meta_query type NUMERIC/DECIMAL`, `orderby meta_value_num` over longtext meta. Text order says "10" < "9". | App-maintained numeric shadow column on every meta write; sort on the meta side; second query for the post-side filter. |
| wordpress-16 | high | AUTO_INCREMENT / sequences, or an atomic increment-and-return. Every WordPress insert needs `insert_id`. | Counter row + `inc`; `patch()` reads back in a second statement, so concurrent writers can get the same id. |
| wordpress-17 | medium | Joins / correlated EXISTS / semi-joins (meta_query, tax_query, comment post fields, term_exists), and HAVING (tax AND). | One query per clause → IN / NOT IN id lists; round trips and unbounded IN-lists grow with the site. |
| wordpress-18 | medium | ORDER BY an expression / a joined column; LIKE inside value expressions (search relevance, `orderby meta_value`, count_users). | Rank / count in JS over the full candidate set, N+1 `count()`s. |
| wordpress-19 | medium | Case-insensitive collation: ci equality and ci unique indexes (`username_exists`, `email_exists`, ORDER BY title as MySQL _ci does). | Lower-cased shadow columns + unique index on them; every lookup goes through them. |
| wordpress-20 | medium | Unicode case/accent folding in text search (documented ASCII-only). | Fold in JS over candidates, or a folded shadow column. |
| wordpress-21 | low | Self-join / set-based delete (`DELETE a, b …` for expired transients; `DELETE FROM postmeta WHERE post_id = …`). There is `patchWhere`, no `removeWhere`. | Load, then `remove()` each row. |
| wordpress-22 | low | A bigint (64-bit unsigned) / decimal-string integer type. | Id in the uuid + zero-padded text key. |
| wordpress-23 | low | An exact decimal type (DECIMAL(10,2)). | Integer minor units. |

Not findings, but worth knowing: there is no recursive query, so trees are walked a level per query
(WordPress does the same in PHP); a `relationToMany` carries no payload, so `term_relationships` is an
explicit pivot model; `patchWhere` returns rows matched by the UPDATE (1 for an unchanged value, where
`$wpdb->update()` reports 0) — consistently on every engine.

## Takeaway

The entity/CRUD surface WordPress needs ports cleanly and agrees across seven engines: options and
upserts, the main loop with paging and ties, archives and date pairs, the page tree, post-type
polymorphism, trash as soft delete, EAV meta reads/writes, the meta and tax query languages (as
semi-joins), term counts, comment threading and counters, roles, and an atomic cascade delete. What
WordPress leans on that the library cannot express is **typed comparison over EAV text (CAST)**,
**AUTO_INCREMENT**, **joins/correlated subqueries**, and **case-insensitive collation**. The bugs that
would bite a real WordPress deployment first are **wordpress-4** (posts over 64 KB fail on MySQL),
**wordpress-1** (Postgres orders text differently), **wordpress-8** (a declared unique key silently
missing on SQL) and **wordpress-6** (GROUP BY ids come back as strings on Postgres).
