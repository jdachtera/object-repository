/**
 * What a declared field holds in the store, as a JSON type — and the two places the repository holds
 * a value from outside to it: a filter's comparand (`foldMistypedComparand`) and a group key a backend
 * hands back (`decodeGroupKey`). Both make every engine give the in-memory reference's answer
 * (ARCHITECTURE.md §11: a backend can change a query's performance, never its result).
 */
import { decimalKey, decimalKeyText, decimalOfKey, decimalSpec, isDecimalKey, plainDecimal } from "../core/decimal.ts";
import { BIGINT_MAX, BIGINT_MIN, bigintKey, bigintOfKey, isBigintKey } from "../core/bigint.ts";
import type { Comparator, ExpressionNode, ValueNode } from "../core/QueryPlan.ts";
import type { JsonValue } from "../core/types.ts";
import type { AnyProperty, PropertyMap } from "../properties/infer.ts";
import { nullability } from "../backends/sql/valueSql.ts";
import { checkTimezone } from "../expressions/values.ts";

/** The JSON type of a stored value, where it is fixed. */
export type StoredJsonType = "number" | "string" | "boolean";

/** The stored JSON type of each built-in scalar type (a `date()` is epoch ms, a `json()` its JSON text). */
const STORED_JSON_TYPE: ReadonlyMap<string, StoredJsonType> = new Map([
  ["integer", "number"],
  ["float", "number"],
  ["date", "number"],
  ["text", "string"],
  ["bigint", "string"], // its stored key (`core/bigint.ts`)
  ["json", "string"],
  ["boolean", "boolean"]
]);

type Scalar = Extract<AnyProperty, { kind: "scalar" }>;

/** Whether a field's values are stored in a form of the library's own, which `read` refuses anything else as. */
const hasOwnForm = ({ type, dimensions }: Scalar): boolean =>
  type === "bigint" || type === "json" || type === "date" || dimensions !== undefined || decimalSpec(type) !== null;

function read(property: Scalar, stored: JsonValue): unknown {
  const value: unknown = property.decode(stored as never);
  if (value instanceof Date && Number.isNaN(value.getTime())) throw new TypeError("Not a stored date");
  return value;
}

/** The fields `decodeStored` has told of. */
const told = new Set<string>();

/**
 * What an instance holds for a stored value of the field `path` (its model's name and its own): nothing, as for a field that
 * isn't there, where it is no value of the field. A client can have stored anything under a name before its model declared it,
 * and read as an error, that one record would fail every query that comes to it. The store keeps it (`isForeign`).
 */
export function decodeStored(property: Scalar, stored: JsonValue, path: string): unknown {
  try {
    return read(property, stored);
  } catch (error) {
    if (!hasOwnForm(property)) throw error; // the application's own codec
    if (!told.has(path)) {
      told.add(path);
      const value = JSON.stringify(stored).slice(0, 60);
      console.warn(`[object-repository] "${path}" is stored as something its ${property.type} field can't hold (${value}): it reads as absent, and is kept until the field is set.`);
    }
    return undefined;
  }
}

/** Whether `stored` is no value of the field (`decodeStored`). */
export function isForeign(property: Scalar, stored: JsonValue): boolean {
  if (!hasOwnForm(property)) return false;
  try {
    read(property, stored);
    return false;
  } catch {
    return true;
  }
}

/**
 * What a save writes of the value that is read from `stored`: stored before the field was declared, an amount may stand there as a
 * number, or a date as a text.
 */
export function asSaved(property: Scalar, stored: JsonValue): JsonValue {
  return hasOwnForm(property) && !isForeign(property, stored) ? (property.encode(read(property, stored) as never) as JsonValue) : stored;
}

/**
 * The JSON type every stored value of the top-level field `path` has: the uuid, or a declared scalar of
 * a built-in type. `undefined` where it isn't fixed — an `array()`/`embedded()`/custom `scalar()`
 * field, a relation, a dotted path, an undeclared field.
 */
export function storedJsonType(properties: PropertyMap, path: string): StoredJsonType | undefined {
  if (path === "uuid") return "string";
  const property = properties[path] as AnyProperty | undefined;
  if (property?.kind !== "scalar") return undefined;
  return decimalSpec(property.type) ? "string" : STORED_JSON_TYPE.get(property.type);
}

type ComparandNode = Extract<ExpressionNode, { type: "compare" | "in" | "nin" | "between" }>;

/**
 * Where a comparand falls among the stored keys of a `bigint()` or `decimal()` field: on the one it names
 * (`exact`), or, for a number the field can't hold (`"9.995"` at scale 2, 1e30), above `key` and below the next;
 * `key` is `null` below them all.
 */
interface Place {
  key: string | null;
  exact: boolean;
  /** An integer past 2^53 given as a number, which may not be the one that was written: it equals nothing. */
  unsafe?: boolean;
}

/** A number, a bigint (which a filter holds as its key), or text that writes one out, in plain digits. */
function plainDigits(value: JsonValue): { negative: boolean; whole: string; fraction: string } | null {
  const given = isBigintKey(value) ? bigintOfKey(value).toString() : value;
  const text = typeof given === "number" ? plainDecimal(String(given)) : typeof given === "string" ? given.trim() : "";
  const match = /^([+-])?(\d+)(?:\.(\d+))?$/.exec(text);
  // Forty digits are past every range already, as a million are, which take half a second to read.
  return match && { negative: match[1] === "-", whole: match[2]!.replace(/^0+(?=\d)/, "").slice(0, 40), fraction: match[3] ?? "" };
}

