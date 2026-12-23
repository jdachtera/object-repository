import type { Expression } from "./Expression.ts";
import type { JsonObject, JsonValue } from "../core/types.ts";
import type { ArithOp, Comparator, DatePart, ValueFn, ValueNode } from "../core/QueryPlan.ts";
import { asciiLower, compareJson, foldText, primitive } from "./nodes.ts";
import { indexOfText, replaceText } from "./findText.ts";
import { md5Hex } from "./md5.ts";
import { getPath } from "./path.ts";
import { ValidationError } from "../properties/schema.ts";
import { bigintKey, bigintOfKey, isBigintKey } from "../core/bigint.ts";
import { decimalKeyText, isDecimalKey } from "../core/decimal.ts";

/**
 * A scalar-valued expression (ARCHITECTURE.md §11): a field reference, a literal, or a computed
 * value (arithmetic, concat, coalesce). Like the boolean `Expression`, each node can be evaluated
 * in memory (the reference semantics + scan fallback) and compiled to a backend's native value
 * language (Mongo aggregation expression, SQL arithmetic).
 */
export interface ValueExpr {
  evaluate(record: JsonObject): JsonValue;
  serialize(): ValueNode;
  compile<R>(visitor: ValueVisitor<R>): R;
}

/** The compile seam for value expressions — implemented by each backend's value compiler. */
export interface ValueVisitor<R> {
  field(path: string): R;
  lit(value: JsonValue): R;
  arith(op: ArithOp, operands: readonly ValueExpr[]): R;
  neg(operand: ValueExpr): R;
  concat(operands: readonly ValueExpr[]): R;
  coalesce(operands: readonly ValueExpr[]): R;
  datepart(part: DatePart, operand: ValueExpr, timezone?: string): R;
  /** Format an epoch-ms date with a `strftime`-style pattern (the `%Y %m %d %H %M %S %%` subset). */
  datestring(format: string, operand: ValueExpr, timezone?: string): R;
  /** Boolean-valued comparison of two value expressions (for use inside `cond`/`switch`). */
  vcompare(op: Comparator, left: ValueExpr, right: ValueExpr): R;
  vand(operands: readonly ValueExpr[]): R;
  vor(operands: readonly ValueExpr[]): R;
  vnot(operand: ValueExpr): R;
  cond(test: ValueExpr, then: ValueExpr, otherwise: ValueExpr): R;
  switch(branches: ReadonlyArray<{ when: ValueExpr; then: ValueExpr }>, otherwise: ValueExpr): R;
  /** A one-operand function (`lower`, `upper`, `toNumber`, `toInt`); see `applyFn` for its meaning. */
  fn(name: ValueFn, operand: ValueExpr, args: readonly JsonValue[]): R;
}

class Field implements ValueExpr {
  constructor(readonly path: string) {}
  evaluate(record: JsonObject): JsonValue {
    return getPath(record, this.path) ?? null;
  }
  serialize(): ValueNode {
    return { type: "field", path: this.path };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.field(this.path);
  }
}

class Lit implements ValueExpr {
  constructor(readonly value: JsonValue) {}
  evaluate(): JsonValue {
    return this.value;
  }
  serialize(): ValueNode {
    return { type: "lit", value: this.value };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.lit(this.value);
  }
}

class Arith implements ValueExpr {
  constructor(
    readonly op: ArithOp,
    readonly operands: readonly ValueExpr[]
  ) {}
  evaluate(record: JsonObject): JsonValue {
    const values = this.operands.map((operand) => operand.evaluate(record));
    const { op } = this;
    if (op === "&" || op === "|" || op === "^") return Number(values.map(bits).reduce((acc, value) => bitwise(op, acc, value)));
    return values.map(num).reduce((acc, value) => applyArith(op, acc, value));
  }
  serialize(): ValueNode {
    return { type: "arith", op: this.op, operands: this.operands.map((o) => o.serialize()) };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.arith(this.op, this.operands);
  }
}

class Neg implements ValueExpr {
  constructor(readonly operand: ValueExpr) {}
  evaluate(record: JsonObject): JsonValue {
    return -num(this.operand.evaluate(record));
  }
  serialize(): ValueNode {
    return { type: "neg", operand: this.operand.serialize() };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.neg(this.operand);
  }
}

class Concat implements ValueExpr {
  constructor(readonly operands: readonly ValueExpr[]) {}
  evaluate(record: JsonObject): JsonValue {
    let length = 0;
    const texts = this.operands.map((operand) => {
      const value = operand.evaluate(record);
      const text = isBigintKey(value) ? bigintOfKey(value).toString() : String(primitive(plain(value)) ?? "");
      checkLength((length += text.length));
      return text;
    });
    return texts.join("");
  }
  serialize(): ValueNode {
    return { type: "concat", operands: this.operands.map((o) => o.serialize()) };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.concat(this.operands);
  }
}

