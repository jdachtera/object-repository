import { bigintKeyOf } from "./bigint.ts";
import { decimalKeyOf, decimalSpec } from "./decimal.ts";
import type { JsonValue } from "./types.ts";
import { parseVector, vectorDimensions } from "./vector.ts";

/**
 * Whether the column of a field of `type` can take `value`. A record can hold any value under a name its model declares:
 * a client stored it there before the model did, and the server kept it as one of a field it didn't know. The database
 * would refuse it, with the whole statement and every other record in it, or make another value of it.
 */
export function columnTakes(type: string, value: JsonValue | undefined): boolean {
  if (value === null || value === undefined) return true;
  const decimal = decimalSpec(type);
  if (typeof value === "object") return !decimal && vectorDimensions(type) === null && !PLAIN_COLUMNS.has(type);
  try {
    if (decimal) return decimalKeyOf(value, decimal.precision, decimal.scale) !== null;
    if (type === "bigint") return bigintKeyOf(value) !== null;
  } catch {
    return false;
  }
  const dimensions = vectorDimensions(type);
  if (dimensions !== null) return parseVector(value)?.length === dimensions;
  if (type !== "integer" && type !== "date" && type !== "float") return true;
  if (typeof value === "boolean") return false; // (Postgres has no number of one)
  const number = typeof value === "string" && value.trim() === "" ? NaN : Number(value);
  return type === "float" ? !Number.isNaN(number) : Number.isInteger(number) && Math.abs(number) < 2 ** 63;
}

/**
 * Whether the column holds `value` as what it is, where it takes it: a text column makes text of a number, and a json() one, whose
 * values are texts, a value of an array that is none of the field's. (No number past 2^53: a whole one may be rounded already, and
 * while a migration changes the column it may have less room than its field is to have.)
 */
export function columnKeeps(type: string, value: JsonValue): boolean {
  if (type === "text" || type === "json" || vectorDimensions(type) !== null) return typeof value === "string";
  if (typeof value === "number" && Math.abs(value) > Number.MAX_SAFE_INTEGER) return false;
  if (type === "integer" || type === "float" || type === "date") return typeof value === "number";
  return type !== "boolean" || typeof value === "boolean";
}

/** The types whose columns hold the value itself, never the JSON of one. */
const PLAIN_COLUMNS: ReadonlySet<string> = new Set(["text", "integer", "bigint", "float", "boolean", "date"]);
