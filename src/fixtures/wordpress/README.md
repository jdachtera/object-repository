# WordPress fixture

WordPress core's data layer ported to object-repository and run on every engine the test harness has: the
in-memory reference, SQLite, IndexedDB, Postgres via pg-mem, and live Postgres, MySQL and Mongo.

**Source:** https://github.com/WordPress/wordpress-develop at commit `e357882fbe27a65b3d3458bc0a19f4a46be7bd96`.
The schema comes from `src/wp-admin/includes/schema.php` (`wp_get_db_schema`). The queries come from
`src/wp-includes/` (`class-wp-query.php`, `class-wp-meta-query.php`, `class-wp-tax-query.php`,
`class-wp-comment-query.php`, `class-wp-user-query.php`, `option.php`, `meta.php`, `taxonomy.php`, `post.php`,
`comment.php`, `user.php`, `general-template.php`, `nav-menu.php`, `revision.php`) and
`src/wp-admin/includes/comment.php`.

## What it covers

- `models.ts`: WordPress's eleven blog tables (posts, postmeta, users, usermeta, terms, term_taxonomy,
  term_relationships, termmeta, comments, commentmeta, options), plus `wp_sequences`, a stand-in for
  AUTO_INCREMENT.
- `seed.ts`: a small site. It has posts, pages, revisions, attachments and nav items, EAV meta, a category
  tree and tags, a nav menu, threaded comments in every moderation state, users with roles, and options
  and transients.
- `app.test.ts`: cases labelled SUPPORTED or GAP. Each runs on every engine, is held to the reference, and
  is compared with the result WordPress returns for the seed.
- `bugs.test.ts`: library bugs found while porting (wordpress-1 to wordpress-14). All of them are fixed,
  and the cases are now regression tests. The two type-level cases are checked by
  `pnpm run typecheck:fixtures`.

## Modeling decisions

- Every row's `uuid` is its decimal id, and the id is also an `integer()` column (`ID`, `meta_id`, …),
  because WordPress orders by it. New ids come from a counter row in `wp_sequences`.
- `term_relationships` is keyed by the natural key `"object_id:term_taxonomy_id"`, so re-linking a pair
  writes the same record.
- Foreign keys are plain `integer()` columns. `term_taxonomy` also has a `term` relation, used only for
  eager loading.
- The polymorphic `object_id` stays a bare integer, and the caller dispatches on the taxonomy.
- `post_date` (local wall clock) and `post_date_gmt` are both `date()` values. The local one is stored as if
  it were UTC, so the archives group by local calendar parts. The zero date is an absent field.
- Trash is the library's soft delete (`softDelete: { field: "trashed_at" }`).
- `postmeta` carries an app-maintained numeric shadow, `meta_value_num`. `users` carries lower-cased
  `user_login_key` and `user_email_key` columns with the unique indexes.

## Running

The live engines are skipped when their server is unreachable, unless `REQUIRE_LIVE_DBS=1` is set. The URLs
below are the defaults.

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test \
MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 \
REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/wordpress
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

- **CAST over EAV text.** For meta_query `NUMERIC`/`DECIMAL` and `orderby meta_value_num`, the port uses the
  numeric shadow column and sorts on the meta side.
- **AUTO_INCREMENT.** The port uses a counter row plus an atomic `inc`. Reading the new id back is a second
  statement.
- **Joins, correlated EXISTS and HAVING.** meta_query and tax_query become one query per clause, producing
  IN / NOT IN id lists. Tax-query `AND` is a `groupBy` filtered in the app.
- **Self-join delete with string functions.** `delete_expired_transients()` reads the timeout rows, casts in
  JS, and removes each pair.
- **ORDER BY an expression, and LIKE inside value expressions.** Search relevance is ranked in JS.
  `count_users()` runs one `count()` per role.
- **Case-insensitive collation.** `user_login` and `user_email` use the shadow keys.
- **Unicode and accent folding in search.** Matching is ASCII-only, so the port folds in JS.
- **Integers beyond 2^53.** The id lives in the uuid, plus a zero-padded text key used for ordering.
- **Exact decimals.** Money uses integer cents.

There is no recursive query, so the page tree and comment threads are walked one level per query, as
WordPress itself does in PHP.
