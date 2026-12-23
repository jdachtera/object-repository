/**
 * SQL dialect seam for the server SQL backends (ARCHITECTURE.md §3, §11).
 *
 * The Postgres / MySQL backends store each model in a **real columnar table** — one typed column per
 * scalar field — so filters, sorts, and aggregates reference native columns (no JSON extraction or
 * casts) and secondary indexes are ordinary column indexes. A `SqlDialect` supplies the parts that
 * differ between engines: column types, identifier quoting, placeholder style, and the
 * table / index / upsert / paging DDL.
 */
import { fnv1a } from "../../core/hash.ts";
import { parseVector, vectorDimensions, type VectorMetric } from "../../core/vector.ts";
import { bigintKeyOf, bigintOfKey, isBigintKey } from "../../core/bigint.ts";
import { decimalKeyOf, decimalKeyText, decimalSpec, isDecimalKey } from "../../core/decimal.ts";
import type { FieldSpec } from "../../core/Backend.ts";
import type { ExpressionNode } from "../../core/QueryPlan.ts";
import type { JsonValue } from "../../core/types.ts";
import type { AskedTerm } from "../../expressions/textSearch.ts";
import { nestedDeeper, ValidationError } from "../../properties/schema.ts";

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

/**
 * One key part of an index: a column by name, or a value inside a column that holds JSON — a field of
 * an `embedded` subdocument, or a field kept in the `_extra` overflow (a to-one relation's uuid, a field
 * the model never declared). Path segments are identifiers. A JSON part is keyed on the value's JSON,
 * type-exactly, with a JSON `null` and a missing key both left out (a key with a null part isn't
 * enforced, as for a column).
 */
/**
 * One part of an index key: a column; a JSON value inside a column (`path`); or a text column with A–Z
 * folded to a–z (`fold`, `IndexField.caseInsensitive`).
 */
export type IndexKey = string | JsonIndexKey | FoldIndexKey;
export interface JsonIndexKey {
  readonly column: string;
  readonly path: readonly string[];
}
export interface FoldIndexKey {
  readonly column: string;
  readonly fold: true;
}

/** Whether an index key part is a case-folded column. */
export const isFoldKey = (key: IndexKey): key is FoldIndexKey => typeof key !== "string" && "fold" in key;

/** pgvector's column types that an HNSW index can be built over. */
export type VectorColumnType = "vector" | "halfvec";

const PG_VECTOR: Record<VectorMetric, { operator: string; ops: string }> = {
  cosine: { operator: "<=>", ops: "cosine" },
  dot: { operator: "<#>", ops: "ip" },
  euclidean: { operator: "<->", ops: "l2" }
};

