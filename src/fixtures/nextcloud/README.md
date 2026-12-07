# Nextcloud on object-repository

A realism fixture: the core data layer of Nextcloud server — the file cache, sharing, app and user
config, users and groups, background jobs, database file locking, cached mounts and system tags —
ported to this ORM and replayed on every engine the harness runs (in-memory reference, SQLite,
IndexedDB, Postgres via pg-mem, live Postgres, live MySQL 8, live Mongo). The question it answers for
an application author: **can Nextcloud's database be rebuilt on this library, and where does it break?**

- `models.ts` — `defineNextcloudModels(orm)`: 16 tables, the modelling decisions, and the app-side
  helpers Nextcloud computes in PHP (md5 path hashes, NFC normalisation, snowflake ids, gid hashing).
- `seed.ts` — a small deterministic instance: three storages, a file tree with a 5 GB photo, a
  not-yet-sized folder, `%`/`_` folder names, NFC/NFD, case twins, CJK and emoji names, a trashbin;
  user / group / per-user-group-override / link shares (one on a deleted file, one into the trashbin);
  app and user config; five users, four groups; snowflake-keyed jobs and job runs; file locks; mounts;
  system tags on files and comments.
- `services.ts` — Nextcloud's PHP methods ported one by one (each names the method it ports).
- `app.test.ts` — 36 labelled cases (24 **SUPPORTED**, 12 **GAP**), most porting several related
  methods, run with `onEveryEngine`.
