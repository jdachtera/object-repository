/**
 * SQL dialect seam for the server SQL backends (ARCHITECTURE.md §3, §11).
 *
 * The Postgres / MySQL backends store each model in a **real columnar table** — one typed column per
 * scalar field — so filters, sorts, and aggregates reference native columns (no JSON extraction or
 * casts) and secondary indexes are ordinary column indexes. A `SqlDialect` supplies the parts that
 * differ between engines: column types, identifier quoting, placeholder style, and the
 * table / index / upsert / paging DDL.
 */
import type { FieldSpec } from "../../core/Backend.ts";
import type { JsonValue } from "../../core/types.ts";

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function ident(name: string): string {
  if (!IDENT.test(name)) throw new Error(`Invalid SQL identifier: ${JSON.stringify(name)}`);
  return name;
}

/**
 * Guard a LIMIT/OFFSET bound before it is interpolated into SQL. Paging is the one value path that is
 * inlined rather than bound as a `?`/`$n` parameter, so a non-integer (e.g. a stringly-typed offset
 * from an untrusted request) must be rejected here — this is the last line against OFFSET injection,
 * independent of any guard at the query-builder entry point.
 */
function pageBound(value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid paging bound: ${JSON.stringify(value)} (expected a non-negative integer)`);
  }
  return value;
}

export interface SqlDialect {
  readonly name: "postgres" | "mysql";
  /** A quoted column reference for a top-level property. */
  column(name: string): string;
  /**
   * Type-preserving JSON extraction from `column` at a dotted `path` — for pushing down `=`/`IN` on a
   * nested field (an embedded subdocument in the `_extra` overflow, or inside a `json()` column). Pair
   * with `jsonValue()`; both sides are compared as JSON so it stays type-exact (`5` ≠ `"5"`). Path
   * segments are identifiers (no array indexes).
   */
  jsonExtract(column: string, path: string[]): string;
  /** Placeholder that parses a bound JSON-text param into a comparable JSON value (`?::jsonb` / `CAST(? AS JSON)`). */
  jsonValue(): string;
  /**
   * The SQL column type for a stored-field-type tag (`text`/`integer`/`boolean`/…), collation included:
   * on Postgres every text-backed tag is `text COLLATE "C"` (see `PG_TEXT`).
   */
  columnType(fieldType: string): string;
  /**
   * Set where `columnType` names a collation an engine may not support (Postgres's `COLLATE "C"`).
   * `probe` is a catalog query that returns a row where the server has collations; where it returns
   * none, the backend builds its ALTER TABLE statements with `withoutCollation()` instead. That is
   * pg-mem: it refuses `COLLATE` in `ADD COLUMN` and `ALTER COLUMN … TYPE` (it accepts and ignores it in
   * `CREATE TABLE`), and its text order is already the reference's.
   */
  readonly collation?: { readonly probe: string; withoutCollation(): SqlDialect };
  /** Concatenate SQL string expressions. */
  concat(parts: string[]): string;
  /**
   * A **case-sensitive** `LIKE` predicate over `column` with a single bound pattern placeholder. The
   * caller guarantees the pattern's metacharacters are intentional (literal `%`/`_`/`\` searches
   * scan-fallback instead), so no `ESCAPE` clause is needed. MySQL forces case sensitivity with
   * `LIKE BINARY` (its default collation is case-insensitive); Postgres `LIKE` is already sensitive.
   */
  likeMatch(column: string): string;
  /** Turn the compiler's `?` placeholders into the engine's form (`$1…` for pg, `?` for mysql). */
  finalize(sql: string): string;
  /** Quoted table reference for use in a statement. */
  ref(model: string): string;
  /** `CREATE TABLE … (uuid, <col type>, …)` if absent. */
  createTable(model: string, fields: FieldSpec[]): string;
  /** `CREATE [UNIQUE] INDEX … ON <table> (<cols>)`. `columnTypes` (name → stored-type tag) lets a
   *  dialect add a key-length prefix to TEXT-backed columns (MySQL); Postgres ignores it. */
  createIndex(model: string, name: string, columns: string[], unique: boolean, columnTypes?: ReadonlyMap<string, string>): string;
  /** `DROP INDEX` — engine-specific (Postgres by name, MySQL scoped to the table). */
  dropIndex(model: string, name: string): string;
  /**
   * Query the existing column names of a table (for additive migration). Rows expose `column_name`.
   * The catalog probes look only where an unqualified table name is created: Postgres's
   * `current_schema()`, MySQL's `DATABASE()`. A table of the same name elsewhere (Supabase's
   * `auth.users`) is not the model's.
   */
  columnsQuery(model: string): { sql: string; params: unknown[] };
  /** Query the names of a table's existing indexes, in the same schema as `columnsQuery`. Rows expose `name`. */
  indexesQuery(model: string): { sql: string; params: unknown[] };
  /** Query a table's columns with their engine types, in the same schema as `columnsQuery`. Rows expose `column_name` and `data_type`. */
  columnTypesQuery(model: string): { sql: string; params: unknown[] };
  /** `ALTER TABLE <table> ADD COLUMN <col> <type>` — add a newly-declared field to an existing table. */
  addColumn(model: string, name: string, type: string): string;
  /** `DROP TABLE IF EXISTS <table>`. */
  dropTable(model: string): string;
  /** `ALTER TABLE <table> DROP COLUMN <col>`. */
  dropColumn(model: string, name: string): string;
  /** `ALTER TABLE <table> RENAME COLUMN <from> TO <to>`. */
  renameColumn(model: string, from: string, to: string): string;
  /** Change a column's type (`ALTER COLUMN … TYPE` on Postgres, `MODIFY COLUMN` on MySQL). */
  alterColumnType(model: string, name: string, type: string): string;
  /** `INSERT … VALUES (…) ON CONFLICT/DUPLICATE` writing every column, updating on uuid conflict. */
  upsert(model: string, columns: string[]): string;
  /**
   * Multi-row upsert: `rows` value tuples in one statement (params flattened row-by-row). The
   * `VALUES`/insert side always writes every column — that's what makes this correct for a genuine
   * insert too, since `ON CONFLICT`/`ON DUPLICATE KEY` only engages when the uuid already exists.
   * `updateColumns`, when given, restricts *only* the `DO UPDATE SET` list to those columns (dirty-
   * field tracking, ARCHITECTURE.md §12) — omit it for the default "update every column" behavior.
   */
  upsertMany(model: string, columns: string[], rows: number, updateColumns?: string[]): string;
  /** `DELETE … WHERE uuid = <ph>`. */
  deleteByUuid(model: string): string;
  /** `DELETE … WHERE uuid IN (…)` for `count` uuids in one statement. */
  deleteMany(model: string, count: number): string;
  /** `LIMIT/OFFSET` clause (numbers inlined, validated by the caller). */
  paging(limit: number | null, offset: number): string;
  /**
   * Truncate-toward-zero a numeric SQL expression (for the `%` mod formula): `truncate(x, 0)` on MySQL,
   * and on Postgres a `CAST … AS bigint` corrected toward zero (see `pgTruncate`). A plain CAST rounds on
   * both, so it can't be shared. It may name `sql` more than once, but must bind no parameter of its own.
   */
  truncate(sql: string): string;
  /** The `NULLS FIRST/LAST` suffix for an `ORDER BY` key so null ordering matches the in-memory
   *  reference (ASC → nulls first, DESC → nulls last). Postgres defaults the other way and needs it
   *  explicit; MySQL already matches and has no such syntax, so it returns "". */
  nullsOrder(descending: boolean): string;
}

/**
 * Every text-backed Postgres column — the uuid key, `text`, and the JSON-string types — is declared
 * `COLLATE "C"`, so ORDER BY, `<`/`>`, OFFSET and keyset pages, a window's ORDER BY and MIN/MAX compare
 * by code point, as the reference does (and SQLite's BINARY, MySQL's utf8mb4_bin and Mongo). Left to the
 * database default — `en_US.utf8` on the stock images — Postgres orders linguistically: case and accents
 * fold and punctuation is skipped, so "apple" < "Banana" and "featured" < "feature-request".
 *
 * It belongs on the column, not in each query: a plain btree index still serves the sort, and pg-mem
 * can't parse an expression-level COLLATE. A table created before keeps its collation (`CREATE TABLE IF
 * NOT EXISTS` leaves it alone, and provisioning never alters an existing column); the upgrade notes
 * give the `ALTER TABLE … ALTER COLUMN … TYPE text COLLATE "C"` that moves one.
 */
const PG_TEXT = 'text COLLATE "C"';

const PG_TYPES: Record<string, string> = {
  uuid: PG_TEXT, // the uuid primary key column type
  text: PG_TEXT,
  integer: "bigint",
  float: "double precision",
  boolean: "boolean",
  date: "bigint", // epoch milliseconds
  json: PG_TEXT, // the json() codec already stores a JSON *string*; keep it opaque
  array: PG_TEXT, // stored as a JSON string (stringify on write, parse on read)
  embedded: PG_TEXT, // a JSON string too; a nested filter casts it to jsonb for extraction
  scalar: PG_TEXT
};

/** The same types without the collation, for an engine that has none (`SqlDialect.collation`). */
const PG_PLAIN_TYPES: Record<string, string> = Object.fromEntries(
  Object.entries(PG_TYPES).map(([tag, type]) => [tag, type === PG_TEXT ? "text" : type])
);

/**
 * Whether the server keeps a collation catalog. Asked of `information_schema` so that it answers on
 * every engine instead of failing on some: real Postgres lists `pg_catalog.pg_collation`, pg-mem lists
 * no catalog table at all.
 */
const PG_COLLATION_PROBE =
  "SELECT 1 AS ok FROM information_schema.columns WHERE table_schema = 'pg_catalog' AND table_name = 'pg_collation' AND column_name = 'collname'";

/**
 * Truncate toward zero with only CAST and comparisons, which pg-mem runs too (it has no `trunc()`,
 * `floor()` or `%`). CAST rounds to one of the two neighbouring integers — half away from zero for
 * numeric, half to even for double precision, `Math.round` on pg-mem — and the CASE steps it back
 * toward zero. Same result as `trunc()` for |q| < 2^63; past that the CAST overflows ("bigint out of
 * range"), where `trunc()` gave a remainder already wrong: the quotient had no fraction bits left.
 */
function pgTruncate(q: string): string {
  const cast = `CAST(${q} AS bigint)`;
  return `(${cast} - CASE WHEN ${q} >= 0 AND ${cast} > ${q} THEN 1 WHEN ${q} < 0 AND ${cast} < ${q} THEN -1 ELSE 0 END)`;
}

const MYSQL_TYPES: Record<string, string> = {
  uuid: "varchar(64)", // a 32-char uuid PK — indexable directly, no prefix needed
  // `text` is a real MySQL TEXT column (no length cap → never truncates long strings). Because a TEXT
  // column can't be indexed without a key length, an index over it gets a `(255)` prefix in
  // `createIndex` (255×4B < InnoDB's 3072B key limit). Same story for the longtext-backed JSON types.
  text: "text",
  integer: "bigint",
  float: "double",
  boolean: "tinyint(1)",
  date: "bigint",
  json: "longtext",
  array: "longtext",
  embedded: "longtext",
  scalar: "longtext"
};

/** MySQL stored-type tags backed by a TEXT/BLOB column — an index over one needs a key-length prefix. */
export const MYSQL_PREFIXED_TYPES = new Set(["text", "json", "array", "embedded", "scalar"]);
/** Chars of an indexed TEXT column MySQL indexes (255×4B utf8mb4 < InnoDB's 3072B key limit). */
export const MYSQL_INDEX_PREFIX = 255;

/** Reserved overflow column: fields with no declared scalar column (e.g. embedded relations) live here as JSON. */
export const OVERFLOW_COLUMN = "_extra";

function columnDefs(fields: FieldSpec[], types: Record<string, string>, quote: (n: string) => string): string {
  const cols = [`${quote("uuid")} ${types.uuid} PRIMARY KEY`];
  for (const f of fields) cols.push(`${quote(ident(f.name))} ${types[f.type] ?? types.scalar}`);
  cols.push(`${quote(OVERFLOW_COLUMN)} ${types.json}`);
  return cols.join(", ");
}

/**
 * MySQL index column list, adding a `(255)` key-length prefix to any TEXT/longtext-backed column
 * (indexing a TEXT column without a prefix is an error). `columnTypes` maps a column to its stored
 * type tag; `uuid` and numeric columns index whole. When the map is absent (no schema info) the
 * columns index whole — the caller supplies it in real provisioning.
 */
function mysqlIndexColumns(columns: string[], columnTypes?: ReadonlyMap<string, string>): string {
  return columns
    .map((c) => {
      const prefix = columnTypes && MYSQL_PREFIXED_TYPES.has(columnTypes.get(c) ?? "") ? `(${MYSQL_INDEX_PREFIX})` : "";
      return `\`${ident(c)}\`${prefix}`;
    })
    .join(", ");
}

