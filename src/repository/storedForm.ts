/**
 * What a declared field holds in the store, as a JSON type — and the two places the repository holds
 * a value from outside to it: a filter's comparand (`foldMistypedComparand`) and a group key a backend
 * hands back (`decodeGroupKey`). Both make every engine give the in-memory reference's answer
 * (ARCHITECTURE.md §11: a backend can change a query's performance, never its result).
 */
import { decimalKey, decimalSpec, decimalUnits, isDecimalKey } from "../core/decimal.ts";
import { bigintKeyOf, isBigintKey } from "../core/bigint.ts";
import type { ExpressionNode, ValueNode } from "../core/QueryPlan.ts";
import type { JsonValue } from "../core/types.ts";
import type { AnyProperty, PropertyMap } from "../properties/infer.ts";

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
 * A comparison on a `decimal(p,s)` field with its comparands as stored keys: text, a number or a bigint
 * naming an amount (`eq("price", "12.3")`, `gt("price", 10)`). A comparand that names none at that
 * precision and scale (`"abc"`, a fourth fraction digit at scale 2) is left as it is, and folds as
 * mistyped — no stored amount equals it. `null` where nothing changes.
 */
export function decimalComparand(node: ComparandNode, precision: number, scale: number): ComparandNode | null {
  const key = (value: JsonValue): JsonValue => {
    if (value === null || isDecimalKey(value as unknown)) return value;
    const units = decimalUnits(value, precision, scale);
    return typeof units === "string" ? value : decimalKey(units, precision, scale);
  };
  switch (node.type) {
    case "compare": {
      const value = key(node.value);
      return value === node.value ? null : { ...node, value };
    }
    case "in":
    case "nin": {
      const values = node.values.map(key);
      return values.every((value, i) => value === node.values[i]) ? null : { ...node, values };
    }
    case "between": {
      const [lowerEnd, upperEnd] = [key(node.lowerEnd), key(node.upperEnd)];
      return lowerEnd === node.lowerEnd && upperEnd === node.upperEnd ? null : { ...node, lowerEnd, upperEnd };
    }
  }
}

/**
 * A comparison on a `bigint()` field with its comparands as stored keys: a safe-integer number or the
 * decimal digits of an integer (`eq("id", 5)`, `eq("id", "9007199254740993")`) is the integer it names. A
 * comparand that names none is left as it is, and folds as mistyped. `null` where nothing changes.
 */
export function bigintComparand(node: ComparandNode): ComparandNode | null {
  const key = (value: JsonValue): JsonValue => {
    if (value === null || isBigintKey(value as unknown)) return value;
    if ((typeof value === "number" && Number.isSafeInteger(value)) || (typeof value === "string" && /^-?\d+$/.test(value))) {
      try {
        return bigintKeyOf(value);
      } catch {
        return value; // out of range: no stored value equals it
      }
    }
    return value;
  };
  switch (node.type) {
    case "compare": {
      const value = key(node.value);
      return value === node.value ? null : { ...node, value };
    }
    case "in":
    case "nin": {
      const values = node.values.map(key);
      return values.every((value, i) => value === node.values[i]) ? null : { ...node, values };
    }
    case "between": {
      const [lowerEnd, upperEnd] = [key(node.lowerEnd), key(node.upperEnd)];
      return lowerEnd === node.lowerEnd && upperEnd === node.upperEnd ? null : { ...node, lowerEnd, upperEnd };
    }
  }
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
function keyType(node: ValueNode, properties: PropertyMap): StoredJsonType | undefined {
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
    if (property?.kind === "scalar") return property.decode(asStored(storedJsonType(properties, node.path), raw));
    if (property?.kind === "relationToOne") return relatedUuid(raw);
    if (property?.kind === "relationToMany") return Array.isArray(raw) ? raw.map(relatedUuid) : raw;
  }
  return asStored(keyType(node, properties), raw);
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
  const folded = foldValue(node, properties);
  refuseNulLiterals(folded);
  return folded;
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
  if (folded.type !== "vcompare") return folded;
  // An ordering against an array or object literal never holds: they have no order.
  const composite = (side: ValueNode) => side.type === "lit" && isComposite(side.value);
  if (folded.op !== "=" && folded.op !== "!=" && (composite(folded.left) || composite(folded.right))) return { type: "lit", value: false };
  const left = valueJsonType(folded.left, properties);
  const right = valueJsonType(folded.right, properties);
  if (left && right && left !== right) return { type: "lit", value: folded.op === "!=" };
  return foldNulCompare(folded, properties) ?? folded;
}

/**
 * A comparison of a NUL-free field (`nulFree`) with a string literal holding U+0000, answered as
 * `foldNulComparand` answers a plain one: never equal; ordered by the literal's NUL-free prefix, as NUL
 * is the lowest code point (`s < p + "\0…"` exactly when `s <= p`). Postgres can't bind the literal.
 */
function foldNulCompare(node: Extract<ValueNode, { type: "vcompare" }>, properties: PropertyMap): ValueNode | null {
  const flipped: Record<string, typeof node.op> = { "<": ">", "<=": ">=", ">": "<", ">=": "<=", "=": "=", "!=": "!=" };
  const [field, literal, op] =
    node.left.type === "field" && node.right.type === "lit"
      ? [node.left, node.right.value, node.op]
      : node.right.type === "field" && node.left.type === "lit"
        ? [node.right, node.left.value, flipped[node.op]!]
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
    if (containsNul(node.value)) throw new Error("A value expression cannot use a string holding U+0000 (NUL): no store holds one, and Postgres can't bind it.");
    return;
  }
  mapChildren(node, (child) => {
    refuseNulLiterals(child);
    return child;
  });
}

function containsNul(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\u0000");
  if (Array.isArray(value)) return value.some(containsNul);
  if (value && typeof value === "object") return Object.entries(value).some(([key, inner]) => key.includes("\u0000") || containsNul(inner));
  return false;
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
  if (comparison.type !== "vcompare" || (comparison.left === node.left && comparison.right === node.right && comparison.op === node.comparator)) return node;
  // The fold may change the comparator too (a NUL bound's `<` becomes `<=` its prefix, and a literal
  // on the left swaps the sides): take the folded comparison whole.
  return { type: "expr", left: comparison.left, comparator: comparison.op, right: comparison.right };
}