export interface SqlDialect {
  readonly name: "postgres" | "mysql" | "sqlite";
  /**
   * The longest identifier the engine keeps, in characters (every name built here is ASCII): Postgres
   * cuts longer ones to 63 bytes, MySQL refuses one over 64. See `physicalIndexName`.
   */
  readonly maxIdentifierLength: number;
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
   * The JSON value in `column` at `path` (identifier segments, at least one) as the engine's JSON type,
   * or SQL NULL where it is a JSON `null` or the key is missing: a group key over a field kept as JSON
   * (a to-one relation's uuid in `_extra`), so a null and a missing value fall in one group, as in the
   * reference, and `"5"` and `5` in two. The drivers return it parsed (node-postgres and pg-mem parse
   * jsonb, mysql2 parses JSON).
   */
  jsonKey(column: string, path: string[]): string;
  /**
   * Where the engine can bind a whole list as one array parameter (Postgres): `expr` equals one of
   * `values`, as `expr = ANY(?)` with the list as an array literal, cast to `elementType[]` where given
   * (`jsonb` for a JSON extraction; a column's own type is inferred). `compileIn` uses it for a list too
   * long to bind a placeholder per value. Absent on MySQL, whose driver writes the values into the
   * statement on the client (no placeholder limit), and on pg-mem, whose `= ANY` over an indexed column
   * finds nothing.
   */
  anyOf?(expr: string, values: readonly (string | number)[], elementType?: string): { sql: string; params: string[] };
  /**
   * The longest IN list bound a placeholder per value; a longer one goes through `anyOf` (default
   * `INLINE_LIST_MAX`). SQLite binds every list through `anyOf` (`0`): D1 caps a statement at 100 bound
   * parameters, and one JSON parameter holds any length.
   */
  readonly inlineListMax?: number;
  /**
   * The SQL column type for a stored-field-type tag (`text`/`integer`/`boolean`/…), collation included:
   * on Postgres every text-backed tag is `text COLLATE "C"` (see `PG_TEXT`).
   */
  columnType(fieldType: string): string;
  /**
   * Set where `columnType` names a collation an engine may not support (Postgres's `COLLATE "C"`).
   * `probe` is a catalog query that returns a row where the server has collations; where it returns
   * none, the backend builds its ALTER TABLE statements, migrations and long-IN-list reads from this
   * dialect with every `COLLATE "…"` removed from `columnType` and no `anyOf`, so a custom dialect's
   * overrides still apply.
   * That is pg-mem: it refuses `COLLATE` in `ADD COLUMN` and `ALTER COLUMN … TYPE` (it accepts and ignores
   * it in `CREATE TABLE`), and its text order is already the reference's.
   */
  readonly collation?: { readonly probe: string };
  /**
   * `text` compared by code point, as a text column is, where it comes from none (`cond(paid, "B", "a")`): the
   * collation of the database or of the connection may put "a" before "B", or take the two cases for one. Left out
   * where the engine compares any text so.
   */
  codePoint?(text: string): string;
  /** Concatenate SQL string expressions. */
  concat(parts: string[]): string;
  /**
   * The placeholder for a 64-bit integer bound as its decimal digits (a `bigint()` comparand), cast to the
   * engine's 64-bit type: MySQL compares a BIGINT with a string as a double, which can't tell 2^53 + 1
   * from 2^53.
   */
  bigintHole: string;
  /**
   * The placeholder for an exact decimal comparand, bound as `encodeValue` renders it: cast to the column's
   * `decimal(p,s)` where the engine has the type; SQLite compares the text key it stores.
   */
  decimalHole(precision: number, scale: number): string;
  /**
   * ASCII case folding of `operand` (`lower`/`upper` value functions), or absent where the engine can't
   * fold ASCII only (MySQL's `LOWER` folds Unicode), which evaluates them in memory. `text` says the
   * operand is text on every row; an engine that can't test a value's type at run time folds only then
   * (return `null` otherwise). A non-text value must come out NULL.
   */
  caseFold?(operand: string, upper: boolean, text: boolean): string | null;
  /**
   * `strLen`, `substr` and `replaceAll` over text (the compiler asks only for an operand that is text
   * on every row), counting code points as the reference does. `args` are the function's literal
   * arguments, checked by its builder: `substr`'s start and count are non-negative integers, inlined;
   * `replaceAll`'s texts are bound. `null` where the engine can't.
   */
  stringFn?(fn: "length" | "substr" | "replaceAll" | "md5", operand: string, args: readonly JsonValue[]): { sql: string; params: JsonValue[] } | null;
  /**
   * JSON tests over a column holding JSON text (an `array()`/`embedded()` column, `_extra`), each as the
   * reference has it: `has` — the path is present, a JSON `null` included; `size` — the value is an array
   * of `length` elements; `contains` — the value is an array with an element equal to a JSON scalar,
   * type-exactly (1 is not `true`, nor `"1"`). `column` is already quoted; `path` segments are identifiers.
   */
  /**
   * A semi-join `related` node as an `EXISTS (…)` over the other model's table, or `null` where it
   * can't be one. Set by the backend for one read (it knows the other model's columns), never by a
   * dialect itself: a filter compiled without it falls back to the repository's two reads.
   */
  related?(node: Extract<ExpressionNode, { type: "related" }>): { sql: string; params: JsonValue[] } | null;
  /**
   * Full-text search over text columns (Postgres): the GIN index over their `tsvector`, and the match and
   * rank of a query. `config` is a text search configuration name. Absent where the engine has none the library
   * uses (MySQL's FULLTEXT under a binary collation would match case-sensitively; SQLite's FTS5 needs a table of
   * its own).
   *
   * `match` and `rank` are given the query as `parsed.query`, an expression with one `?`, whose value is made of
   * the terms the library parsed. A dialect without `parsed`, or whose own `match` or `rank` doesn't take the
   * expression up, has one `?` in each for the query as it was typed.
   */
  fullText?: {
    index(model: string, name: string, columns: readonly string[], config: string): string;
    match(columns: readonly string[], config: string, query?: string): string;
    rank(columns: readonly string[], config: string, query?: string): string;
    parsed?: {
      query(config: string): string;
      /**
       * The value of `query`'s `?`: every term of `include` (with `any`, one of them) and none of `exclude`. `null`
       * for more than the engine takes.
       */
      value(include: readonly AskedTerm[], exclude: readonly AskedTerm[], any: boolean): string | null;
      /** Whether a query has a word left without its language's stop words. */
      hasWords(query: string): string;
    };
  };
  /**
   * Nearest-vector search (Postgres with pgvector) over a column of its type, or of text cast to it (a cast of
   * a `vector(n)` column to `vector(n)` is the column itself, for an index too): the column type, the
   * `distance` from `column` to a bound vector's text (smaller is nearer; `vectorScore` is made of it), and the
   * statement of an index that serves it. `type` is the engine's: `halfvec` indexes up to 4,000 dimensions,
   * `vector` 2,000. `schema` is the extension's, named throughout: it need not be on the search path.
   */
  vector?: {
    columnType(schema: string, dimensions: number): string;
    distance(schema: string, column: string, type: VectorColumnType, dimensions: number, metric: VectorMetric): string;
    /** A vector's length, summed in 64 bits. */
    norm(schema: string, column: string, dimensions: number): string;
    index(schema: string, model: string, name: string, column: string, type: VectorColumnType, dimensions: number, metric: VectorMetric): string;
  };
  json?: {
    has(column: string, path: readonly string[]): string;
    size(column: string, length: number): string;
    contains(column: string, value: JsonValue): { sql: string; params: JsonValue[] };
    /** `contains` for any of several texts, bound as one parameter. Without it, one `contains` each. */
    containsAny?(column: string, texts: readonly string[]): { sql: string; params: JsonValue[] };
  };
  /** `false` where the server has no bitwise operators (pg-mem): `bitAnd`/`bitOr`/`bitXor` evaluate in memory. */
  bitwise?: boolean;
  /** `false` for a read that is to leave to the memory what can be out of a number's range (`mayFail`). */
  arithmetic?: boolean;
  /**
   * A **case-sensitive** `LIKE` predicate over `column` with a single bound pattern placeholder. The
   * caller guarantees the pattern's metacharacters are intentional (literal `%`/`_`/`\` searches
   * scan-fallback instead), so no `ESCAPE` clause is needed. MySQL forces case sensitivity with
   * `LIKE BINARY` (its default collation is case-insensitive); Postgres `LIKE` is already sensitive.
   */
  likeMatch(column: string): string;
  /**
   * Text matching where `LIKE` can't serve (SQLite's ignores ASCII case): a prefix, suffix or substring
   * match of `value` in `column`, exact, and folded with ASCII `lower()` where `caseInsensitive` (the
   * needle comes folded). Where present it replaces `likeMatch`, values with LIKE metacharacters included.
   */
  textMatch?(column: string, value: string, mode: "prefix" | "suffix" | "substring", caseInsensitive: boolean): { sql: string; params: string[] };
  /** Turn the compiler's `?` placeholders into the engine's form (`$1…` for pg, `?` for mysql). */
  finalize(sql: string): string;
  /** Quoted table reference for use in a statement. */
  ref(model: string): string;
  /**
   * `CREATE TABLE … (uuid, <col type>, …)` if absent. `columnType` stands in for the dialect's own where the
   * server has more to offer (a native vector column). Vectors come last, behind `_extra`: SQLite reads a row
   * from its start, and would read through some 19 KB of each to reach a column behind it.
   */
  createTable(model: string, fields: FieldSpec[], columnType?: (type: string) => string): string;
  /**
   * `CREATE [UNIQUE] INDEX … ON <table> (<keys>)`. `columnTypes` (name → stored-type tag) lets MySQL key
   * a TEXT-backed column on a prefix, and a unique index on a hash of its whole value as well (see
   * `mysqlIndexColumns`); Postgres ignores it. A JSON key part (`IndexKey`) is an expression over its
   * column — meant for a unique index, whose constraint it enforces; it serves no lookup.
   *
   * `where` makes it a partial index: SQL with its values inlined (`partialIndexWhere`), holding a key
   * only on the rows it matches. Postgres builds `… WHERE <where>`, or with `keyed` keys each part on
   * `CASE WHEN <where> THEN <part> END` instead — NULL on the rows `where` leaves out, so those hold no key
   * (a NULL part is never a duplicate), which emulates a partial *unique* index. MySQL has no partial
   * index and always keys its parts so.
   */
  createIndex(
    model: string,
    name: string,
    keys: IndexKey[],
    unique: boolean,
    columnTypes?: ReadonlyMap<string, string>,
    where?: string,
    keyed?: boolean
  ): string;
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
  /**
   * Query a table's columns with their engine types, in the same schema as `columnsQuery`. Rows expose
   * `column_name` and `data_type`, and `numeric_precision` and `numeric_scale` where the engine tells them. (The
   * dialects here make one query of the two: what a column is shows a vector, or one too narrow for its field.)
   */
  columnTypesQuery(model: string): { sql: string; params: unknown[] };
  /**
   * `ALTER TABLE <table> ADD COLUMN <col> <type>`: add a newly declared field to an existing table. Postgres takes
   * `IF NOT EXISTS`, since a statement that fails would end the transaction a migration runs in.
   */
  addColumn(model: string, name: string, type: string): string;
  /** `DROP TABLE IF EXISTS <table>`. */
  dropTable(model: string): string;
  /** `ALTER TABLE <table> DROP COLUMN <col>`. */
  dropColumn(model: string, name: string): string;
  /** `ALTER TABLE <table> RENAME COLUMN <from> TO <to>`. */
  renameColumn(model: string, from: string, to: string): string;
  /** Change a column's type (`ALTER COLUMN … TYPE` on Postgres, `MODIFY COLUMN` on MySQL). */
  alterColumnType(model: string, name: string, type: string): string;
  /**
   * Change a column's type in several statements, where the engine can't in one (SQLite). Preferred over
   * `alterColumnType` where present; the indexes over the column are the backend's to keep.
   */
  alterColumnTypeSteps?(model: string, name: string, type: string): string[];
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
  /** `SELECT * … WHERE uuid IN (…) FOR UPDATE`: read `count` rows and lock them until the transaction ends. */
  lockMany(model: string, count: number): string;
  /** `LIMIT/OFFSET` clause (numbers inlined, validated by the caller). */
  paging(limit: number | null, offset: number): string;
  /**
   * Truncate-toward-zero a numeric SQL expression (for the `%` mod formula): `truncate(x, 0)` on MySQL,
   * `trunc(x)` on Postgres. A plain CAST rounds on both, so it can't be shared. It may name `sql` more than
   * once, but must bind no parameter of its own.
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
 * by code point, as the reference does (and SQLite's BINARY, MySQL's utf8mb4_0900_bin and Mongo). Left to
 * the database default — `en_US.utf8` on the stock images — Postgres orders linguistically: case and
 * accents fold and punctuation is skipped, so "apple" < "Banana" and "featured" < "feature-request".
 *
 * It belongs on the column, not in each query: a plain btree index still serves the sort, and pg-mem
 * can't parse an expression-level COLLATE.
 */
const PG_TEXT = 'text COLLATE "C"';

const UPPER_ASCII = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER_ASCII = "abcdefghijklmnopqrstuvwxyz";

const PG_TYPES: Record<string, string> = {
  uuid: PG_TEXT, // the uuid primary key column type
  text: PG_TEXT,
  integer: "bigint",
  bigint: "bigint", // bigint(): a signed 64-bit integer
  float: "double precision",
  boolean: "boolean",
  date: "bigint", // epoch milliseconds
  json: PG_TEXT, // the json() codec already stores a JSON *string*; keep it opaque
  array: PG_TEXT, // stored as a JSON string (stringify on write, parse on read)
  embedded: PG_TEXT, // a JSON string too; a nested filter casts it to jsonb for extraction
  scalar: PG_TEXT
};

/**
 * Whether the server keeps a collation catalog. Asked of `information_schema` so that it answers on
 * every engine instead of failing on some: real Postgres lists `pg_catalog.pg_collation`, pg-mem lists
 * no catalog table at all.
 */
const PG_COLLATION_PROBE =
  "SELECT 1 AS ok FROM information_schema.columns WHERE table_schema = 'pg_catalog' AND table_name = 'pg_collation' AND column_name = 'collname'";

/**
 * Truncate toward zero with only CAST and comparisons, for pg-mem (it has no `trunc()`,
 * `floor()` or `%`). CAST rounds to one of the two neighbouring integers — half away from zero for
 * numeric, half to even for double precision, `Math.round` on pg-mem — and the CASE steps it back
 * toward zero. Same result as `trunc()` for |q| < 2^63; past that the CAST overflows ("bigint out of
 * range"), where `trunc()` would give a wrong remainder anyway: the quotient has no fraction bits left.
 */
export function castTruncate(q: string): string {
  const cast = `CAST(${q} AS bigint)`;
  return `(${cast} - CASE WHEN ${q} >= 0 AND ${cast} > ${q} THEN 1 WHEN ${q} < 0 AND ${cast} < ${q} THEN -1 ELSE 0 END)`;
}

const MYSQL_TYPES: Record<string, string> = {
  // The uuid primary key: a varchar, so it indexes whole. 255 characters, like the key a caller may
  // choose (a composite natural key, a hash, a URL), within InnoDB's 3072-byte key at 4 bytes a char.
  uuid: "varchar(255)",
  // LONGTEXT, like the JSON-string types below: TEXT stops at 65,535 bytes — some 16,000 characters of
  // CJK — and refuses (or, outside strict mode, cuts) a longer value that every other engine stores.
  // MEDIUMTEXT would stop at 16 MB instead; LONGTEXT leaves `max_allowed_packet` as the only limit, as
  // for the JSON types, and costs one byte more per value. A TEXT-backed column indexes on a key-length
  // prefix (and a hash, when unique): see `mysqlIndexColumns`.
  text: "longtext",
  integer: "bigint",
  bigint: "bigint", // bigint(): a signed 64-bit integer
  float: "double",
  boolean: "tinyint(1)",
  date: "bigint",
  json: "longtext",
  array: "longtext",
  embedded: "longtext",
  scalar: "longtext"
};

/**
 * The collation of every MySQL table: binary, so `=`/`IN`/unique/ORDER BY compare code points with case
 * and accents significant, as the reference's `===` does, and NO PAD, so a trailing space is significant
 * too. MySQL's default `utf8mb4_0900_ai_ci` folds case and accents; `utf8mb4_bin` is binary but PAD SPACE
 * ('blue' = 'blue ', in a unique key as well). Needs MySQL 8.0.17 or later.
 */
export const MYSQL_COLLATION = "utf8mb4_0900_bin";

/** MySQL stored-type tags backed by a TEXT/BLOB column — an index over one needs a key-length prefix. */
export const MYSQL_PREFIXED_TYPES = new Set(["text", "json", "array", "embedded", "scalar"]);
/** Chars of an indexed TEXT column MySQL indexes (255×4B utf8mb4 < InnoDB's 3072B key limit). */
export const MYSQL_INDEX_PREFIX = 255;
/** InnoDB's longest index key (DYNAMIC and COMPRESSED rows), in bytes. */
const INNODB_MAX_KEY_BYTES = 3072;
/** Key bytes of a column that indexes whole, by stored-type tag (utf8mb4 takes 4 bytes a character). */
const MYSQL_KEY_BYTES: Record<string, number> = { uuid: 255 * 4, integer: 8, bigint: 8, float: 8, date: 8, boolean: 1 };
/** Key bytes of a hash key part (`mysqlHash`). */
export const MYSQL_HASH_BYTES = 32;

/** Key bytes of a column that indexes whole, by its stored-type tag (`uuid` for the primary key). */
export function mysqlWholeBytes(tag: string | undefined): number {
  // A DECIMAL packs 9 digits into 4 bytes: at most 16 for the 34 digits a decimal() allows.
  return decimalSpec(tag ?? "") ? 16 : (MYSQL_KEY_BYTES[tag ?? ""] ?? 0);
}

/**
 * The key-length prefix, in characters, that fits `texts` TEXT-backed columns into one index key next
 * to parts taking `fixedBytes`: split evenly, and at most `MYSQL_INDEX_PREFIX` each.
 */
export function mysqlPrefixLength(fixedBytes: number, texts: number): number {
  return Math.min(MYSQL_INDEX_PREFIX, Math.floor((INNODB_MAX_KEY_BYTES - fixedBytes) / (4 * texts)));
}

/** Reserved overflow column: fields with no declared scalar column (e.g. embedded relations) live here as JSON. */
export const OVERFLOW_COLUMN = "_extra";

/**
 * The column type of a stored type in `types`. A `decimal(p,s)` names its precision and scale, so it isn't
 * in the table: it is `decimal(spec)` (Postgres `numeric(p,s)`, MySQL `decimal(p,s)`).
 */
function typeOf(types: Record<string, string>, type: string, decimal: (spec: { precision: number; scale: number }) => string): string {
  const spec = decimalSpec(type);
  if (vectorDimensions(type) !== null) return types.text!;
  return spec ? decimal(spec) : (types[type] ?? types.scalar!);
}

const PG_DECIMAL = ({ precision, scale }: { precision: number; scale: number }) => `numeric(${precision},${scale})`;
const MYSQL_DECIMAL = ({ precision, scale }: { precision: number; scale: number }) => `decimal(${precision},${scale})`;

/** The columns of a new table, vectors last (`SqlDialect.createTable`). */
export function columnDefs(fields: readonly FieldSpec[], columnType: (type: string) => string, quote: (name: string) => string): string {
  const define = (list: readonly FieldSpec[]) => list.map((field) => `${quote(ident(field.name))} ${columnType(field.type)}`);
  const isVector = (field: FieldSpec) => vectorDimensions(field.type) !== null;
  return [
    `${quote("uuid")} ${columnType("uuid")} PRIMARY KEY`,
    ...define(fields.filter((field) => !isVector(field))),
    `${quote(OVERFLOW_COLUMN)} ${columnType("json")}`,
    ...define(fields.filter(isVector))
  ].join(", ");
}

/** A functional key part over the SHA-256 of a string expression: 32 bytes, NULL where it is NULL. */
export function mysqlHash(sql: string): string {
  return `(CAST(UNHEX(SHA2(${sql}, 256)) AS BINARY(32)))`;
}

/** A text column with A–Z folded to a–z: one case-sensitive `REPLACE` per letter (`LOWER` folds Unicode). */
function mysqlFold(column: string): string {
  return [...UPPER_ASCII].reduce((sql, letter) => `REPLACE(${sql}, '${letter}', '${letter.toLowerCase()}')`, `\`${ident(column)}\``);
}

/** The JSON text of a JSON key part's value, or NULL where it is a JSON `null` or missing. */
function mysqlJsonText(key: { column: string; path: readonly string[] }): string {
  const value = `JSON_EXTRACT(\`${ident(key.column)}\`, '$.${key.path.map((s) => ident(s)).join(".")}')`;
  return `CASE WHEN JSON_TYPE(${value}) <> 'NULL' THEN CAST(${value} AS CHAR CHARACTER SET utf8mb4) END`;
}

/**
 * A MySQL index's key parts. A TEXT/longtext-backed column can't be indexed whole (MySQL refuses it
 * without a key length), so it is keyed on a prefix of its first `MYSQL_INDEX_PREFIX` characters — fewer
 * when several share the 3072-byte key, split evenly. That serves lookups, but a prefix alone would make
 * a unique index refuse two values that only share it: a unique index also keys each such column on a
 * hash of its whole value (MySQL 8.0.13 or later), after the column parts so that `col = ?` and `IN`
 * still use the prefix. A JSON key part is a hash of the value's JSON text, which MySQL can't index
 * otherwise. `columnTypes` maps a column to its stored-type tag; `uuid` and the numeric columns index
 * whole. Without it (no schema info) every column indexes whole.
 */
export function mysqlIndexColumns(keys: IndexKey[], columnTypes: ReadonlyMap<string, string> | undefined, unique: boolean, where?: string): string {
  if (where !== undefined) return mysqlPartialKeyParts(keys, columnTypes, where);
  const prefixed = (column: string) => columnTypes !== undefined && MYSQL_PREFIXED_TYPES.has(columnTypes.get(column) ?? "");
  const hashes: string[] = [];
  let fixedBytes = 0;
  let texts = 0;
  for (const key of keys) {
    if (isFoldKey(key)) hashes.push(mysqlHash(mysqlFold(key.column)));
    else if (typeof key !== "string") hashes.push(mysqlHash(mysqlJsonText(key)));
    else if (prefixed(key)) {
      texts++;
      if (unique) hashes.push(mysqlHash(`\`${ident(key)}\``));
    } else fixedBytes += mysqlWholeBytes(key === "uuid" ? "uuid" : columnTypes?.get(key));
  }
  fixedBytes += hashes.length * MYSQL_HASH_BYTES;
  const prefix = texts ? mysqlPrefixLength(fixedBytes, texts) : 0;
  const columns = keys
    .filter((key): key is string => typeof key === "string")
    .map((column) => `\`${ident(column)}\`${prefixed(column) ? `(${prefix})` : ""}`);
  return [...columns, ...hashes].join(", ");
}

/**
 * The key parts of a MySQL index emulating a partial one: each part only where `where` holds, NULL on
 * every other row. A functional key part can't be a TEXT/BLOB value, so a TEXT-backed column is keyed on
 * the SHA-256 of its whole value (exact, where a prefix would collide on a shared start), as is a JSON key
 * part's JSON text; the others on the value itself. Needs MySQL 8.0.13 or later.
 */
function mysqlPartialKeyParts(keys: IndexKey[], columnTypes: ReadonlyMap<string, string> | undefined, where: string): string {
  return keys
    .map((key) => {
      if (isFoldKey(key)) return mysqlHash(`CASE WHEN ${where} THEN ${mysqlFold(key.column)} END`);
      if (typeof key !== "string") return mysqlHash(`CASE WHEN ${where} THEN ${mysqlJsonText(key)} END`);
      const scoped = `CASE WHEN ${where} THEN \`${ident(key)}\` END`;
      return columnTypes && MYSQL_PREFIXED_TYPES.has(columnTypes.get(key) ?? "") ? mysqlHash(scoped) : `(${scoped})`;
    })
    .join(", ");
}

/** The Postgres JSON key part: the value as `jsonb` (type-exact), NULL where it is a JSON `null` or missing. */
function pgJsonKey(key: { column: string; path: readonly string[] }): string {
  const segments = key.path.map((s) => `'${ident(s)}'`);
  const head = `"${ident(key.column)}"::jsonb${segments.slice(0, -1).map((s) => ` -> ${s}`).join("")}`;
  const last = segments[segments.length - 1]!;
  // `->>` reads a JSON null as SQL NULL, where `->` reads it as the jsonb `null`, which a unique index
  // would count as equal to another. (pg-mem has no `NULLIF` over jsonb, nor `jsonb_typeof`.)
  return `(CASE WHEN (${head} ->> ${last}) IS NOT NULL THEN (${head} -> ${last}) END)`;
}

/**
 * A Postgres array literal of `values` (`{1,2}`, `{"a","b \"c\""}`): every string element quoted, so
 * `NULL` or an empty string stays a string. Built here rather than left to the driver, so that any
 * `query(text, params)` client binds it the same way (node-postgres writes a JS array the same way).
 */
function pgArrayLiteral(values: readonly (string | number)[]): string {
  const element = (value: string | number) =>
    typeof value === "number" ? String(value) : `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  return `{${values.map(element).join(",")}}`;
}

/**
 * The Postgres dialect over a column-type table (`PG_TYPES`: text columns `COLLATE "C"`). `arrays` gives
 * it `anyOf`, which an engine without collations (pg-mem) can't run; the backend drops it there.
 */
function postgres(types: Record<string, string>, collation?: SqlDialect["collation"], arrays = false): SqlDialect {
  const dialect: SqlDialect = {
    name: "postgres",
    maxIdentifierLength: 63,
    column: (n) => `"${ident(n)}"`,
    // A `->` per segment rather than `#> '{a,b}'`: the same jsonb on Postgres for identifier segments,
    // and pg-mem can't parse `#>`.
    jsonExtract: (column, path) => `("${ident(column)}"::jsonb${path.map((s) => ` -> '${ident(s)}'`).join("")})`,
    jsonValue: () => "?::jsonb",
    jsonKey: (column, path) => pgJsonKey({ column, path }),
    anyOf: arrays
      ? (expr, values, elementType) => ({
          sql: `${expr} = ANY(?${elementType ? `::${elementType}[]` : ""})`,
          params: [pgArrayLiteral(values)]
        })
      : undefined,
    columnType: (t) => typeOf(types, t, PG_DECIMAL),
    collation,
    codePoint: collation && ((text) => `(${text} COLLATE "C")`),
    concat: (parts) => `(${parts.join(" || ")})`,
    bigintHole: "CAST(? AS bigint)",
    decimalHole: (precision, scale) => `CAST(? AS numeric(${precision},${scale}))`,
    // `lower` folds Unicode under a literal's default collation; `translate` maps exactly A–Z (or a–z).
    caseFold: (operand, upper, text) => (text ? `translate(${operand}, '${upper ? LOWER_ASCII : UPPER_ASCII}', '${upper ? UPPER_ASCII : LOWER_ASCII}')` : null),
    fullText: {
      index: (model, name, columns, config) => `CREATE INDEX IF NOT EXISTS "${ident(name)}" ON "${ident(model)}" USING GIN (${tsDocument(columns, config)})`,
      match: (columns, config, query = webQuery(config)) => `${tsDocument(columns, config)} @@ ${query}`,
      rank: (columns, config, query = webQuery(config)) => `ts_rank(${tsDocument(columns, config)}, ${query})`,
      parsed: { query: (config) => `to_tsquery('${tsConfig(config)}', ?)`, value: tsQueryText, hasWords: (query) => `numnode(${query}) > 0` }
    },
    vector: {
      columnType: (schema, dimensions) => `${pgSchema(schema)}.vector(${Number(dimensions)})`,
      distance: (schema, column, type, dimensions, metric) => {
        const cast = `${pgSchema(schema)}.${type}(${Number(dimensions)})`;
        return `(${column}::${cast} OPERATOR(${pgSchema(schema)}.${PG_VECTOR[metric].operator}) ?::${cast})`;
      },
      norm: (schema, column, dimensions) => `${pgSchema(schema)}.vector_norm(${column}::${pgSchema(schema)}.vector(${Number(dimensions)}))`,
      index: (schema, model, name, column, type, dimensions, metric) =>
        `CREATE INDEX IF NOT EXISTS "${ident(name)}" ON "${ident(model)}" USING hnsw ((${column}::${pgSchema(schema)}.${type}(${Number(dimensions)})) ${pgSchema(schema)}.${type}_${PG_VECTOR[metric].ops}_ops)`
    },
    json: {
      has: (column, path) => `((${column})::jsonb #> '{${path.join(",")}}') IS NOT NULL`,
      size: (column, length) => `(CASE WHEN jsonb_typeof((${column})::jsonb) = 'array' THEN jsonb_array_length((${column})::jsonb) END) = ${Number(length)}`,
      // `@>` of a one-element array: equal elements, type-exactly; the CASE keeps a non-array out.
      contains: (column, value) => ({ sql: `(CASE WHEN jsonb_typeof((${column})::jsonb) = 'array' THEN (${column})::jsonb @> jsonb_build_array(CAST(? AS jsonb)) END)`, params: [jsonText(value, dialect)] })
    },
    stringFn: (fn, operand, args) =>
      fn === "md5"
        ? { sql: `md5(${operand})`, params: [] }
        : fn === "length"
        ? { sql: `char_length(${operand})`, params: [] }
        : fn === "substr"
          ? { sql: `substr(${operand}, ${Number(args[0]) + 1}${args[1] === undefined ? "" : `, ${Number(args[1])}`})`, params: [] }
          : { sql: `replace(${operand}, CAST(? AS text), CAST(? AS text))`, params: [args[0]!, args[1]!] },
    likeMatch: (column) => `${column} LIKE ?`,
    finalize: (sql) => {
      let i = 0;
      return sql.replace(/\?/g, () => `$${++i}`);
    },
    ref: (m) => `"${ident(m)}"`,
    createTable: (m, fields, columnType = (type) => typeOf(types, type, PG_DECIMAL)) =>
      `CREATE TABLE IF NOT EXISTS "${ident(m)}" (${columnDefs(fields, columnType, (n) => `"${n}"`)})`,
    createIndex: (m, name, keys, unique, _columnTypes, where, keyed) => {
      const parts = keys.map((key) => {
        const part =
          typeof key === "string"
            ? `"${ident(key)}"`
            : isFoldKey(key)
              ? `(translate("${ident(key.column)}", '${UPPER_ASCII}', '${LOWER_ASCII}'))`
              : pgJsonKey(key);
        return where !== undefined && keyed ? `(CASE WHEN ${where} THEN ${part} END)` : part;
      });
      const partial = where !== undefined && !keyed ? ` WHERE ${where}` : "";
      return `CREATE ${unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS "${ident(name)}" ON "${ident(m)}" (${parts.join(", ")})${partial}`;
    },
    dropIndex: (_m, name) => `DROP INDEX IF EXISTS "${ident(name)}"`,
    columnsQuery: (m) => dialect.columnTypesQuery(m),
    indexesQuery: (m) => ({
      sql: `SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = $1`,
      params: [ident(m)]
    }),
    columnTypesQuery: (m) => ({
      sql: `SELECT column_name, data_type, numeric_precision, numeric_scale FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`,
      params: [ident(m)]
    }),
    addColumn: (m, name, type) => `ALTER TABLE "${ident(m)}" ADD COLUMN IF NOT EXISTS "${ident(name)}" ${type}`,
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
      const conflict = sets.length ? `DO UPDATE SET ${sets.join(", ")}` : "DO NOTHING";
      return `INSERT INTO "${ident(m)}" (${cols.join(", ")}) VALUES ${tuples.join(", ")} ON CONFLICT (uuid) ${conflict}`;
    },
    deleteByUuid: (m) => `DELETE FROM "${ident(m)}" WHERE uuid = $1`,
    deleteMany: (m, count) => `DELETE FROM "${ident(m)}" WHERE uuid IN (${Array.from({ length: count }, (_, i) => `$${i + 1}`).join(", ")})`,
    lockMany: (m, count) => `SELECT * FROM "${ident(m)}" WHERE uuid IN (${Array.from({ length: count }, (_, i) => `$${i + 1}`).join(", ")}) ORDER BY uuid FOR UPDATE`,
    paging: (limit, offset) => {
      if (limit === null && offset === 0) return "";
      if (limit === null) return ` OFFSET ${pageBound(offset)}`;
      return ` LIMIT ${pageBound(limit)} OFFSET ${pageBound(offset)}`;
    },
    truncate: (sql) => `trunc(${sql})`,
    nullsOrder: (descending) => (descending ? " NULLS LAST" : " NULLS FIRST")
  };
  return dialect;
}

