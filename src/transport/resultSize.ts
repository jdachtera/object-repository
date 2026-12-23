/** The most one answer may hold unless told otherwise, as `fitting` counts it. */
export const DEFAULT_MAX_RESULT_BYTES = 64 * 1024 * 1024;

/**
 * How many of `rows`, from the first, fit into `limit` characters of JSON, about. Counted without writing it: rows
 * may share a text that JSON repeats for each of them, so that a small request makes an answer that fills the
 * memory, or one past the longest string there is (512 MiB in V8; a character that is escaped takes up to six).
 * `sent`: what is sent of a row, made for one at a time.
 */
export function fitting<T>(rows: readonly T[], limit: number, sent: (row: T) => unknown = (row) => row): number {
  let size = 0;
  for (let at = 0; at < rows.length; at++) {
    const open: unknown[] = [sent(rows[at]!)];
    while (open.length > 0) {
      const value = open.pop();
      if (typeof value === "string") size += value.length + 3;
      else if (Array.isArray(value)) for (const item of value) open.push(item);
      else if (typeof value === "object" && value !== null) {
        for (const key in value) {
          size += key.length + 4;
          open.push((value as Record<string, unknown>)[key]);
        }
      } else size += 8;
      if (size > limit) return at;
    }
  }
  return rows.length;
}