/** The stored keys of one field, in their order: comparing two by code point compares the numbers. */
interface Keys {
  isKey(value: unknown): boolean;
  /** `null` for a comparand that isn't a number. */
  place(value: JsonValue): Place | null;
  lowest: string;
  /** The key after `key`, `null` for the highest. */
  next(key: string): string | null;
}

/**
 * A comparison with every comparand a stored key of the field, that holds for the same records as with the numbers
 * given: `< 9.995` is `<= 9.99` at scale 2. One that isn't a number equals nothing and is ordered nowhere, as any
 * mistyped comparand. `null` where they are keys already.
 */
function placedComparand(node: ComparandNode, keys: Keys): ComparandNode | null {
  const given = (value: JsonValue): boolean => value === null || keys.isKey(value);
  const equal = (value: JsonValue): JsonValue | undefined => {
    if (given(value)) return value;
    const place = keys.place(value);
    return place?.exact && !place.unsafe ? place.key! : undefined;
  };
  const none: ComparandNode = { type: "in", property: node.property, values: [] };
  switch (node.type) {
    case "compare": {
      const { property, comparator, value } = node;
      if (given(value)) return null;
      if (comparator === "=" || comparator === "!=") {
        const key = equal(value);
        if (key !== undefined) return { ...node, value: key };
        return comparator === "=" ? none : { type: "nin", property, values: [] };
      }
      const place = keys.place(value);
      if (!place) return none;
      if (place.exact) return { ...node, value: place.key! };
      if (comparator === "<" || comparator === "<=") return place.key === null ? none : { ...node, comparator: "<=", value: place.key };
      return place.key === null ? { ...node, comparator: ">=", value: keys.lowest } : { ...node, comparator: ">", value: place.key };
    }
    case "in":
    case "nin":
      return node.values.every(given) ? null : { ...node, values: node.values.map(equal).filter((value) => value !== undefined) };
    case "between": {
      if (given(node.lowerEnd) && given(node.upperEnd)) return null;
      const [low, high] = [node.lowerEnd, node.upperEnd].map((end) => (given(end) ? { key: end as string, exact: true } : keys.place(end)));
      if (!low || !high || (high.key === null && !high.exact)) return none;
      const lowerEnd = low.exact ? low.key : low.key === null ? keys.lowest : keys.next(low.key);
      return lowerEnd === null && !low.exact ? none : { ...node, lowerEnd, upperEnd: high.key };
    }
  }
}

/** A comparison on a `decimal(p,s)` field in stored keys: with text, a number or a bigint (`gt("price", "9.995")`). */
export function decimalComparand(node: ComparandNode, precision: number, scale: number): ComparandNode | null {
  const bound = 10n ** BigInt(precision);
  const key = (units: bigint): string => decimalKey(units, precision, scale);
  return placedComparand(node, {
    isKey: isDecimalKey,
    lowest: key(1n - bound),
    next: (at) => {
      const { units } = decimalOfKey(at);
      return units + 1n < bound ? key(units + 1n) : null;
    },
    place: (value) => {
      if (value === Infinity || value === -Infinity) return { key: value < 0 ? null : key(bound - 1n), exact: false };
      const digits = plainDigits(value);
      if (!digits) return null;
      const exact = /^0*$/.test(digits.fraction.slice(scale));
      const size = BigInt(digits.whole + digits.fraction.slice(0, scale).padEnd(scale, "0"));
      const units = digits.negative ? -size - (exact ? 0n : 1n) : size;
      if (units >= bound) return { key: key(bound - 1n), exact: false };
      return units <= -bound ? { key: null, exact: false } : { key: key(units), exact };
    }
  });
}

/**
 * A comparison on a `bigint()` field in stored keys: with a number or the decimal digits of an integer
 * (`eq("id", 5)`, `eq("id", "9007199254740993")`).
 */
export function bigintComparand(node: ComparandNode): ComparandNode | null {
  return placedComparand(node, {
    isKey: isBigintKey,
    lowest: bigintKey(BIGINT_MIN),
    next: (at) => (bigintOfKey(at) < BIGINT_MAX ? bigintKey(bigintOfKey(at) + 1n) : null),
    place: (value) => {
      if (value === Infinity || value === -Infinity) return { key: value < 0 ? null : bigintKey(BIGINT_MAX), exact: false };
      const digits = plainDigits(value);
      if (!digits) return null;
      const exact = /^0*$/.test(digits.fraction);
      const size = BigInt(digits.whole);
      const integer = digits.negative ? -size - (exact ? 0n : 1n) : size;
      if (integer > BIGINT_MAX) return { key: bigintKey(BIGINT_MAX), exact: false };
      return integer < BIGINT_MIN ? { key: null, exact: false } : { key: bigintKey(integer), exact, unsafe: typeof value === "number" && !Number.isSafeInteger(value) };
    }
  });
}

/** A comparison on a `decimal()` or `bigint()` field with its comparands as stored keys; `null` where nothing changes. */
export function keyedComparand(node: ComparandNode, properties: PropertyMap): ComparandNode | null {
  const property = properties[node.property] as AnyProperty | undefined;
  if (property?.kind !== "scalar") return null;
  if (property.type === "bigint") return bigintComparand(node);
  const decimals = decimalSpec(property.type);
  return decimals && decimalComparand(node, decimals.precision, decimals.scale);
}

