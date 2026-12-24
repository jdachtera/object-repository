import type { JsonObject, JsonValue } from "../core/types.ts";
import { RESERVED_RECORD_FIELDS } from "../core/types.ts";
import { isDerivedName, type DerivedField } from "../repository/derived.ts";
import type { AnyProperty } from "../properties/infer.ts";
import type { PropertyMap } from "../properties/infer.ts";
import { jsonNulIssue, nestedDeeper, ValidationError } from "../properties/schema.ts";

/** Looks up a model's declared properties by name (a `RepositoryManager`'s repositories). */
export type ModelLookup = (model: string) => PropertyMap | undefined;

/**
 * Keys no client may write under any name: the stores' own bookkeeping (`_extra`, `_id`, `__ttl`, `__ci`) and
 * the sync layer's. A client writing them could reach past validation into a store's internals (the SQL
 * overflow column, Mongo's document key, the TTL copies).
 */
const STORE_KEYS: ReadonlySet<string> = new Set(["_extra", "_id", "__ttl", "__ci", ...RESERVED_RECORD_FIELDS]);

function refuse(model: string, path: (string | number)[], message: string): never {
  throw new ValidationError([{ message: `${model}${path.length ? "." + path.join(".") : ""}: ${message}`, path }]);
}

function isUuid(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !value.includes("\u0000");
}

/**
 * How deep a client may nest a value. A store or a transport that comes to one nested too deep for it fails, and
 * so does every read that has it among its records, whoever asks.
 */
const MAX_LEVELS = 500;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Whether a value holds a number past what a double holds (`1e999`), which JSON's own reader takes for infinity. No client of
 * this library writes one: JSON has none, and the SQL stores would keep null for it. Where one is kept, a cursor can't say it,
 * and the pages of everybody's list go wrong behind it.
 */
function isInfinite(value: unknown): boolean {
  if (typeof value === "number") return !Number.isFinite(value);
  return typeof value === "object" && value !== null && Object.values(value).some(isInfinite);
}

const INFINITE_MESSAGE = "a number has to be finite.";

/** Whether a client may name a field its model doesn't declare `key`: not reserved, a path, an operator or a method. */
export function isFieldName(key: string): boolean {
  return !(
    STORE_KEYS.has(key) ||
    key.startsWith("_") ||
    key.startsWith("$") ||
    key.includes(".") ||
    key.includes("\u0000") ||
    key === "" ||
    key in Object.prototype // `constructor`, `toString`, `hasOwnProperty`, …: it would shadow a method
  );
}

/**
 * Check a record a client sent over the wire against the server's model definition, the way a local
 * `Repository.save` would have built it, and return it in its canonical stored form:
 *
 * - every declared scalar is decoded, validated by the property's schema and encoded again (so a
 *   mistyped, out-of-range or malformed value is refused, and a value in another encoding is
 *   normalized); an absent one with a `default` is filled; a `required` one that is absent or null is
 *   refused;
 * - a reference relation holds a uuid (to-one, or null) or an array of uuids (to-many); an embedded
 *   relation holds records of the target model, checked the same way;
 * - a computed field is refused (it is never stored);
 * - a field the model doesn't declare is kept, as a local save keeps it (two builds can share a store),
 *   unless it names a store's internals or can't be a plain field name (`.`, a leading `$` or `_`, NUL,
 *   or a name `Object.prototype` defines, such as `constructor` or `toString`), or holds NUL or a number that isn't
 *   finite, which a declared one can't either.
 */
