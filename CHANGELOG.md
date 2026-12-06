# Changelog

## Unreleased

- Added `create` / `queueCreate` with `onConflict` ("fail" | "ignore") on insert-only backends (in-memory, SQLite/D1).
- Added conditional `patch(uuid, spec, { where })`.
- `patchWhere` now returns the number of records actually changed.
- SQLite/D1 unique violations map to `UniqueConstraintError`; added `SqliteBackendOptions.ensureSchema`.
- Added `DurableObjectSocketHost` to `object-repository/transport`.
- Fixed: `patch` / `patchWhere` now validate and encode `set` values through the field's codec, like `create`/`save`. A `json()` field patched with an object was stored raw and broke the next read; a `date()` field was stored as an ISO string instead of epoch ms.

See the README section "Insert-only writes, conditional patch, and SQLite schema ownership".
