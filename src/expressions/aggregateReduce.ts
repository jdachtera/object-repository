/**
 * The reference reduction for an `AggregatePlan`, computed over a row set (ARCHITECTURE.md §11).
 *
 * This is the single source of truth for what `count`/`sum`/`avg`/`min`/`max` *mean*: a backend that
 * pushes the aggregate down (SQL `GROUP BY`, Mongo `$group`) must produce the same numbers this
 * produces over the same rows. It lives in the expression layer because it only needs value-node
 * evaluation — so both the repository's in-memory fallback and the transport adapter's server-side
 * reduction share it, with no layering cycle.
 *
 * Null handling: non-numeric / missing values (text, booleans, null) are ignored by sum/avg/min/max (avg
 * divides by the count of numeric values), and an empty — or all-null — group reduces to 0. `count`
 * counts rows regardless of value (`COUNT(*)` / `$sum: 1`). SQL's MAX of text is the text, and Mongo's
 * `$max` ranks a string above every number, so the backends hold to this rule themselves: the SQL ones
 * push a reduction down only over an operand they prove numeric (`numericOperand`), Mongo sees only
 * BSON numbers.
 *
 * `sum` and `avg` add with compensation (`compensatedSum`), not left to right: a plain double sum gives
 * 0.6000000000000001 for 0.1 + 0.2 + 0.3, and a different answer for the same rows in another order.
 */
import type { AggregateOp, AggregatePlan, AggregateResultRow } from "../core/QueryPlan.ts";
import type { JsonObject, JsonValue } from "../core/types.ts";
import { HeldTexts, parseValue, valueReader, type ValueExpr } from "./values.ts";
import { compareText } from "./nodes.ts";
import { TextKeys } from "./textKeys.ts";
import { bigintOfKey, isBigintKey } from "../core/bigint.ts";
import { decimalOfKey, decimalText, isDecimalKey } from "../core/decimal.ts";

/**
 * The amounts a reduction sees when its values are `decimal()` keys (`core/decimal.ts`), in smallest units
 * at their scale, or `undefined` where none is a key.
 */
function decimalValues(rows: readonly JsonObject[], value: Pick<ValueExpr, "evaluate">): { units: bigint[]; scale: number } | undefined {
  const units: bigint[] = [];
  let scale: number | undefined;
  for (const row of rows) {
    const v = value.evaluate(row);
    if (!isDecimalKey(v as unknown)) continue;
    const amount = decimalOfKey(v as string);
    scale ??= amount.scale;
    units.push(amount.units);
  }
  return scale === undefined ? undefined : { units, scale };
}

/** A reduction over exact amounts: `sum`/`min`/`max` as canonical text at the scale, `avg` a number. */
function reduceDecimals(op: Exclude<AggregateOp, "count" | "countDistinct" | "minText" | "maxText" | "collect">, units: readonly bigint[], scale: number): number | string {
  switch (op) {
    case "sum":
      return decimalText(units.reduce((a, b) => a + b, 0n), scale);
    case "avg":
      return Number(decimalText(units.reduce((a, b) => a + b, 0n), scale)) / units.length;
    case "min":
      return decimalText(units.reduce((a, b) => (b < a ? b : a)), scale);
    case "max":
      return decimalText(units.reduce((a, b) => (b > a ? b : a)), scale);
  }
}

/**
 * The 64-bit integers a reduction sees when its values are `bigint()` keys (`core/bigint.ts`) — with
 * any integer numbers among them — or `undefined` where none is a key.
 */
function bigintValues(rows: readonly JsonObject[], value: Pick<ValueExpr, "evaluate">): bigint[] | undefined {
  const out: bigint[] = [];
  let keyed = false;
  for (const row of rows) {
    const v = value.evaluate(row);
    if (isBigintKey(v as unknown)) {
      keyed = true;
      out.push(bigintOfKey(v as string));
    } else if (typeof v === "number" && Number.isInteger(v)) out.push(BigInt(v));
  }
  return keyed ? out : undefined;
}

/** A reduction over 64-bit integers, exact: `sum`/`min`/`max` as decimal digits, `avg` a number. */
function reduceBigints(op: Exclude<AggregateOp, "count" | "countDistinct" | "minText" | "maxText" | "collect">, values: readonly bigint[]): number | string {
  if (values.length === 0) return op === "avg" ? 0 : "0";
  switch (op) {
    case "sum":
      return values.reduce((a, b) => a + b, 0n).toString();
    case "avg":
      return Number(values.reduce((a, b) => a + b, 0n)) / values.length;
    case "min":
      return values.reduce((a, b) => (b < a ? b : a)).toString();
    case "max":
      return values.reduce((a, b) => (b > a ? b : a)).toString();
  }
}

/** The finite numbers a reduction sees, after dropping null / missing / non-numeric values. */
function numericValues(rows: readonly JsonObject[], value: Pick<ValueExpr, "evaluate">): number[] {
  const out: number[] = [];
  for (const row of rows) {
    const v = value.evaluate(row);
    if (typeof v === "number" && Number.isFinite(v)) out.push(v);
  }
  return out;
}

/**
 * The Kahan–Babuška–Neumaier compensated sum — the algorithm of SQLite's `SUM`/`AVG` (3.43 and later),
 * step for step, which also agrees with Mongo's double-double `$sum` except at near ties. The running
 * error of each addition is carried and added back once at the end, so the result is the correctly
 * rounded sum in all but contrived cases and, unlike a plain sum, doesn't depend on the row order an
 * engine happens to scan in. Engines whose native sum is plain (Postgres, MySQL) reduce with this.
 */