/**
 * Fold a comparison whose comparand has the wrong JSON type for its field (`eq("count", "5")`,
 * `gt("title", 9)`) to the answer the reference gives it, or `null` when every comparand fits.
 *
 * The reference compares type-exactly: a value never equals one of another type, and values of
 * different types are unordered, so `=`, `<`, `<=`, `>`, `>=` and `between` match nothing, `!=`
 * matches every row (an absent field included), and a mistyped member of an `in`/`nin` list matches
 * nothing. The SQL engines coerce instead — Postgres casts the parameter to the column's type, MySQL
 * compares numerically, SQLite orders every TEXT after every INTEGER — so the comparison is folded here,
 * before any engine sees it. A null comparand fits any field.
 */
export function foldMistypedComparand(node: ComparandNode, type: StoredJsonType): ExpressionNode | null {
  const fits = (value: JsonValue): boolean => value === null || typeof value === type;
  // "Matches nothing" as an empty `in`, which every engine compiles (`0=1`, `$in: []`); Mongo refuses
  // an empty `$or`.
  const none: ExpressionNode = { type: "in", property: node.property, values: [] };
  switch (node.type) {
    case "compare":
      if (fits(node.value)) return null;
      return node.comparator === "!=" ? { type: "all" } : none;
    case "between":
      return fits(node.lowerEnd) && fits(node.upperEnd) ? null : none;
    case "in":
    case "nin":
      return node.values.every(fits) ? null : { type: node.type, property: node.property, values: node.values.filter(fits) };
  }
}

/** An array or object (not null): a value with no order. A `Date` (a `cmp()` literal) is its epoch ms, a number. */
const isComposite = (value: JsonValue): boolean => typeof value === "object" && value !== null && !((value as unknown) instanceof Date);

/**
 * Fold an ordering comparison (`<`, `<=`, `>`, `>=`, `between`) against an array or object to the
 * reference's answer — it matches nothing: arrays and objects have no order (`compareJson`). The
 * engines would order them each their own way (SQLite by JSON text, IndexedDB element-wise, Mongo by
 * BSON type and element). `null` when there is nothing to fold.
 */
export function foldUnorderedComparand(node: ComparandNode): ExpressionNode | null {
  const none: ExpressionNode = { type: "in", property: node.property, values: [] };
  if (node.type === "compare") return node.comparator !== "=" && node.comparator !== "!=" && isComposite(node.value) ? none : null;
  if (node.type === "between") return isComposite(node.lowerEnd) || isComposite(node.upperEnd) ? none : null;
  return null;
}

/** What a request leaves of a value it doesn't hold (`body.token`), or of a number that is none (`Number(query.max)`). */
const isNoValue = (value: JsonValue | undefined): boolean => value === undefined || Number.isNaN(value);

/**
 * Fold a comparison with `undefined` or NaN, which nothing equals and which nothing is above or below. To the engines
 * they are something: `undefined` is a missing value to Mongo, and every record without the field would match; to Postgres
 * NaN is the largest number, so that every amount is below it, and to MySQL the name of a column. `null` when there is
 * nothing to fold.
 */
export function foldNoValue(node: ExpressionNode): ExpressionNode | null {
  switch (node.type) {
    case "compare":
      if (!isNoValue(node.value)) return null;
      return node.comparator === "!=" ? { type: "all" } : { type: "in", property: node.property, values: [] };
    case "between":
      return isNoValue(node.lowerEnd) || isNoValue(node.upperEnd) ? { type: "in", property: node.property, values: [] } : null;
    case "contains":
      return isNoValue(node.value) ? { type: "in", property: node.property, values: [] } : null;
    case "in":
    case "nin":
      return node.values.some(isNoValue) ? { ...node, values: node.values.filter((value) => !isNoValue(value)) } : null;
    case "any": {
      const predicate = foldNoValuesIn(node.predicate);
      return predicate === node.predicate ? null : { ...node, predicate };
    }
    case "expr":
      if (![node.left, node.right].some((side) => side.type === "lit" && isNoValue(side.value))) return null;
      return node.comparator === "!=" ? { type: "all" } : { type: "or", expressions: [] };
    default:
      return null;
  }
}

/** `foldNoValue` for each comparison of a filter: of an element's predicate, or an access rule, which no other pass goes into. */
export function foldNoValuesIn(node: ExpressionNode): ExpressionNode {
  if (node.type === "and" || node.type === "or") {
    const expressions = node.expressions.map(foldNoValuesIn);
    return expressions.some((child, i) => child !== node.expressions[i]) ? { type: node.type, expressions } : node;
  }
  if (node.type === "not") {
    const expression = foldNoValuesIn(node.expression);
    return expression === node.expression ? node : { type: "not", expression };
  }
  return foldNoValue(node) ?? node;
}

/** The stored types whose strings `ScalarProperty.validate` holds free of U+0000 (NUL), at any depth. */
const NUL_FREE_TYPES = new Set(["text", "json", "array", "embedded"]);

const hasNul = (value: JsonValue): value is string => typeof value === "string" && value.includes("\u0000");

