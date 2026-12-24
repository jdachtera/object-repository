import type { JsonObject, JsonValue } from "../core/types.ts";
import type { Comparator, ExpressionNode, TextMode } from "../core/QueryPlan.ts";
import type { Expression } from "./Expression.ts";
import type { ExpressionVisitor } from "./visitor.ts";
import type { ValueExpr } from "./values.ts";
import { indexOfText } from "./findText.ts";
import { getPath } from "./path.ts";
import { TextMap } from "./textKeys.ts";

/** Compare two evaluated JSON values with a comparator (shared by Compare and Expr). */
export function compareJson(left: JsonValue | undefined, comparator: Comparator, right: JsonValue): boolean {
  // select() evaluates over decoded instances, where a date() field is a Date: compare it as its stored
  // form (epoch ms), so it equates and orders by time, against another Date or a number, as filters do.
  if ((left as unknown) instanceof Date) left = (left as unknown as Date).getTime();
  if ((right as unknown) instanceof Date) right = (right as unknown as Date).getTime();
  // Arrays and objects have no order: an ordering comparison with one on either side never holds, as a
  // comparison across types doesn't (only `=`/`!=` compare them, whole-value).
  if (comparator !== "=" && comparator !== "!=" && (isComposite(left) || isComposite(right))) return false;
  switch (comparator) {
    case "=":
      return jsonEqual(left, right);
    case "!=":
      return !jsonEqual(left, right);
    case ">":
      return relate(left, right) > 0;
    case "<":
      return relate(left, right) < 0;
    case ">=":
      return jsonEqual(left, right) || relate(left, right) > 0;
    case "<=":
      return jsonEqual(left, right) || relate(left, right) < 0;
  }
}

/** An array or object (not null): a value with no order. */
function isComposite(value: JsonValue | undefined): boolean {
  return typeof value === "object" && value !== null;
}

/**
 * Equality of two JSON values, as every engine defines it for a stored value: a scalar is equal only to
 * the same scalar of the same type (`===`); an array only to an array of the same length whose elements
 * are equal in order; an object only to one with the same keys, in the same order, holding equal values.
 * That is SQLite's comparison of the JSON text, Mongo's `$eq` on an array or subdocument, and what the
 * columnar SQL engines get from this function on their scan path. Plain `===` would compare arrays by
 * identity, so `eq(arrayField, [3])` would never match.
 */
export function jsonEqual(left: JsonValue | undefined, right: JsonValue | undefined): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false;
  // A Date (select() evaluates over decoded instances) is equal by time; any other class instance
  // (Map, Set, a scalar() runtime class) has no enumerable keys to compare, so only identity counts.
  if ((left as unknown) instanceof Date && (right as unknown) instanceof Date) return (left as unknown as Date).getTime() === (right as unknown as Date).getTime();
  if (!isPlain(left) || !isPlain(right)) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((item, i) => jsonEqual(item, right[i]));
  }
  const keys = Object.keys(left);
  const others = Object.keys(right);
  return keys.length === others.length && keys.every((key, i) => key === others[i] && jsonEqual(left[key], right[key]));
}

function isPlain(v: object): boolean {
  if (Array.isArray(v)) return true;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Order two strings by Unicode code point — the order of SQLite's BINARY collation (UTF-8 bytes), MySQL
 * `utf8mb4_bin`, Mongo's simple collation and Postgres `COLLATE "C"`. JavaScript's `<` compares UTF-16
 * code units instead, which puts an astral character (an emoji: surrogates 0xD800–0xDFFF) before
 * U+E000–U+FFFF (halfwidth katakana, fullwidth punctuation, U+FFFD). The two orders differ only where
 * both strings have a code unit ≥ 0xD800 at the first difference; there the surrogates move above.
 */
export function compareText(a: string, b: string): number {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  let i = 0;
  // Of texts that are alike for long, the first difference is in the one of two halves that isn't equal, and so on:
  // the engine compares texts far faster than a loop does.
  if (n > ALIKE && a.slice(0, ALIKE) === b.slice(0, ALIKE)) {
    i = ALIKE;
    for (let end = n; end - i > ALIKE; ) {
      const half = (i + end) >> 1;
      if (a.slice(i, half) === b.slice(i, half)) i = half;
      else end = half;
    }
  }
  for (; i < n; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= 0xd800 && y >= 0xd800) {
      x = x >= 0xe000 ? x - 0x800 : x + 0x2000;
      y = y >= 0xe000 ? y - 0x800 : y + 0x2000;
    }
    return x < y ? -1 : 1;
  }
  return a.length < b.length ? -1 : 1;
}