export function compensatedSum(nums: readonly number[]): number {
  let sum = 0;
  let error = 0;
  for (const x of nums) {
    const t = sum + x;
    error += Math.abs(sum) > Math.abs(x) ? sum - t + x : x - t + sum;
    sum = t;
  }
  return Number.isFinite(error) ? sum + error : sum; // an overflowed error term is dropped, as SQLite does
}

/** Apply one reduction over a row set. `value` is undefined for `count`. */
export function reduceWithExpr(
  op: AggregateOp,
  value: Pick<ValueExpr, "evaluate"> | undefined,
  rows: readonly JsonObject[]
): number | string | null | JsonValue[] {
  if (op === "count") return rows.length;
  if (op === "minText" || op === "maxText") {
    // The least (greatest) text in code-point order, as each engine's MIN/MAX over its text collation;
    // anything but text is left out, and none at all is null.
    let best: string | null = null;
    for (const row of rows) {
      const v = value!.evaluate(row);
      if (typeof v !== "string") continue;
      if (best === null || (op === "minText" ? compareText(v, best) < 0 : compareText(v, best) > 0)) best = v;
    }
    return best;
  }
  if (op === "collect") return collectValues(rows.map((row) => value!.evaluate(row)));
  if (op === "countDistinct") {
    // Distinct count of present (non-null) values — Mongo's `$size` of `$addToSet`, and SQL's
    // `COUNT(DISTINCT x)` (which likewise skips NULL). Objects/arrays compare by structure.
    const seen = new Set<unknown>();
    const keys = new TextKeys();
    for (const row of rows) {
      const v = value!.evaluate(row);
      if (v !== null && v !== undefined) seen.add(typeof v === "object" || typeof v === "string" ? keys.of(v) : v);
    }
    return seen.size;
  }
  const amounts = decimalValues(rows, value!);
  if (amounts) return reduceDecimals(op, amounts.units, amounts.scale);
  const integers = bigintValues(rows, value!);
  if (integers) return reduceBigints(op, integers);
  const nums = numericValues(rows, value!);
  if (nums.length === 0) return 0; // empty / all-null group, matching COALESCE(...,0) / $ifNull
  switch (op) {
    case "sum":
      return compensatedSum(nums);
    case "avg":
      return compensatedSum(nums) / nums.length;
    // A loop, not Math.min(...nums): spreading a row-sized list overflows the stack past ~200k values.
    case "min": {
      let m = nums[0]!;
      for (const x of nums) if (x < m) m = x;
      return m;
    }
    case "max": {
      let m = nums[0]!;
      for (const x of nums) if (x > m) m = x;
      return m;
    }
  }
}

/**
 * The distinct text, number and boolean values of a list, in a fixed order — numbers ascending, then
 * text in code-point order, then false before true — so every engine's set (`$addToSet`) reads the same.
 * Null, absent, object and array values are left out.
 */
export function collectValues(values: readonly unknown[]): JsonValue[] {
  const seen = new Map<unknown, number | string | boolean>();
  const keys = new TextKeys();
  for (const v of values) {
    if (typeof v === "string") seen.set(keys.of(v), v);
    else if (typeof v === "number" ? Number.isFinite(v) : typeof v === "boolean") seen.set(v, v as number | boolean);
  }
  const rank = (v: unknown) => (typeof v === "number" ? 0 : typeof v === "string" ? 1 : 2);
  return [...seen.values()].sort((a, b) =>
    rank(a) !== rank(b) ? rank(a) - rank(b) : typeof a === "number" ? a - (b as number) : typeof a === "string" ? compareText(a, b as string) : Number(a) - Number(b)
  );
}

/**
 * Reduce a whole `AggregatePlan` over a (already filtered) row set. `groupBy: []` yields a single
 * global row; otherwise rows are bucketed by the evaluated key tuple — hashed exactly the way the
 * backends' `GROUP BY` / `$group` dedupe keys — and each bucket reduced independently.
 */
export function reduceAggregatePlan(plan: AggregatePlan, rows: readonly JsonObject[]): AggregateResultRow[] {
  const held = new HeldTexts();
  const keyReaders = plan.groupBy.map((node) => valueReader(node, held));
  const stages = plan.aggregates.map(({ name, op, value }) => ({
    name,
    op,
    value: value && (op === "collect" || op === "countDistinct" ? { evaluate: valueReader(value, held) } : parseValue(value))
  }));
  const reduce = (group: readonly JsonObject[]) =>
    Object.fromEntries(stages.map((s) => [s.name, reduceWithExpr(s.op, s.value, group)]));

  // A global aggregate is one row even over an empty set (COUNT(*) = 0), matching native backends.
  if (keyReaders.length === 0) return [{ key: [], values: reduce(rows) }];

  const buckets = new Map<string, { key: JsonValue[]; rows: JsonObject[] }>();
  const keys = new TextKeys();
  for (const row of rows) {
    const key = keyReaders.map((read) => read(row));
    const hash = key.map((value) => keys.of(value)).join();
    let bucket = buckets.get(hash);
    if (!bucket) {
      if (buckets.size === plan.limit) continue;
      if (key.length > 1) held.add(hash.length); // the texts of each of its keys once more
      buckets.set(hash, (bucket = { key, rows: [] }));
    }
    bucket.rows.push(row);
  }
  return [...buckets.values()].map(({ key, rows: group }) => ({ key, values: reduce(group) }));
}