/**
 * Whether no stored value at `path` holds U+0000: the uuid and a relation (its ids are uuids, refused
 * with NUL), and a `text()`, a `json()` (its JSON text escapes it) or a string inside an
 * `array()`/`embedded()` — validation refuses NUL in each on every engine.
 */
function nulFree(properties: PropertyMap, path: string): boolean {
  if (path === "uuid") return true;
  const [top, ...rest] = path.split(".");
  const property = properties[top!] as AnyProperty | undefined;
  if (property?.kind === "relationToOne" || property?.kind === "relationToMany") return rest.length === 0;
  if (property?.kind !== "scalar" || !NUL_FREE_TYPES.has(property.type)) return false;
  return rest.length === 0 || property.type === "array" || property.type === "embedded";
}

type NulFoldable = Extract<ExpressionNode, { type: "compare" | "in" | "nin" | "between" | "contains" | "textmatch" }>;

/**
 * Fold a comparison against a string containing U+0000 (NUL) to the answer the reference gives it, or
 * `null` when there is none to fold. Postgres can't even bind such a string (`invalid byte sequence`),
 * so a search for one would fail there while every other engine answers.
 *
 * Exact because no stored value holds NUL where the field is a `text()`, a `json()` (its JSON text
 * escapes it) or a string inside an `array()`/`embedded()` — validation refuses it on every engine. So
 * `=`, `in` members, `contains` and a text match can't hold; `!=` and `nin` members always do. An order
 * comparison keeps its meaning by its bound's NUL-free prefix `p`: NUL is the lowest code point, so for
 * a NUL-free `s`, `s < p + "\0…"` exactly when `s <= p`, and `s > p + "\0…"` exactly when `s > p`.
 */
export function foldNulComparand(node: NulFoldable, properties: PropertyMap): ExpressionNode | null {
  if (!nulFree(properties, node.property)) return null;
  const none: ExpressionNode = { type: "in", property: node.property, values: [] };
  const prefix = (value: string): string => value.slice(0, value.indexOf("\u0000"));
  const below = (bound: string, inclusive: boolean): ExpressionNode =>
    hasNul(bound) ? { type: "compare", property: node.property, comparator: "<=", value: prefix(bound) } : { type: "compare", property: node.property, comparator: inclusive ? "<=" : "<", value: bound };
  const above = (bound: string, inclusive: boolean): ExpressionNode =>
    hasNul(bound) ? { type: "compare", property: node.property, comparator: ">", value: prefix(bound) } : { type: "compare", property: node.property, comparator: inclusive ? ">=" : ">", value: bound };
  switch (node.type) {
    case "compare":
      if (!hasNul(node.value)) return null;
      switch (node.comparator) {
        case "=":
          return none;
        case "!=":
          return { type: "all" };
        case "<":
        case "<=":
          return below(node.value, true);
        case ">":
        case ">=":
          return above(node.value, true);
      }
      return null;
    case "between": {
      if (!hasNul(node.lowerEnd) && !hasNul(node.upperEnd)) return null;
      const lower = typeof node.lowerEnd === "string" ? above(node.lowerEnd, true) : { type: "compare" as const, property: node.property, comparator: ">=" as const, value: node.lowerEnd };
      const upper = typeof node.upperEnd === "string" ? below(node.upperEnd, true) : { type: "compare" as const, property: node.property, comparator: "<=" as const, value: node.upperEnd };
      return { type: "and", expressions: [lower, upper] };
    }
    case "in":
    case "nin":
      return node.values.some(hasNul) ? { type: node.type, property: node.property, values: node.values.filter((value) => !hasNul(value)) } : null;
    case "contains":
    case "textmatch":
      return hasNul(node.value) ? none : null;
  }
}

/** The JS type a value expression yields on the reference, where it is fixed. */
export function keyType(node: ValueNode, properties: PropertyMap): StoredJsonType | undefined {
  const common = (nodes: readonly ValueNode[]): StoredJsonType | undefined => {
    const types = new Set(nodes.filter((n) => !(n.type === "lit" && n.value === null)).map((n) => keyType(n, properties)));
    return types.size === 1 ? [...types][0] : undefined;
  };
  switch (node.type) {
    case "field": {
      const property = properties[node.path] as AnyProperty | undefined;
      // a reference relation stores the related record's uuid
      if (property?.kind === "relationToOne" && property.storage !== "embed") return "string";
      return storedJsonType(properties, node.path);
    }
    case "lit":
      return typeof node.value === "number" || typeof node.value === "string" || typeof node.value === "boolean" ? (typeof node.value as StoredJsonType) : undefined;
    case "arith":
    case "neg":
    case "datepart":
      return "number";
    case "concat":
    case "datestring":
      return "string";
    case "fn":
      return node.fn === "lower" || node.fn === "upper" || node.fn === "substr" || node.fn === "replaceAll" || node.fn === "fold" || node.fn === "md5" ? "string" : "number";
    case "vcompare":
    case "vand":
    case "vor":
    case "vnot":
      return "boolean";
    case "coalesce":
      return common(node.operands);
    case "cond":
      return common([node.then, node.otherwise]);
    case "switch":
      return common([...node.branches.map((branch) => branch.then), node.otherwise]);
  }
}

/**
 * Undo what a driver did to a value of a known JSON type: Postgres returns a bigint or numeric as a
 * string, SQLite and MySQL return a boolean or a comparison as 1/0, MySQL a DECIMAL as a string.
 */
