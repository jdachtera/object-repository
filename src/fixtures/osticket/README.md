# osTicket fixture

The hardest part of osTicket's MySQL schema rebuilt on object-repository's public API. osTicket's own
data-layer operations run on every engine the test harness has: the in-memory reference, SQLite, IndexedDB,
Postgres via pg-mem, and live Postgres, MySQL and Mongo.

**Source:** https://github.com/osTicket/osTicket at commit `c0cb19a46003b4891ee56e54bb01b0ae83a2938d`
(v1.18.5). The schema comes from `setup/inc/streams/core/install-mysql.sql`. The queries come from
`include/class.{ticket,thread,dynamic_forms,queue,search,sequence,lock,dept,topic,sla,attachment,file,model}.php`.
Each case cites the method it ports.

## What it covers

- `models.ts`: 20 models, prefixed `ost_` (osTicket's own default table prefix). They cover tickets,
  ticket statuses, threads, thread entries and events, attachments and files, dynamic forms (form, field,
  entry, the EAV values and the runtime `ticket__cdata` crosstab), help topics with their ordered form
  links, departments, SLAs, locks, sequences, queues and the runtime `_search` table.
- `seed.ts`: a small helpdesk.
- `app.test.ts`: cases labelled SUPPORTED or GAP. Each runs on every engine and is held to the reference.
  Most cases are also held to what osTicket returns for the seed.
- `bugs.test.ts`: library bugs found while porting (osticket-1 to osticket-10). All of them are fixed, and
  the cases are now regression tests.

## Modeling decisions

- The `auto_increment` keys stay `integer()` columns. The record's `uuid` is a deterministic natural key
  (`"t:12"`, `"12:3"`), so composite primary keys need no extra column. The app allocates ids.
- Nullable columns (`duedate`, `closed`, `ticket_pid`, `department.pid`, …) are modeled as absent: set to
  NULL with `unset()`, and queried with `isNull`.
- Polymorphic owners (`thread`, `attachment`, `form_entry`, `_search`: `object_type` plus `object_id`) are
  two columns with a compound index.
- Bit-flag `flags` columns stay `integer()`. "Has bit B" is an IN-list over the column's value domain
  (`hasBit`), or `flags % 2B >= B` (`hasBitValue`).
- JSON-in-text columns are `json()`, treated as opaque, as osTicket treats them.
- `ticket__cdata` and `_search`, which osTicket creates at runtime, are plain models maintained by the app.
- `utf8_general_ci` unique names use a lower-cased shadow column (`topic_key`).
- `DynamicForm::delete()` uses the library's `softDelete` with a `deleted_at` marker.
- The `event` table is the `EVENT` constant, because osTicket caches it in PHP.

## Running

The live engines are skipped when their server is unreachable, unless `REQUIRE_LIVE_DBS=1` is set. The URLs
below are the defaults.

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test \
MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 \
REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/osticket
```

pg-mem does not roll back a transaction after a failed statement. It also returns no row for
`col IS NOT NULL AND col < x` over an indexed column, so the SLA case records pg-mem as an expected
difference.

## Gaps

Cases labelled **GAP** in `app.test.ts` pin the workaround that works.
The list records the state when the port was written, and the port keeps its workarounds, which
still work. Several of these gaps have since been built: `bigint()` and `decimal()`, sorting by an
expression with `nulls` placement, case-insensitive unique keys, `fold()` matching, string functions
and text aggregates, `topPerGroup`, correlated `existsIn` and related aggregates, `HAVING`, `join`
(both sides), `recurse` (trees and threads), `search` / `textSearch`, `removeWhere`, sequences and
`inc` with `returning`. [REAL_WORLD_GAPS.md](../../../docs/REAL_WORLD_GAPS.md) lists what is
expressible today and what is still missing.

- **Bitwise operators.** `flags__hasbit` appears in nearly every osTicket query. "Has bit" uses IN-lists,
  and set and clear use `patchWhere(bit filter, flags ± B)`.
- **Row locks and atomic increment-and-return.** `Sequence::__next` runs under `SELECT … FOR UPDATE`. The
  naive port hands out duplicates. The workaround is a compare-and-set conditional `patch` with a retry.
- **Integers beyond 2^53.** For the bigint `sequence.next`, the port stores a padded decimal string and
  increments it with BigInt.
- **Nullable scalars.** `date()` throws on null, so the port uses absent fields with `unset()` and
  `isNull()`.
- **Pivots and string aggregates.** In the `ticket__cdata` crosstab, numeric columns use `groupBy` plus
  `max(cond(…))`. Text columns are pivoted in the app and upserted. Sorting by a cdata column happens in
  memory.
- **Case-insensitive collation.** Unique names and lookups use a shadow key.
- **ORDER BY an expression.** For `getHierarchicalQueues`, the `CASE sort WHEN 0 THEN 999` ordering is done
  in memory.
- **Anti-joins.** `deleteOrphans` uses `notInList(every referenced id)`, then removes each orphan. Lock
  cleanup is pinned as list-then-remove. `removeWhere` now covers it outside a transaction.
- **Soft-deleted rows behind live references.** `get()` and relations hide a deleted form that old entries
  still need. The port uses an `includeDeleted()` query.
- **Full-text search with relevance.** Search is an OR of case-insensitive substrings, ranked in the app,
  with ASCII-only folding.