/**
 * A number read strictly from text: optional sign, digits with an optional fraction, an optional
 * exponent. No whitespace, hex, `Infinity` or empty string — what every engine reads the same way.
 */
export const NUMERIC_TEXT_SOURCE = "^[+-]?(\\d+(\\.\\d*)?|\\.\\d+)([eE][+-]?\\d+)?$";
const NUMERIC_TEXT = new RegExp(NUMERIC_TEXT_SOURCE);

/**
 * What an expression computes with where the store keeps a sortable key: the text of a `decimal()` ("12.30"), and the
 * number nearest to a `bigint()`. Any other value is itself.
 */
function plain(value: JsonValue | undefined): JsonValue | undefined {
  if (isBigintKey(value)) return Number(bigintOfKey(value));
  if (typeof (value as unknown) === "bigint") return Number(value); // `select()` evaluates over instances
  return isDecimalKey(value) ? decimalKeyText(value) : value;
}

/** The longest text a value expression makes, in UTF-16 units: more than any store is asked to hold in one field. */
const MAX_TEXT = 4 * 1024 * 1024;
/** The most text a sort, a group or a set computes for all its records together, and holds at once. */
const MAX_TEXTS = 256 * 1024 * 1024;

function tooLong(what: string, most: number, advice: string): ValidationError {
  return new ValidationError([{ message: `${what} more than ${most / 1024 / 1024} million characters of text: ${advice}.` }]);
}

function checkLength(length: number): void {
  if (length > MAX_TEXT) throw tooLong("A value expression would make", MAX_TEXT, "join or replace less");
}

/** The texts one sort or grouping holds, whatever number of expressions they are of. */
export class HeldTexts {
  private length = 0;
  add(length: number): void {
    if ((this.length += length) > MAX_TEXTS) {
      throw tooLong("The values of an expression take", MAX_TEXTS, "filter the records further, or compute shorter ones");
    }
  }
}

/**
 * `node`'s value for one record after another, for who holds the values of all of them until the last is read. A text
 * of the request in it (`concat(<1 MB>, field("uuid"))`) is there for each of them.
 */
export function valueReader(node: ValueNode, held: HeldTexts): (record: JsonObject) => JsonValue {
  const expr = parseValue(node);
  if (node.type === "field" || node.type === "lit") return (record) => expr.evaluate(record); // the record's own, or one for all
  return (record) => {
    const value = expr.evaluate(record);
    if (typeof value === "string") held.add(value.length);
    return value;
  };
}

/** Where in `text` the character `count` further than the one at `from` begins, in code points. */
function further(text: string, from: number, count: number): number {
  let at = from;
  for (; count > 0 && at < text.length; count--) at += text.codePointAt(at)! > 0xffff ? 2 : 1;
  return at;
}

/** `text` with each `find` replaced: its length is worked out before it is made. */
function replaced(text: string, find: string, by: string): string {
  const more = by.length - find.length;
  if (more > 0 && text.length * (by.length / find.length) > MAX_TEXT) {
    let length = text.length;
    for (let at = indexOfText(text, find); at >= 0; at = indexOfText(text, find, at + find.length)) checkLength((length += more));
  }
  return replaceText(text, find, by);
}

/**
 * The reference meaning of each `fn`. Text is counted and cut in code points, as every engine's own
 * functions do (`length`, `char_length`, `$strLenCP`): an emoji is one, not two UTF-16 units.
 */
export function applyFn(name: ValueFn, given: JsonValue | undefined, args: readonly JsonValue[] = []): JsonValue {
  const value = plain(given);
  switch (name) {
    case "length":
      if (typeof value !== "string") return null;
      let count = 0;
      for (let at = 0; at < value.length; count++) at = further(value, at, 1);
      return count;
    case "fold":
      if (typeof value !== "string") return null;
      const folded = foldText(value); // up to 18 characters of one
      if (folded.length > value.length) checkLength(folded.length);
      return folded;
    case "md5":
      return typeof value === "string" ? md5Hex(value) : null;
    case "substr": {
      if (typeof value !== "string") return null;
      const [start, count] = args as [number, number | undefined];
      const from = further(value, 0, start);
      return value.slice(from, count === undefined || count === null ? undefined : further(value, from, count));
    }
    case "replaceAll":
      return typeof value === "string" ? replaced(value, args[0] as string, args[1] as string) : null;
    case "lower":
      return typeof value === "string" ? asciiLower(value) : null;
    case "upper":
      return typeof value === "string" ? value.replace(/[a-z]+/g, (run) => run.toUpperCase()) : null;
    case "toNumber":
    case "toInt": {
      const n = typeof value === "number" ? value : typeof value === "string" && NUMERIC_TEXT.test(value) ? Number(value) : NaN;
      if (!Number.isFinite(n)) return null; // includes text past the double range ("1e400")
      // Text too small for a double ("1e-400", a nonzero mantissa read as 0) is out of range too.
      if (n === 0 && typeof value === "string" && /[1-9]/.test(value.split(/[eE]/)[0]!)) return null;
      return name === "toInt" ? Math.trunc(n) + 0 : n; // + 0: no -0
    }
  }
}