- `bugs.test.ts` — 9 bugs as minimal reproductions (written as `it.fails`; all fixed now, so plain `it`).

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/nextcloud
# → Test Files 2 passed (2) · Tests 227 passed (227)
```

`pnpm exec tsc --noEmit -p .` passes, but the repository's `tsconfig.json` does not include
`src/fixtures/**`, so it does not see this fixture. The fixture was also typechecked with a tsconfig
that extends the repository's and includes `src/fixtures/nextcloud/*.ts` and `src/testing/*.ts` (clean).

## Source

`https://github.com/nextcloud/server` at commit **`13de1ebc83b25d63ebf9cbc5f6c44e7a2670a504`**
(2026-12-06, "Merge pull request #59925 from nextcloud/work/istorage-type"). Read:
`core/Migrations/Version13000Date20170718121200.php` (the base schema) and the later migrations of the
slice's tables (`…20180404140050` uid_lower, `…20190514105811` filecache_extended, `…20190920085628`
groups.displayname, `…20211230140012`/`…20220131153041`/`…20240828142927` jobs, `…20240124132201/2`
appconfig type/lazy, `…20240814184402` preferences lazy/type/flags/indexed, `…20220202150027`,
`…20220425072957`, `…20251209123503`, `…20260415161745` mounts, `…20250213102442` filecache,
`…20251124110529` jobs snowflake ids, `…20260318095645` jobs.argument TEXT, `…20260521110333`
job_runs, `Version25000Date20220515204012` share.attributes, `…20180710092004`/`…20180712153140`/`…20181015062942`
share columns); `lib/private/Files/Cache/{Cache,CacheQueryBuilder,Propagator,SearchBuilder,Storage}.php`;
`lib/private/Share20/DefaultShareProvider.php`; `lib/private/AppConfig.php`;
`lib/private/Config/UserConfig.php`; `lib/private/User/{Database,Manager}.php`;
`lib/private/Group/Database.php`; `lib/private/BackgroundJob/{JobList,JobRuns}.php`;
`lib/private/Snowflake/SnowflakeGenerator.php`; `lib/private/Lock/DBLockingProvider.php`;
`lib/private/Files/Config/UserMountCache.php`; `lib/private/SystemTag/{SystemTagManager,SystemTagObjectMapper}.php`;
`lib/private/DB/QueryBuilder/ExpressionBuilder/*` (how `iLike` differs per platform);
`lib/public/{IAppConfig,Config/IUserConfig,BackgroundJob/JobStatus,Snowflake/ISnowflakeGenerator}.php`.

## The slice

| Nextcloud table | Model | Why it is in the slice |
| --- | --- | --- |
| `oc_storages` | `nc_storages` | string id ↔ numeric id, UNIQUE id, ids > 64 bytes stored as md5 |
| `oc_mimetypes` | `nc_mimetypes` | lookup table; `mimepart` = the id of the major type |
| `oc_filecache` | `nc_filecache` | the file tree: `parent`, `path`, md5 `path_hash` UNIQUE per storage, bigint sizes with a -1 sentinel, etag, permission bitmask |
| `oc_filecache_extended` | `nc_filecache_extended` | 1:1 extension (PK fileid), insert-or-update |
| `oc_mounts` | `nc_mounts` | UNIQUE (user_id, mount_point_hash, root_id); hash lookups of ancestor paths |
| `oc_share` | `nc_share` | polymorphic `share_with` by `share_type`; USERGROUP rows point at their GROUP share through `parent` |
| `oc_appconfig` | `nc_appconfig` | PK (appid, configkey); type bitmask; lazy split |
| `oc_preferences` | `nc_preferences` | PK (userid, appid, configkey); flags bitmask; `indexed` search copy |
| `oc_users` | `nc_users` | case-sensitive PK uid + `uid_lower` for case-insensitive logins |
| `oc_groups` | `nc_groups` | PK gid (sha256 for display names > 64 chars) |
| `oc_group_user` | `nc_group_user` | PK (gid, uid) — the many-to-many |
| `oc_jobs` | `nc_jobs` | job queue; snowflake ids since Nextcloud 33; optimistic reservation |
| `oc_job_runs` | `nc_job_runs` | snowflake PK, `run_id < minForTimeId(t)` cleanup, `ORDER BY run_id DESC` |
| `oc_file_locks` | `nc_file_locks` | the DB locking provider: counter `lock`, guarded updates, TTL cleanup |
| `oc_systemtag` | `nc_systemtag` | UNIQUE (name, visibility, editable), case-sensitive |
| `oc_systemtag_object_mapping` | `nc_systemtag_object_mapping` | PK (objecttype, objectid, systemtagid): polymorphic many-to-many, VARCHAR object ids |

## Patterns → modelling → status

| Pattern (Nextcloud feature) | How it is modelled here | Status |
| --- | --- | --- |
| BIGINT AUTO_INCREMENT ids + `getLastInsertId()` (fileid, share id, mount id, storage numeric_id) | uuid = decimal id **and** an `integer()` column; ids allocated as `MAX(id) + 1` | **GAP** nextcloud-14 |
| 64-bit snowflake ids > 2^53 (`jobs.id`, `job_runs.run_id`) | decimal string as uuid + zero-padded 20-digit `run_key` for ORDER BY / `<` | **GAP** nextcloud-19 |
| Composite PKs (appconfig, preferences, group_user, systemtag mapping) | deterministic uuid = md5 of the key parts + compound unique index | SUPPORTED (a readable key > 64 chars: **BUG** nextcloud-1 (fixed)) |
| UNIQUE (storage, path_hash), storages id, tag_ident, mounts (user, hash, root) | compound unique indexes | SUPPORTED |
| `path_hash = md5(normalizeUnicode(path))`, NFC names, case twins, CJK/emoji/250-char names | app-side md5 + NFC; `text()` | SUPPORTED |
| File tree: folder contents by `parent`, ancestors (Propagator), depth-first delete | `eq/inList("parent")`, ancestors enumerated in JS | SUPPORTED (no recursive query; Nextcloud walks in PHP too) |
| Subtree by prefix `path LIKE escapeLike(p) . '/%'` with `%`/`_` in names | `startsWith` (literal on every engine) | SUPPORTED (executes as a full scan on PG/MySQL: **GAP** nextcloud-11) |
| Subtree move `SET path = CONCAT(?, SUBSTRING(path, ?)), path_hash = MD5(…)` | read descendants, rewrite in JS, save each in a transaction | **GAP** nextcloud-12 |
| Propagation `mtime = GREATEST(mtime, ?)`, `size = CASE WHEN size > -1 THEN GREATEST(size + ?, -1) ELSE size END` over `path_hash IN (…)` | `patchWhere` with `cond`/`cmp` value expressions | SUPPORTED (atomic only on SQLite/Mongo: **GAP** nextcloud-10) |
| Folder size `SUM`/`MIN` with -1 sentinel, sizes > 2^32 | `aggregate(sum, min, count)` | SUPPORTED |
| `UPDATE … WHERE (k <> v OR k IS NULL …)` (write only what changed) | `patchWhere` with `or(neq, isNull)` | SUPPORTED |
| 1:1 extension insert-or-update (filecache_extended) | `upsert(eq("fileid"), { set, setOnInsert })`, joined on the fileid column | SUPPORTED (**BUGS** nextcloud-3, -4, -6 (fixed)) |
| File search: ILIKE name, `mimetype LIKE 'image/%'` → mimepart, mtime ranges, `ORDER BY mtime DESC` + tiebreak, LIMIT/OFFSET | `includesText(ci)`, `eq("mimepart")`, `between`, `sort().sort()`, `slice`; keyset `page()` agrees | SUPPORTED for ASCII; Unicode **GAP** nextcloud-16; scan **GAP** nextcloud-11 |
| Polymorphic share rows (`share_with` = uid / gid / nothing by type) + USERGROUP self-reference | integer `share_type` + text `share_with` + integer `parent`, app dispatch | SUPPORTED |
| `share LEFT JOIN filecache LEFT JOIN storages` (+ isAccessibleResult) | semi-joins (`inList` of file ids, then storages) | SUPPORTED (join cost: **GAP** nextcloud-20) |
| `file_target LIKE escapeLike(p) . '/_%'` | `startsWith(p + "/")` and `neq(p + "/")` | SUPPORTED |
| getAccessList's `(type <> 0 AND type <> 2) OR accepted = 1`, groups expanded via group_user | `or(and(neq, neq), eq)` + semi-join | SUPPORTED |
| Delete `WHERE id = ? OR parent = ?`, groupDeleted, userDeleted, cleanByMountId | load + `remove()` each, in a transaction | SUPPORTED / **GAP** nextcloud-13 (no delete-by-filter) |
| `expiration` DATETIME with NULL = never | `date()`, `lt`/`gte`, `isNull` | SUPPORTED |
| `attributes` JSON column | `json()` | SUPPORTED |
| Bitmasks: `permissions & SHARE`, `flags & FLAG_INDEXED` | `inList` of the values having the bit | **GAP** nextcloud-18 |
| AppConfig set with type-conflict check, lazy/fast split, getApps | deterministic uuid, `get` + `save`, `eq("lazy")`, `distinct` | SUPPORTED |
| UserConfig `LOWER(indexed) = LOWER(?)` | rows of the key loaded, compared in JS | **GAP** nextcloud-17 |
| Case-insensitive login (`uid_lower = mb_strtolower(?)`), ci uniqueness | lower-cased shadow column with a unique index (exactly Nextcloud's approach) | SUPPORTED |
| `ORDER BY LOWER(displayname), uid_lower`; `ORDER BY configvalue DESC, LOWER(userid)` | app-maintained `displayname_lower` column; the second has no column to stand on | **GAP** nextcloud-17 |
| Groups: users ⇄ groups, idempotent add, `ORDER BY uid LIMIT/OFFSET`, COUNT(DISTINCT uid) over preferences ⋈ group_user | composite-key pivot, `sort().slice()`, semi-join + `countDistinct` | SUPPORTED (live Postgres order: **BUG** nextcloud-5 (fixed)) |
| "INSERT; on unique violation …" (Cache::insert, Storage, createGroup, assignTags, insertIgnoreConflict) | generated uuid + unique index on the natural key + driver-aware `isUniqueViolation()` | **GAP** nextcloud-15 |
| Job queue: `ORDER BY last_checked LIMIT 1`, `class NOT IN`, optimistic reservation `WHERE id AND reserved_at = ? AND last_checked = ?` | `filter/sort/slice`, guarded `patch(uuid, spec, { where })` | SUPPORTED single process; concurrent: **GAP** nextcloud-10 |
| `GROUP BY class ORDER BY count` | `groupBy` + sort in JS | SUPPORTED |
| Long text: 32,000-char job argument, share note with emoji | `text()` | SUPPORTED |
| Lock counters `lock = lock + 1 WHERE lock >= 0`, `lock = -1 WHERE lock = 0`, TTL cleanup | `patchWhere` with `inc` and guards; `lt("ttl")` + remove | SUPPORTED single process; concurrent: **GAP** nextcloud-10 |
| Mount lookups: `mount_point_hash IN (ancestors)`, `CONCAT(f.path, '/') = SUBSTRING(:p, 1, LENGTH(f.path) + 1)` | hashes / ancestor paths enumerated in JS + `inList` | SUPPORTED |
| System tags: polymorphic mapping, `DISTINCT objectid`, keyset `objectid > ? ORDER BY objectid` over VARCHAR, `COUNT = n` | text `objectid`, `sort().slice()`, `count()` | SUPPORTED (mixed-type comparands: **BUG** nextcloud-2 (fixed); PG group keys: **BUG** nextcloud-9 (fixed)) |
| Transactions (moveFromCache, removeChildren, cleanByMountId, rollback on error) | `orm.transaction` + tx-scoped repositories | SUPPORTED (Mongo not atomic: **BUG** nextcloud-7 (fixed)) |
| Soft delete | — | n/a: Nextcloud's trash moves files into `files_trashbin/` (seeded) with its own table, no deleted-at column |
| Money / decimals | — | n/a: sizes are bigints, quotas are strings |

## Findings

### Bugs (reproduced in `bugs.test.ts`; each was run once as a plain `it` and fails for the stated reason)

**Status:** every bug below is **FIXED** in this release unless its row says otherwise; each row says what changed (C1, C2, … name the cross-fixture bug cluster the fix belongs to; the same cluster recurs across fixtures). Their repros in `bugs.test.ts` now run as plain `it` and assert the fixed behaviour.

| id | Severity | Engines | What happens | What should happen |
| --- | --- | --- | --- | --- |
| nextcloud-1 **FIXED** | **high** (new) | MySQL | A uuid longer than 64 characters is refused: "Data too long for column 'uuid' at row 1" — the MySQL dialect declares the uuid column `varchar(64)` (`dialect.ts` `MYSQL_TYPES.uuid`, "a 32-char uuid PK"). Natural composite keys of Nextcloud's config/membership tables (`[userid, appid, configkey]` with a 36-char LDAP uid = 73 chars) work on every other engine. Nothing documents a limit; `createInstance` accepts any non-empty string. | Accept the same uuids everywhere (`varchar(255)`/TEXT with a prefix-free PK, or validate the length on every engine and document it). **Fixed (C40):** The MySQL uuid column is `varchar(255)`. |
| nextcloud-2 **FIXED** | **medium** (new) | Postgres, pg-mem, MySQL (coerce), SQLite (`gt`) vs reference/IndexedDB/Mongo | A comparand of the wrong JSON type matches differently per engine: `eq("systemtagid", "1")` on an integer column matches on PG/MySQL and nothing on the reference; `eq("objectid", 12)` on a text column matches `"12"` on PG and `"12"` *and* `"012"` on MySQL; `gt(text, 9)` matches every string on SQLite. Nextcloud does exactly this (haveTag binds string tag ids to an INT column; item_source/objectid are VARCHAR file ids) and lets the database coerce. | One semantics (§11: a backend never changes a result): validate/encode comparands through the property's type (as patch values now are) or reject them; at least make SQL type-exact. **Fixed (C41):** A comparand of the wrong JSON type is folded to the reference's type-exact answer in `preprocessWhere`, before the query reaches the store. |
| nextcloud-3 **FIXED** | **medium** (new) | SQLite, Mongo | `upsert()` inserts without the properties' `default`s on the native-upsert path (`Repository.upsert` → `encodeFields(setOnInsert)` + `encodeFields(set)`); the reference/IDB/PG/MySQL insert through `createInstance`, which applies them. A filecache_extended row created by setExtensionValues has no `creation_time` (NOT NULL DEFAULT 0 in Nextcloud): `isNull("creation_time")` matches it there only. | Apply defaults to the inserted row on every path. **Fixed (C6):** Native upsert builds its insert like `createInstance` + `save`: it keeps the caller's uuid and `createdAt`, fills defaults, and checks `required`. |
| nextcloud-4 **FIXED** | **medium** (new) | Mongo | `upsert()` with a field in both `set` and `setOnInsert` throws "Updating the path 'upload_time' would create a conflict" — `MongoBackend.upsert` sends it under `$set` and `$setOnInsert`. The documented merge ("created from setOnInsert + set") works everywhere else. | Drop from `$setOnInsert` every field present in `$set`. **Fixed (C8):** The Repository leaves `set`'s fields out of the insert half, and `MongoBackend` drops from `$setOnInsert` every path `$set`/`$unset` writes; `set` wins on insert. |
| nextcloud-5 **FIXED** | medium (recurring: wordpress-1, redmine-6, zammad-1) | live Postgres | `ORDER BY uid` follows the database collation: group member pages (`usersInGroup`, `searchInGroup`) start "alice, bob" on Postgres and "Charlie, alice" elsewhere. | Code-unit order (`COLLATE "C"`), as §11 promises. **Fixed (C1):** Postgres declares every text-backed column `text COLLATE "C"` (created, added or retyped), so sorts, ranges, keyset pages and MIN/MAX follow code-point order; tables from an earlier release need the ALTER in docs/UPGRADING.md. |
| nextcloud-6 **FIXED** | medium (recurring: wordpress-5) | SQLite, Mongo | `upsert(…, { setOnInsert: { uuid } })` inserts under a generated uuid, so the 1:1 filecache_extended row keyed by fileid is not found by `getMany([fileid])`. | Honour a caller-supplied uuid. **Fixed (C6):** Native upsert builds its insert like `createInstance` + `save`: it keeps the caller's uuid and `createdAt`, fills defaults, and checks `required`. |
| nextcloud-7 **FIXED** | high (recurring: discourse-8, osticket-3, zammad-14) | Mongo | `orm.transaction` is not atomic: a moveFromCache whose folder update hits UNIQUE (storage, path_hash) throws, but the children are already rewritten to the target path — a half-moved, inconsistent tree. | All-or-nothing, or refuse `transaction()` on a non-transactional store. **Fixed (C5):** A Mongo persist of several records is one multi-document transaction on a replica set, and is undone on failure on a standalone server (`MongoRestoreError` if the undo fails). |
| nextcloud-8 **FIXED** | medium (recurring: discourse-4, osticket-6, redmine-8, zammad-7) | SQLite | `patchWhere(…, { reminder_sent: true })` throws "Provided value cannot be bound to SQLite parameter 1" (share reminder job). | Bind booleans as 0/1, like `save()` does. **Fixed (C3):** SQLite/D1 send a boolean in a set-based write through `json(?)`, so `json_set` stores a JSON boolean, as `save()` does. |
| nextcloud-9 **FIXED** | medium (recurring: wordpress-6, zammad-5) | live Postgres | `groupBy("systemtagid")` (tag usage) returns keys `"1"`, `"2"` (bigint through `pg`), numbers elsewhere. | Decode group keys like row values. **Fixed (C4):** The Repository decodes every group key to the field's runtime type (number, boolean, `Date`, codecs decoded) on every engine; computed keys take their expression's result type. |

Also observed, already reported elsewhere and not re-pinned: after a failed `persist()`, `get(uuid)` returns
the never-stored instance from the identity map (mastodon-11; why nextcloud-1 reads back through a
query); pg-mem does not roll back a failed transaction (osticket README — a harness limitation; Mongo is
the only real engine that doesn't); `text()` is a 64 KB MySQL TEXT (wordpress-4) — not hit by this
slice, whose largest values (32,000-char job arguments, which PHP's `json_encode` keeps ASCII) fit.

### Gaps (pinned in `app.test.ts` with the workaround that works today)

| id | Severity for Nextcloud | What is missing | Workaround pinned / what it costs |
| --- | --- | --- | --- |
| nextcloud-10 | **high** | Atomic guarded updates and increments on the reference, IndexedDB, Postgres and MySQL (documented: read-then-write unless the backend has `patchMany`). DBLockingProvider — Nextcloud's file locking whenever Redis isn't configured — is nothing but `UPDATE … WHERE lock = 0`; JobList::getNext's reservation and the Propagator's `size = size + ?` rely on it too. The library already has an atomic compare-and-set per store (`LeasingBackend`, used only by the migration runner). | Test "concurrent exclusive lock" (deterministic read barrier around the backend): **both** app servers are granted the same exclusive lock on the reference, IndexedDB, pg-mem, Postgres and MySQL; exactly one on SQLite and Mongo. No workaround inside the library; an app would need `orm.raw()` per dialect. |
| nextcloud-11 | **high** | Partial push-down. When any conjunct can't compile — a `startsWith`/`includesText` whose value contains `%`, `_` or `\`, any `caseInsensitive` match, any equality on a `boolean()` — the Postgres/MySQL backends run `SELECT * FROM table` with no WHERE at all (the pushable `storage = ?` is dropped too) and filter, sort and page in memory, without the warning ARCHITECTURE.md §11 promises. In Nextcloud that is getChildIds of every folder with `_` in its name (e.g. "Photos_2024"), every file/user/group search (ILIKE), share filters on `reminder_sent`: full reads of `oc_filecache`/`oc_share`. | Test "no partial push-down" pins the emitted SQL (pg-mem behind a logging client). Results stay correct; the cost is the table size per query. Escaping LIKE metacharacters (`ESCAPE '\'`), pushing ASCII `lower(col) LIKE lower(?)`, booleans, and the compilable conjuncts of an AND would remove most of it. |
| nextcloud-12 | medium | String functions in set-based updates: SUBSTRING, CHAR_LENGTH, MD5 (Cache::moveFromCache rewrites a whole subtree in one UPDATE). `concat` exists alone. | Read every descendant, compute path + path_hash in JS, save each in one transaction: O(subtree) rows read and written; on batching engines reads inside the transaction don't see its writes. |
| nextcloud-13 | medium | Delete by filter (`DELETE … WHERE storage = ? AND fileid IN (…)`, `WHERE id = ? OR parent = ?`, `ttl < now`, `appid = ?`). `patchWhere` has no `removeWhere` counterpart. | Load the rows, `remove()` each, one flush (Storage::cleanByMountId test, also share/lock/config deletes). |
| nextcloud-14 | medium | AUTO_INCREMENT / insert id. | `MAX(id) + 1` per insert; two processes get the same id (pinned) and the unique id index rejects the second, so every insert needs a retry loop. |
| nextcloud-15 | medium | Insert-only writes and a portable unique-violation error. Nextcloud's idiom is "INSERT and branch on REASON_UNIQUE_CONSTRAINT_VIOLATION". `create(…, { onConflict })` exists only on the in-memory and SQLite backends (documented); `save()` with a natural uuid silently *replaces* the existing row; the error is `UniqueConstraintError` on the reference and SQLite only (Postgres 23505, MySQL ER_DUP_ENTRY, Mongo 11000, IndexedDB ConstraintError otherwise). | Generated uuid + unique index on the natural key, and an `isUniqueViolation()` that knows every driver's error (pinned per engine). |
| nextcloud-16 | medium | Unicode case-insensitive matching. Nextcloud's ILIKE is Unicode-aware on Postgres and MySQL (only its SQLite/Oracle `LOWER() LIKE LOWER()` is ASCII). "übersicht" doesn't find "Übersicht.md", "ärzte" doesn't find "Ärzte" (documented ASCII-only folding). | Fetch the candidates and fold in JS — a full read of the user's file tree per search — or a folded shadow column. |
| nextcloud-17 | medium | `LOWER()` (or any value function) in filters and ORDER BY: UserConfig's case-insensitive equality search, `ORDER BY LOWER(displayname), uid_lower`, `ORDER BY configvalue DESC, LOWER(userid)`. | App-maintained `displayname_lower` column (every rename must update it); the config search loads every row of the key and compares in JS; the `LOWER(userid)` tiebreak falls back to the stored case. |
| nextcloud-18 | low | Bitwise AND in filters (`permissions & 16`, `flags & 2`). | `inList` of every value with the bit set (16 of 32 for share permissions) — fine for Nextcloud's 5-bit masks. `mod()` arithmetic also works, except on pg-mem (osticket-9). |
| nextcloud-19 | medium | A 64-bit integer type. Snowflake ids (Nextcloud 33+) are `(seconds since 2025-10-01) << 32` plus low bits, past 2^53 from 24 days after that epoch (the fixture's are ~2.5e16); `integer()` rounds them (pinned: `Number(id) === Number(id) + 1`), and their decimal text sorts wrong (a 10-digit id after a 17-digit one; `run_id < cutoff` deletes 3 of the 4 old runs). | Decimal string as uuid + zero-padded 20-digit key for ORDER BY and ranges: two columns per id, every comparison through the padded copy. |
| nextcloud-20 | low | Joins: `share ⋈ filecache ⋈ storages`, `mounts ⋈ filecache` (including a reverse-prefix condition), `preferences ⋈ group_user`. | Semi-joins: one query for the keys, a second `inList` — a round trip and an IN-list per join (Nextcloud already chunks its IN-lists at 1,000). The reverse prefix is replaced by enumerating the ancestor paths in JS. |

## How Nextcloud's own portability choices compare

- **Booleans as SMALLINT** (for Oracle): the port does the same for `lazy`, `available`,
  `time_sensitive`, `accepted`, … — which also sidesteps nextcloud-8 and the boolean full-scan of
  nextcloud-11. The two real BOOLEAN columns (`password_by_talk`, `reminder_sent`) hit both.
- **Hashing long keys** (`path_hash`, `mount_point_hash`, storage ids > 64 bytes, gids > 64 chars) to
  stay under index key limits: the port needs the same discipline, and one more — composite uuids must
  stay under 64 characters for MySQL (nextcloud-1), and unique text columns under 255 (discourse-2).
- **Case-insensitive identity through a lower-cased column** (`uid_lower`): maps 1:1; the library adds
  nothing and needs nothing more here.
- **ILIKE differs per platform in Nextcloud itself** (Unicode on Postgres/MySQL, ASCII on SQLite/Oracle);
  the library is consistently ASCII (nextcloud-16) — consistent, but below Nextcloud's production DBs.
- **Collation**: Nextcloud inherits each database's order; the library promises one order and keeps it
  everywhere except live Postgres (nextcloud-5).
- **Type coercion**: Nextcloud relies on the database to compare a string id with an INT column; the
  library's engines disagree on whether that matches (nextcloud-2).
- **Concurrency**: Nextcloud locks rows (`SELECT … FOR UPDATE ORDER BY path_hash`) and depends on atomic
  `UPDATE … WHERE`; the library offers neither on Postgres/MySQL (nextcloud-10).
- **"A failed insert aborts the transaction on some platforms"** (Cache::setExtensionValues avoids it):
  the library's `upsert` covers that — modulo nextcloud-3/-4/-6.

## Takeaway

Nextcloud's data model ports cleanly and agrees across seven engines: the file tree with md5 path hashes
and NFC paths, folder listings and size aggregation over bigint sizes, set-based propagation with
GREATEST/CASE expressions, polymorphic shares with per-user group overrides, composite-key config
stores, case-insensitive logins, the users⇄groups pivot, the job queue with optimistic reservation,
lock counters, mount lookups and the polymorphic tag mapping. What Nextcloud leans on that the library
cannot give it is **atomic guarded updates on Postgres/MySQL** (its database locking and job reservation
are unsafe across two app servers — nextcloud-10), **queries that stay in the database** when a filter
has a `_`, a case-insensitive match or a boolean (nextcloud-11 — the file cache is the biggest table of
any instance), **64-bit ids** for its new snowflake keys, and **set-based string updates** for moves.
The bugs that would bite a MySQL or Mongo deployment first are **nextcloud-1** (composite natural keys
refused on MySQL), **nextcloud-7** (a failed move corrupts the tree on Mongo) and **nextcloud-2** (string
ids against integer columns silently match on SQL and not elsewhere).