/**
 * The Postgres dialect over a column-type table: `PG_TYPES` (text columns `COLLATE "C"`), or
 * `PG_PLAIN_TYPES` for an engine without collations, which `collation` hands out.
 */
function postgres(types: Record<string, string>, collation?: SqlDialect["collation"]): SqlDialect {
  const dialect: SqlDialect = {
    name: "postgres",
    column: (n) => `"${ident(n)}"`,
    // A `->` per segment rather than `#> '{a,b}'`: the same jsonb on Postgres for identifier segments,
    // and pg-mem can't parse `#>`.
    jsonExtract: (column, path) => `("${ident(column)}"::jsonb${path.map((s) => ` -> '${ident(s)}'`).join("")})`,
    jsonValue: () => "?::jsonb",
    columnType: (t) => types[t] ?? types.scalar!,
    collation,
    concat: (parts) => `(${parts.join(" || ")})`,
    likeMatch: (column) => `${column} LIKE ?`,
    finalize: (sql) => {
      let i = 0;
      return sql.replace(/\?/g, () => `$${++i}`);
    },
    ref: (m) => `"${ident(m)}"`,
    createTable: (m, fields) => `CREATE TABLE IF NOT EXISTS "${ident(m)}" (${columnDefs(fields, types, (n) => `"${n}"`)})`,
    createIndex: (m, name, cols, unique) =>
      `CREATE ${unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS "${ident(name)}" ON "${ident(m)}" (${cols.map((c) => `"${ident(c)}"`).join(", ")})`,
    dropIndex: (_m, name) => `DROP INDEX IF EXISTS "${ident(name)}"`,
    columnsQuery: (m) => ({
      sql: `SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`,
      params: [ident(m)]
    }),
    indexesQuery: (m) => ({
      sql: `SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1`,
      params: [ident(m)]
    }),
    columnTypesQuery: (m) => ({
      sql: `SELECT column_name, data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`,
      params: [ident(m)]
    }),
    addColumn: (m, name, type) => `ALTER TABLE "${ident(m)}" ADD COLUMN "${ident(name)}" ${type}`,
    dropTable: (m) => `DROP TABLE IF EXISTS "${ident(m)}"`,
    dropColumn: (m, name) => `ALTER TABLE "${ident(m)}" DROP COLUMN "${ident(name)}"`,
    renameColumn: (m, from, to) => `ALTER TABLE "${ident(m)}" RENAME COLUMN "${ident(from)}" TO "${ident(to)}"`,
    alterColumnType: (m, name, type) => `ALTER TABLE "${ident(m)}" ALTER COLUMN "${ident(name)}" TYPE ${type}`,
    upsert: (m, columns) => dialect.upsertMany(m, columns, 1),
    upsertMany: (m, columns, rows, updateColumns) => {
      const cols = columns.map((c) => `"${ident(c)}"`);
      let n = 0;
      const tuples = Array.from({ length: rows }, () => `(${columns.map(() => `$${++n}`).join(", ")})`);
      const setCols = updateColumns ?? columns.filter((c) => c !== "uuid");
      const sets = setCols.map((c) => `"${ident(c)}" = excluded."${ident(c)}"`);
      return `INSERT INTO "${ident(m)}" (${cols.join(", ")}) VALUES ${tuples.join(", ")} ON CONFLICT (uuid) DO UPDATE SET ${sets.join(", ")}`;
    },
    deleteByUuid: (m) => `DELETE FROM "${ident(m)}" WHERE uuid = $1`,
    deleteMany: (m, count) => `DELETE FROM "${ident(m)}" WHERE uuid IN (${Array.from({ length: count }, (_, i) => `$${i + 1}`).join(", ")})`,
    paging: (limit, offset) => {
      if (limit === null && offset === 0) return "";
      if (limit === null) return ` OFFSET ${pageBound(offset)}`;
      return ` LIMIT ${pageBound(limit)} OFFSET ${pageBound(offset)}`;
    },
    truncate: pgTruncate,
    nullsOrder: (descending) => (descending ? " NULLS LAST" : " NULLS FIRST")
  };
  return dialect;
}

