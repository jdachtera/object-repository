# SQLite and D1

`SQLiteBackend` (`node:sqlite`, `better-sqlite3`) and `D1Backend` (Cloudflare D1) store each model as a
table with one typed column per scalar field. Values the model doesn't declare go in an `_extra` JSON
column. Postgres and MySQL use the same layout and the same compiler (`SqlBackend`), so filters, sorts,
aggregates and indexes work on real columns. A save writes only the columns it changed.

```ts
import { DatabaseSync } from "node:sqlite";
import { SQLiteBackend, D1Backend } from "object-repository/sqlite";

const orm = new RepositoryManager({ backend: new SQLiteBackend(new DatabaseSync("app.db")) });
// On Workers:
const orm = new RepositoryManager({ backend: new D1Backend(env.DB) });
```

SQLite 3.38 or later (for `->` and `json_each`). D1 and Node's `node:sqlite` qualify.

## Full-text search

A `text` index is an FTS5 table, `<model>__fts_<index>`, over the index's text fields, with the model's
table as its content (`unicode61`, case and accents folded, no stemming). Triggers on the model's table
keep it in step. It is built with its triggers and filled from the table in one transaction, so a start that is
cut short leaves none of it; one that 3.0.0-rc.9 or earlier left unfilled is filled at the next start. A
migration step that drops, renames or retypes a column builds it again in the step's own transaction, over the
columns as they are then, whether or not the model is defined in that process. An index over a dropped column
goes with it.
`search(query, { fields, index })` reads through it, best `bm25` first. A build of SQLite
without FTS5 keeps the portable search, as does an index declared over other fields than the table has
(`onProvisionError` names the migration to write).

## Layout

| Stored type                     | Column                                                  |
| ------------------------------- | ------------------------------------------------------- |
| `text`                          | `TEXT`                                                  |
| `integer`, `date` (epoch ms)    | `INTEGER`                                               |
| `bigint`                        | `INTEGER` (signed 64-bit; see below for D1)             |
| `decimal(p,s)`                  | `TEXT`: fixed-width digits that sort as the amounts do  |
| `float`                         | `REAL`                                                  |
| `boolean`                       | `INTEGER` (1/0)                                         |
| `json`                          | `TEXT`: the JSON text the `json()` codec produced       |
| `array`, `embedded`, `scalar`   | `TEXT`: the value JSON-encoded                          |
| `vector(n)`                     | `TEXT`: `[0.1,0.2]`; a new table has these columns last |

SQLite reads a row from its start, so a column behind a vector costs reading through some 19 KB of it. Keep
that order in a schema of your own: every other column and `_extra` first, vectors last.

`NULL` means absent: a stored `null` in a non-`nullable()` scalar reads back as missing. A value nested deeper than
1,000 levels in an `array()`, `embedded()` or undeclared field is refused: SQLite couldn't read the column after.

Indexes are column indexes named `<model>_<index>`. A unique index over a path into an `embedded()`
field is built on the JSON value at that path. A partial unique index's predicate becomes the index's
`WHERE`. An `exists()` predicate has no index form and is refused, as on MySQL.

A `bigint()` value past 2^53 needs a driver that reads integers exactly: `node:sqlite` and better-sqlite3
do (the backend asks for bigints). D1's API returns every integer as a JavaScript number, so reading
such a value there fails with a `RangeError` rather than returning a rounded one.

SQLite has no exact decimal type, so a `decimal()` column holds the amount's sortable key as text (for
`decimal(20,2)`, `12.30` is `d02100000000000000001230`): comparisons, sorting and unique keys are exact,
and `sum`/`min`/`max` over it are reduced in JavaScript. Read the column through the library, not as a
number in your own SQL.

## Options

- `ensureSchema` (default `true`): create tables, columns and indexes on first use. Set it to `false` when
  your own migrations own the schema (a wrangler `migrations/d1` folder). The library still creates its
  own journal and lease tables (`_object_repository_*`). Nothing is asked of the database on first use
  then, so a backend built per request (a Worker) costs no extra queries.
- `maxParams`: the most parameters one statement may bind. The default is 32,766 on SQLite and 100 on
  D1. Multi-row writes are split to stay within it and at some 4 million characters, and `IN` lists bind as
  one JSON parameter.