/**
 * A field of the outer record, inside an `existsIn` filter's own filter (`outer`). The repository
 * replaces it before anything evaluates or compiles the plan.
 */
class Outer implements ValueExpr {
  constructor(readonly path: string) {}
  evaluate(): JsonValue {
    throw new Error(`outer("${this.path}") is resolved by the repository, inside an existsIn filter.`);
  }
  serialize(): ValueNode {
    return { type: "outer", path: this.path };
  }
  compile<R>(): R {
    throw new Error(`outer("${this.path}") is resolved by the repository, inside an existsIn filter.`);
  }
}

/** An aggregate of another model's records that reference this one (`relatedCount`, …), resolved by the repository. */
class RelatedAggregate implements ValueExpr {
  constructor(readonly node: Extract<ValueNode, { type: "relatedAggregate" }>) {}
  evaluate(): JsonValue {
    throw new Error(`An aggregate of "${this.node.model}" is resolved by the repository before the query runs.`);
  }
  serialize(): ValueNode {
    return this.node;
  }
  compile<R>(): R {
    throw new Error(`An aggregate of "${this.node.model}" is resolved by the repository before the query runs.`);
  }
}

class Fn implements ValueExpr {
  constructor(
    readonly name: ValueFn,
    readonly operand: ValueExpr,
    readonly args: readonly JsonValue[] = []
  ) {
    checkFnArgs(name, args);
  }
  evaluate(record: JsonObject): JsonValue {
    return applyFn(this.name, this.operand.evaluate(record), this.args);
  }
  serialize(): ValueNode {
    return this.args.length ? { type: "fn", fn: this.name, operand: this.operand.serialize(), args: [...this.args] } : { type: "fn", fn: this.name, operand: this.operand.serialize() };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.fn(this.name, this.operand, this.args);
  }
}

class Coalesce implements ValueExpr {
  constructor(readonly operands: readonly ValueExpr[]) {}
  evaluate(record: JsonObject): JsonValue {
    for (const operand of this.operands) {
      const value = operand.evaluate(record);
      if (value !== null && value !== undefined) return value;
    }
    return null;
  }
  serialize(): ValueNode {
    return { type: "coalesce", operands: this.operands.map((o) => o.serialize()) };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.coalesce(this.operands);
  }
}

class DatePartExpr implements ValueExpr {
  constructor(
    readonly part: DatePart,
    readonly operand: ValueExpr,
    readonly timezone?: string
  ) {}
  evaluate(record: JsonObject): JsonValue {
    const value = this.operand.evaluate(record);
    if (value === null || value === undefined) return null; // absent/null → null (not epoch 0)
    // Dates are stored as epoch ms; over a hydrated instance the value may be a Date — coerce both.
    const ms = value instanceof Date ? value.getTime() : Number(primitive(plain(value)));
    if (!(Math.abs(ms) <= MAX_DATE)) return null;
    return zonedFields(ms, this.timezone)[this.part];
  }
  serialize(): ValueNode {
    return { type: "datepart", part: this.part, operand: this.operand.serialize(), timezone: this.timezone };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.datepart(this.part, this.operand, this.timezone);
  }
}

/** The farthest a JavaScript Date reaches from 1970, in milliseconds: a number past it is no date. */
export const MAX_DATE = 8.64e15;

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** The wall-clock fields of an epoch-ms instant. `dayOfWeek` is 1 (Sunday)–7, matching Mongo. */
export interface ZonedFields {
  year: number;
  month: number;
  dayOfMonth: number;
  dayOfWeek: number;
  hour: number;
  minute: number;
  second: number;
}

/** An offset from UTC. Mongo reads one, and so does `Intl` in newer runtimes. */
const OFFSET = /^[+-](?:[01]\d|2[0-3])(?::?[0-5]\d)?$/;
const timezoneNames = new Map<string, string | null>();

