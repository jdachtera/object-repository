import type { JsonValue } from "../../core/types.ts";

/**
 * Writing a compiled SQL fragment's bound values into its text, for the one statement that can't bind
 * them: a partial index's `CREATE INDEX … WHERE <predicate>`. SQLite refuses a parameter in a partial
 * index's WHERE, and Postgres and MySQL take none in DDL. The compilers emit `?` placeholders; each is
 * replaced, in order, by its value as a literal of the engine's dialect.
 */

/** The SQL engines whose literal syntax `sqlLiteral` writes. */
export type LiteralDialect = "sqlite" | "postgres" | "mysql";

/**
 * Replace each `?` placeholder in `sql` — outside a quoted string or identifier — with `literal` of the
 * matching param. Throws if the placeholders and params don't pair up.
 */
export function inlineParams(sql: string, params: readonly JsonValue[], literal: (value: JsonValue) => string): string {
  let out = "";
  let next = 0;
  let quote: string | null = null; // the quote character of the string or identifier we're inside
  for (const char of sql) {
    if (quote !== null) {
      if (char === quote) quote = null; // a doubled quote ('') closes and reopens: same result
      out += char;
    } else if (char === "'" || char === '"' || char === "`") {
      quote = char;
      out += char;
    } else if (char === "?") {
      if (next >= params.length) throw new Error(`SQL has more placeholders than its ${params.length} value(s): ${sql}`);
      out += literal(params[next++]!);
    } else {
      out += char;
    }
  }
  if (next !== params.length) throw new Error(`SQL has ${next} placeholder(s) for ${params.length} value(s): ${sql}`);
  return out;
}

/**
 * A JSON value as a literal of `dialect`, the way the backend would have bound it: a boolean as 1/0 on
 * SQLite (as `coerce` binds it) and TRUE/FALSE elsewhere, an object or array as its JSON text on SQLite
 * (the others never bind one in a predicate). A string is single-quoted with quotes doubled; one holding
 * a backslash is written so no server setting can read the backslash as an escape: `E'…'` on Postgres,
 * a hex literal with a utf8mb4 introducer on MySQL. A negative number is parenthesised, so it can't run
 * into a preceding minus as a `--` comment. A value with no literal (a non-finite number) throws.
 */
export function sqlLiteral(dialect: LiteralDialect, value: JsonValue): string {
  if (value === null) return "NULL";
  if (typeof value === "boolean") return dialect === "sqlite" ? (value ? "1" : "0") : value ? "TRUE" : "FALSE";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`No SQL literal for ${value}.`);
    return value < 0 ? `(${String(value)})` : String(value);
  }
  if (typeof value === "string") return stringLiteral(dialect, value);
  if (dialect === "sqlite") return stringLiteral(dialect, JSON.stringify(value));
  throw new Error(`No ${dialect} literal for ${JSON.stringify(value)}.`);
}

function stringLiteral(dialect: LiteralDialect, value: string): string {
  if (value.includes("\\")) {
    if (dialect === "postgres") return `E'${value.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
    if (dialect === "mysql") return `_utf8mb4 X'${[...new TextEncoder().encode(value)].map((byte) => byte.toString(16).padStart(2, "0")).join("")}'`;
  }
  return `'${value.replace(/'/g, "''")}'`;
}
