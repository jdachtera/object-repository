/**
 * How a 64-bit integer (`bigint()`) is held inside the library, where records are JSON: as text that
 * sorts in numeric order — U+0000, then the value plus 2^63 as 20 decimal digits. Equal values are equal
 * strings, and comparing two such strings by code point compares the integers, so filters, sorts,
 * unique keys and keyset paging need nothing special on the reference, IndexedDB or the wire.
 *
 * U+0000 marks it: `text()` refuses that character, so no text value is ever read as one. The stores
 * with a 64-bit integer type (SQL `BIGINT`/`INTEGER`, Mongo `NumberLong`) hold the integer itself and
 * convert at their boundary (`bigintKey`/`bigintOfKey`).
 */

export const BIGINT_MIN = -(2n ** 63n);
export const BIGINT_MAX = 2n ** 63n - 1n;
const OFFSET = 2n ** 63n;
const MARK = "\u0000";
const KEY = /^\u0000\d{20}$/;

/** Why `value` can't be a `bigint()` value, or null: a bigint (or safe integer) in the signed 64-bit range. */
export function bigintIssue(value: unknown): string | null {
  const n = typeof value === "bigint" ? value : typeof value === "number" && Number.isSafeInteger(value) ? BigInt(value) : null;
  if (n === null) return "Expected a bigint";
  return n < BIGINT_MIN || n > BIGINT_MAX ? "Expected a 64-bit integer (-2^63 to 2^63 - 1)" : null;
}

/** The stored key of a 64-bit integer. Throws outside the signed 64-bit range. */
export function bigintKey(value: bigint | number): string {
  const n = BigInt(value);
  if (n < BIGINT_MIN || n > BIGINT_MAX) throw new RangeError(`${n} is outside the 64-bit integer range`);
  return MARK + (n + OFFSET).toString().padStart(20, "0");
}

/** Whether `value` is a stored 64-bit integer key. */
export function isBigintKey(value: unknown): value is string {
  return typeof value === "string" && KEY.test(value);
}

/** The integer a stored key holds. */
export function bigintOfKey(key: string): bigint {
  if (!isBigintKey(key)) throw new TypeError(`Not a stored bigint: ${JSON.stringify(key)}`);
  return BigInt(key.slice(1)) - OFFSET;
}

/**
 * A value a store read back for a `bigint()` field as its stored key: the key itself, or the integer as a
 * driver returns it (a number, a bigint, a decimal string, a Mongo `Long`).
 */
export function bigintKeyOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (isBigintKey(value)) return value;
  if (typeof value === "bigint" || typeof value === "number") return bigintKey(value);
  // (`5.00`: a later build has made the column one of amounts, and this one still reads it.)
  if (typeof value === "string" && /^-?\d{1,40}(\.0+)?$/.test(value)) return bigintKey(BigInt(value.split(".")[0]!));
  if (typeof value === "object" && typeof (value as { toBigInt?: unknown }).toBigInt === "function") return bigintKey((value as { toBigInt(): bigint }).toBigInt());
  throw new TypeError(`Not a 64-bit integer: ${String(value)}`);
}