/**
 * What JavaScript makes of an array or an object of a record's data where it wants a text or a number ("1,2",
 * "[object Object]"). By itself it asks the object, and throws over one with a "toString" of its own: one record that
 * holds `{ "toString": 1 }` would fail every query that sorts by the field, or computes with it, for everybody.
 */
export function primitive<T>(value: T): T | string {
  if (Array.isArray(value)) return value.map((item) => String(primitive(item) ?? "")).join();
  return typeof value === "object" && value !== null && isPlain(value) ? "[object Object]" : value;
}

/** How many characters `compareText` looks at one by one. */
const ALIKE = 64;

/**
 * Relational comparison over JSON scalars for ordering (`<`, `<=`, `>`, `>=`). Returns `NaN` when the
 * operands are *unordered* — either is absent (null/undefined) or NaN, or they are different types — so every
 * ordering comparison against it is false. This matches what the compiled backends do (SQL three-valued
 * logic excludes NULL; Mongo `$lt`/`$gt` type-bracket) and keeps the in-memory reference in exact
 * parity with them. Equality (`=`/`!=`) is handled separately by `jsonEqual`, so an absent field can
 * still be matched by `!=` (as on Mongo) — only ordering treats it as unordered. Strings order by code
 * point (`compareText`).
 */
function relate(left: JsonValue | undefined, right: JsonValue): number {
  if (left === null || left === undefined || right === null || right === undefined) return NaN;
  if (typeof left !== typeof right) return NaN; // no cross-type coercion — different types are unordered
  if (left === right) return 0;
  if (typeof left === "string") return compareText(left, right as string); // by code point, as the stores order
  return left < right ? -1 : left > right ? 1 : NaN;
}

export class All implements Expression {
  match(): boolean {
    return true;
  }
  serialize(): ExpressionNode {
    return { type: "all" };
  }
  hash(): string {
    return JSON.stringify(this.serialize());
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.all();
  }
}

export class Compare implements Expression {
  constructor(
    readonly property: string,
    readonly comparator: Comparator,
    readonly value: JsonValue
  ) {}

  match(record: JsonObject): boolean {
    const left = getPath(record, this.property);
    const right = this.value;
    return compareJson(left, this.comparator, right);
  }

  serialize(): ExpressionNode {
    return { type: "compare", property: this.property, comparator: this.comparator, value: this.value };
  }
  hash(): string {
    return JSON.stringify(this.serialize());
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.compare(this.property, this.comparator, this.value);
  }
}

export class Expr implements Expression {
  constructor(
    readonly left: ValueExpr,
    readonly comparator: Comparator,
    readonly right: ValueExpr
  ) {}

  match(record: JsonObject): boolean {
    return compareJson(this.left.evaluate(record), this.comparator, this.right.evaluate(record));
  }
  serialize(): ExpressionNode {
    return { type: "expr", left: this.left.serialize(), comparator: this.comparator, right: this.right.serialize() };
  }
  hash(): string {
    return JSON.stringify(this.serialize());
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.expr(this.left, this.comparator, this.right);
  }
}

export class Any implements Expression {
  constructor(
    readonly property: string,
    readonly predicate: Expression
  ) {}

  match(record: JsonObject): boolean {
    const array = getPath(record, this.property);
    if (!Array.isArray(array)) return false;
    return array.some((element) =>
      // Each element is matched as its own record; bare-value elements match against `value`.
      this.predicate.match(isRecord(element) ? element : ({ value: element } as JsonObject))
    );
  }
  serialize(): ExpressionNode {
    return { type: "any", property: this.property, predicate: this.predicate.serialize() };
  }
  hash(): string {
    return JSON.stringify(this.serialize());
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.any(this.property, this.predicate);
  }
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The members of each list a record was held to, to look a value up in. */
const members = new WeakMap<In | Nin, TextMap<JsonValue | undefined, true>>();

/** Whether a list has a member equal to `value`. A scan asks for each of its records, and a list may be long (a push's uuids). */
function isListed(value: JsonValue | undefined, list: In | Nin): boolean {
  // An array or object is compared with each; a scalar is equal to the same scalar alone (and NaN not even to that).
  if (typeof value === "object" || Number.isNaN(value)) return list.values.some((member) => jsonEqual(value, member));
  let known = members.get(list);
  if (!known) {
    members.set(list, (known = new TextMap()));
    for (const member of list.values) known.set(member, true);
  }
  return known.has(value);
}

export class In implements Expression {
  constructor(
    readonly property: string,
    readonly values: JsonValue[]
  ) {}