/** The name `Intl` has for `timezone` ("Europe/Berlin" for "europe/berlin"); `null` for one it doesn't know. */
export function timezoneName(timezone: string): string | null {
  if (timezone.length > 100) return null; // none is as long, and a thousand of a client's would be kept below
  let name = timezoneNames.get(timezone);
  if (name !== undefined) return name;
  try {
    name = new Intl.DateTimeFormat("en-US", { timeZone: timezone }).resolvedOptions().timeZone;
  } catch {
    name = null;
  }
  if (timezoneNames.size < 1000) timezoneNames.set(timezone, name); // the names come from clients, too
  return name;
}

/**
 * Refuse a timezone there is none of, whatever the records hold: evaluated in memory, a date expression would fail
 * over the first record with a date, and answer where there is none.
 */
export function checkTimezone(timezone: string | null | undefined): void {
  if (!timezone || OFFSET.test(timezone) || timezoneName(timezone) !== null) return;
  // A runtime that knows of none (some phones' JavaScript) can still ask a server.
  if (timezoneName("Europe/Berlin") === null) return;
  throw new TypeError(`Unknown timezone ${JSON.stringify(String(timezone).slice(0, 60))}: name one of the IANA database ("Europe/Berlin", "UTC").`);
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/**
 * Remembers `value` by a timezone's name. The names come from clients, too: a full map starts over, for one that took no
 * more would leave it to whoever filled it that the timezones of everybody else are made anew for each record.
 */
function keep<T>(known: Map<string, T>, timezone: string, value: T): void {
  if (known.size >= 1_000) known.clear();
  known.set(timezone, value);
}

/** The formatter of a timezone's dates: kept, since making one takes ten times as long as using it, for each record. */
function formatterOf(timezone: string): Intl.DateTimeFormat {
  const kept = formatters.get(timezone);
  if (kept) return kept;
  checkTimezone(timezone);
  const made = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
  keep(formatters, timezone, made);
  return made;
}

/**
 * Decompose an epoch-ms instant into wall-clock fields, in an IANA `timezone` when given (DST-aware,
 * via `Intl`) or UTC otherwise. This is the single source of truth for `datePart`/`dateToString`, so a
 * timezone shifts day/hour boundaries consistently everywhere the reference runs.
 */
export function zonedFields(ms: number, timezone?: string): ZonedFields {
  if (!timezone) {
    const d = new Date(ms);
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      dayOfMonth: d.getUTCDate(),
      dayOfWeek: d.getUTCDay() + 1,
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds()
    };
  }
  const parts: Record<string, string> = {};
  const fmt = formatterOf(timezone);
  for (const p of fmt.formatToParts(new Date(ms))) if (p.type !== "literal") parts[p.type] = p.value;
  const year = Number(parts.year);
  const month = Number(parts.month);
  const dayOfMonth = Number(parts.day);
  // day-of-week from the *zoned* Y/M/D (build a UTC date from those fields, then read its weekday).
  const dayOfWeek = new Date(Date.UTC(year, month - 1, dayOfMonth)).getUTCDay() + 1;
  return {
    year,
    month,
    dayOfMonth,
    dayOfWeek,
    hour: parts.hour === "24" ? 0 : Number(parts.hour), // some ICU builds emit "24" for midnight
    minute: Number(parts.minute),
    second: Number(parts.second)
  };
}

/** Render the supported `strftime`/`$dateToString` tokens of `format` against a (zoned) date. */
export function formatDate(date: Date, format: string, timezone?: string): string {
  const f = zonedFields(date.getTime(), timezone);
  return format.replace(/%[%YmdHMS]/g, (token) => {
    switch (token) {
      case "%%":
        return "%";
      case "%Y":
        return String(f.year).padStart(4, "0");
      case "%m":
        return pad2(f.month);
      case "%d":
        return pad2(f.dayOfMonth);
      case "%H":
        return pad2(f.hour);
      case "%M":
        return pad2(f.minute);
      case "%S":
        return pad2(f.second);
      default:
        return token;
    }
  });
}

class DateToStringExpr implements ValueExpr {
  constructor(
    readonly format: string,
    readonly operand: ValueExpr,
    readonly timezone?: string
  ) {}
  evaluate(record: JsonObject): JsonValue {
    const value = this.operand.evaluate(record);
    if (value === null || value === undefined) return null;
    const ms = value instanceof Date ? value.getTime() : Number(primitive(plain(value)));
    if (!(Math.abs(ms) <= MAX_DATE)) return null;
    return formatDate(new Date(ms), this.format, this.timezone);
  }
  serialize(): ValueNode {
    return { type: "datestring", format: this.format, operand: this.operand.serialize(), timezone: this.timezone };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.datestring(this.format, this.operand, this.timezone);
  }
}

/** Whether a value counts as true for `cond`/`switch` (matches Mongo: false/null/0/missing → false). */
function truthy(value: JsonValue): boolean {
  return value !== false && value !== null && value !== undefined && value !== 0;
}

