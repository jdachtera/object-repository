/**
 * How a sort key orders records, in memory: the reference order every store must match.
 *
 * A key reads a field (`property`) or computes a value (`expr`). Records without a value (null or absent)
 * go first or last (`nulls`, by default first ascending and last descending, as if null were the lowest
 * value); the others compare as `compareForOrder` says, reversed for a descending key.
 */
import type { JsonObject, JsonValue, SortKey } from "../core/types.ts";
import { compareText } from "./nodes.ts";
import { getPath } from "./path.ts";
import { HeldTexts, valueReader } from "./values.ts";

/** Whether `key` puts records without a value first. */
export function nullsFirst(key: SortKey): boolean {
  return key.nulls === undefined ? !key.descending : key.nulls === "first";
}

/** A function reading `key`'s value off a record: the field, or the computed value. */
export function sortKeyReader(key: SortKey, held = new HeldTexts()): (record: JsonObject) => JsonValue | undefined {
  return key.expr ? valueReader(key.expr, held) : (record) => getPath(record, key.property);
}

/**
 * Where the values of a kind stand among the others, ascending: numbers, texts, arrays and objects, booleans (Mongo's own
 * order). A field nobody declared, or a path into an `embedded()` one, can hold any of them.
 */
export type OrderKind = "number" | "string" | "composite" | "boolean";
export const ORDER_KINDS: readonly OrderKind[] = ["number", "string", "composite", "boolean"];

export function orderKind(value: unknown): OrderKind {
  const type = typeof value;
  return type === "number" || type === "string" || type === "boolean" ? type : "composite";
}

/**
 * How two values, neither of them null, are ordered. Of any three it says the same whichever way they are asked: where it
 * doesn't, one record with a value of another kind leaves all the others out of order. Texts go by code point, as every
 * store orders them; arrays and objects have no order (`compareJson`), and are all alike.
 */
export function compareForOrder(a: unknown, b: unknown): number {
  if (a === b) return 0;
  const kind = orderKind(a);
  const kinds = ORDER_KINDS.indexOf(kind) - ORDER_KINDS.indexOf(orderKind(b));
  if (kinds !== 0) return kinds;
  if (kind === "string") return compareText(a as string, b as string);
  if (a instanceof Date && b instanceof Date) return a.getTime() - b.getTime(); // (a store's own value, in a field nobody declared)
  return kind === "composite" || a === b ? 0 : (a as number) < (b as number) ? -1 : 1;
}

/** A comparator over records for `order`. Each key's value is read once per record, not once per comparison. */
export function orderComparator(order: readonly SortKey[]): (a: JsonObject, b: JsonObject) => number {
  const held = new HeldTexts();
  const keys = order.map((key) => ({ read: sortKeyReader(key, held), descending: key.descending, nullsFirst: nullsFirst(key) }));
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
      const cmp = compareForOrder(x, y);
      if (cmp !== 0) return key.descending ? -cmp : cmp;
    }
    return 0;
  };
}