  match(record: JsonObject): boolean {
    return isListed(getPath(record, this.property), this);
  }
  serialize(): ExpressionNode {
    return { type: "in", property: this.property, values: this.values };
  }
  hash(): string {
    return JSON.stringify(this.serialize());
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.in(this.property, this.values);
  }
}

export class Nin implements Expression {
  constructor(
    readonly property: string,
    readonly values: JsonValue[]
  ) {}

  match(record: JsonObject): boolean {
    return !isListed(getPath(record, this.property), this);
  }
  serialize(): ExpressionNode {
    return { type: "nin", property: this.property, values: this.values };
  }
  hash(): string {
    return JSON.stringify(this.serialize());
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.nin(this.property, this.values);
  }
}

export class Contains implements Expression {
  constructor(
    readonly property: string,
    readonly value: JsonValue
  ) {}

  match(record: JsonObject): boolean {
    const list = getPath(record, this.property);
    return Array.isArray(list) && list.some((item) => jsonEqual(item, this.value));
  }
  serialize(): ExpressionNode {
    return { type: "contains", property: this.property, value: this.value };
  }
  hash(): string {
    return JSON.stringify(this.serialize());
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.contains(this.property, this.value);
  }
}

export class Between implements Expression {
  constructor(
    readonly property: string,
    readonly lowerEnd: JsonValue,
    readonly upperEnd: JsonValue
  ) {}

  match(record: JsonObject): boolean {
    const value = getPath(record, this.property);
    return compareJson(value, ">=", this.lowerEnd) && compareJson(value, "<=", this.upperEnd);
  }
  serialize(): ExpressionNode {
    return { type: "between", property: this.property, lowerEnd: this.lowerEnd, upperEnd: this.upperEnd };
  }
  hash(): string {
    return JSON.stringify(this.serialize());
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.between(this.property, this.lowerEnd, this.upperEnd);
  }
}

export class Exists implements Expression {
  constructor(
    readonly property: string,
    readonly shouldExist: boolean
  ) {}

  match(record: JsonObject): boolean {
    // A present path (including one whose value is null) counts as existing, matching Mongo;
    // `getPath` only returns `undefined` when the key/path is actually absent.
    const present = getPath(record, this.property) !== undefined;
    return present === this.shouldExist;
  }
  serialize(): ExpressionNode {
    return { type: "exists", property: this.property, shouldExist: this.shouldExist };
  }
  hash(): string {
    return JSON.stringify(this.serialize());
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.exists(this.property, this.shouldExist);
  }
}

export class IsNull implements Expression {
  constructor(
    readonly property: string,
    readonly negated: boolean
  ) {}

  match(record: JsonObject): boolean {
    // Null-or-absent: `getPath` returns `undefined` for a missing path and the stored value otherwise,
    // so `== null` is true for both an explicit null and an absent field (the one cross-engine-exact
    // null test). `negated` flips it to "present and not null".
    const isNull = getPath(record, this.property) == null;
    return isNull !== this.negated;
  }
  serialize(): ExpressionNode {
    return { type: "isNull", property: this.property, negated: this.negated };
  }
  hash(): string {
    return JSON.stringify(this.serialize());
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.isNull(this.property, this.negated);
  }
}

export class Size implements Expression {
  constructor(
    readonly property: string,
    readonly length: number
  ) {}