export function validateWireRecord(
  lookup: ModelLookup,
  model: string,
  record: unknown,
  path: (string | number)[] = [],
  /** Fields hidden from the writer: neither required nor defaulted when absent (the store keeps them). */
  hidden?: ReadonlySet<string>,
  /** What the server's `portable` indexes keep: computed here, whatever the client sent. */
  derived?: readonly DerivedField[],
  /**
   * The fields that are the client's doing, where that isn't the whole record (a patch): the others are as they were stored,
   * by whoever and before whichever change of the model, and aren't in the result.
   */
  only?: ReadonlySet<string>
): JsonObject {
  const properties = lookup(model);
  if (!properties) refuse(model, path, "this model is not defined on the server.");
  if (!isPlainObject(record)) refuse(model, path, "a record must be an object.");
  const given = Object.entries(record).filter(([key]) => !only || key === "uuid" || only.has(key));
  if (!path.length && given.some(([, value]) => nestedDeeper(value, MAX_LEVELS))) refuse(model, path, `a value can't be nested deeper than ${MAX_LEVELS} levels.`);
  const out: JsonObject = {};
  // Fields the model doesn't declare: kept apart and turned into an object with `Object.fromEntries`,
  // which defines each key as an own property, so no client-chosen name ever runs a prototype setter.
  const undeclared: [string, JsonValue][] = [];
  // canonical field → the legacy field mirroring it in an open rename window (either satisfies `required`)
  const legacyOf = new Map<string, string>();
  for (const [name, property] of Object.entries(properties) as [string, AnyProperty][]) {
    if (property.kind === "scalar" && property.mirrors) legacyOf.set(property.mirrors, name);
  }
  const holds = (name: string) => record[name] !== undefined && record[name] !== null;
  for (const [key, value] of given) {
    if (key === "uuid") {
      if (value === null || value === "") continue; // a fresh insert: the store assigns one
      if (!isUuid(value)) refuse(model, [...path, key], "a uuid must be a non-empty string without NUL.");
      out.uuid = value;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(properties, key)) continue; // declared: checked below
    // What a portable index keeps: the client's own copy is never taken.
    if (isDerivedName(key)) continue;
    if (!isFieldName(key)) {
      refuse(model, [...path, key], "this field name is reserved or can't be written.");
    }
    const issue = jsonNulIssue(value) ?? (isInfinite(value) ? INFINITE_MESSAGE : null); // as in a declared field
    if (issue) refuse(model, [...path, key], issue);
    undeclared.push([key, value as JsonValue]);
  }
  for (const [name, property] of Object.entries(properties) as [string, AnyProperty][]) {
    if (only && !only.has(name)) continue;
    const at = [...path, name];
    const present = Object.prototype.hasOwnProperty.call(record, name);
    const value = present ? (record[name] as JsonValue) : undefined;
    switch (property.kind) {
      case "computed":
        if (present) refuse(model, at, "a computed field is never stored.");
        break;
      case "scalar": {
        let stored: JsonValue | undefined = value;
        if (stored === undefined && hidden?.has(name)) break;
        if (stored === undefined && property.hasDefault) stored = property.encode(property.makeDefault()) as JsonValue;
        if (stored === undefined || stored === null) {
          // A legacy field of a rename window is the other build's to require (Repository.enforceScalars);
          // an older build writing only the legacy field satisfies the canonical one.
          const legacy = legacyOf.get(name);
          if (property.required && !property.mirrors && !(legacy && holds(legacy))) refuse(model, at, "this field is required.");
          // A stored null reads back as null and is written back as null (as a local save does).
          if (stored === null) out[name] = null;
          break;
        }
        out[name] = canonical(model, at, property, stored);
        break;
      }
      case "relationToOne":
        if (value === undefined) break;
        if (value === null) out[name] = null;
        else if (property.storage === "embed") out[name] = validateWireRecord(lookup, property.targetModel, value, at);
        else if (isUuid(value)) out[name] = value;
        else refuse(model, at, "a reference must be a uuid or null.");
        break;
      case "relationToMany":
        if (value === undefined) break;
        if (!Array.isArray(value)) refuse(model, at, "a to-many relation must be an array.");
        out[name] = value.map((item, i) =>
          property.storage === "embed"
            ? validateWireRecord(lookup, property.targetModel, item, [...at, i])
            : isUuid(item)
              ? item
              : refuse(model, [...at, i], "a reference must be a uuid.")
        );
        break;
    }
  }
  const checked: JsonObject = { ...Object.fromEntries(undeclared), ...out };
  for (const field of derived ?? []) {
    if (hidden?.has(field.name)) continue;
    const value = field.compute(only ? { ...record, ...checked } : checked);
    if (value !== null) checked[field.name] = value;
  }
  return checked;
}

/** Decode, validate and re-encode one stored scalar; any failure is the client's input, refused. */
function canonical(model: string, path: (string | number)[], property: Extract<AnyProperty, { kind: "scalar" }>, stored: JsonValue): JsonValue {
  let encoded: JsonValue | undefined;
  try {
    encoded = property.encode(property.validate(property.decode(stored as never)) as never) as JsonValue;
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new ValidationError(error.issues.map((issue) => ({ ...issue, message: `${model}.${path.join(".")}: ${issue.message}`, path })));
    }
    return refuse(model, path, "invalid value.");
  }
  if (encoded === undefined) return refuse(model, path, "invalid value.");
  return isInfinite(encoded) ? refuse(model, path, INFINITE_MESSAGE) : encoded;
}
