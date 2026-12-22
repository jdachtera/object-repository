import type { JsonObject, JsonValue } from "../../core/types.ts";
import type { Expression } from "../../expressions/Expression.ts";
import { and, eq, isNull } from "../../expressions/builders.ts";

/**
 * A filter that holds while each of `fields` still has the value it has in `row` (absent or null:
 * still absent or null). ANDed into a write, it makes the write a compare-and-set: it changes nothing
 * once another write has moved one of them since `row` was read. An array or object is compared whole (one
 * a store can't compare itself, such as an object on SQL, is tested by it on the row it holds for the write).
 */
export function unchanged(row: JsonObject, fields: Iterable<string>): Expression {
  const terms: Expression[] = [];
  for (const field of new Set(fields)) {
    const value = valueAt(row, field);
    terms.push(value === undefined || value === null ? isNull(field) : eq(field, value as never));
  }
  return and(...terms);
}

/**
 * `unchanged` for a store that doesn't find an object by the value it returned: one that compares its fields in the
 * order they are stored in (Mongo), where JavaScript has names such as "10" first. Each value inside is compared by its
 * path instead, so only a field added to it meanwhile goes unnoticed.
 */
export function unchangedInside(row: JsonObject, fields: Iterable<string>): Expression {
  const paths = (path: string, value: JsonValue | undefined): string[] => {
    const isObject = typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype;
    if (!isObject) return [path];
    return Object.keys(value).filter((key) => !key.includes(".")).flatMap((key) => paths(`${path}.${key}`, (value as JsonObject)[key]));
  };
  return unchanged(row, [...new Set(fields)].flatMap((field) => paths(field, valueAt(row, field))));
}

/** The value at a dotted `path` of `row`. */
export function valueAt(row: JsonObject, path: string): JsonValue | undefined {
  let value: JsonValue | undefined = row;
  for (const segment of path.split(".")) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    value = (value as JsonObject)[segment];
  }
  return value;
}
