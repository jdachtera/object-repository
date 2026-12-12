# What real applications need that object-repository doesn't do yet

We ported the core schema and queries of 10 open-source applications into cross-engine fixtures under
`src/fixtures/`: WordPress, Magento, Redmine, osTicket, Zammad, Discourse, Mastodon, Nextcloud, Gitea
and Ghost. Each fixture runs every operation on the in-memory reference plus six engines (SQLite,
IndexedDB, pg-mem, Postgres, MySQL, Mongo) and requires each engine to give the reference's result.

The port found two kinds of problem:

- **Bugs**, where an engine gave a different answer from the reference, or the library broke its own
  contract. They were verified independently and fixed, each with a regression test; see each
  fixture's README. A later review of those fixes found more bugs; they are fixed too (see
  [UPGRADING.md](UPGRADING.md)).
- **Gaps**, where an application needs something the library has no way to express. Each gap below was
  checked by a design review against the code. Its "what it would take" estimate comes from that
  review, and assumes the tests run on every engine.

This page lists the gaps, grouped by how much they matter. The build order is in
[DECISIONS.md §7](DECISIONS.md#7-what-to-build-next).

## Correctness under concurrency, and silent behaviour

These affect applications that work correctly today on one process and one connection, then break in
production.

| Gap | Apps | What it would take |
|---|---|---|
| **Atomic `inc` and guarded patch on IndexedDB and in-memory.** These read, then write, so concurrent writers in one process lose increments, and an optimistic lock (`lock_version`) lets two writers win. (Built on Postgres and MySQL; SQLite and Mongo were atomic already.) | Magento, Discourse, Nextcloud, Redmine, Mastodon | 2–3 days: one readwrite transaction on IndexedDB, a synchronous read-apply-write in memory. No API change. |
| **`patch`/`patchWhere`/`upsert` are refused inside `orm.transaction` on batching engines** (in-memory, IndexedDB, SQLite/D1, Mongo). Apps run set-based updates inside transactions. | Magento, Redmine, Discourse, Gitea, Ghost | 3–5 days: queue set-based patches in the unit of work and apply them at commit. Mongo can use real transactions on a replica set. |
| **No portable insert-if-absent, and no single unique-violation error.** `create({ onConflict })` works only on in-memory and SQLite. Elsewhere `save()` with a natural uuid silently overwrites. | Magento, Zammad, Nextcloud, Gitea | 1–2 weeks: `insertOnly` on Postgres, MySQL, Mongo and IndexedDB, and `UniqueConstraintError` from every engine. |

## Common application features

| Gap | Apps | What it would take |
|---|---|---|
| **Cascades on relations.** `removeWhere` deletes by filter, but removing a record leaves the records that reference it as they are. | 8 of 10 | 1–2 weeks for `ON DELETE CASCADE / SET NULL` on relations. |
| **Sequences and increment-and-return.** No auto-increment, no `UPDATE … RETURNING`, no row lock. | 6 of 10 | 2–3 weeks, after atomic patch: `patch(…, { returning })` from the same statement, plus a `sequence()` helper. |
| **Case-insensitive equality, unique keys and ordering.** No `lower()`, no expression index. | 9 of 10 | 1–2 days for an ASCII `lower()`/`upper()` value expression; 1–2 weeks for case-insensitive unique keys (a maintained shadow column). |
| **Sort by an expression, and choosing where NULLs go.** `sort()` takes field names only, and NULLs always sort first ascending. | 7 of 10 | About 1–1.5 weeks, including keyset paging over expressions. |
| **Cast text to a number** (EAV values: `meta_value_num`, custom fields). | WordPress, Redmine, Discourse | 1–2 days for `toNumber()`/`toInt()`; sorting by it needs the item above. |
| **64-bit integers.** `integer()` is exact only to 2^53. | 6 of 10 | 1–2 days for ids as validated strings (now that unsafe integers are refused and `scalar()` filters work on SQL); 1–2 weeks for a native `bigint()` type. |
| **Exact decimals for money.** | WordPress, Magento, Zammad | 3–5 days for a scaled-integer `decimal({ scale })`; 2–3 weeks for native `numeric`/`decimal`/Decimal128. |
| **`min`/`max`/`sum` of nothing is `0`, not `null`.** | Redmine | 1–2 days, opt in per aggregate (`{ empty: null }`), so today's results don't change. |
| **Reading soft-deleted rows through `get()` and relations.** | osTicket | Half a day to a day: `includeDeleted` on `get`/`getMany` and per relation. |

## Larger extensions to the query model

| Gap | Apps | What it would take |
|---|---|---|
| **Joins, correlated `EXISTS`, anti-joins, `HAVING`.** Today every join is one query per table, joined by IN-lists in the app. | 7 of 10 | In phases: same-backend subquery for relation filters (days), correlated semi/anti-joins (1–2 weeks), `HAVING` with order and limit on aggregates (2–3 days). |
| **Recursive queries for trees and threads.** | Discourse, Mastodon, Ghost | 3–5 weeks in all, a `$graphLookup`-shaped `recurse()` stage; an in-memory version first (3–5 days). |
| **Non-numeric aggregates and per-group rows** (string `MAX`, `array_agg`, top-N per group). | osTicket, Mastodon | 3–5 days for typed `min`/`max`/`first`/`push`; 2–4 days for a QUALIFY-style filter on `windowed()`. |
| **String functions in value expressions** (`substr`, `strLen`, `replaceAll`, `md5`), for set-based subtree moves. | Magento, Nextcloud | 2–4 days, plus 1–2 for `md5`. |
| **Bitwise flags.** | osTicket, Nextcloud | Half a day for `hasBits`-style builders over the existing `mod()`; 2 days for native operators. |
| **Dotted-path updates inside `embedded()` values.** | Discourse | 2–4 days. Today a dotted `patch` key is a literal top-level key on every engine except Mongo, which treats it as a path; patch the whole `embedded()` value to change a nested value portably. |
| **Conditional insert** (insert only if another row exists). | Mastodon | 2–4 days. |
| **Unicode and accent-insensitive text matching** (documented as ASCII only). | 5 of 10 | 1–2 days to scan with Unicode folding; 1–2 weeks to push it down with a folded shadow column. |
| **Full-text search with ranking** (documented as out of scope; `orm.raw` per engine). | Magento, osTicket, Discourse, Mastodon | About a day to give SQLite `raw()` and document a per-engine recipe; 2–4 weeks for a portable `textSearch()`. |

## Not gaps after all

Three fixture findings were expressible with what exists, and the fixtures label them supported:

- integer division and `floor`, as `div(sub(a, mod(a, b)), b)`; a named `idiv()` would only be sugar;
- zoned date bucketing on SQLite, written as Magento itself writes it (a `switchExpr` over the time
  zone's DST transitions);
- Magento's counter update, as `patchWhere(…, inc(±n))`. Instance edits across overlapping queries
  compose on Postgres, MySQL and Mongo, where a re-read keeps fields edited and not yet saved
  (read-through, below). On the other engines a re-query that misses the result cache still refreshes
  cached instances in place, so they don't.

## Built since

- **Delete by filter** (8 of 10). `removeWhere(filter)` removes every matching record in one persist,
  through relation filters; on a soft-delete model it stamps the marker unless `{ hard: true }`.
- **Nullable scalars** (osTicket, Zammad, Ghost, Mastodon). `nullable(date())`, `nullable(text())`
  and so on take `null` as a value, typed `T | null`, read back as `null` on every engine.
- **One uncompilable condition no longer makes a SQL query read the whole table** (Nextcloud). On
  Postgres and MySQL the conditions that compile still narrow the read (`WHERE storage = ?`), and the
  rest is checked in memory. What can't compile (a `LIKE` with `_` or `%` in the pattern, a
  case-insensitive match, equality on a `boolean()`) is still evaluated in memory, over fewer rows.
- **Atomic `inc` and guarded patches on Postgres and MySQL** (Magento, Discourse, Nextcloud, Redmine,
  Mastodon). `patch` and `patchWhere` lock the matching rows (`SELECT … FOR UPDATE`) and patch them in
  one transaction: concurrent increments all count, and an optimistic lock lets one writer through. A
  field with a schema of the app's own (not a built-in type) still takes the read-then-write path.
- **Caches over a store other processes write to** (osTicket, Zammad). Over Postgres, MySQL and Mongo,
  `get()` and `list()` read through to the store by default and update the cached instances in place
  ([DECISIONS.md](DECISIONS.md) §3).
