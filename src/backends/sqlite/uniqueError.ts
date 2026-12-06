import { UniqueConstraintError } from "../util/unique.ts";

/** What registerModel learned about one unique index, keyed by its (folded) SQL index name. */
export interface UniqueIndexInfo {
  model: string;
  fields: string[];
}

/**
 * Translate a SQLite/D1 unique violation into the driver-agnostic `UniqueConstraintError`, or return
 * `undefined` when `error` is something else. Drivers disagree on the wording, so match loosely:
 * node:sqlite says `UNIQUE constraint failed: index 'X'` (expression index) or `…: Model.uuid` (primary
 * key), and D1 wraps the same text in `D1_ERROR: … SQLITE_CONSTRAINT`. Model and fields are resolved
 * from the registered index when its name appears in the message, else from the `Table.column` form.
 */
export function mapUniqueError(error: unknown, indexes: ReadonlyMap<string, UniqueIndexInfo>): UniqueConstraintError | undefined {
  if (error instanceof UniqueConstraintError) return undefined;
  const text = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown; errcode?: unknown } | null)?.code;
  if (!/UNIQUE constraint failed/i.test(text) && code !== "SQLITE_CONSTRAINT_UNIQUE") return undefined;

  for (const [name, info] of indexes) {
    if (text.includes(name)) return withCause(new UniqueConstraintError(info.model, info.fields), error);
  }
  const column = /UNIQUE constraint failed:\s*([A-Za-z0-9_]+)\.([A-Za-z0-9_]+)/i.exec(text);
  return withCause(new UniqueConstraintError(column?.[1] ?? "unknown", column ? [column[2]!] : []), error);
}

function withCause(mapped: UniqueConstraintError, cause: unknown): UniqueConstraintError {
  (mapped as { cause?: unknown }).cause = cause;
  return mapped;
}
