# Stability and deprecation

object-repository follows [semantic versioning](https://semver.org) from 3.0.0 on. This page says what
that covers.

## What is public

- **The entry points** in `package.json`'s `exports` (and `jsr.json`'s, which are the same): the root
  package, `/sqlite`, `/postgres`, `/mysql`, `/mongo`, `/indexeddb`, `/sql`, `/decorators`,
  `/migrations`, `/sync`, `/transport`, `/transport/server`, `/compat/mongo` and `/embedded`. What
  each exports, with its signatures and members, is listed in [api-report.md](../api-report.md). A
  test fails when the code no longer matches that file, so every change to it is reviewed
  (`pnpm api:report` rewrites it).
- **Behaviour the docs describe**: query results, which agree on every engine with the in-memory
  reference ([DECISIONS.md](DECISIONS.md) §4); error classes and their `code`s; the stored layout the
  guides describe (a column per scalar field plus `_extra`, the SQLite layout in [sqlite.md](sqlite.md)).
- **The wire protocol** between `RemoteBackend` and `BackendAdapter`, and between `SyncBackend` and
  `SyncTargetAdapter`. Within a major version a newer server keeps answering an older client: what it
  adds is listed in the handshake (`patchMany`, `upsert`, `vectorSearch`, `textSearch`; for sync, the
  `features` each end understands, such as `reset`), and a client uses only what is listed.

## What is not

- Deep imports (`object-repository/dist/...`) and anything not exported from an entry point.
- Reserved models (names starting with `_`, such as `_object_repository_migration_log`) and their contents.
- Error messages (match on the class or the `code`, not the text) and the SQL the compiler emits.
- Anything marked experimental in its doc comment.

## In each kind of release

- **Patch** (`3.0.x`): fixes. A fix can make an operation refuse something it used to do wrongly (the
  in-memory reference is the spec), and it says so in the changelog.
- **Minor** (`3.x.0`): additions. That includes new exports, new optional members of an options
  object, new optional `Backend` capabilities (a backend without one keeps working, through the
  Repository's fallback) and new wire methods (listed in the handshake). A new member of an exported union
  (`MigrationOp`, `WireMethod`, …) is an addition too: an exhaustive `switch` over one has to name it before it
  compiles again. Nothing that worked stops working.
- **Major** (`x.0.0`): anything else, listed in [UPGRADING.md](UPGRADING.md) with what to change.

## Deprecation

A public name is deprecated with a `@deprecated` doc comment that names its replacement, and a changelog
entry. It keeps working for the rest of that major version and is removed in the next one at the
earliest. Where the replacement can be called with the same meaning, the old name stays as an alias of
it until then.

## Stored data

A release never changes data it has already stored. A layout change comes as a migration step you run
(`orm.migrate`), or as a documented conversion such as `sqliteColumnsSql()`. It is never applied silently
when a backend opens.