class VCompare implements ValueExpr {
  constructor(
    readonly op: Comparator,
    readonly left: ValueExpr,
    readonly right: ValueExpr
  ) {}
  evaluate(record: JsonObject): JsonValue {
    return compareJson(this.left.evaluate(record), this.op, this.right.evaluate(record));
  }
  serialize(): ValueNode {
    return { type: "vcompare", op: this.op, left: this.left.serialize(), right: this.right.serialize() };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.vcompare(this.op, this.left, this.right);
  }
}

class VAnd implements ValueExpr {
  constructor(readonly operands: readonly ValueExpr[]) {}
  evaluate(record: JsonObject): JsonValue {
    return this.operands.every((operand) => truthy(operand.evaluate(record)));
  }
  serialize(): ValueNode {
    return { type: "vand", operands: this.operands.map((o) => o.serialize()) };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.vand(this.operands);
  }
}

class VOr implements ValueExpr {
  constructor(readonly operands: readonly ValueExpr[]) {}
  evaluate(record: JsonObject): JsonValue {
    return this.operands.some((operand) => truthy(operand.evaluate(record)));
  }
  serialize(): ValueNode {
    return { type: "vor", operands: this.operands.map((o) => o.serialize()) };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.vor(this.operands);
  }
}

class VNot implements ValueExpr {
  constructor(readonly operand: ValueExpr) {}
  evaluate(record: JsonObject): JsonValue {
    return !truthy(this.operand.evaluate(record));
  }
  serialize(): ValueNode {
    return { type: "vnot", operand: this.operand.serialize() };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.vnot(this.operand);
  }
}

class Cond implements ValueExpr {
  constructor(
    readonly test: ValueExpr,
    readonly then: ValueExpr,
    readonly otherwise: ValueExpr
  ) {}
  evaluate(record: JsonObject): JsonValue {
    return truthy(this.test.evaluate(record)) ? this.then.evaluate(record) : this.otherwise.evaluate(record);
  }
  serialize(): ValueNode {
    return { type: "cond", test: this.test.serialize(), then: this.then.serialize(), otherwise: this.otherwise.serialize() };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.cond(this.test, this.then, this.otherwise);
  }
}

class Switch implements ValueExpr {
  constructor(
    readonly branches: ReadonlyArray<{ when: ValueExpr; then: ValueExpr }>,
    readonly otherwise: ValueExpr
  ) {}
  evaluate(record: JsonObject): JsonValue {
    for (const branch of this.branches) {
      if (truthy(branch.when.evaluate(record))) return branch.then.evaluate(record);
    }
    return this.otherwise.evaluate(record);
  }
  serialize(): ValueNode {
    return {
      type: "switch",
      branches: this.branches.map((b) => ({ when: b.when.serialize(), then: b.then.serialize() })),
      otherwise: this.otherwise.serialize()
    };
  }
  compile<R>(visitor: ValueVisitor<R>): R {
    return visitor.switch(this.branches, this.otherwise);
  }
}

// --- builders -------------------------------------------------------------------------------

/** Anything usable where a value expression is expected: an expression, or a raw literal. */
/** A value-expression operand: an expression, a JSON literal, or a `Date` (its epoch ms, as a `date()` field stores it). */
export type ValueInput = ValueExpr | JsonValue | Date | bigint;

export function isValueExpr(value: unknown): value is ValueExpr {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ValueExpr).evaluate === "function" &&
    typeof (value as ValueExpr).compile === "function"
  );
}

export function toValueExpr(input: ValueInput): ValueExpr {
  if (input instanceof Date) return new Lit(input.getTime());
  if (typeof input === "bigint") return new Lit(bigintKey(input));
  return isValueExpr(input) ? input : new Lit(input);
}

export const field = (path: string): ValueExpr => new Field(path);
export const lit = (value: JsonValue | Date | bigint): ValueExpr =>
  new Lit(value instanceof Date ? value.getTime() : typeof value === "bigint" ? bigintKey(value) : value);
export const add = (...inputs: ValueInput[]): ValueExpr => new Arith("+", inputs.map(toValueExpr));
export const sub = (a: ValueInput, b: ValueInput): ValueExpr => new Arith("-", [toValueExpr(a), toValueExpr(b)]);
export const mul = (...inputs: ValueInput[]): ValueExpr => new Arith("*", inputs.map(toValueExpr));
export const div = (a: ValueInput, b: ValueInput): ValueExpr => new Arith("/", [toValueExpr(a), toValueExpr(b)]);
export const mod = (a: ValueInput, b: ValueInput): ValueExpr => new Arith("%", [toValueExpr(a), toValueExpr(b)]);
/**
 * Bitwise AND / OR / XOR of the operands as signed 64-bit integers (each truncated toward zero; null
 * reads as 0, as in arithmetic) — flags packed into an integer: `eq(bitAnd(field("flags"), 4), 4)`, or
 * `hasFlags("flags", 4)`. Pushed down on every engine (Mongo needs 6.3 or later for `$bitAnd`).
 */
