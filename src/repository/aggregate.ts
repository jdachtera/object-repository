/**
 * Aggregation primitives for the advanced-query surface (ARCHITECTURE.md §11).
 *
 * These describe each aggregate; what it *means* is defined once, by the reference reducer in
 * `expressions/aggregateReduce.ts`. A backend pushes an aggregate down (SQL `SUM`, Mongo `$group`) when
 * it can; otherwise the repository runs that reducer over the stored rows — so the result is
 * identical everywhere, only the performance differs.
 */
import { field, isValueExpr, type ValueExpr } from "../expressions/values.ts";
import type { AggregateOp } from "../core/QueryPlan.ts";
import type { Decimal } from "../properties/factories.ts";

/**
 * A named reduction descriptor (ARCHITECTURE.md §11): its `op` and serializable `value` expression,
 * which a backend's `$group` / `GROUP BY` and the repository's in-memory reduction over the stored rows
 * both evaluate — so they produce identical numbers. (It has no `reduce` of its own: reducing hydrated
 * instances would read a `Date` as a non-number and a codec'd field in its runtime form.)
 *
 * Null handling is the reference's (`aggregateReduce.ts`), which every push-down holds to: non-numeric
 * / missing values (text, booleans, null) are ignored by sum/avg/min/max (avg divides by the count of
 * numeric values), and an empty — or all-null — input reduces to 0. `count` counts rows regardless of
 * value (like `COUNT(*)` / `$sum: 1`).
 */
// `T` is the model the `Aggregators<T>` factory checked the field names against.
// `R` is what it reduces to: a number, or a bigint for a sum/min/max over a `bigint()` field.
export interface AggregateExpr<T, R = number> {
  readonly op: AggregateOp;
  /** Value expression to reduce over; `undefined` for `count`. */
  readonly value?: ValueExpr;
  /** `null`: reduce to `null`, not 0, when no row has a numeric value (`AggregateOptions`). */
  readonly ifEmpty?: null;
  /** Type-only: the model checked against, and the result type. */
  readonly __types?: [T, R];
}

/** Keys of `T` whose value is a number (`nullable()` or optional included) — the only ones numeric aggregates accept. */
export type NumericKey<T> = { [K in keyof T]-?: [NonNullable<T[K]>] extends [never] ? never : NonNullable<T[K]> extends number ? K : never }[keyof T];

/** What a numeric aggregate reduces over: a numeric field, or a computed value expression. */
export type NumericInput<T> = NumericKey<T> | ValueExpr;

/** Keys of `T` whose value is a bigint (`bigint()` fields), which sum/min/max reduce exactly. */
export type BigintKey<T> = { [K in keyof T]-?: [NonNullable<T[K]>] extends [never] ? never : NonNullable<T[K]> extends bigint ? K : never }[keyof T];

/** Keys of `T` whose value is a `Decimal` (`decimal()` fields), which sum/min/max reduce exactly. */
export type DecimalKey<T> = { [K in keyof T]-?: "__decimal" extends keyof NonNullable<T[K]> ? K : never }[keyof T];

/** What `countDistinct` reduces over: *any* field (its type is irrelevant), or a value expression. */
export type AnyInput<T> = keyof T | ValueExpr;

/**
 * Options of `sum`/`avg`/`min`/`max`. By default an empty input — no rows, or none with a numeric value —
 * reduces to 0 (`SUM` of nothing as `COALESCE(SUM(x), 0)`); `{ ifEmpty: null }` makes it `null`, as SQL's
 * own `SUM`/`MIN`/`MAX` of nothing is, and types the result `R | null`.
 */
export interface AggregateOptions {
  ifEmpty?: null;
}

/** The result type `R`, or `R | null` with `{ ifEmpty: null }`. */
export type OrEmpty<R, O> = O extends { ifEmpty: null } ? R | null : R;