function asStored(type: StoredJsonType | undefined, raw: JsonValue): JsonValue {
  if (type === "number" && typeof raw === "string" && raw.trim() !== "" && Number.isFinite(Number(raw))) return Number(raw);
  if (type === "boolean" && typeof raw !== "boolean") {
    if (raw === 1 || raw === "1" || raw === "t" || raw === "true") return true;
    if (raw === 0 || raw === "0" || raw === "f" || raw === "false") return false;
  }
  return raw;
}

/** A relation's stored reference as the related record's uuid (an embedded record carries its own). */
function relatedUuid(stored: JsonValue): JsonValue {
  if (stored !== null && typeof stored === "object" && !Array.isArray(stored) && typeof stored.uuid === "string") return stored.uuid;
  return typeof stored === "string" ? stored : String(stored);
}

/**
 * A group key as a backend returned it, in the form the reference gives it — the same on every engine:
 *
 * - a plain field of the model is its value as an instance holds it — the driver's form undone, then
 *   the property's codec applied, so a `date()` key is a `Date`, an `integer()` a number, a
 *   `boolean()` a boolean, a codec'd field its runtime value;
 * - a relation is the related record's uuid (a to-many, the array of them) — not a loaded instance;
 * - a computed key is the JSON value of its expression, of the expression's result type: a comparison
 *   a boolean, arithmetic or a date part a number (over stored values, so a date reads as epoch ms);
 * - an absent value is `null`.
 */
export function decodeGroupKey(node: ValueNode, raw: JsonValue | undefined, properties: PropertyMap): unknown {
  if (raw === null || raw === undefined) return null;
  if (node.type === "field") {
    const property = properties[node.path] as AnyProperty | undefined;
    if (property?.kind === "scalar") return decodeStored(property, asStored(storedJsonType(properties, node.path), raw), node.path) ?? null;
    if (property?.kind === "relationToOne") return relatedUuid(raw);
    if (property?.kind === "relationToMany") return Array.isArray(raw) ? raw.map(relatedUuid) : raw;
  }
  return unkeyed(asStored(keyType(node, properties), raw));
}

/** What a stored key of a `bigint()` or `decimal()` holds, where a computed value is one; any other value as it is. */
export function unkeyed(value: JsonValue): JsonValue | bigint {
  if (isBigintKey(value)) return bigintOfKey(value);
  return isDecimalKey(value) ? decimalKeyText(value) : value;
}

/**
 * Whether a backend's native group-by can return this key in a form `decodeGroupKey` can tell apart:
 * not a field whose stored value has no fixed type — a custom `scalar()`, an `array()` or `embedded()`
 * (SQLite unwraps a JSON string, the columnar SQL engines return JSON text, so the stored string `"12"`
 * and the number `12` can come back alike), an embedded or to-many relation. Such a key is grouped over
 * the stored rows instead.
 */
export function pushableGroupKey(node: ValueNode, properties: PropertyMap): boolean {
  if (node.type !== "field") return true;
  const property = properties[node.path] as AnyProperty | undefined;
  if (!property || property.kind === "computed") return true;
  if (property.kind === "scalar") return STORED_JSON_TYPE.has(property.type);
  if (property.kind === "relationToOne") return property.storage !== "embed";
  return false;
}

/** The JSON type `node` evaluates to where it is fixed: a field of a fixed stored type, or a non-null scalar literal. */
function valueJsonType(node: ValueNode, properties: PropertyMap): StoredJsonType | undefined {
  if (node.type === "field") return storedJsonType(properties, node.path);
  if (node.type !== "lit") return undefined;
  if ((node.value as unknown) instanceof Date) return "number"; // compared as its epoch ms
  const type = typeof node.value;
  return type === "number" || type === "string" || type === "boolean" ? type : undefined;
}

/** Apply `fold` to each direct child value node of `node`, returning `node` itself when none changed. */
function mapChildren(node: ValueNode, fold: (child: ValueNode) => ValueNode): ValueNode {
  const each = (children: ValueNode[]): ValueNode[] | null => {
    const next = children.map(fold);
    return next.some((child, i) => child !== children[i]) ? next : null;
  };
  switch (node.type) {
    case "arith":
    case "concat":
    case "coalesce":
    case "vand":
    case "vor": {
      const operands = each(node.operands);
      return operands ? { ...node, operands } : node;
    }
    case "neg":
    case "vnot":
    case "datepart":
    case "datestring":
    case "fn": {
      const operand = fold(node.operand);
      return operand !== node.operand ? { ...node, operand } : node;
    }
    case "vcompare": {
      const [left, right] = [fold(node.left), fold(node.right)];
      return left !== node.left || right !== node.right ? { ...node, left, right } : node;
    }
    case "cond": {
      const [test, then, otherwise] = [fold(node.test), fold(node.then), fold(node.otherwise)];
      return test !== node.test || then !== node.then || otherwise !== node.otherwise ? { ...node, test, then, otherwise } : node;
    }
    case "switch": {
      const branches = node.branches.map((branch) => ({ when: fold(branch.when), then: fold(branch.then) }));
      const otherwise = fold(node.otherwise);
      const changed = otherwise !== node.otherwise || branches.some((branch, i) => branch.when !== node.branches[i]!.when || branch.then !== node.branches[i]!.then);
      return changed ? { ...node, branches, otherwise } : node;
    }
    default:
      return node;
  }
}