export const bitAnd = (...inputs: ValueInput[]): ValueExpr => new Arith("&", inputs.map(toValueExpr));
export const bitOr = (...inputs: ValueInput[]): ValueExpr => new Arith("|", inputs.map(toValueExpr));
export const bitXor = (...inputs: ValueInput[]): ValueExpr => new Arith("^", inputs.map(toValueExpr));
export const neg = (a: ValueInput): ValueExpr => new Neg(toValueExpr(a));
export const concat = (...inputs: ValueInput[]): ValueExpr => new Concat(inputs.map(toValueExpr));
export const coalesce = (...inputs: ValueInput[]): ValueExpr => new Coalesce(inputs.map(toValueExpr));
/**
 * Text with A–Z folded to a–z — `cmp(lower(field("email")), "=", "ann@example.com")`. ASCII only, as
 * `includesText(…, { caseInsensitive: true })` folds: `"Ä"` stays `"Ä"`. Anything but text is null.
 */
export const lower = (operand: ValueInput): ValueExpr => new Fn("lower", toValueExpr(operand));
/** Text with a–z folded to A–Z (ASCII only, as `lower`). Anything but text is null. */
export const upper = (operand: ValueInput): ValueExpr => new Fn("upper", toValueExpr(operand));
/**
 * A number from a number or numeric text (`"12"`, `"-1.5"`, `"2e3"`), else null — for values stored
 * as text (EAV attributes, custom fields). Strict: `" 12"`, `"12abc"`, `"0x1f"` and `""` are null.
 */
export const toNumber = (operand: ValueInput): ValueExpr => new Fn("toNumber", toValueExpr(operand));
/** `toNumber`, truncated toward zero: `toInt("-2.7")` is -2. */
export const toInt = (operand: ValueInput): ValueExpr => new Fn("toInt", toValueExpr(operand));
/**
 * Text with case, accents and compatibility forms dropped, for matching as people read it —
 * `eq(fold(field("name")), fold("Zoe"))` finds "Zoë", "ZOE" and "Ｚｏｅ". Unicode-wide (NFKD, combining
 * marks removed, then lowercased), unlike the ASCII-only `lower`. No engine computes this alike, so a
 * filter, sort or group key over it runs in memory over the rows the rest of the query reads; the
 * other conditions still narrow those rows in the store. Anything but text is null.
 */
export const fold = (operand: ValueInput): ValueExpr => new Fn("fold", toValueExpr(operand));

/**
 * The MD5 of text's UTF-8 bytes, as 32 lowercase hex digits (Postgres `md5`, MySQL `MD5`) — for the keys
 * and fingerprints legacy schemas store, not for security. Pushed down on Postgres and MySQL; computed in
 * memory elsewhere. Anything but text is null.
 */
export const md5 = (operand: ValueInput): ValueExpr => new Fn("md5", toValueExpr(operand));

/** The number of characters (code points) in text — `strLen(field("title"))`; anything but text is null. */
export const strLen = (operand: ValueInput): ValueExpr => new Fn("length", toValueExpr(operand));
/**
 * `count` characters of text from `start` (0-based, in code points), or to the end without `count` —
 * `substr(field("sku"), 0, 3)`. Past the end it is shorter, or empty; anything but text is null.
 */
export const substr = (operand: ValueInput, start: number, count?: number): ValueExpr =>
  new Fn("substr", toValueExpr(operand), count === undefined ? [start] : [start, count]);
/** Text with every occurrence of `find` replaced by `replacement`, matched exactly (case-sensitive); anything but text is null. */
export const replaceAll = (operand: ValueInput, find: string, replacement: string): ValueExpr =>
  new Fn("replaceAll", toValueExpr(operand), [find, replacement]);

/** Refuse a function's literal arguments that no engine reads alike. */
export function checkFnArgs(name: ValueFn, args: readonly JsonValue[]): void {
  const count = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (name === "substr") {
    if (!(args.length === 1 || args.length === 2) || !args.every(count)) {
      throw new TypeError("substr(value, start, count?): start and count must be non-negative integers.");
    }
  } else if (name === "replaceAll") {
    if (args.length !== 2 || typeof args[0] !== "string" || typeof args[1] !== "string" || args[0] === "") {
      throw new TypeError("replaceAll(value, find, replacement): find must be non-empty text, and replacement text.");
    }
  } else if (args.length) {
    throw new TypeError(`${name}() takes no arguments besides its value.`);
  }
}

