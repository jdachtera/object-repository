/**
 * Value coercion for a retype, and for copying a value into a field of a stated type.
 *
 * This lives in one place so the reference executor and a backend's native lowering cannot disagree
 * about what a converted value is: SQL's retype lowering (`src/backends/sql/lower.ts`) is written to
 * produce exactly these stored forms, and the conformance suite holds it to that.
 *
 * Every conversion preserves the *runtime* value — what the target field's codec decodes is what the
 * source field's codec decoded. A value that can't be converted exactly throws rather than being
 * stored as `NaN`/`null`, truncated, or read as `true`: a migration that fails can be fixed and re-run,
 * one that quietly rewrites values cannot be undone.
 *
 * Stored forms, per type: `text` a string; `integer`/`float`/`date` a number (dates as epoch ms);
 * `boolean` a boolean; `json` the JSON *text* of the value (the `json()` codec stores a string);
 * `array` a JSON array; `scalar` any JSON value as-is; `vector(n)` text such as `[0.1,0.2]`.
 */
import type { JsonValue } from "../core/types.ts";
import type { StoredType } from "./types.ts";
import { ObjectRepositoryError } from "../core/errors.ts";
import { copyStored } from "../core/copy.ts";
import { bigintKeyOf, bigintOfKey, isBigintKey } from "../core/bigint.ts";
import { decimalKey, decimalKeyOf, decimalKeyText, decimalSpec, decimalUnits, isDecimalKey, plainDecimal, type DecimalType } from "../core/decimal.ts";
import { canonicalVector, formatVector, parseVector, vectorDimensions, vectorIssue, type VectorType } from "../core/vector.ts";

/** A value that has no exact representation under the target type. */
export class CoercionError extends ObjectRepositoryError {
  constructor(
    readonly value: JsonValue,
    readonly to: StoredType
  ) {
    super(`Cannot convert ${printed(value)} to ${to} without losing or inventing information.`, "COERCION_FAILED");
    this.name = "CoercionError";
  }
}

/**
 * Convert a stored value to its representation under `to`.
 *
 * `from` is the source field's type when known (a retype states it). Without it — a copy between
 * fields — a value already in `to`'s stored form is taken as-is: that is what keeps a `json` → `json`
 * copy from encoding its JSON text a second time.
 *
 * Returns the input itself when nothing changes, so the executor can skip the write — which is what
 * makes re-running free.
 */
export function coerce(value: JsonValue, to: StoredType, from?: StoredType): JsonValue {
  if (value === null) return null;
  if (from === to) return value;
  const amount = decimalSpec(from);
  // Out of a store that keeps amounts as numbers, one may lack the zeros its scale has.
  if (amount && to === "text" && typeof value !== "string") value = decimalKeyOf(value, amount.precision, amount.scale)!;
  // The key an amount or a 64-bit integer is held as is no JSON: taken for it, no reader could parse the field.
  if ((to === "json" || to === "array") && (isDecimalKey(value as unknown) || isBigintKey(value as unknown))) throw new CoercionError(value, to);
  if (to !== "json" && to !== "scalar" && to !== "array") value = ofDriver(value);
  const decimal = decimalSpec(to);
  if (decimal) {
    // An amount at the target's precision and scale: a key re-scaled (only ever widened), else a number or text.
    const written = isDecimalKey(value as unknown) ? decimalKeyText(value as string) : isBigintKey(value as unknown) ? bigintOfKey(value as string) : value;
    const units = decimalUnits(written, decimal.precision, decimal.scale);
    if (typeof units === "string") throw new CoercionError(value, to);
    return decimalKey(units, decimal.precision, decimal.scale);
  }
  const dimensions = vectorDimensions(to);
  if (dimensions !== null) {
    // Numbers in an array, or their JSON text: an embedding kept as `array()` or `json()` so far.
    const vector = typeof value === "string" ? parseVector(value) : value;
    if (vectorIssue(vector, dimensions) !== null) throw new CoercionError(value, to);
    return formatVector(vector as number[]);
  }
  switch (to as Exclude<StoredType, DecimalType | VectorType>) {
    case "text":
      if (typeof value === "string" && vectorDimensions(from) !== null) return canonicalVector(value); // as another engine printed it
      if (isDecimalKey(value as unknown)) return decimalKeyText(value as string); // the amount, not the key
      if (isBigintKey(value as unknown)) return bigintOfKey(value as string).toString(); // its decimal digits, not the key
      if (typeof value !== "string") return stringify(value);
      // Already text, but a float an engine rendered its own way (`1e+15`, `1e-07`): the text form is
      // JavaScript's, whoever converted it — and normalising again changes nothing.
      if (from === "float" && value.trim() !== "" && Number.isFinite(Number(value))) return String(Number(value));
      return value;
    case "float":
    case "date":
      return toNumber(value, to);
    case "integer": {
      const number = toNumber(value, to);
      if (!Number.isInteger(number)) throw new CoercionError(value, to); // SQL rounds, JS truncates: neither is safe
      // Past 2^53 the number is already rounded (and past 2^63 the SQL stores refuse it): the same
      // limit `integer()` validates writes against.
      if (!Number.isSafeInteger(number)) throw new CoercionError(value, to);
      return number;
    }
    case "bigint":
      try {
        return bigintKeyOf(typeof value === "string" ? value.trim() : value) ?? null;
      } catch {
        throw new CoercionError(value, to); // a fraction, text that isn't an integer, out of range
      }
    case "boolean":
      return toBoolean(value);
    case "array":
      return Array.isArray(value) ? value : [value];
    case "json":
      // Already JSON text, unless the source is known to be something else (`text` → `json` quotes).
      if (typeof value === "string" && from === undefined) return value;
      // A float an engine already rendered as text its own way (`1e15`): its JSON is JavaScript's.
      if (typeof value === "string" && from === "float" && value.trim() !== "" && Number.isFinite(Number(value))) {
        return JSON.stringify(Number(value));
      }
      return JSON.stringify(value);
    case "scalar":
    default: // or a type this doesn't know, such as "embedded": kept as it is, never dropped
      return value;
  }
}

