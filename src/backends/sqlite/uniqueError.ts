import { UniqueConstraintError } from "../util/unique.ts";

/** What registerModel learned about one unique index, keyed by its (folded) SQL index name. */
export interface UniqueIndexInfo {
  model: string;
  fields: string[];
}

/**
 * Translate a store's unique violation into the driver-agnostic `UniqueConstraintError` (with the
 * driver's error as `cause`), or return `undefined` when `error` is something else. The index — or the
 * primary key, as `uuid` — is told by its registered physical name in the driver's error:
 *  - SQLite/D1: `UNIQUE constraint failed: index 'X'` (an expression index) or `…: Model.column`, D1
 *    wrapping the same text in `D1_ERROR: … SQLITE_CONSTRAINT`;
 *  - Postgres: SQLSTATE `23505`, the index in `constraint` (`<table>_pkey` for the primary key);
 *  - MySQL: errno 1062 (`ER_DUP_ENTRY`), `Duplicate entry '…' for key '[table.]index'` (`PRIMARY`).
 * Drivers disagree on the wording, so match loosely.
 */
export function mapUniqueError(error: unknown, indexes: ReadonlyMap<string, UniqueIndexInfo>): UniqueConstraintError | undefined {
  if (error instanceof UniqueConstraintError) return undefined;
  const text = error instanceof Error ? error.message : String(error);
  const fields = error as { code?: unknown; errno?: unknown; constraint?: unknown; table?: unknown } | null;
  const code = fields?.code;

  if (code === "23505") {
    // (pg-mem leaves `constraint` out; its message names it.)
    const constraint = typeof fields?.constraint === "string" ? fields.constraint : (/unique constraint "([^"]+)"/i.exec(text)?.[1] ?? "");
    const found = indexes.get(constraint) ?? [...indexes].find(([name]) => name.toLowerCase() === constraint.toLowerCase())?.[1];
    if (found) return withCause(new UniqueConstraintError(found.model, found.fields), error);
    const table = typeof fields?.table === "string" ? fields.table : constraint.replace(/_pkey$/, "");
    return withCause(new UniqueConstraintError(table || "unknown", constraint.endsWith("_pkey") ? ["uuid"] : []), error);
  }

  if (code === "ER_DUP_ENTRY" || fields?.errno === 1062) {
    // The key is named last: the duplicate value, quoted before it, may hold the same words.
    const named = [...text.matchAll(/for key '([^']+)'/gi)].at(-1)?.[1] ?? "";
    const key = named.includes(".") ? named.slice(named.lastIndexOf(".") + 1) : named;
    const found = indexes.get(key) ?? [...indexes].find(([name]) => name.toLowerCase() === key.toLowerCase())?.[1];
    if (found) return withCause(new UniqueConstraintError(found.model, found.fields), error);
    const table = named.includes(".") ? named.slice(0, named.lastIndexOf(".")) : undefined;
    return withCause(new UniqueConstraintError(table ?? "unknown", key === "PRIMARY" ? ["uuid"] : []), error);
  }

  if (!/UNIQUE constraint failed/i.test(text) && code !== "SQLITE_CONSTRAINT_UNIQUE" && code !== "SQLITE_CONSTRAINT_PRIMARYKEY") return undefined;
  for (const [name, info] of indexes) {
    if (text.includes(name)) return withCause(new UniqueConstraintError(info.model, info.fields), error);
  }
  const column = /UNIQUE constraint failed:\s*([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)/i.exec(text);
  return withCause(new UniqueConstraintError(column?.[1] ?? "unknown", column ? [column[2]!] : []), error);
}

export function withCause(mapped: UniqueConstraintError, cause: unknown): UniqueConstraintError {
  (mapped as { cause?: unknown }).cause = cause;
  return mapped;
}
