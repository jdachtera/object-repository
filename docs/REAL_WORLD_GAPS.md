# What real applications need that object-repository doesn't do yet

We ported the core schema and queries of ten open-source applications (WordPress, Magento, Redmine,
osTicket, Zammad, Discourse, Mastodon, Nextcloud, Gitea, Ghost) into cross-engine fixtures under
`src/fixtures/`. Each runs on the in-memory reference and six engines and must give the reference's
result. The gaps below are what those applications need and the library can't express. "Apps" counts
the applications that need it; effort assumes tests on every engine. The build order is in
[PRODUCTION_ROADMAP.md](PRODUCTION_ROADMAP.md) under "Queries and storage".

## Correctness under concurrency

| Gap | Apps | Effort |
|---|---|---|
| `create`, `patch`, `patchWhere`, `removeWhere` and `upsert` are refused inside `orm.transaction` on batching engines (in-memory, IndexedDB, SQLite/D1, Mongo). | 5 | 3–5 days: queue them in the unit of work and apply at commit. |
| No portable insert-if-absent: `create({ onConflict })` works on in-memory and the SQL backends, not on IndexedDB or Mongo, where `save()` with a natural uuid overwrites. No single unique-violation error from every engine. | 4 | 1 week. |

## Common application features

| Gap | Apps | Effort |
|---|---|---|
| Cascades on relations: removing a record leaves the records that reference it. | 8 | 1–2 weeks for `ON DELETE CASCADE / SET NULL`. |
| Sequences and increment-and-return: no auto-increment, no `UPDATE … RETURNING`. | 6 | 2–3 weeks: `patch(…, { returning })` plus a `sequence()` helper. |
| Ordering by `lower()`: case-insensitive unique keys (`caseInsensitive: true`) and filters work, sorting needs an expression sort. | 9 | Part of sorting by an expression. |
| Sort by an expression, and NULL placement: `sort()` takes field names only; NULLs sort first ascending. | 7 | 1–1.5 weeks, including keyset paging. |
| 64-bit integers: `integer()` is exact only to 2^53. | 6 | 1–2 days for validated string ids; 1–2 weeks for `bigint()`. |
| Exact decimals for money. | 3 | 3–5 days for scaled-integer `decimal({ scale })`; 2–3 weeks native. |
| `min`/`max`/`sum` of nothing is `0`, not `null`. | 1 | 1–2 days, opt-in per aggregate. |
| Reading soft-deleted rows through `get()` and relations (queries have `includeDeleted()`). | 1 | Half a day to a day. |

## Larger extensions to the query model

| Gap | Apps | Effort |
|---|---|---|
| Joins, correlated `EXISTS`, anti-joins, `HAVING`: joins run one query per table. | 7 | Days to 2 weeks, in phases. |
| Recursive queries for trees and threads. | 3 | 3–5 weeks for a `recurse()` stage. |
| Non-numeric aggregates and per-group rows (string `MAX`, `array_agg`, top-N per group). | 2 | 1–2 weeks. |
| String functions in value expressions (`substr`, `strLen`, `replaceAll`, `md5`). | 2 | 3–6 days. |
| Bitwise flags. | 2 | Half a day over `mod()`; 2 days native. |
| Dotted-path updates inside `embedded()` values: a dotted `patch` key is a literal top-level key everywhere except Mongo. Patch the whole value instead. | 1 | 2–4 days. |
| Conditional insert (insert only if another row exists). | 1 | 2–4 days. |
| Unicode and accent-insensitive text matching (ASCII only today). | 5 | 1–2 days in memory; 1–2 weeks pushed down. |
| Full-text search with ranking (use `orm.raw` per engine today). | 4 | 2–4 weeks for a portable `textSearch()`. |

## Expressible today

- Integer division: `div(sub(a, mod(a, b)), b)`.
- Case-insensitive equality: `eq(lower(field("email")), "ann@example.com")` (ASCII folding).
- Case-insensitive unique keys: `{ fields: [{ path: "email", caseInsensitive: true }], unique: true }`.
- Text to number: `toNumber(field("value"))`, `toInt(…)` for EAV values and custom fields.
- Counter updates: `patchWhere(…, inc(n))`, atomic on every engine.