/**
 * Fold each comparison inside a value expression (`cmp(field("n"), "=", "7")`, a `cond` test, a group
 * key) whose two sides have fixed JSON types that differ to the reference's answer: `!=` is `true`, and
 * `=` and the orderings are `false` (values of different types are never equal, and are unordered).
 * The SQL engines would coerce instead, and SQLite and Mongo order across types. A side is fixed where
 * it is a field of a fixed stored type (`storedJsonType`) or a non-null scalar literal; anything else
 * (a null, a computed value, a field with no fixed type) is left to the engine. Returns `node` itself
 * when nothing folds.
 */
export function foldMistypedValue(node: ValueNode, properties: PropertyMap): ValueNode {
  checkTimezones(node);
  const folded = foldValue(node, properties);
  refuseNulLiterals(folded);
  return folded;
}

/** Refuse a value expression with a timezone there is none of (`checkTimezone`), before a record is read. */
export function checkTimezones(node: ValueNode): void {
  if (node.type === "datepart" || node.type === "datestring") checkTimezone(node.timezone);
  mapChildren(node, (child) => {
    checkTimezones(child);
    return child;
  });
}

function foldValue(node: ValueNode, properties: PropertyMap): ValueNode {
  const folded = mapChildren(node, (child) => foldValue(child, properties));
  // A test folded to a constant picks its branch, so no engine is handed `CASE WHEN FALSE …`.
  if (folded.type === "cond" && folded.test.type === "lit") return truthyLit(folded.test.value) ? folded.then : folded.otherwise;
  if (folded.type === "switch" && folded.branches.some((branch) => branch.when.type === "lit")) {
    const branches: typeof folded.branches = [];
    for (const branch of folded.branches) {
      if (branch.when.type !== "lit") branches.push(branch);
      else if (truthyLit(branch.when.value)) return branches.length ? { ...folded, branches, otherwise: branch.then } : branch.then;
    }
    return branches.length ? { ...folded, branches } : folded.otherwise;
  }
  if (folded.type !== "vcompare") return keyedChoice(folded, properties) ?? folded;
  const keyed = keyedValues(folded, properties);
  if (keyed) return keyed;
  // An ordering against an array or object literal never holds: they have no order.
  const composite = (side: ValueNode) => side.type === "lit" && isComposite(side.value);
  if (folded.op !== "=" && folded.op !== "!=" && (composite(folded.left) || composite(folded.right))) return { type: "lit", value: false };
  // Nor against NaN or `undefined`, which equal nothing either (`foldNoValue`).
  const isNone = [folded.left, folded.right].some((side) => side.type === "lit" && isNoValue(side.value));
  if (isNone) return { type: "lit", value: folded.op === "!=" };
  const left = valueJsonType(folded.left, properties);
  const right = valueJsonType(folded.right, properties);
  if (left && right && left !== right) return { type: "lit", value: folded.op === "!=" };
  // So with a computed value, whose type is as fixed. Where both sides may be null, that is all they can have in common.
  const [leftType, rightType] = [left ?? keyType(folded.left, properties), right ?? keyType(folded.right, properties)];
  if (leftType && rightType && leftType !== rightType) {
    if (folded.op === "<" || folded.op === ">") return { type: "lit", value: false };
    if (nullability(folded.left) === "never" || nullability(folded.right) === "never") return { type: "lit", value: folded.op === "!=" };
    const isNull = (side: ValueNode): ValueNode => ({ type: "vcompare", op: "=", left: side, right: { type: "lit", value: null } });
    const bothNull: ValueNode = { type: "vand", operands: [isNull(folded.left), isNull(folded.right)] };
    return folded.op === "!=" ? { type: "vnot", operand: bothNull } : bothNull;
  }
  return foldNulCompare(folded, properties) ?? folded;
}

/**
 * A number computed for a field of the stored type `type`, as that field takes it. For a `decimal()` it is the amount
 * at its scale that the number is, but for the rounding of binary arithmetic (0.1 + 0.2 is 0.30000000000000004).
 * Throws for a `bigint()` or a `decimal()` whose digits are more than a number is exact to: `inc` and `mul` are exact.
 */
export function computedNumber(value: number, type: string): number {
  const inexact = () => new RangeError(`${value} has more digits than a number holds exactly`);
  if (type === "bigint" && !Number.isSafeInteger(value)) throw inexact();
  const spec = decimalSpec(type);
  if (!spec) return value;
  const unit = 10 ** spec.scale;
  const units = Math.round(value * unit);
  if (Number.isSafeInteger(units)) return Math.abs(units / unit - value) <= Math.abs(value) * 2 ** -50 ? units / unit : value;
  if (Number(value.toPrecision(15)) !== value) throw inexact();
  return value;
}

const FLIPPED: Readonly<Record<Comparator, Comparator>> = { "<": ">", "<=": ">=", ">": "<", ">=": "<=", "=": "=", "!=": "!=" };

/**
 * A comparison of a `bigint()` or `decimal()` field, whose stored key only another key of its kind compares with:
 * a literal becomes one, as a plain filter's comparand does, and beside any other number the field is read as a
 * number too. `null` for any other comparison.
 */
