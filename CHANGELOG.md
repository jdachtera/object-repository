# Changelog

## Unreleased

- Added `create` / `queueCreate` with `onConflict` ("fail" | "ignore") on insert-only backends (in-memory, SQLite/D1).
- Added conditional `patch(uuid, spec, { where })`.
- `patchWhere` now returns the number of records actually changed.
- SQLite/D1 unique violations map to `UniqueConstraintError`; added `SqliteBackendOptions.ensureSchema`.
- Added `DurableObjectSocketHost` to `object-repository/transport`.

See the README section "Insert-only writes, conditional patch, and SQLite schema ownership".
