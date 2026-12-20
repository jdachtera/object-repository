# Nextcloud fixture

The core data layer of Nextcloud server ported to object-repository and run on every engine the test harness
has: the in-memory reference, SQLite, IndexedDB, Postgres via pg-mem, and live Postgres, MySQL and Mongo. It
covers the file cache, sharing, app and user config, users and groups, background jobs, database file
locking, cached mounts and system tags.

**Source:** https://github.com/nextcloud/server at commit `13de1ebc83b25d63ebf9cbc5f6c44e7a2670a504`. The schema
comes from `core/Migrations/` (the base schema `Version13000Date20170718121200.php` and the later migrations
of these tables). The queries come from `lib/private/Files/Cache/`, `Share20/DefaultShareProvider.php`,
`AppConfig.php`, `Config/UserConfig.php`, `User/`, `Group/Database.php`, `BackgroundJob/`,
`Snowflake/SnowflakeGenerator.php`, `Lock/DBLockingProvider.php`, `Files/Config/UserMountCache.php` and
`SystemTag/`.

## What it covers

- `models.ts`: 16 tables. They cover storages, mimetypes, filecache, filecache_extended, mounts, share,
  appconfig, preferences, users, groups, group_user, jobs, job_runs, file_locks, systemtag and
  systemtag_object_mapping. It also holds the helpers Nextcloud computes in PHP: md5 path hashes, NFC
  normalisation, snowflake ids and gid hashing.
- `seed.ts`: a small instance. The file tree has a 5 GB photo, a folder not yet sized, `%` and `_` in folder
  names, NFC/NFD and case twins, CJK and emoji names, and a trashbin. It has user, group,
  per-user-group-override and link shares, config, users and groups, snowflake-keyed jobs, locks, mounts
  and system tags.
- `services.ts`: Nextcloud's PHP methods ported one by one. Each names the method it ports.
- `app.test.ts`: cases labelled SUPPORTED or GAP. Each runs on every engine and is held to the reference.
- `bugs.test.ts`: library bugs found while porting (nextcloud-1 to nextcloud-9). All of them are fixed, and
  the cases are now regression tests.

## Modeling decisions

- Numeric AUTO_INCREMENT keys (`fileid`, share `id`, …) are the record's `uuid` in decimal, and also an
  `integer()` column. The app allocates ids as `max + 1`.
- Composite primary keys (appconfig, preferences, group_user, the tag mapping) become an md5 of the key
  parts (`naturalKey`), plus a unique index over the columns.
- Snowflake ids (`jobs.id`, `job_runs.run_id`) exceed 2^53. The `uuid` is the decimal string, and `run_key`
  is a zero-padded copy that orders and range-compares like the number.
- SMALLINT booleans are `integer()` 0/1, as Nextcloud does for Oracle. The two real BOOLEAN columns
  (`password_by_talk`, `reminder_sent`) are `boolean()`.
- `path_hash` and `mount_point_hash` are computed by the app (md5 of the NFC path). Case-insensitive login
  uses Nextcloud's own `uid_lower` column.
- Joins become semi-joins: one query for the keys, then `inList`/`getMany`.
- Users get one extra column, `displayname_lower`, for `ORDER BY LOWER(displayname)`.

## Running

The live engines are skipped when their server is unreachable, unless `REQUIRE_LIVE_DBS=1` is set. The URLs
below are the defaults.

```sh
PG_URL=postgres://test:test@127.0.0.1:5432/test \
MYSQL_URL=mysql://test:test@127.0.0.1:3306/test \
MONGO_URL=mongodb://127.0.0.1:27017 \
REQUIRE_LIVE_DBS=1 pnpm exec vitest run src/fixtures/nextcloud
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

- **String functions in set-based updates.** `Cache::moveFromCache` rewrites a subtree with
  `SUBSTRING`/`MD5`. The port reads every descendant and saves each one in a transaction.
- **Deleting inside a transaction.** `cleanByMountId` loads and removes each row, because `removeWhere` is
  refused there on the batching engines.
- **Unicode case-insensitive matching.** Nextcloud's ILIKE is Unicode-aware on Postgres and MySQL, but the
  library folds ASCII only.
- **Unicode `LOWER()` in ORDER BY.** Display names sort on `displayname_lower` (`mb_strtolower`); `lower()`
  folds ASCII only. (getLastLoggedInUsers sorts by `lower(field("userid"))`; UserConfig's case-insensitive value
  search filters with `lower()`.)
- **Bitwise AND.** `permissions & SHARE` is an `inList` of every value with that bit set.
- **64-bit integers.** Snowflake ids use a padded text key.
- **AUTO_INCREMENT.** `MAX(id) + 1` collides between two processes, and the unique id index refuses the
  second.
- **Insert-only writes and a portable unique-violation error.** Nextcloud's idiom is "INSERT, branch on
  unique violation". The port uses a driver-aware `isUniqueViolation()`.
- **Guarded updates on pg-mem.** DBLockingProvider and JobList reservations rely on atomic
  `UPDATE … WHERE`. This works on every engine except pg-mem, which has no real locks; the concurrent-lock
  case pins this.