function keyedValues(node: Extract<ValueNode, { type: "vcompare" }>, properties: PropertyMap): ValueNode | null {
  const [left, right] = [keyedType(node.left, properties), keyedType(node.right, properties)];
  if (left === right) {
    // Two fields of one kind, or none. A bigint beside a number is one: `gt(add(field("n"), 1), 5n)`.
    const number = (side: ValueNode, beside: ValueNode): ValueNode =>
      side.type === "lit" && isBigintKey(side.value) && keyType(beside, properties) === "number" ? { type: "lit", value: Number(bigintOfKey(side.value)) } : side;
    const [l, r] = [number(node.left, node.right), number(node.right, node.left)];
    return l === node.left && r === node.right ? null : { ...node, left: l, right: r };
  }
  const [field, type, other, op] = left ? [node.left, left, node.right, node.op] : [node.right, right!, node.left, FLIPPED[node.op]];
  if (other.type === "lit") {
    if (other.value === null) return null;
    const keyed = keyedLiteral(op, other.value, type);
    if (keyed?.type === "compare") return { type: "vcompare", op: keyed.comparator, left: field, right: { type: "lit", value: keyed.value } };
    return keyed && { type: "lit", value: keyed.type === "nin" };
  }
  if (!(left && right) && keyType(other, properties) !== "number") return null;
  return { ...node, left: asNumber(node.left, properties), right: asNumber(node.right, properties) };
}

/** The stored type of the `bigint()` or `decimal()` field that `node` gives the key of, itself or as whichever value it chooses. */
function keyedType(node: ValueNode, properties: PropertyMap): string | undefined {
  if (node.type === "field") {
    const property = properties[node.path] as AnyProperty | undefined;
    return property?.kind === "scalar" && (property.type === "bigint" || decimalSpec(property.type)) ? property.type : undefined;
  }
  // A literal among them that is a number is a key of that type already (`keyedChoice`).
  const isKey = (choice: ValueNode) => choice.type === "lit" && (choice.value === null || isBigintKey(choice.value) || isDecimalKey(choice.value));
  const types = new Set((choicesOf(node) ?? []).filter((choice) => !isKey(choice)).map((choice) => keyedType(choice, properties)));
  return types.size === 1 ? [...types][0] : undefined;
}

/** `value` compared with a field of the stored type `type`, as a filter compares it. */
function keyedLiteral(comparator: Comparator, value: JsonValue, type: string): ComparandNode | null {
  const compare: ComparandNode = { type: "compare", property: "", comparator, value };
  const spec = decimalSpec(type);
  return spec ? decimalComparand(compare, spec.precision, spec.scale) : bigintComparand(compare);
}

/** `node` as a number, where it gives a stored key. */
function asNumber(node: ValueNode, properties: PropertyMap): ValueNode {
  if (keyedType(node, properties)) return { type: "fn", fn: "toNumber", operand: node };
  return node.type === "lit" && isBigintKey(node.value) ? { type: "lit", value: Number(bigintOfKey(node.value)) } : node;
}

/** The values one of which `node` gives. */
function choicesOf(node: ValueNode): ValueNode[] | null {
  if (node.type === "coalesce") return node.operands;
  if (node.type === "cond") return [node.then, node.otherwise];
  return node.type === "switch" ? [...node.branches.map((branch) => branch.then), node.otherwise] : null;
}

/**
 * A `coalesce`, `cond` or `switch` that gives a `bigint()` or `decimal()` field or something else: its values are of
 * one kind, for it to be compared, sorted and summed as one. The literals become keys of the field
 * (`coalesce(field("price"), 0)`), or, where one can't or another number is among them, the field is read as a number.
 * `null` where nothing changes, as beside a value that isn't a number.
 */
function keyedChoice(node: ValueNode, properties: PropertyMap): ValueNode | null {
  const choices = choicesOf(node);
  const type = choices?.map((choice) => keyedType(choice, properties)).find(Boolean);
  if (!choices || !type) return null;
  const isNull = (choice: ValueNode) => choice.type === "lit" && choice.value === null;
  const each = (change: (choice: ValueNode) => ValueNode): ValueNode => {
    if (node.type === "coalesce") return { ...node, operands: node.operands.map(change) };
    if (node.type === "cond") return { ...node, then: change(node.then), otherwise: change(node.otherwise) };
    const { branches, otherwise } = node as Extract<ValueNode, { type: "switch" }>;
    return { type: "switch", branches: branches.map((branch) => ({ ...branch, then: change(branch.then) })), otherwise: change(otherwise) };
  };
  const keys = new Map<ValueNode, ValueNode>();
  for (const choice of choices) {
    if (choice.type !== "lit" || choice.value === null) continue;
    const keyed = keyedLiteral("=", choice.value, type);
    if (keyed?.type === "compare") keys.set(choice, { type: "lit", value: keyed.value });
  }
  if (choices.every((choice) => isNull(choice) || keys.has(choice) || keyedType(choice, properties) === type)) {
    return keys.size ? each((choice) => keys.get(choice) ?? choice) : null;
  }
  const isNumber = (choice: ValueNode) => isNull(choice) || keyedType(choice, properties) !== undefined || keyType(asNumber(choice, properties), properties) === "number";
  return choices.every(isNumber) ? each((choice) => asNumber(choice, properties)) : null;
}

/**
 * A comparison of a NUL-free field (`nulFree`) with a string literal holding U+0000, answered as
 * `foldNulComparand` answers a plain one: never equal; ordered by the literal's NUL-free prefix, as NUL
 * is the lowest code point (`s < p + "\0…"` exactly when `s <= p`). Postgres can't bind the literal.
 */
