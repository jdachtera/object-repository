/**
 * The SQLite dialect of the columnar SQL backend (ARCHITECTURE.md §3, §11): each model is a real table
 * with one typed column per scalar field and the `_extra` JSON overflow, as on Postgres and MySQL. It
 * serves embedded SQLite (`node:sqlite`, `better-sqlite3`) and Cloudflare D1 alike.
 *
 * What differs from the server engines:
 * - Types are affinities: `INTEGER` for integers, dates (epoch ms) and booleans (0/1), `REAL` for floats,
 *   `TEXT` for text and every JSON-string type. Text compares with the `BINARY` collation, which is code
 *   point order, the reference's, so no collation clause is needed.
 * - JSON goes through the `->` operator (SQLite 3.38+), which yields a value's JSON text: compared with
 *   `json(?)`, a path equals a value type-exactly (`5` ≠ `"5"`, `true` ≠ `1`), as on the server engines.
 * - `LIKE` ignores ASCII case, so text matching uses `instr`/`substr` (`textMatch`), which also matches
 *   case-insensitively in SQL: SQLite's `lower()` is ASCII-only, as the reference's folding is.
 * - A column can't change type in place: `alterColumnTypeSteps` rebuilds it (a new column, the values
 *   copied through its affinity, the old one dropped, the new one renamed).
 */
import { columnDefs, isFoldKey, jsonText, type IndexKey, type SqlDialect } from "./dialect.ts";
import { decimalSpec } from "../../core/decimal.ts";
import { vectorDimensions } from "../../core/vector.ts";

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`Invalid SQL identifier: ${JSON.stringify(name)}`);
  return name;
}