/**
 * Extract a date component (`year`, `month`, …) from an epoch-ms value expression. UTC by default;
 * pass an IANA `timezone` (e.g. `"Europe/Berlin"`) to bucket by local wall-clock time (DST-aware).
 * A timezone runs on the in-memory reference and pushes down natively on Mongo; the SQL backends
 * (SQLite, Postgres, MySQL) reduce a zoned date part in memory.
 */
export const datePart = (part: DatePart, operand: ValueInput, timezone?: string): ValueExpr =>
  new DatePartExpr(part, toValueExpr(operand), timezone);
export const year = (operand: ValueInput, timezone?: string): ValueExpr => datePart("year", operand, timezone);
export const month = (operand: ValueInput, timezone?: string): ValueExpr => datePart("month", operand, timezone);
export const dayOfMonth = (operand: ValueInput, timezone?: string): ValueExpr => datePart("dayOfMonth", operand, timezone);
export const dayOfWeek = (operand: ValueInput, timezone?: string): ValueExpr => datePart("dayOfWeek", operand, timezone);
export const hour = (operand: ValueInput, timezone?: string): ValueExpr => datePart("hour", operand, timezone);
/** Format an epoch-ms date — `dateToString(field("createdAt"), "%Y-%m-%d")`. Tokens: `%Y %m %d %H %M %S %%`. Optional IANA `timezone`. */
export const dateToString = (operand: ValueInput, format: string, timezone?: string): ValueExpr =>
  new DateToStringExpr(format, toValueExpr(operand), timezone);

// Boolean-valued builders + conditionals (for `cond`/`switch`). `cmp` is the value-level peer of the
// filter comparators; `allOf`/`anyOf`/`negate` combine conditions; named so they don't shadow the
// filter-level `and`/`or`/`not`.
/** Boolean comparison of two values — `cmp(field("level"), "=", "beginner")`. */
export const cmp = (left: ValueInput, op: Comparator, right: ValueInput): ValueExpr =>
  new VCompare(op, toValueExpr(left), toValueExpr(right));
export const allOf = (...conditions: ValueInput[]): ValueExpr => new VAnd(conditions.map(toValueExpr));
export const anyOf = (...conditions: ValueInput[]): ValueExpr => new VOr(conditions.map(toValueExpr));
export const negate = (condition: ValueInput): ValueExpr => new VNot(toValueExpr(condition));
/** If `test` is truthy yield `then`, else `otherwise` — `cond(cmp(field("n"), ">", 0), 1, 0)`. */
export const cond = (test: ValueInput, then: ValueInput, otherwise: ValueInput): ValueExpr =>
  new Cond(toValueExpr(test), toValueExpr(then), toValueExpr(otherwise));
/** First matching branch's value, else `otherwise` — `switchExpr([[cond1, v1], [cond2, v2]], dflt)`. */
export const switchExpr = (
  branches: ReadonlyArray<[when: ValueInput, then: ValueInput]>,
  otherwise: ValueInput
): ValueExpr =>
  new Switch(
    branches.map(([when, then]) => ({ when: toValueExpr(when), then: toValueExpr(then) })),
    toValueExpr(otherwise)
  );

/**
 * The outer record's field `path`, in the filter of an `existsIn` — a correlated subquery:
 * `existsIn("topic_users", { id: "topic_id" }, compare(field("last_read"), "<", outer("highest_post_number")))` is
 * the topics with a row whose `last_read` is below the topic's own `highest_post_number`. A conjunct that
 * reads `outer(…)` may only compare value expressions (`compare(field(…), "<", outer(…))` and the like); the
 * repository reads the other model's rows and puts their values into it.
 */
export const outer = (path: string): ValueExpr => new Outer(path);

/** On whom a related aggregate is taken: `{ thisField: otherField }`, and which of the other model's records. */
export interface RelatedOn {
  on: Record<string, string>;
  where?: Expression;
}

function relatedAggregate(op: "count" | "sum" | "min" | "max", model: string, options: RelatedOn, value?: ValueInput): ValueExpr {
  const pairs = Object.entries(options.on);
  if (pairs.length !== 1) throw new Error(`An aggregate of "${model}": \`on\` names exactly one pair of fields, { thisField: otherField }.`);
  const [local, remote] = pairs[0]!;
  return new RelatedAggregate({
    type: "relatedAggregate",
    model,
    local,
    remote,
    op,
    ...(value === undefined ? {} : { value: toValueExpr(value).serialize() }),
    where: options.where?.serialize() ?? { type: "all" }
  });
}