let postgresWithoutCollation: SqlDialect | undefined;

export const postgresDialect: SqlDialect = postgres(PG_TYPES, {
  probe: PG_COLLATION_PROBE,
  withoutCollation: () => (postgresWithoutCollation ??= postgres(PG_PLAIN_TYPES))
});

export const mysqlDialect: SqlDialect = {
  name: "mysql",
  column: (n) => `\`${ident(n)}\``,
  jsonExtract: (column, path) => `JSON_EXTRACT(\`${ident(column)}\`, '$.${path.map((s) => ident(s)).join(".")}')`,
  jsonValue: () => "CAST(? AS JSON)",
  columnType: (t) => MYSQL_TYPES[t] ?? MYSQL_TYPES.scalar!,
  concat: (parts) => `CONCAT(${parts.join(", ")})`,
  likeMatch: (column) => `${column} LIKE BINARY ?`, // BINARY → case-sensitive (default collation isn't)
  finalize: (sql) => sql, // mysql2 uses positional `?`
  ref: (m) => `\`${ident(m)}\``,
  // COLLATE=utf8mb4_bin makes every string column case- and accent-sensitive for `=`/`IN`/unique/ORDER
  // BY, matching the in-memory reference (JS `===`); MySQL's default `utf8mb4_0900_ai_ci` folds case.
  createTable: (m, fields) =>
    `CREATE TABLE IF NOT EXISTS \`${ident(m)}\` (${columnDefs(fields, MYSQL_TYPES, (n) => `\`${n}\``)}) COLLATE=utf8mb4_bin`,
  createIndex: (m, name, cols, unique, columnTypes) =>
    `CREATE ${unique ? "UNIQUE " : ""}INDEX \`${ident(name)}\` ON \`${ident(m)}\` (${mysqlIndexColumns(cols, columnTypes)})`,
  dropIndex: (m, name) => `DROP INDEX \`${ident(name)}\` ON \`${ident(m)}\``,
  columnsQuery: (m) => ({
    sql: `SELECT column_name AS column_name FROM information_schema.columns WHERE table_name = ? AND table_schema = DATABASE()`,
    params: [ident(m)]
  }),
  indexesQuery: (m) => ({
    sql: `SELECT DISTINCT index_name AS name FROM information_schema.statistics WHERE table_name = ? AND table_schema = DATABASE()`,
    params: [ident(m)]
  }),
  columnTypesQuery: (m) => ({
    sql: `SELECT column_name AS column_name, data_type AS data_type FROM information_schema.columns WHERE table_name = ? AND table_schema = DATABASE()`,
    params: [ident(m)]
  }),
  addColumn: (m, name, type) => `ALTER TABLE \`${ident(m)}\` ADD COLUMN \`${ident(name)}\` ${type}`,
  dropTable: (m) => `DROP TABLE IF EXISTS \`${ident(m)}\``,
  dropColumn: (m, name) => `ALTER TABLE \`${ident(m)}\` DROP COLUMN \`${ident(name)}\``,
  renameColumn: (m, from, to) => `ALTER TABLE \`${ident(m)}\` RENAME COLUMN \`${ident(from)}\` TO \`${ident(to)}\``,
  alterColumnType: (m, name, type) => `ALTER TABLE \`${ident(m)}\` MODIFY COLUMN \`${ident(name)}\` ${type}`,
  upsert: (m, columns) => mysqlDialect.upsertMany(m, columns, 1),
  upsertMany: (m, columns, rows, updateColumns) => {
    const cols = columns.map((c) => `\`${ident(c)}\``);
    const tuple = `(${columns.map(() => "?").join(", ")})`;
    const tuples = Array.from({ length: rows }, () => tuple);
    const setCols = updateColumns ?? columns.filter((c) => c !== "uuid");
    const sets = setCols.map((c) => `\`${ident(c)}\` = VALUES(\`${ident(c)}\`)`);
    return `INSERT INTO \`${ident(m)}\` (${cols.join(", ")}) VALUES ${tuples.join(", ")} ON DUPLICATE KEY UPDATE ${sets.join(", ")}`;
  },
  deleteByUuid: (m) => `DELETE FROM \`${ident(m)}\` WHERE uuid = ?`,
  deleteMany: (m, count) => `DELETE FROM \`${ident(m)}\` WHERE uuid IN (${Array.from({ length: count }, () => "?").join(", ")})`,
  paging: (limit, offset) => {
    if (limit === null && offset === 0) return "";
    return ` LIMIT ${limit === null ? "18446744073709551615" : pageBound(limit)} OFFSET ${pageBound(offset)}`;
  },
  truncate: (sql) => `truncate(${sql}, 0)`,
  nullsOrder: () => "" // MySQL already sorts nulls first-ASC / last-DESC (matches the reference) and lacks the syntax
};

