import { vectorIssue } from "../core/vector.ts";
import { bigintIssue } from "../core/bigint.ts";
import { decimalText, decimalUnits } from "../core/decimal.ts";
import type { StandardSchemaV1 } from "../core/standardSchema.ts";
import { ObjectRepositoryError } from "../core/errors.ts";

/**
 * Validation built on the Standard Schema spec (ARCHITECTURE.md §5).
 *
 * A scalar property delegates validation to *any* Standard Schema validator — Zod, ArkType,
 * Valibot, or the zero-dependency built-ins below. The property's runtime type, not the
 * validator, is the source of truth for model inference; the validator enforces the value
 * domain at runtime.
 */

/** Thrown when a value fails validation; carries the structured issues from the validator. */
export class ValidationError extends ObjectRepositoryError {
  constructor(readonly issues: ReadonlyArray<StandardSchemaV1.Issue>) {
    super(issues.map((issue) => issue.message).join("; ") || "Validation failed", "VALIDATION_FAILED");
    this.name = "ValidationError";
  }
}

/** Validate synchronously. Throws `ValidationError` on failure, or if the schema is async. */
export function validateSync<Output>(
  schema: StandardSchemaV1<unknown, Output>,
  value: unknown
): Output {
  const result = schema["~standard"].validate(value);
  if (result instanceof Promise) {
    throw new Error(
      "This schema validates asynchronously; use validateAsync()/validateAsync property API."
    );
  }
  if (result.issues) {
    throw new ValidationError(result.issues);
  }
  return result.value;
}

/** Validate, awaiting async validators. Throws `ValidationError` on failure. */
export async function validateAsync<Output>(
  schema: StandardSchemaV1<unknown, Output>,
  value: unknown
): Promise<Output> {
  const result = await schema["~standard"].validate(value);
  if (result.issues) {
    throw new ValidationError(result.issues);
  }
  return result.value;
}

/** Build a minimal, synchronous Standard Schema validator from a type guard. */
function builtin<Output>(
  check: (value: unknown) => value is Output,
  message: string
): StandardSchemaV1<unknown, Output> {
  return {
    "~standard": {
      version: 1,
      vendor: "orm-builtin",
      validate: (value) => (check(value) ? { value } : { issues: [{ message }] })
    }
  };
}

/** A built-in validator whose `issue` names what is wrong with a value, or returns null when it's fine. */
function builtinChecked<Output>(issue: (value: unknown) => string | null): StandardSchemaV1<unknown, Output> {
  return {
    "~standard": {
      version: 1,
      vendor: "orm-builtin",
      validate: (value) => {
        const message = issue(value);
        return message === null ? { value: value as Output } : { issues: [{ message }] };
      }
    }
  };
}

/** Whether `schema` is one of the built-ins below (the default of `text()`, `integer()`, …). */
export const isBuiltinSchema = (schema: StandardSchemaV1): boolean => schema["~standard"].vendor === "orm-builtin";

/**
 * The message for a string no store can hold the same everywhere: one containing U+0000 (NUL).
 * Postgres `text` (and `jsonb`) refuse it, while every other engine stores it, so the library refuses it
 * on every engine, when the value is validated — the app sees the error on SQLite in development, not
 * as a failed write on Postgres in production.
 */
export const NUL_MESSAGE = "Text cannot contain U+0000 (NUL): Postgres can't store it";

/** The message for an integer a JS number can't hold exactly (beyond ±(2^53 − 1)). */
export const UNSAFE_INTEGER_MESSAGE =
  "Expected a safe integer (|n| ≤ 2^53 − 1): a larger one is already rounded in JavaScript, and the SQL stores refuse it past 2^63";

/** Why `value` can't be stored in a `text()` column, or null. */
export function textIssue(value: unknown): string | null {
  if (typeof value !== "string") return "Expected a string";
  return value.includes("\u0000") ? NUL_MESSAGE : null;
}

/** Why `value` can't be stored in an `integer()` column, or null. */
export function integerIssue(value: unknown): string | null {
  if (!Number.isInteger(value)) return "Expected an integer";
  return Number.isSafeInteger(value) ? null : UNSAFE_INTEGER_MESSAGE;
}