/**
 * How many records of `model` reference this one (`{ on: { thisField: otherField }, where? }`) — to sort by
 * (`sort(relatedCount("posts_tags", { on: { uuid: "tag_id" } }), { descending: true })`) or compare in a
 * filter. The repository counts them per value (one grouped query on `model`) and replaces it with a
 * `switch` over this field, so sorting and paging still happen in the store. 0 where none does.
 */
export const relatedCount = (model: string, options: RelatedOn): ValueExpr => relatedAggregate("count", model, options);
/** The sum of `value` over the records of `model` that reference this one (0 where none does); see `relatedCount`. */
export const relatedSum = (model: string, value: ValueInput, options: RelatedOn): ValueExpr => relatedAggregate("sum", model, options, value);
/** The least `value` over the records of `model` that reference this one (null where none does); see `relatedCount`. */
export const relatedMin = (model: string, value: ValueInput, options: RelatedOn): ValueExpr => relatedAggregate("min", model, options, value);
/** The greatest `value` over the records of `model` that reference this one (null where none does); see `relatedCount`. */
export const relatedMax = (model: string, value: ValueInput, options: RelatedOn): ValueExpr => relatedAggregate("max", model, options, value);

/** The node each expression was parsed from. */
const sources = new WeakMap<ValueExpr, ValueNode>();

/**
 * `expr` as a node, the one it was parsed from where it was: `serialize()` makes a new one with all that is in it, which
 * a compiler that asks at each level, and keeps it until it is done with the levels below, has no memory for.
 */
export const nodeOf = (expr: ValueExpr): ValueNode => sources.get(expr) ?? expr.serialize();

/** Rehydrate a value expression from its serialized node (used by `Expression.parse`). */
export function parseValue(node: ValueNode): ValueExpr {
  const expr = parsed(node);
  sources.set(expr, node);
  return expr;
}

function parsed(node: ValueNode): ValueExpr {
  switch (node.type) {
    case "outer":
      return new Outer(node.path);
    case "relatedAggregate":
      return new RelatedAggregate(node);
    case "field":
      return new Field(node.path);
    case "lit":
      return new Lit(node.value);
    case "arith":
      return new Arith(node.op, node.operands.map(parseValue));
    case "neg":
      return new Neg(parseValue(node.operand));
    case "concat":
      return new Concat(node.operands.map(parseValue));
    case "coalesce":
      return new Coalesce(node.operands.map(parseValue));
    case "datepart":
      return new DatePartExpr(node.part, parseValue(node.operand), node.timezone);
    case "datestring":
      return new DateToStringExpr(node.format, parseValue(node.operand), node.timezone);
    case "vcompare":
      return new VCompare(node.op, parseValue(node.left), parseValue(node.right));
    case "vand":
      return new VAnd(node.operands.map(parseValue));
    case "vor":
      return new VOr(node.operands.map(parseValue));
    case "vnot":
      return new VNot(parseValue(node.operand));
    case "cond":
      return new Cond(parseValue(node.test), parseValue(node.then), parseValue(node.otherwise));
    case "switch":
      return new Switch(
        node.branches.map((b) => ({ when: parseValue(b.when), then: parseValue(b.then) })),
        parseValue(node.otherwise)
      );
    case "fn":
      return new Fn(node.fn, parseValue(node.operand), node.args ?? []);
  }
}

function num(value: JsonValue): number {
  const n = typeof value === "number" ? value : Number(primitive(plain(value)));
  return Number.isFinite(n) ? n : 0;
}

function applyArith(op: Exclude<ArithOp, "&" | "|" | "^">, a: number, b: number): number {
  switch (op) {
    case "+":
      return a + b;
    case "-":
      return a - b;
    case "*":
      return a * b;
    case "/":
      return b === 0 ? 0 : a / b;
    case "%":
      return b === 0 ? 0 : a % b;
    default:
      throw new Error(`Unknown arithmetic operator ${JSON.stringify(op)}.`); // in a plan from a client
  }
}

/** An operand of a bitwise operator: a signed 64-bit integer, a number truncated toward zero. */
function bits(value: JsonValue): bigint {
  return BigInt.asIntN(64, isBigintKey(value) ? bigintOfKey(value) : typeof (value as unknown) === "bigint" ? BigInt(value as never) : BigInt(Math.trunc(num(value))));
}

/**
 * A bitwise operator over two signed 64-bit integers, as SQL's `BIGINT` operators compute it (JS `&` would cut
 * them to 32 bits). A result past ±2^53 loses precision as a number, like any other arithmetic here.
 */
function bitwise(op: "&" | "|" | "^", x: bigint, y: bigint): bigint {
  return BigInt.asIntN(64, op === "&" ? x & y : op === "|" ? x | y : x ^ y);
}
