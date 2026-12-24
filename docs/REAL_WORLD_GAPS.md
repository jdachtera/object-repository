# What real applications need that object-repository doesn't do yet

We ported the core schema and queries of ten open-source applications (WordPress, Magento, Redmine,
osTicket, Zammad, Discourse, Mastodon, Nextcloud, Gitea, Ghost) into cross-engine fixtures under
`src/fixtures/`. Each runs on the in-memory reference and six engines and must give the reference's
result. The gaps below are what those applications need and the library can't express. "Apps" counts
the applications that need it; effort assumes tests on every engine. The build order is in
[PRODUCTION_ROADMAP.md](PRODUCTION_ROADMAP.md) under "Queries and storage".

## Common application features

| Gap | Apps | Effort |
|---|---|---|

## Larger extensions to the query model

| Gap | Apps | Effort |
|---|---|---|
| Native push-down of correlated joins: on SQL, an uncorrelated `existsIn` is one `EXISTS` statement, `join` one `JOIN` and `recurse` one `WITH RECURSIVE`, but a correlated `existsIn` (`outer(…)`) and related aggregates run one query per model (becoming a filter or `switch` the size of the other side), and keys in `_extra` (to-one relations) aren't pushed. | 7 | 1–2 weeks. |
| Unicode and accent-insensitive matching pushed down: `fold()` and `{ fold: true }` are built, but run in memory over the rows the rest of the filter reads (an index needs a stored folded copy, e.g. a computed column). | 5 | 1–2 weeks. |
| Full-text search from an index on MySQL: `search(query, { index })` runs Postgres's `tsvector`, Mongo's `$text` and SQLite's FTS5 through a declared `text` index, but MySQL's `FULLTEXT` would match case-sensitively under the binary collation its text columns use (a folded copy would be a generated column added to the application's table), so MySQL runs the portable search. | 2 | 1 week. |

## Expressible today

- Integer division: `div(sub(a, mod(a, b)), b)`.
- Case-insensitive equality: `eq(lower(field("email")), "ann@example.com")` (ASCII folding).
- Case-insensitive unique keys: `{ fields: [{ path: "email", caseInsensitive: true }], unique: true }`.
- Sorting by an expression and placing nulls: `sort(lower(field("name")))`, `sort("n", { nulls: "last" })`,
  keyset `page()` included.
- Text to number: `toNumber(field("value"))`, `toInt(…)` for EAV values and custom fields.
- 64-bit integers: `bigint()` (snowflake ids, external ids), exact in filters, sorts, unique keys, paging,
  `inc` and `sum`/`min`/`max`. The fixtures still show the padded-text ports they were written with.
- Exact decimals for money: `decimal({ precision, scale })`, read and written as text (`"12.30"`), stored
  natively (`NUMERIC`, `DECIMAL`, Decimal128) and exact in filters, sorts, unique keys, paging, `inc`,
  integer `mul` and `sum`/`min`/`max`.
- Cascades on relations: `onDelete: "cascade" | "setNull" | "restrict"` on a reference relation, applied
  in the persist that carries the removal.
- `create`, `patch`, `patchWhere`, `upsert` and `removeWhere` inside `orm.transaction` on every engine,
  reading the transaction's own writes and committing with it, or refused where a concurrent write has overtaken them.
- Insert-if-absent: `create(data, { onConflict: "fail" | "ignore" })` on every engine, and a unique
  violation is `UniqueConstraintError` on every engine.
- Insert only if another record exists: `if (await posts.get(postId)) await votes.create({ post: postId })`.
  Not atomic: a removal of the post between the read and the insert leaves the vote behind, and a
  relation's `onDelete` doesn't close that gap (it sees the referrers at the removal). Where that
  matters, a foreign key in your own SQL schema does.
- Patching inside an embedded value: `patch(id, { "address.city": set("Bonn") })`.
- Unicode- and accent-insensitive matching: `includesText("name", "zoe", { fold: true })`,
  `eq(fold(field("name")), fold(q))` (in memory over the rows the rest of the filter reads).
- Text functions and aggregates: `strLen`, `substr`, `replaceAll`, `md5`; `minText`/`maxText`/`collect`;
  `topPerGroup(n, { partitionBy })`.
- `null` for an aggregate of nothing: `a.max("n", { ifEmpty: null })` (`sum`/`avg`/`min`/`max`).
- Soft-deleted rows behind a reference: `get(uuid, { includeDeleted: true })`, and a relation declared
  `includeDeleted: true` resolves a soft-deleted target.
- Bitwise flags: `bitAnd`/`bitOr`/`bitXor` and `hasFlags("flags", mask)`, pushed down on every engine.
- Increment-and-return and sequences: `patch(id, { n: inc(1) }, { returning: true })` (the values this
  write read and left) and `orm.sequence(name).next()` / `reserve(n)` (AUTO_INCREMENT across processes).
- Joins returning both sides: `users.all().join(orders.all(), { uuid: "buyer" }, { left: true })` gives
  `[user, order | null]` pairs, through both models' repositories.
- Trees and threads: `comments.all().filter(eq("uuid", root)).recurse({ uuid: "parent" }, { maxDepth })`
  (descendants; `{ parent: "uuid" }` for ancestors), each record with its depth, cycle-safe.
- A search box: `posts.all().search('cream -"no bread"', { fields: { title: 3, body: 1 } })`, folded,
  best first; `textSearch(fields, query)` as a plain filter.
- Correlated semi-joins: `existsIn("reads", { id: "topicId" }, compare(field("lastRead"), "<", outer("highest")))`.
- Sorting or filtering by another model's aggregate: `sort(relatedCount("postsTags", { on: { uuid: "tagId" } }))`,
  `relatedSum`/`relatedMin`/`relatedMax`, with the sort and offset paging in the store.
- `HAVING`: `groupBy(key, build, { having: gte("n", 3) })`.
- Semi- and anti-joins on a key pair: `existsIn("attachments", { id: "fileId" }, where)` and
  `notExistsIn(…)`, through the other model's repository (its soft-delete and read rules apply).
- Counter updates: `patchWhere(…, inc(n))`, atomic on every engine.