function pageBound(value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid paging bound: ${JSON.stringify(value)} (expected a non-negative integer)`);
  }
  return value;
}

const SQLITE_TYPES: Record<string, string> = {
  uuid: "TEXT",
  text: "TEXT",
  integer: "INTEGER",
  bigint: "INTEGER", // bigint(): SQLite integers are signed 64-bit
  float: "REAL",
  boolean: "INTEGER",
  date: "INTEGER",
  json: "TEXT",
  array: "TEXT",
  embedded: "TEXT",
  scalar: "TEXT"
};

const q = (name: string) => `"${ident(name)}"`;

/** A JSON path into `column` at identifier segments: `$.a.b`, or `$`, the whole value, for none. */
const jsonPath = (path: readonly string[]) => `'${["$", ...path.map((segment) => ident(segment))].join(".")}'`;

/** The JSON key part of an index: the value's JSON text, NULL where it is a JSON `null` or missing. */
function jsonKeyPart(key: { column: string; path: readonly string[] }): string {
  const value = `(${q(key.column)} -> ${jsonPath(key.path)})`;
  return `(CASE WHEN ${value} <> 'null' THEN ${value} END)`;
}

/** A stored type's column type: a `decimal(p,s)` is TEXT holding its key's sortable digits (SQLite has no exact decimal). */
function sqliteType(type: string): string {
  return decimalSpec(type) || vectorDimensions(type) !== null ? "TEXT" : (SQLITE_TYPES[type] ?? SQLITE_TYPES.scalar!);
}

const placeholders = (count: number) => Array.from({ length: count }, () => "?").join(", ");

export const sqliteDialect: SqlDialect = {
  name: "sqlite",
  // SQLite has no identifier limit; this keeps the physical names as short as the server engines' are.
  maxIdentifierLength: 128,
  column: q,
  jsonExtract: (column, path) => `(${q(column)} -> ${jsonPath(path)})`,
  jsonValue: () => "json(?)",
  jsonKey: (column, path) => jsonKeyPart({ column, path }),
  // One JSON parameter for a whole list, whatever its length. For a JSON path the values come encoded
  // (`compileIn`), and `->` yields the same JSON text, so the comparison stays type-exact.
  anyOf: (expr, values) => ({ sql: `${expr} IN (SELECT value FROM json_each(?))`, params: [jsonText([...values], sqliteDialect)] }),
  inlineListMax: 0,
  columnType: (type) => sqliteType(type),
  concat: (parts) => `(${parts.join(" || ")})`,
  bigintHole: "CAST(? AS INTEGER)",
  // A decimal is TEXT here: the key's fixed-width digits, compared as text.
  decimalHole: () => "?",
  // Stock `lower`/`upper` fold ASCII only; `typeof` makes anything but text NULL (lower(5) would be '5').
  caseFold: (operand, upper) => `CASE typeof(${operand}) WHEN 'text' THEN ${upper ? "upper" : "lower"}(${operand}) END`,
  json: {
    // `json_type` is 'null' for a JSON null and SQL NULL only where the path is missing.
    has: (column, path) => `json_type(${column}, '$.${path.join(".")}') IS NOT NULL`,
    size: (column, length) => `(json_type(${column}) = 'array' AND json_array_length(${column}) = ${Number(length)})`,
    // `json_each` gives each element's JSON type beside its value: matched by both, as the reference does.
    contains: (column, value) => {
      const match =
        value === null
          ? { sql: "type = 'null'", params: [] }
          : typeof value === "boolean"
            ? { sql: `type = '${value ? "true" : "false"}'`, params: [] }
            : typeof value === "number"
              ? { sql: "type IN ('integer', 'real') AND value = ?", params: [value] }
              : { sql: "type = 'text' AND value = ?", params: [value] };
      return { sql: `(json_type(${column}) = 'array' AND EXISTS (SELECT 1 FROM json_each(${column}) WHERE ${match.sql}))`, params: match.params };
    },
    containsAny: (column, texts) => ({
      sql: `(json_type(${column}) = 'array' AND EXISTS (SELECT 1 FROM json_each(${column}) WHERE type = 'text' AND value IN (SELECT value FROM json_each(?))))`,
      params: [jsonText([...texts], sqliteDialect)]
    })
  },
  // `typeof` again: SQLite's `length(5)` is 1, and `substr`/`replace` take a number as its text.
  stringFn: (fn, operand, args) => {
    if (fn === "md5") return null; // no md5 in SQLite: computed in memory
    const call =
      fn === "length"
        ? { sql: `length(${operand})`, params: [] }
        : fn === "substr"
          ? { sql: `substr(${operand}, ${Number(args[0]) + 1}${args[1] === undefined ? "" : `, ${Number(args[1])}`})`, params: [] }
          : { sql: `replace(${operand}, ?, ?)`, params: [args[0]!, args[1]!] };
    return { sql: `CASE typeof(${operand}) WHEN 'text' THEN ${call.sql} END`, params: call.params };
  },
  // Not used: `textMatch` below takes text matching over. Kept exact all the same (GLOB is case-sensitive).
  likeMatch: (column) => `${column} LIKE ?`,
  textMatch: (column, value, mode, caseInsensitive) => {
    const target = caseInsensitive ? `lower(${column})` : column;
    switch (mode) {
      case "prefix":
        return { sql: `instr(${target}, ?) = 1`, params: [value] };
      case "suffix":
        if (value === "") return { sql: "TRUE", params: [] }; // substr(…, -0) is the whole text
        return { sql: `substr(${target}, -length(?)) = ?`, params: [value, value] };
      case "substring":
        return { sql: `instr(${target}, ?) > 0`, params: [value] };
    }
  },
  finalize: (sql) => sql, // positional `?`
  ref: q,
  createTable: (model, fields) => `CREATE TABLE IF NOT EXISTS ${q(model)} (${columnDefs(fields, sqliteType, q)})`,
  createIndex: (model, name, keys: IndexKey[], unique, _columnTypes, where, keyed) => {
    const parts = keys.map((key) => {
      const part = typeof key === "string" ? q(key) : isFoldKey(key) ? `lower(${q(key.column)})` : jsonKeyPart(key);
      return where !== undefined && keyed ? `(CASE WHEN ${where} THEN ${part} END)` : part;
    });
    const partial = where !== undefined && !keyed ? ` WHERE ${where}` : "";
    return `CREATE ${unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${q(name)} ON ${q(model)} (${parts.join(", ")})${partial}`;
  },
  dropIndex: (_model, name) => `DROP INDEX IF EXISTS ${q(name)}`,
  columnsQuery: (model) => sqliteDialect.columnTypesQuery(model),
  indexesQuery: (model) => ({
    sql: `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
    params: [ident(model)]
  }),
  columnTypesQuery: (model) => ({ sql: `SELECT name AS column_name, type AS data_type FROM pragma_table_info(?)`, params: [ident(model)] }),
  addColumn: (model, name, type) => `ALTER TABLE ${q(model)} ADD COLUMN ${q(name)} ${type}`,
  dropTable: (model) => `DROP TABLE IF EXISTS ${q(model)}`,
  dropColumn: (model, name) => `ALTER TABLE ${q(model)} DROP COLUMN ${q(name)}`,
  renameColumn: (model, from, to) => `ALTER TABLE ${q(model)} RENAME COLUMN ${q(from)} TO ${q(to)}`,
  // SQLite can't change a column's type: see `alterColumnTypeSteps`, which the lowering prefers.
  alterColumnType: (model, name, type) => `-- ${q(model)}.${q(name)} ${type}: rebuilt by alterColumnTypeSteps`,
  alterColumnTypeSteps: (model, name, type) => {
    const temp = q(`__retype_${ident(name)}`);
    return [
      `ALTER TABLE ${q(model)} ADD COLUMN ${temp} ${type}`,
      // Assigned into a column of the new affinity, each value converts as that affinity converts it.
      `UPDATE ${q(model)} SET ${temp} = ${q(name)}`,
      `ALTER TABLE ${q(model)} DROP COLUMN ${q(name)}`,
      `ALTER TABLE ${q(model)} RENAME COLUMN ${temp} TO ${q(name)}`
    ];
  },
  upsert: (model, columns) => sqliteDialect.upsertMany(model, columns, 1),
  upsertMany: (model, columns, rows, updateColumns) => {
    const tuple = `(${placeholders(columns.length)})`;
    const setCols = updateColumns ?? columns.filter((column) => column !== "uuid");
    const conflict = setCols.length
      ? `DO UPDATE SET ${setCols.map((column) => `${q(column)} = excluded.${q(column)}`).join(", ")}`
      : "DO NOTHING";
    return `INSERT INTO ${q(model)} (${columns.map(q).join(", ")}) VALUES ${Array.from({ length: rows }, () => tuple).join(", ")} ON CONFLICT (uuid) ${conflict}`;
  },
  deleteByUuid: (model) => `DELETE FROM ${q(model)} WHERE uuid = ?`,
  deleteMany: (model, count) => `DELETE FROM ${q(model)} WHERE uuid IN (${placeholders(count)})`,
  // A write transaction holds the database's one write lock, so the rows read in it can't change under it.
  lockMany: (model, count) => `SELECT * FROM ${q(model)} WHERE uuid IN (${placeholders(count)}) ORDER BY uuid`,
  paging: (limit, offset) => {
    if (limit === null && offset === 0) return "";
    return ` LIMIT ${limit === null ? -1 : pageBound(limit)} OFFSET ${pageBound(offset)}`;
  },
  // CAST to INTEGER truncates toward zero.
  truncate: (sql) => `CAST(${sql} AS INTEGER)`,
  // SQLite sorts NULLs first ascending and last descending, as the reference does.
  nullsOrder: () => ""
};
