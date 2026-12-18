/**
 * Converting a SQLite/D1 table from the layout of 3.0.0-rc.3 and earlier — the whole record as JSON in
 * `data` beside `uuid` — to the columnar one: a column per declared field, the rest in `_extra`.
 *
 * Two ways in, both explicit:
 * - `new SQLiteBackend(db, { convertBlobTables: true })` (or `D1Backend`): each blob table is converted
 *   the first time its model is provisioned, atomically (one transaction; one batch on D1).
 * - `sqliteColumnsSql(models)`: the same statements as text, for a deploy that owns its schema
 *   (`ensureSchema: false`, a wrangler `migrations/d1` file).
 */
import type { FieldSpec, IndexSpec } from "../../core/Backend.js";
import { MIGRATION_LOG_MODEL, SCHEMA_STATE_MODEL, LOG_FIELDS, STATE_FIELDS } from "../../migrations/journal.js";
import { lowerToSql } from "../sql/lower.js";
import { sqliteDialect } from "../sql/sqliteDialect.js";

/** A model's stored layout: what `RepositoryManager.layouts()` returns per model. */
export interface ModelLayout {
  fields: FieldSpec[];
  indexes?: IndexSpec[];
}

/**
 * The library's own tables. A database an rc.3 build migrated holds them in the blob layout too; include
 * them in `sqliteColumnsSql` when it does. (Sync bookkeeping tables have no declared fields: pass them as
 * `{ fields: [] }`, which keeps every value in `_extra`.)
 */
export const sqliteLibraryModels: Readonly<Record<string, ModelLayout>> = {
  [MIGRATION_LOG_MODEL]: { fields: LOG_FIELDS },
  [SCHEMA_STATE_MODEL]: { fields: STATE_FIELDS }
};

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;
const quote = (name: string): string => {
  if (!IDENT.test(name)) throw new Error(`Invalid SQL identifier: ${JSON.stringify(name)}`);
  return `"${name}"`;
};

/** The name the blob table is moved to while its rows are copied out; dropped at the end. */
export const blobTableName = (model: string): string => `${model}__rc3_blob`;

/**
 * The SQL that reads one field out of a blob row as the columnar backend would have written it
 * (`encodeValue`): JSON `null` and a missing key are SQL NULL; numbers, text and booleans (1/0) as
 * they are; `json()` values are already JSON text; array, embedded and scalar values are JSON-encoded.
 */
function extract(field: FieldSpec): string {
  const path = `'$.${quote(field.name)}'`;
  const type = `json_type("data", ${path})`;
  switch (field.type) {
    case "json":
      return `CASE ${type} WHEN 'null' THEN NULL WHEN 'text' THEN json_extract("data", ${path}) ELSE "data" -> ${path} END`;
    case "array":
    case "embedded":
    case "scalar":
      return `CASE ${type} WHEN 'null' THEN NULL ELSE "data" -> ${path} END`;
    default:
      return `json_extract("data", ${path})`;
  }
}

/**
 * Statements turning `model`'s blob table into the columnar layout, without its indexes: move the old
 * table aside (its indexes go with it), create the new one, copy every row — declared fields into
 * their columns, everything else (but `uuid`) into `_extra` — and drop the old table. Run them in one
 * transaction: a failure part-way leaves the blob table as it was.
 */
export function blobConversionStatements(model: string, fields: readonly FieldSpec[]): string[] {
  const blob = quote(blobTableName(model));
  const names = fields.map((field) => field.name);
  const removed = ["uuid", ...names].map((name) => `'$.${quote(name)}'`).join(", ");
  const columns = ['"uuid"', ...names.map(quote), '"_extra"'].join(", ");
  const values = ['"uuid"', ...fields.map(extract), `NULLIF(json_remove("data", ${removed}), '{}')`].join(", ");
  return [
    `ALTER TABLE ${quote(model)} RENAME TO ${blob}`,
    sqliteDialect.createTable(model, [...fields]),
    `INSERT INTO ${quote(model)} (${columns}) SELECT ${values} FROM ${blob}`,
    `DROP TABLE ${blob}`
  ];
}

/**
 * The SQL converting each named model's table from the rc.3 blob layout to columns, indexes included
 * (named and built as provisioning builds them), as one script: one statement per line, each ending in
 * `;`. Every table named must be in the blob layout — run it once, on the database the earlier build
 * left. Run it in one transaction (a wrangler migration file is one).
 *
 * An index over a path into a `json()`, array or scalar column is left out, as `createModel` leaves it.
 *
 * ```ts
 * writeFileSync("migrations/d1/0042_columns.sql", sqliteColumnsSql({ ...orm.layouts(), ...sqliteLibraryModels }));
 * ```
 */
export function sqliteColumnsSql(models: Readonly<Record<string, ModelLayout>>): string {
  const statements: string[] = [];
  for (const [model, layout] of Object.entries(models)) {
    statements.push(...blobConversionStatements(model, layout.fields));
    const lowered = lowerToSql({ kind: "createModel", model, fields: layout.fields, indexes: layout.indexes ?? [] }, sqliteDialect, new Set());
    // The first statement is the CREATE TABLE, already issued.
    for (const statement of (lowered ?? []).slice(1)) statements.push(statement.sql);
  }
  return statements.map((sql) => `${sql};\n`).join("");
}