function foldNulCompare(node: Extract<ValueNode, { type: "vcompare" }>, properties: PropertyMap): ValueNode | null {
  const [field, literal, op] =
    node.left.type === "field" && node.right.type === "lit"
      ? [node.left, node.right.value, node.op]
      : node.right.type === "field" && node.left.type === "lit"
        ? [node.right, node.left.value, FLIPPED[node.op]]
        : [null, null, node.op];
  if (!field || typeof literal !== "string" || !hasNul(literal) || !nulFree(properties, field.path)) return null;
  if (op === "=") return { type: "lit", value: false };
  if (op === "!=") return { type: "lit", value: true };
  const prefix: ValueNode = { type: "lit", value: literal.slice(0, literal.indexOf("\u0000")) };
  return { type: "vcompare", op: op === "<" || op === "<=" ? "<=" : ">", left: field, right: prefix };
}

/**
 * Refuse a string literal holding U+0000 left in a value expression once comparisons are folded: no
 * store holds such a value, Postgres can't bind one, and SQLite cuts a string at it — so a key or value
 * computed with one (`concat(field("label"), "\0")`) would differ by engine.
 */
function refuseNulLiterals(node: ValueNode): void {
  if (node.type === "lit") {
    // (A comparison with it is folded by now, `foldValue`: this one is computed with.)
    if (Number.isNaN(node.value)) throw new Error("A value expression cannot compute with NaN: check the number it is given.");
    if (containsNul(node.value)) throw new Error("A value expression cannot use a string holding U+0000 (NUL): no store holds one, and Postgres can't bind it.");
    return;
  }
  mapChildren(node, (child) => {
    refuseNulLiterals(child);
    return child;
  });
}

function containsNul(value: unknown): boolean {
  // The stored key of a bigint() or decimal() begins with one: a comparison is made of it, in memory.
  if (typeof value === "string") return value.includes("\u0000") && !isBigintKey(value) && !isDecimalKey(value);
  if (Array.isArray(value)) return value.some(containsNul);
  if (value && typeof value === "object") return Object.entries(value).some(([key, inner]) => key.includes("\u0000") || containsNul(inner));
  return false;
}

/** A sort key's value, folded as a filter's is (`foldMistypedValue`): the comparisons in it, and amounts among numbers. */
export function foldSortValue(node: ValueNode, properties: PropertyMap): ValueNode {
  return foldValue(node, properties);
}

/** The reference's `truthy` for a literal: false, null and 0 are false. */
const truthyLit = (value: JsonValue): boolean => value !== false && value !== null && value !== 0;

/**
 * Fold every mistyped comparison in a filter — a plain one (`foldMistypedComparand`) or one between
 * value expressions (`foldMistypedValue`) — to the reference's answer, with no store access: for a
 * partial index's predicate, which is compiled once, when the index is built. Comparands of a decimal() or bigint()
 * field become its stored keys, as in a query. Returns `node` itself when nothing changes.
 */
export function foldMistypedFilter(node: ExpressionNode, properties: PropertyMap): ExpressionNode {
  switch (node.type) {
    case "compare":
    case "in":
    case "nin":
    case "between": {
      const plain = foldNoValue(node);
      if (plain) return plain;
      const keyed = keyedComparand(node, properties) ?? node;
      const type = storedJsonType(properties, node.property);
      return (type && foldMistypedComparand(keyed, type)) || foldUnorderedComparand(keyed) || keyed;
    }
    case "expr":
      return foldMistypedExpr(node, properties);
    case "not": {
      const expression = foldMistypedFilter(node.expression, properties);
      return expression !== node.expression ? { type: "not", expression } : node;
    }
    case "and":
    case "or": {
      const expressions = node.expressions.map((child) => foldMistypedFilter(child, properties));
      return expressions.some((child, i) => child !== node.expressions[i]) ? { type: node.type, expressions } : node;
    }
    default:
      return node;
  }
}

/** `foldMistypedFilter` for a model of which only the stored types of its fields are known (a migration's step). */
export function foldFilterByTypes(node: ExpressionNode, types: ReadonlyMap<string, string>): ExpressionNode {
  const known = Object.fromEntries([...types].map(([name, type]) => [name, { kind: "scalar", type }]));
  return foldMistypedFilter(node, known as unknown as PropertyMap);
}

/** An `expr` filter's comparison, folded as `foldMistypedValue` folds a value comparison. */
export function foldMistypedExpr(node: Extract<ExpressionNode, { type: "expr" }>, properties: PropertyMap): ExpressionNode {
  const comparison = foldMistypedValue({ type: "vcompare", op: node.comparator, left: node.left, right: node.right }, properties);
  if (comparison.type === "lit") return comparison.value === true ? { type: "all" } : { type: "in", property: "uuid", values: [] };
  if (comparison.type === "vand" || comparison.type === "vnot") return { type: "expr", left: comparison, comparator: "=", right: { type: "lit", value: true } };
  if (comparison.type !== "vcompare" || (comparison.left === node.left && comparison.right === node.right && comparison.op === node.comparator)) return node;
  // The fold may change the comparator too (a NUL bound's `<` becomes `<=` its prefix, and a literal
  // on the left swaps the sides): take the folded comparison whole.
  return { type: "expr", left: comparison.left, comparator: comparison.op, right: comparison.right };
}
