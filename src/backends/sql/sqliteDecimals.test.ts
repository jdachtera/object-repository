/** SQLite's own conversions of amounts, held to `coerce()`: what every other store's values become. */
import { expect, it } from "vitest";
import fc from "fast-check";
import { coerce } from "../../migrations/coerce.js";
import { bigintKey } from "../../core/bigint.js";
import { decimalKey, decimalType } from "../../core/decimal.js";
import { isWidening } from "../../migrations/ops.js";
import type { StoredType } from "../../migrations/types.js";
import { decimalToDecimal, decimalToText, integerToDecimal, type Conversion } from "./sqliteDecimals.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const db = new DatabaseSync(":memory:");
const stored = (value: string | null, { value: sql, where }: Conversion) =>
  (db.prepare(`SELECT CASE WHEN ${where} THEN ${sql} ELSE v END AS v FROM (SELECT CAST(? AS TEXT) AS v)`).get(value) as { v: string | null }).v;

const specArb = fc.integer({ min: 1, max: 34 }).chain((precision) => fc.integer({ min: 0, max: Math.min(precision, 30) }).map((scale) => ({ precision, scale })));
/** Units at the edges of `digits` digits, and anywhere between. */
const unitsArb = (digits: number) => {
  const most = 10n ** BigInt(digits) - 1n;
  return fc.oneof(fc.constantFrom(0n, 1n, -1n, most, -most, 10n ** BigInt(digits - 1), -(10n ** BigInt(digits - 1))), fc.bigInt({ min: -most, max: most }));
};
const inColumn = (key: unknown) => (key as string).slice(1); // without the U+0000 that marks a key

it("an amount as a wider one, and as text", () => {
  fc.assert(
    fc.property(
      specArb.chain((from) => fc.tuple(fc.constant(from), specArb, unitsArb(from.precision))),
      ([from, to, units]) => {
        const [source, target] = [decimalType(from.precision, from.scale), decimalType(to.precision, to.scale)];
        const key = decimalKey(units, from.precision, from.scale);
        expect(stored(inColumn(key), decimalToText("v", from))).toBe(coerce(key, "text", source));
        if (source === target || !isWidening(source, target)) return;
        const wider = inColumn(coerce(key, target, source));
        expect(stored(inColumn(key), decimalToDecimal("v", from, to))).toBe(wider);
        expect(stored(wider, decimalToDecimal("v", from, to))).toBe(wider); // converted already
      }
    ),
    { numRuns: 3000 }
  );
});

it("an integer as an amount", () => {
  const integers = fc.oneof(fc.constantFrom(0n, 1n, -1n, 2n ** 63n - 1n, -(2n ** 63n), 10n ** 17n, -(10n ** 17n), 9007199254740991n), fc.bigInt({ min: -(2n ** 63n), max: 2n ** 63n - 1n }));
  fc.assert(
    fc.property(integers, specArb, (integer, to) => {
      const target = decimalType(to.precision, to.scale);
      const from: StoredType = isWidening("bigint", target) ? "bigint" : "integer";
      if (!isWidening(from, target) || (from === "integer" && !Number.isSafeInteger(Number(integer)))) return;
      const want = inColumn(coerce(bigintKey(integer), target, from));
      expect(stored(integer.toString(), integerToDecimal("v", to))).toBe(want);
      expect(stored(want, integerToDecimal("v", to))).toBe(want);
    }),
    { numRuns: 3000 }
  );
});

it("leaves what is neither, and no value, as it is", () => {
  const amount = { precision: 20, scale: 2 };
  for (const value of [null, "", "-", "1.5", "abc", "d0", "12345678901234567890"]) {
    for (const conversion of [integerToDecimal("v", amount), decimalToDecimal("v", { precision: 12, scale: 2 }, amount), decimalToText("v", { precision: 12, scale: 2 })]) {
      expect(stored(value, conversion)).toBe(value);
    }
  }
});