export const postgresDialect: SqlDialect = postgres(PG_TYPES, { probe: PG_COLLATION_PROBE }, true);

export const mysqlDialect: SqlDialect = {
  name: "mysql",
  maxIdentifierLength: 64,
  column: (n) => `\`${ident(n)}\``,
  jsonExtract: (column, path) => `JSON_EXTRACT(\`${ident(column)}\`, '${["$", ...path.map((s) => ident(s))].join(".")}')`,
  jsonValue: () => "CAST(? AS JSON)",
  jsonKey: (column, path) => {
    const value = mysqlDialect.jsonExtract(column, path);
    return `(CASE WHEN JSON_TYPE(${value}) <> 'NULL' THEN ${value} END)`;
  },
  columnType: (t) => typeOf(MYSQL_TYPES, t, MYSQL_DECIMAL),
  concat: (parts) => `CONCAT(${parts.join(", ")})`,
  bigintHole: "CAST(? AS SIGNED)",
  decimalHole: (precision, scale) => `CAST(? AS DECIMAL(${precision},${scale}))`,
  // MySQL's `LOWER` folds Unicode, and it has no `translate`: one case-sensitive `REPLACE` per letter.
  caseFold: (operand, upper, text) =>
    text ? [...(upper ? LOWER_ASCII : UPPER_ASCII)].reduce((sql, letter) => `REPLACE(${sql}, '${letter}', '${upper ? letter.toUpperCase() : letter.toLowerCase()}')`, operand) : null,
  json: {
    has: (column, path) => `JSON_CONTAINS_PATH(${column}, 'one', '$.${path.join(".")}')`,
    size: (column, length) => `(JSON_TYPE(${column}) = 'ARRAY' AND JSON_LENGTH(${column}) = ${Number(length)})`,
    contains: (column, value) => ({ sql: `(JSON_TYPE(${column}) = 'ARRAY' AND CAST(? AS JSON) MEMBER OF (${column}))`, params: [jsonText(value, mysqlDialect)] }),
    containsAny: (column, texts) => ({ sql: `(JSON_TYPE(${column}) = 'ARRAY' AND JSON_OVERLAPS(${column}, CAST(? AS JSON)))`, params: [jsonText([...texts], mysqlDialect)] })
  },
  // `REPLACE` matches case-sensitively under any collation; `CHAR_LENGTH`/`SUBSTRING` count characters.
  stringFn: (fn, operand, args) =>
    fn === "md5"
      ? { sql: `MD5(${operand})`, params: [] }
      : fn === "length"
      ? { sql: `CHAR_LENGTH(${operand})`, params: [] }
      : fn === "substr"
        ? { sql: `SUBSTRING(${operand}, ${Number(args[0]) + 1}${args[1] === undefined ? "" : `, ${Number(args[1])}`})`, params: [] }
        : { sql: `REPLACE(${operand}, ?, ?)`, params: [args[0]!, args[1]!] },
  codePoint: (text) => `(CONVERT(${text} USING utf8mb4) COLLATE ${MYSQL_COLLATION})`,
  likeMatch: (column) => `${column} LIKE BINARY ?`, // BINARY → case-sensitive (default collation isn't)
  finalize: (sql) => sql, // mysql2 uses positional `?`
  ref: (m) => `\`${ident(m)}\``,
  // The table's collation (`MYSQL_COLLATION`) is every string column's, including a column added later.
  // A table created before keeps its own: `CREATE TABLE IF NOT EXISTS` leaves it alone.
  createTable: (m, fields) =>
    `CREATE TABLE IF NOT EXISTS \`${ident(m)}\` (${columnDefs(fields, (type) => typeOf(MYSQL_TYPES, type, MYSQL_DECIMAL), (n) => `\`${n}\``)}) COLLATE=${MYSQL_COLLATION}`,
  createIndex: (m, name, keys, unique, columnTypes, where) =>
    `CREATE ${unique ? "UNIQUE " : ""}INDEX \`${ident(name)}\` ON \`${ident(m)}\` (${mysqlIndexColumns(keys, columnTypes, unique, where)})`,
  dropIndex: (m, name) => `DROP INDEX \`${ident(name)}\` ON \`${ident(m)}\``,
  columnsQuery: (m) => mysqlDialect.columnTypesQuery(m),
  indexesQuery: (m) => ({
    sql: `SELECT DISTINCT index_name AS name FROM information_schema.statistics WHERE table_name = ? AND table_schema = DATABASE()`,
    params: [ident(m)]
  }),
  columnTypesQuery: (m) => ({
    sql: `SELECT column_name AS column_name, data_type AS data_type, numeric_precision AS numeric_precision, numeric_scale AS numeric_scale FROM information_schema.columns WHERE table_name = ? AND table_schema = DATABASE()`,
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
  lockMany: (m, count) => `SELECT * FROM \`${ident(m)}\` WHERE uuid IN (${Array.from({ length: count }, () => "?").join(", ")}) ORDER BY uuid FOR UPDATE`,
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
 *
 * A name longer than the engine keeps (`limit`, the dialect's `maxIdentifierLength`) is cut and ends in
 * a hash of the whole name: MySQL refuses a name over 64 characters, and Postgres cuts one to 63 bytes,
 * so two names sharing their first 63 characters would be one index there, the second skipped by `IF NOT
 * EXISTS`. A name within the limit is unchanged.
 */
export function physicalIndexName(model: string, name: string, limit = 63): string {
  const full = `${model}_${name}`.replace(/[^A-Za-z0-9_]/g, "_");
  return full.length <= limit ? full : `${full.slice(0, limit - 9)}_${fnv1a(full)}`;
}

/**
 * A schema's name as the catalog has it, quoted. Not one of the library's own names, so it can hold anything;
 * what isn't a letter, digit or underscore goes in by its code point, which no `finalize` takes for a placeholder.
 */
function pgSchema(name: string): string {
  if (IDENT.test(name)) return `"${name}"`;
  return `U&"${[...name].map((char) => (/\w/.test(char) ? char : `\\+${char.codePointAt(0)!.toString(16).padStart(6, "0")}`)).join("")}"`;
}

/** How many levels of arrays and objects an engine reads in a JSON text. (Postgres reads more than JavaScript writes.) */
const JSON_LEVELS: Partial<Record<SqlDialect["name"], number>> = { mysql: 100, sqlite: 1000 };

/**
 * `value` as JSON text for the engine's own JSON functions: what an `array()`, `embedded()` or overflow column
 * holds, and what is compared with a value in one. An engine fails a statement over a text it can't read, whichever
 * record was asked for, so one such text would keep every query from looking into the column. Half of a surrogate
 * pair (what is left of a text cut inside an emoji) becomes U+FFFD, as in any text the drivers send; a value nested
 * deeper than the engine reads is refused.
 */
export function jsonText(value: JsonValue, { name }: Pick<SqlDialect, "name">): string {
  const levels = JSON_LEVELS[name];
  if (levels !== undefined && nestedDeeper(value, levels)) {
    const engine = name === "mysql" ? "MySQL" : "SQLite";
    throw new ValidationError([{ message: `A value can't be nested deeper than ${levels} levels here: ${engine} reads no deeper JSON.` }]);
  }
  const text = JSON.stringify(value);
  // `JSON.stringify` writes a whole pair as it is, and half of one as its escape. (`\\` first: an escaped backslash.)
  return text.includes("\\ud") ? text.replace(/\\(?:\\|ud[89a-f][0-9a-f]{2})/g, (escape) => (escape === "\\\\" ? escape : "\ufffd")) : text;
}

/**
 * Whether the column of a field of `type` can take `value`. A record can hold any value under a name its model declares:
 * a client stored it there before the model did, and the server kept it as one of a field it didn't know. The database
 * would refuse it, with the whole statement and every other record in it, or make another value of it.
 */
export function columnTakes(type: string, value: JsonValue | undefined): boolean {
  if (value === null || value === undefined) return true;
  const decimal = decimalSpec(type);
  if (typeof value === "object") return !decimal && vectorDimensions(type) === null && !PLAIN_COLUMNS.has(type);
  try {
    if (decimal) return decimalKeyOf(value, decimal.precision, decimal.scale) !== null;
    if (type === "bigint") return bigintKeyOf(value) !== null;
  } catch {
    return false;
  }
  const dimensions = vectorDimensions(type);
  if (dimensions !== null) return parseVector(value)?.length === dimensions;
  if (type !== "integer" && type !== "date" && type !== "float") return true;
  if (typeof value === "boolean") return false; // (Postgres has no number of one)
  const number = typeof value === "string" && value.trim() === "" ? NaN : Number(value);
  return type === "float" ? !Number.isNaN(number) : Number.isInteger(number) && Math.abs(number) < 2 ** 63;
}

/** The types whose columns hold the value itself, never the JSON of one. */
const PLAIN_COLUMNS: ReadonlySet<string> = new Set(["text", "integer", "bigint", "float", "boolean", "date"]);

/** Encode a stored value for its column. Scalars go in typed columns; JSON-ish fields are text. */
export function encodeValue(type: string, value: JsonValue | undefined, dialect: SqlDialect): unknown {
  if (value === undefined || value === null) return null;
  if (decimalSpec(type) && isDecimalKey(value as unknown)) {
    // A decimal: its canonical text into a numeric column; SQLite keeps the key's sortable digits.
    return dialect.name === "sqlite" ? (value as string).slice(1) : decimalKeyText(value as string);
  }
  switch (type) {
    case "bigint": // the integer itself, as decimal digits (exact through every driver)
      return isBigintKey(value as unknown) ? bigintOfKey(value as string).toString() : value;
    case "boolean":
      return dialect.name === "postgres" ? Boolean(value) : value ? 1 : 0;
    case "json": // the json() codec already produced a JSON string — keep it opaque
      return typeof value === "string" ? value : JSON.stringify(value);
    case "array": // native array → JSON string
    case "embedded": // native subdocument → JSON string (queryable via a JSON extraction)
      return jsonText(value, dialect);
    case "scalar": // custom stored type → JSON-encode so any JsonValue round-trips (and 5 ≠ "5");
      // a filter compares a comparand's encoding (`compileCompare`/`compileIn`), never the raw value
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

/** A text search configuration name as SQL text: a plain identifier only (`english`, `simple`). */
function tsConfig(config: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(config)) throw new Error(`A text index's language must be a text search configuration name such as "english"; got ${JSON.stringify(config)}.`);
  return config;
}

/** A query as it was typed, bound as the one `?`, as Postgres reads it: for a dialect that builds on `match` or `rank`. */
const webQuery = (config: string): string => `websearch_to_tsquery('${tsConfig(config)}', ?)`;

/** What a query is kept to: a `tsquery` takes 32,767 words and operators, and 1 MB of text. */
const MAX_TS_WORDS = 5_000;
const MAX_TS_TEXT = 300_000;
/** The longest word a `tsvector` holds, in bytes. */
const MAX_TS_WORD = 2_046;

/** `text` as an operand of `to_tsquery`: within the quotes nothing is an operator, whatever it holds. */
const tsOperand = (text: string): string => `'${text.replace(/['\\]/g, "$&$&")}'`;

/**
 * A tag or a character reference of HTML by itself: Postgres reads it as one, and leaves it out of the index. The tag is
 * the one with the term's first letter (a term has one): what follows is then read once, not for each `<_>` before it.
 */
const MARKUP = /^[^\p{L}\p{N}\p{M}]*(?:&(?=#?\w*[\p{L}\p{N}\p{M}])#?\w+;|<(?=[^<>]*[\p{L}\p{N}\p{M}])\/?\w[^<>]*>)[^\p{L}\p{N}\p{M}]*$/u;
/** A sign with a word right behind it: Postgres may take the two, and a word before the sign, for one. */
const JOINED = /[^\s\p{L}\p{N}\p{M}][\p{L}\p{N}\p{M}]/u;

/**
 * A term as `to_tsquery` reads it: its words in a row, or the term as typed where Postgres may have kept that whole in
 * the index ("example.com", "/usr/bin", "+5", "ice-cream" beside its parts).
 */
function tsTerm({ text, words }: AskedTerm): string {
  if (MARKUP.test(text)) return tsOperand(text);
  const row = words.map((word) => tsOperand(indexable(word))).join(" <-> ");
  if (!JOINED.test(text)) return words.length === 1 ? row : `(${row})`;
  // "~/notes" is one word at the start of a text, "/notes" one behind a blank.
  const typed = text.startsWith("~") ? [text, ` ${text}`] : [text];
  return `(${[row, ...typed.map(tsOperand)].join(" | ")})`;
}

/**
 * `word`, or as much of it as the index holds of a word, which none in it is equal to then: Postgres would drop
 * a longer one from the query, and find the records without it.
 */
function indexable(word: string): string {
  if (word.length * 3 <= MAX_TS_WORD) return word;
  return new TextDecoder().decode(new TextEncoder().encode(word).subarray(0, MAX_TS_WORD));
}

function tsQueryText(include: readonly AskedTerm[], exclude: readonly AskedTerm[], any: boolean): string | null {
  if ([...include, ...exclude].reduce((sum, { words }) => sum + words.length, 0) > MAX_TS_WORDS) return null;
  const included = include.map(tsTerm).join(any ? " | " : " & ");
  const excluded = exclude.length ? `!(${exclude.map(tsTerm).join(" | ")})` : "";
  const query = included && excluded ? `(${included}) & ${excluded}` : included || excluded;
  return query.length > MAX_TS_TEXT ? null : query;
}

/** The `tsvector` of text columns (already quoted), the expression the GIN index is built over and matched against. */
function tsDocument(columns: readonly string[], config: string): string {
  return `to_tsvector('${tsConfig(config)}', ${columns.map((column) => `coalesce(${column}, '')`).join(" || ' ' || ")})`;
}