- `convertBlobTables` (default `false`): see [Converting a 3.0.0-rc.3 database](#converting-a-300-rc3-database).
- `uniquePreCheck`, `onScan`: as on `SqlBackend`.

## Transactions

There is one connection. Statements take turns, and a `persist()` is one `BEGIN IMMEDIATE … COMMIT`
(one `batch()` on D1). There is no interactive transaction. `orm.transaction` collects its writes and
commits them in one `persist()`: `patch`, `patchWhere`, `upsert` and `create` inside it read the record, with
the transaction's own writes applied, and queue the result. Where another writer has changed what they went by when it commits, it
is refused (`TransactionConflictError`; `{ retries }` runs it again). A write while your own `BEGIN` is open on the
database is refused ("cannot start a transaction within a transaction"); yours stays open. A read is part of
it, and so is a table the read creates: after your `ROLLBACK` the next use creates it again. (Of a driver that is
asynchronous and has neither `isTransaction` nor `inTransaction` the library can't tell: let `await orm.ready()`
finish before you open a transaction there.) Several backends over one database handle share its turns.

D1 runs a read and a later write in separate requests, so nothing reads and then writes. A patch of
`set`, `unset`, `inc` and `mul` on columns is one `UPDATE … RETURNING`, so concurrent increments and
guards (`patchWhere` with a cap, a version claim) hold. Any other patch (`push`, a computed value, a field
in `_extra`) is a compare-and-set: the `UPDATE` matches the columns as read, and is tried again when
another write got in between. `create()` learns of a conflict from its own `INSERT`.

## What runs in memory

Everything compiles to SQL except:

- A date part or `dateToString` with an IANA timezone. SQLite's `strftime` has no zones, so the rows are
  filtered or grouped in memory, with the same results as elsewhere.
- A value expression over operands of another kind than its operator takes: arithmetic over a `text()` field, a
  `float()` or `boolean()` in a `concat`, values of two kinds compared or side by side in a `coalesce` or `cond`. So
  does arithmetic over a `decimal()` or `bigint()` field.
- Filters that can't be compiled whole. Their compilable part narrows the read, and the rest runs over
  those rows. `onScan` reports these.

Text matching (`includesText`, `startsWith`, `endsWith`) compares exactly, like the in-memory
reference. It doesn't use SQLite's `LIKE`, which folds ASCII case.

## Converting a 3.0.0-rc.3 database

3.0.0-rc.3 and earlier stored a whole record as JSON in a `data` column, so each table was
`(uuid, data)`. This release refuses such a table with `SqliteBlobLayoutError` (code
`SQLITE_BLOB_LAYOUT`) and writes nothing to it. Reading it as columns would find it empty, and writes
would land where an older build doesn't look. Convert it once, in one of two ways.

**On provisioning.** Open the backend with `convertBlobTables: true`:

```ts
const backend = new SQLiteBackend(db, { convertBlobTables: true }); // or new D1Backend(env.DB, { … })
```

Each blob table is converted the first time its model is provisioned. One transaction per table (one
batch on D1) does the work:

1. Rename the table aside; its old expression indexes go with it.
2. Create the new table.
3. Copy every row: declared fields into their columns, the rest into `_extra`.
4. Drop the old table.

Provisioning then builds the indexes. If the copy fails, the table stays as it was. Every process can
set the option: the check runs again inside the transaction, so a table that is already converted is
left alone. The migration journal and lease tables are converted too, and applied migrations stay
applied.

**As SQL, for a schema you own** (`ensureSchema: false`, wrangler migrations):

```ts
import { sqliteColumnsSql, sqliteLibraryModels } from "object-repository/sqlite";

defineModels(orm); // your define() calls
writeFileSync("migrations/d1/0042_columns.sql", sqliteColumnsSql({ ...orm.layouts(), ...sqliteLibraryModels }));
```

`orm.layouts()` gives every defined model's fields and indexes. Add `sqliteLibraryModels` if the
database has the journal tables, which it does if `migrate()` ever ran. Add tables that have no declared
fields, such as sync bookkeeping, as `{ fields: [] }`. Every table you name must still be in the blob
layout. Run the script once, in one transaction: a wrangler migration file is one, so don't add
`BEGIN`/`COMMIT` there. An index over a path into a `json()`, array or scalar column is left out, as
`createModel` leaves it out.

Run the data checks in [UPGRADING.md](UPGRADING.md#sqlite-and-d1) before converting: they read the
`data` column.