/**
 * Whether `value` is already in `type`'s stored form: what a transform must write, since nothing
 * converts its output. `null` (or absent) fits every type.
 */
export function fitsStored(value: JsonValue | undefined, type: StoredType): boolean {
  if (value === null || value === undefined) return true;
  if (decimalSpec(type)) return isDecimalKey(value as unknown);
  const dimensions = vectorDimensions(type);
  if (dimensions !== null) return parseVector(value)?.length === dimensions;
  switch (type) {
    case "text":
    case "json":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "bigint":
      return isBigintKey(value as unknown);
    case "float":
    case "date":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    default:
      return true; // "scalar", or a type this check doesn't know
  }
}

/** A value as an error names it: an amount or a 64-bit integer by its digits, not by the key it is held as. */
function printed(value: JsonValue): string {
  if (isDecimalKey(value as unknown)) return decimalKeyText(value as string);
  return isBigintKey(value as unknown) ? bigintOfKey(value as string).toString() : JSON.stringify(value);
}

/** Objects and arrays stringify as JSON; scalars use their own string form, not `"[object Object]"`. */
function stringify(value: JsonValue): string {
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function toNumber(value: JsonValue, to: StoredType): number {
  if (typeof value === "number") return value;
  if (isBigintKey(value as unknown)) {
    const number = Number(bigintOfKey(value as string));
    if (Number.isSafeInteger(number)) return number;
    throw new CoercionError(value, to); // past 2^53 a number is already rounded
  }
  if (typeof value === "string" && value.trim() !== "") {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  throw new CoercionError(value, to);
}

function toBoolean(value: JsonValue): boolean {
  if (typeof value === "boolean") return value;
  if (value === 1 || value === "1" || value === "true") return true;
  if (value === 0 || value === "0" || value === "false") return false;
  throw new CoercionError(value, "boolean");
}

/** A private copy of a value, so a copied field never aliases its source (objects, arrays). */
export function cloneValue<T extends JsonValue>(value: T): T {
  return copyStored(value);
}

/**
 * A number or an id in a document store's own type (Mongo's Long, Decimal128, ObjectId) in a form `coerce` knows:
 * how a field the store wasn't told the type of comes back. Anything else is itself.
 */
function ofDriver(value: JsonValue): JsonValue {
  const type = typeof value === "object" && value !== null ? (value as { _bsontype?: unknown })._bsontype : undefined;
  if (type === "Long") return bigintKeyOf(value)!;
  if (type === "Decimal128") return plainDecimal(String(value));
  return type === "ObjectId" ? String(value) : value;
}