  match(record: JsonObject): boolean {
    const value = getPath(record, this.property);
    return Array.isArray(value) && value.length === this.length;
  }
  serialize(): ExpressionNode {
    return { type: "size", property: this.property, length: this.length };
  }
  hash(): string {
    return JSON.stringify(this.serialize());
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.size(this.property, this.length);
  }
}

/**
 * What `fold` makes of text: NFKD, without combining marks, lowercased. The marks go first as well: normalizing puts a
 * run of them in order, which takes a time that grows with the square of its length (64 KB of them half a second).
 */
export function foldText(value: string): string {
  return value.replace(/\p{M}+/gu, "").normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase();
}

/** ASCII-only lowercasing — A–Z → a–z, everything else untouched (matches stock SQLite `lower()`). */
export function asciiLower(value: string): string {
  return value.replace(/[A-Z]+/g, (run) => run.toLowerCase());
}

export class TextMatch implements Expression {
  constructor(
    readonly property: string,
    readonly value: string,
    readonly mode: TextMode,
    readonly caseInsensitive: boolean,
    readonly fold = false
  ) {}

  private folded(text: string): string {
    return this.fold ? foldText(text) : this.caseInsensitive ? asciiLower(text) : text;
  }

  /** The text to look for as it is compared: folded once, not for each record. */
  private needle: string | undefined;

  match(record: JsonObject): boolean {
    const value = getPath(record, this.property);
    if (typeof value !== "string") return false;
    const haystack = this.folded(value);
    const needle = (this.needle ??= this.folded(this.value));
    switch (this.mode) {
      case "prefix":
        return haystack.startsWith(needle);
      case "suffix":
        return haystack.endsWith(needle);
      case "substring":
        return indexOfText(haystack, needle) >= 0;
    }
  }
  serialize(): ExpressionNode {
    return {
      type: "textmatch",
      property: this.property,
      value: this.value,
      mode: this.mode,
      caseInsensitive: this.caseInsensitive,
      ...(this.fold ? { fold: true as const } : {})
    };
  }
  hash(): string {
    return JSON.stringify(this.serialize());
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.textmatch(this.property, this.value, this.mode, this.caseInsensitive, this.fold);
  }
}

export class And implements Expression {
  constructor(readonly expressions: readonly Expression[]) {}

  match(record: JsonObject): boolean {
    return this.expressions.every((expression) => expression.match(record));
  }
  serialize(): ExpressionNode {
    return { type: "and", expressions: this.expressions.map((e) => e.serialize()) };
  }
  hash(): string {
    // Sort child hashes so `and(a, b)` and `and(b, a)` produce the same cache key. Each is JSON, and stands there as it is: as
    // a text of its own it would be quoted once more at each level around it, and twice as long.
    const parts = this.expressions.map((e) => e.hash()).sort();
    return `{"type":"and","expressions":[${parts.join()}]}`;
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.and(this.expressions);
  }
}

export class Or implements Expression {
  constructor(readonly expressions: readonly Expression[]) {}

  match(record: JsonObject): boolean {
    return this.expressions.some((expression) => expression.match(record));
  }
  serialize(): ExpressionNode {
    return { type: "or", expressions: this.expressions.map((e) => e.serialize()) };
  }
  hash(): string {
    const parts = this.expressions.map((e) => e.hash()).sort();
    return `{"type":"or","expressions":[${parts.join()}]}`;
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.or(this.expressions);
  }
}

export class Not implements Expression {
  constructor(readonly expression: Expression) {}

  match(record: JsonObject): boolean {
    return !this.expression.match(record);
  }
  serialize(): ExpressionNode {
    return { type: "not", expression: this.expression.serialize() };
  }
  hash(): string {
    return `{"type":"not","expression":${this.expression.hash()}}`;
  }
  compile<R>(visitor: ExpressionVisitor<R>): R {
    return visitor.not(this.expression);
  }
}

/**
 * A semi-join (`existsIn`): a record of `model` whose `remote` field holds this record's `local` value
 * and that matches `where`. It names another model's records, which no single record can be matched
 * against: the repository resolves it — runs the inner query through the other model's repository and
 * replaces it with a membership test — before a backend, or this class, sees the plan.
 */
export class Related implements Expression {
  constructor(
    readonly model: string,
    readonly local: string,
    readonly remote: string,
    readonly where: Expression
  ) {}

  match(): boolean {
    throw new Error(`existsIn("${this.model}") is resolved by the repository; it can't be matched against one record.`);
  }
  serialize(): ExpressionNode {
    return { type: "related", model: this.model, local: this.local, remote: this.remote, where: this.where.serialize() };
  }
  hash(): string {
    return JSON.stringify(this.serialize());
  }
  compile<R>(): R {
    throw new Error(`existsIn("${this.model}") is resolved by the repository before a backend compiles the plan.`);
  }
}
