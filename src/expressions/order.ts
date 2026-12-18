/**
 * How a sort key orders records, in memory: the reference order every store must match.
 *
 * A key reads a field (`property`) or computes a value (`expr`). Records without a value (null or absent)
 * go first or last (`nulls`, by default first ascending and last descending, as if null were the lowest
 * value); the others compare as `compare` says, reversed for a descending key.
 */
import type { JsonObject, JsonValue, SortKey } from "../core/types.ts";
import { getPath } from "./path.ts";
import { parseValue } from "./values.ts";

/** Whether `key` puts records without a value first. */
export function nullsFirst(key: SortKey): boolean {
  return key.nulls === undefined ? !key.descending : key.nulls === "first";
}

/** A function reading `key`'s value off a record: the field, or the computed value. */
export function sortKeyReader(key: SortKey): (record: JsonObject) => JsonValue | undefined {
  if (!key.expr) return (record) => getPath(record, key.property);
  const expr = parseValue(key.expr);
  return (record) => expr.evaluate(record);
}

/**
 * A comparator over records for `order`, comparing two present values with `compare` (which never sees
 * null). Each key's value is read once per record, not once per comparison.
 */
export function orderComparator(
  order: readonly SortKey[],
  compare: (a: JsonValue, b: JsonValue) => number
): (a: JsonObject, b: JsonObject) => number {
  const keys = order.map((key) => ({ read: sortKeyReader(key), descending: key.descending, nullsFirst: nullsFirst(key) }));
  const cache = new WeakMap<JsonObject, (JsonValue | undefined)[]>();
  const values = (record: JsonObject) => {
    let found = cache.get(record);
    if (!found) cache.set(record, (found = keys.map((key) => key.read(record))));
    return found;
  };
  return (a, b) => {
    const [av, bv] = [values(a), values(b)];
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i]!;
      const [x, y] = [av[i], bv[i]];
      const xNull = x === null || x === undefined;
      const yNull = y === null || y === undefined;
      if (xNull || yNull) {
        if (xNull && yNull) continue;
        return xNull === key.nullsFirst ? -1 : 1;
      }
      const cmp = compare(x, y);
      if (cmp !== 0) return key.descending ? -cmp : cmp;
    }
    return 0;
  };
}