/**
 * The physical name of a model's index. Postgres index names are schema-global, so a bare declared
 * name (`email`) on a second table would collide — and under `IF NOT EXISTS` silently skip, leaving
 * that table unconstrained. `<model>_<name>` keeps it per-table; characters that aren't valid in an
 * identifier (a developer-supplied `songId-userId`) fold to `_`. Provisioning and migration lowering
 * both use this, so a migration's `dropIndex` finds what `define()` built.
 */
export function physicalIndexName(model: string, name: string): string {
  return `${model}_${name}`.replace(/[^A-Za-z0-9_]/g, "_");
}

/** Encode a stored value for its column. Scalars go in typed columns; JSON-ish fields are text. */
export function encodeValue(type: string, value: JsonValue | undefined, dialect: SqlDialect): unknown {
  if (value === undefined || value === null) return null;
  switch (type) {
    case "boolean":
      return dialect.name === "postgres" ? Boolean(value) : value ? 1 : 0;
    case "json": // the json() codec already produced a JSON string — keep it opaque
      return typeof value === "string" ? value : JSON.stringify(value);
    case "array": // native array → JSON string
    case "embedded": // native subdocument → JSON string (queryable via a JSON extraction)
    case "scalar": // custom stored type → JSON-encode so any JsonValue round-trips
      return JSON.stringify(value);
    default: // text / integer / float / date pass straight through
      return value;
  }
}

/**
 * The stored-type tag that decodes a column of this engine type most plainly. Used only to expose a
 * physical column the model no longer declares to a migration pass, where the declared tag is gone:
 * numbers decode as numbers, a boolean as a boolean, and every text-backed type as its raw text.
 */
export function fieldTypeOfColumn(dataType: string): string {
  const type = dataType.toLowerCase();
  if (type === "bigint" || type === "integer" || type === "int" || type === "smallint") return "integer";
  if (type.startsWith("double") || type === "real" || type === "float" || type === "numeric" || type === "decimal") return "float";
  if (type === "boolean" || type === "tinyint") return "boolean";
  return "text";
}