/** Typed factory handed to `aggregate`/`groupBy` so field references are checked against `T`. */
export interface Aggregators<T> {
  count(): AggregateExpr<T>;
  /** Distinct count of a field's present values — the portable `$size` of `$addToSet` / `COUNT(DISTINCT)`. */
  countDistinct(value: AnyInput<T>): AggregateExpr<T>;
  sum<O extends AggregateOptions = object>(value: BigintKey<T>, options?: O): AggregateExpr<T, OrEmpty<bigint, O>>;
  sum<O extends AggregateOptions = object>(value: DecimalKey<T>, options?: O): AggregateExpr<T, OrEmpty<Decimal, O>>;
  sum<O extends AggregateOptions = object>(value: NumericInput<T>, options?: O): AggregateExpr<T, OrEmpty<number, O>>;
  avg<O extends AggregateOptions = object>(value: NumericInput<T> | BigintKey<T> | DecimalKey<T>, options?: O): AggregateExpr<T, OrEmpty<number, O>>;
  min<O extends AggregateOptions = object>(value: BigintKey<T>, options?: O): AggregateExpr<T, OrEmpty<bigint, O>>;
  min<O extends AggregateOptions = object>(value: DecimalKey<T>, options?: O): AggregateExpr<T, OrEmpty<Decimal, O>>;
  min<O extends AggregateOptions = object>(value: NumericInput<T>, options?: O): AggregateExpr<T, OrEmpty<number, O>>;
  max<O extends AggregateOptions = object>(value: BigintKey<T>, options?: O): AggregateExpr<T, OrEmpty<bigint, O>>;
  max<O extends AggregateOptions = object>(value: DecimalKey<T>, options?: O): AggregateExpr<T, OrEmpty<Decimal, O>>;
  max<O extends AggregateOptions = object>(value: NumericInput<T>, options?: O): AggregateExpr<T, OrEmpty<number, O>>;
  /**
   * The least text value in code-point order (`MIN` over a text column; Mongo `$min`), or null where the
   * group has none. Anything but text is left out.
   */
  minText(value: AnyInput<T>): AggregateExpr<T, string | null>;
  /** The greatest text value in code-point order, or null where the group has none (see `minText`). */
  maxText(value: AnyInput<T>): AggregateExpr<T, string | null>;
  /**
   * The group's distinct text, number and boolean values, as an array in a fixed order: numbers
   * ascending, then text in code-point order, then false before true. Null, objects and arrays are left
   * out. Pushed down on Mongo (`$addToSet`); the SQL engines reduce it in memory.
   */
  collect(value: AnyInput<T>): AggregateExpr<T, Array<string | number | boolean>>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/** An input (field name or value expression) as a value expression — the push-down form. */
function asValueExpr(input: NumericInput<any> | AnyInput<any> | BigintKey<any>): ValueExpr {
  return isValueExpr(input) ? input : field(String(input));
}

function makeExpr(op: AggregateOp, input?: NumericInput<any> | AnyInput<any> | BigintKey<any>, options?: AggregateOptions): AggregateExpr<any, any> {
  const expr = { op, value: input === undefined ? undefined : asValueExpr(input) };
  return options?.ifEmpty === null ? { ...expr, ifEmpty: null } : expr;
}

/** Concrete aggregator factory (typed loosely; the public API re-types them per `T`). */
export const AGGREGATORS: Aggregators<any> = {
  count: () => makeExpr("count"),
  countDistinct: (value) => makeExpr("countDistinct", value),
  sum: (value: any, options?: AggregateOptions) => makeExpr("sum", value, options),
  avg: (value: any, options?: AggregateOptions) => makeExpr("avg", value, options),
  min: (value: any, options?: AggregateOptions) => makeExpr("min", value, options),
  max: (value: any, options?: AggregateOptions) => makeExpr("max", value, options),
  minText: (value) => makeExpr("minText", value),
  maxText: (value) => makeExpr("maxText", value),
  collect: (value) => makeExpr("collect", value)
};
/* eslint-enable @typescript-eslint/no-explicit-any */
