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
  /** Type-only: the model checked against, and the result type. */
  readonly __types?: [T, R];
}

/** Keys of `T` whose value is a number — the only ones numeric aggregates accept. */
export type NumericKey<T> = { [K in keyof T]: T[K] extends number ? K : never }[keyof T];

/** What a numeric aggregate reduces over: a numeric field, or a computed value expression. */
export type NumericInput<T> = NumericKey<T> | ValueExpr;

/** Keys of `T` whose value is a bigint (`bigint()` fields), which sum/min/max reduce exactly. */
export type BigintKey<T> = { [K in keyof T]: T[K] extends bigint ? K : never }[keyof T];

/** Keys of `T` whose value is a `Decimal` (`decimal()` fields), which sum/min/max reduce exactly. */
export type DecimalKey<T> = { [K in keyof T]-?: "__decimal" extends keyof NonNullable<T[K]> ? K : never }[keyof T];

/** What `countDistinct` reduces over: *any* field (its type is irrelevant), or a value expression. */
export type AnyInput<T> = keyof T | ValueExpr;

/** Typed factory handed to `aggregate`/`groupBy` so field references are checked against `T`. */
export interface Aggregators<T> {
  count(): AggregateExpr<T>;
  /** Distinct count of a field's present values — the portable `$size` of `$addToSet` / `COUNT(DISTINCT)`. */
  countDistinct(value: AnyInput<T>): AggregateExpr<T>;
  sum(value: BigintKey<T>): AggregateExpr<T, bigint>;
  sum(value: DecimalKey<T>): AggregateExpr<T, Decimal>;
  sum(value: NumericInput<T>): AggregateExpr<T>;
  avg(value: NumericInput<T> | BigintKey<T> | DecimalKey<T>): AggregateExpr<T>;
  min(value: BigintKey<T>): AggregateExpr<T, bigint>;
  min(value: DecimalKey<T>): AggregateExpr<T, Decimal>;
  min(value: NumericInput<T>): AggregateExpr<T>;
  max(value: BigintKey<T>): AggregateExpr<T, bigint>;
  max(value: DecimalKey<T>): AggregateExpr<T, Decimal>;
  max(value: NumericInput<T>): AggregateExpr<T>;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
/** An input (field name or value expression) as a value expression — the push-down form. */
function asValueExpr(input: NumericInput<any> | AnyInput<any> | BigintKey<any>): ValueExpr {
  return isValueExpr(input) ? input : field(String(input));
}

function makeExpr(op: AggregateOp, input?: NumericInput<any> | AnyInput<any> | BigintKey<any>): AggregateExpr<any, any> {
  return { op, value: input === undefined ? undefined : asValueExpr(input) };
}

/** Concrete aggregator factory (typed loosely; the public API re-types them per `T`). */
export const AGGREGATORS: Aggregators<any> = {
  count: () => makeExpr("count"),
  countDistinct: (value) => makeExpr("countDistinct", value),
  sum: (value: any) => makeExpr("sum", value),
  avg: (value) => makeExpr("avg", value),
  min: (value: any) => makeExpr("min", value),
  max: (value: any) => makeExpr("max", value)
};
/* eslint-enable @typescript-eslint/no-explicit-any */