/**
 * Why a native JSON value (an `array()` or `embedded()` field, stored as a real array/subdocument) can't
 * be stored the same everywhere, or null: a string or an object key containing U+0000. Postgres keeps
 * such a field as JSON text that its `jsonb` extraction refuses (so a nested filter fails on every row
 * of the table), and Mongo refuses NUL in a field name.
 */
export function jsonNulIssue(value: unknown): string | null {
  if (typeof value === "string") return value.includes("\u0000") ? NUL_MESSAGE : null;
  if (value === null || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const issue = jsonNulIssue(item);
      if (issue) return issue;
    }
    return null;
  }
  for (const [key, item] of Object.entries(value)) {
    if (key.includes("\u0000")) return NUL_MESSAGE;
    const issue = jsonNulIssue(item);
    if (issue) return issue;
  }
  return null;
}

/** Whether `value` holds arrays and objects nested deeper than `levels`. */
export const nestedDeeper = (value: unknown, levels: number): boolean =>
  typeof value === "object" && value !== null && (levels === 0 || Object.values(value).some((inner) => nestedDeeper(inner, levels - 1)));

/** The default validator of `text()`: any string without U+0000 (see `NUL_MESSAGE`). */
export const stringSchema = (): StandardSchemaV1<unknown, string> => builtinChecked<string>(textIssue);

export const numberSchema = (): StandardSchemaV1<unknown, number> =>
  builtin((v): v is number => typeof v === "number" && Number.isFinite(v), "Expected a finite number");

/**
 * The default validator of `integer()`: a safe integer, |n| ≤ 2^53 − 1 (`Number.isSafeInteger`). A JS
 * number past that is already rounded, and the columnar SQL stores (a `bigint` column) refuse one past
 * 2^63 while the others store it, so it is refused on every engine. A true 64-bit id is a `bigint()`.
 */
export const integerSchema = (): StandardSchemaV1<unknown, number> => builtinChecked<number>(integerIssue);

/**
 * The default validator of `bigint()`: a signed 64-bit integer, as a `bigint` or a safe-integer number
 * (taken as the bigint it is).
 */
export const bigintSchema = (): StandardSchemaV1<unknown, bigint> => ({
  "~standard": {
    version: 1,
    vendor: "orm-builtin",
    validate: (value) => {
      const message = bigintIssue(value);
      if (message !== null) return { issues: [{ message }] };
      return { value: typeof value === "bigint" ? value : BigInt(value as number) };
    }
  }
});

/**
 * The default validator of `decimal()`: an amount with at most `scale` fraction digits and `precision`
 * digits in all, as text, a number or a bigint — given back as canonical text (`"12.30"`).
 */
export const decimalSchema = (precision: number, scale: number): StandardSchemaV1<unknown, string> => ({
  "~standard": {
    version: 1,
    vendor: "orm-builtin",
    validate: (value) => {
      const units = decimalUnits(value, precision, scale);
      return typeof units === "string" ? { issues: [{ message: units }] } : { value: decimalText(units, scale) };
    }
  }
});

export const booleanSchema = (): StandardSchemaV1<unknown, boolean> =>
  builtin((v): v is boolean => typeof v === "boolean", "Expected a boolean");

export const dateSchema = (): StandardSchemaV1<unknown, Date> =>
  builtin(
    (v): v is Date => v instanceof Date && !Number.isNaN(v.getTime()),
    "Expected a valid Date"
  );

/** The validator of `vector()`: exactly `dimensions` finite 32-bit numbers, from an array or a typed one. */
export const vectorSchema = (dimensions: number): StandardSchemaV1<unknown, number[]> => ({
  "~standard": {
    version: 1,
    vendor: "orm-builtin",
    validate: (value) => {
      const message = vectorIssue(value, dimensions);
      return message === null ? { value: Array.from(value as ArrayLike<number>) } : { issues: [{ message }] };
    }
  }
});

/** Pass-through validator for free-form JSON values (the `json` property default). */
export const anySchema = <T = unknown>(): StandardSchemaV1<unknown, T> => ({
  "~standard": {
    version: 1,
    vendor: "orm-builtin",
    validate: (value) => ({ value: value as T })
  }
});
