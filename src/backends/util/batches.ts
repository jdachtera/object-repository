/**
 * Splitting a bulk write into the commands a server takes. How many records fit into one depends on how long they
 * are, not on their number alone: MySQL refuses a statement over `max_allowed_packet` (64 MB by default), Mongo a
 * command over 16 MB, and one refused for its size is refused again however often it is tried.
 */

/** `items` in order, in runs of at most `count` that come to at most `size` by `sizeOf`; one larger than that by itself. */
export function batches<T>(items: readonly T[], count: number, size: number, sizeOf: (item: T) => number): T[][] {
  const out: T[][] = [];
  let room = 0;
  for (const item of items) {
    const takes = sizeOf(item);
    const run = out[out.length - 1];
    if (!run || run.length >= count || takes > room) {
      out.push([item]);
      room = size - takes;
    } else {
      run.push(item);
      room -= takes;
    }
  }
  return out;
}

/** About how many characters `value` comes to in a command: its strings', and a little for anything else. */
export function lengthOf(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (typeof value !== "object" || value === null) return 8;
  let length = 2;
  for (const [key, item] of Object.entries(value)) length += key.length + 4 + lengthOf(item);
  return length;
}

const encoder = new TextEncoder();
/** The bytes of `value` in a Mongo command: its strings' in UTF-8, and what BSON adds to each value it holds. */
export function bytesOf(value: unknown): number {
  if (typeof value === "string") return encoder.encode(value).length + 8;
  if (typeof value !== "object" || value === null) return 8;
  let bytes = 8;
  for (const [key, item] of Object.entries(value)) bytes += key.length + 8 + bytesOf(item);
  return bytes;
}
