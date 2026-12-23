import { bigintKey, bigintOfKey, isBigintKey } from "../core/bigint.ts";
import { isPlain } from "../core/copy.ts";
import { decimalKey, decimalOfKey, decimalUnits, isDecimalKey } from "../core/decimal.ts";
import type { JsonObject, JsonValue } from "../core/types.ts";
import type { PatchOp } from "../core/Backend.ts";
import type { ValueNode } from "../core/QueryPlan.ts";
import { isValueExpr, parseValue, type ValueExpr, type ValueInput } from "../expressions/values.ts";
import { ValidationError } from "../properties/schema.ts";

/**
 * What the builders below put on the ops they make, and no JSON can carry: a value from a request that has an op's shape
 * (`{ kind: "inc", by: 1000 }`) is told by it from an op. (`Symbol.for`, for two copies of the library in one program.)
 */
const MADE = Symbol.for("object-repository.patchOp");

/** Not enumerable: an op looks, compares and is written as JSON as it did without. */
const made = (op: PatchOp): PatchOp => Object.defineProperty(op, MADE, { value: true });

/** Field mutations for `Repository.patch` — a value (or value expression) is shorthand for `set`. */
export type PatchSpec = Record<string, PatchOp | ValueInput>;

/**
 * A **typed** patch spec over the model `T`: each key must be one of the model's fields, and a raw
 * value must match the field's type. A `PatchOp` (`inc(1)`/`set(…)`) or a computed `ValueExpr`
 * (`mul(field("price"), field("qty"))`) is also accepted — but a *bare* value must be `T[K]`, so a
 * field typo or a wrong-typed value is a build error. The type-safe form of `PatchSpec`.
 */
export type PatchSpecFor<T> = {
  [K in keyof T]?: T[K] | PatchOp | ValueExpr;
};

/**
 * Set a field to a value, or to a *computed* value expression evaluated server-side —
 * `set(mul(field("price"), field("qty")))` or `set(cond(...))`.
 */
export const set = (value: ValueInput): PatchOp =>
  // A literal (a `Date` for a `date()` field included) is encoded by the field's property when the patch runs.
  made(isValueExpr(value) ? { kind: "setExpr", value: value.serialize() } : { kind: "set", value: value as JsonValue });
/** Remove a field (Mongo `$unset` / SQL `json_remove`). */
export const unset = (): PatchOp => made({ kind: "unset" });
/** Atomically add to a numeric field. */
/**
 * Atomically add to a numeric field: a number, a bigint (on a \`bigint()\` field), or an amount as text
 * (\`inc("0.20")\`, on a \`decimal()\` field — read at that field's scale).
 */
export const inc = (by: number | bigint | string): PatchOp => made({ kind: "inc", by: typeof by === "bigint" ? bigintKey(by) : by });
/** Atomically multiply a numeric field. */
export const mul = (by: number | bigint): PatchOp => made({ kind: "mul", by: typeof by === "bigint" ? bigintKey(by) : by });
/** Append values to an array field (Mongo `$push`). */
export const push = (...values: JsonValue[]): PatchOp => made({ kind: "push", values });
/** Append values not already present (Mongo `$addToSet`). */
export const addToSet = (...values: JsonValue[]): PatchOp => made({ kind: "addToSet", values });
/** Remove every element equal to any of `values` (Mongo `$pullAll`). */
export const pull = (...values: JsonValue[]): PatchOp => made({ kind: "pull", values });

/** The builder of each kind of op. */
const BUILDERS: Record<PatchOp["kind"], string> = {
  set: "set",
  setExpr: "set",
  unset: "unset",
  inc: "inc",
  mul: "mul",
  push: "push",
  addToSet: "addToSet",
  pull: "pull"
};

/**
 * Whether `value`, given for `field`, is an op a builder made. An object of an op's shape that none has made is refused:
 * taken for the op, a request's JSON could add to a field or copy a hidden one into it; stored as it is, an op written by
 * hand would be, without a word.
 */
function isPatchOp(field: string, value: unknown): value is PatchOp {
  if (typeof value !== "object" || value === null) return false;
  if ((value as { [MADE]?: unknown })[MADE] === true) return true;
  const { kind } = value as { kind?: unknown };
  if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(BUILDERS, kind)) return false;
  const build = `build the op with ${BUILDERS[kind as PatchOp["kind"]]}(), or write set(value) to store it as it is.`;
  throw new ValidationError([{ message: `${field}: an object with kind "${kind}" was given as a value: ${build}`, path: [field] }]);
}

/** Value equality for array ops — `===` for scalars, structural for objects/arrays. Also used for
 *  dirty-field diffing (`Repository.changedFields`), where a field may be absent on either side. */
export function sameValue(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  return isAlike(a, b) ?? comparable(a) === comparable(b);
}

/**
 * Whether two values have the same JSON, as far as going through them side by side tells; `undefined` where it doesn't (NaN is
 * null in JSON, and an undefined field isn't there). A save compares each field of its record several times, almost all with
 * their equals: to write a document of 100 KB out twice for each would take most of the time of storing its new title.
 */
function isAlike(a: unknown, b: unknown, depth = 0): boolean | undefined {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return isPlainScalar(a) && isPlainScalar(b) ? false : undefined;
  }
  if (depth > MAX_DEPTH) return undefined;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      const alike = isAlike(a[i], b[i], depth + 1);
      if (!alike) return alike;
    }
    return true;
  }
  if (!isPlain(a) || !isPlain(b)) return undefined;
  const names = Object.keys(a);
  const others = Object.keys(b);
  if (names.length !== others.length) return undefined;
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    const alike = name === others[i] ? isAlike((a as JsonObject)[name], (b as JsonObject)[name], depth + 1) : undefined;
    if (!alike) return alike;
  }
  return true;
}

/** How deep `isAlike` goes. JSON goes deeper before it runs out of stack. */
const MAX_DEPTH = 200;

/** Whether nothing but itself has the JSON of `value`. */
const isPlainScalar = (value: unknown): boolean =>
  value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));

function comparable(value: JsonValue | undefined): string | undefined {
  try {
    return JSON.stringify(value);
  } catch {
    // A bigint inside it, which has no JSON: Mongo's driver returns a 64-bit integer as one with `useBigInt64`.
    return JSON.stringify(value, (_key, part: unknown) => (typeof part === "bigint" ? `${part}n` : part));
  }
}

/**
 * Normalize a patch spec: bare value expressions become `setExpr`, other bare values become `set`.
 * An object that only has the shape of an op is refused (`isPatchOp`).
 * Accepts the typed `PatchSpecFor<T>` too (whose optional fields admit `undefined`) — an `undefined`
 * value means "field omitted" and is skipped, so `{ name: maybe }` with `maybe === undefined` is a no-op.
 */
export function normalizePatch(spec: PatchSpec | PatchSpecFor<unknown>): Record<string, PatchOp> {
  const ops: Record<string, PatchOp> = {};
  for (const [field, value] of Object.entries(spec)) {
    if (value === undefined) continue;
    // As a step of the way it is the prototype of every object in the process, which a value would be written into.
    if (field.split(".").includes("__proto__")) {
      throw new ValidationError([{ message: `"${field}" can't be patched: "__proto__" names no field.`, path: [field] }]);
    }
    ops[field] = isPatchOp(field, value) ? value : set(value);
  }
  return ops;
}

/**
 * Apply patch ops to a record in memory (the read-modify-write fallback). Computed/relative ops
 * (`setExpr`, `inc`, `mul`) read the *pre-patch* record via a snapshot, so a patch where one field
 * is derived from another sees the original values — matching SQL `UPDATE ... SET` and a single
 * Mongo `$set` stage.
 */
export function applyPatch(record: JsonObject, ops: Record<string, PatchOp>): void {
  const before = { ...record };
  for (const [field, op] of Object.entries(ops)) {
    switch (op.kind) {
      case "set":
        record[field] = op.value;
        break;
      case "setExpr":
        record[field] = parseValue(op.value).evaluate(before);
        break;
      case "unset":
        delete record[field];
        break;
      case "inc":
        record[field] = decimalMath(before[field], op.by)
          ? decimalSum(before[field], op.by as string)
          : bigintMath(before[field], op.by) ? bigintKey(bigintOf(before[field]) + bigintOf(op.by)) : toNumber(before[field]) + Number(op.by);
        break;
      case "mul":
        record[field] = isDecimalKey(before[field] as unknown)
          ? decimalProduct(before[field] as string, op.by)
          : bigintMath(before[field], op.by) ? bigintKey(bigintOf(before[field]) * bigintOf(op.by)) : toNumber(before[field]) * Number(op.by);
        break;
      case "push":
        record[field] = [...asArray(before[field]), ...op.values];
        break;
      case "addToSet": {
        // Told apart by what `sameValue` compares, so that many values onto a long array aren't each held to each.
        const next = asArray(before[field]);
        const held = new Set(next.map(comparable));
        for (const value of op.values) {
          if (!held.has(comparable(value))) next.push(value);
          held.add(comparable(value));
        }
        record[field] = next;
        break;
      }
      case "pull": {
        const pulled = new Set(op.values.map(comparable));
        record[field] = asArray(before[field]).filter((value) => !pulled.has(comparable(value)));
        break;
      }
    }
  }
}

/** What a computed patch value can be at run time, as far as the expression alone tells. */
export type ValueKind = "integer" | "number" | "string" | "boolean" | "null";

/**
 * The kinds of value a computed patch op (`setExpr`, `inc`, `mul`) can write into `target`, judged from
 * the expression and the kinds of the fields it reads (`fieldKinds`, `undefined` for a field it can't
 * vouch for). `undefined` when it can't be told: an unknown field, or an operand of a kind the stores
 * don't compute alike — Mongo refuses `$add` of a boolean or `$concat` of a number, SQLite compares to
 * 1/0 where the reference yields `true`/`false`. `"integer"` is a whole number, `"number"` any finite one.
 *
 * Used to keep a patch on the store's atomic native update only when its result is sure to pass the
 * field's validation (see `Repository.nativePatchable`); anything else is computed and checked in JS.
 */
export function patchValueKinds(
  target: string,
  op: PatchOp,
  fieldKinds: (path: string) => ReadonlySet<ValueKind> | undefined
): ReadonlySet<ValueKind> | undefined {
  if (op.kind === "inc" || op.kind === "mul") {
    const node: ValueNode = { type: "arith", op: op.kind === "inc" ? "+" : "*", operands: [{ type: "field", path: target }, { type: "lit", value: op.by }] };
    return valueKinds(node, fieldKinds);
  }
  return op.kind === "setExpr" ? valueKinds(op.value, fieldKinds) : undefined;
}

function valueKinds(node: ValueNode, fieldKinds: (path: string) => ReadonlySet<ValueKind> | undefined): Set<ValueKind> | undefined {
  const all = (nodes: readonly ValueNode[]): Set<ValueKind> | undefined => {
    const union = new Set<ValueKind>();
    for (const child of nodes) {
      const kinds = valueKinds(child, fieldKinds);
      if (!kinds) return undefined;
      for (const kind of kinds) union.add(kind);
    }
    return union;
  };
  const within = (kinds: Set<ValueKind> | undefined, allowed: readonly ValueKind[]): boolean =>
    kinds !== undefined && [...kinds].every((kind) => allowed.includes(kind));
  switch (node.type) {
    case "field": {
      const kinds = fieldKinds(node.path);
      return kinds ? new Set([...kinds, "null"]) : undefined; // any field may be absent
    }
    case "lit": {
      const value = node.value;
      if (value === null) return new Set(["null"]);
      // An unsafe integer literal is no `integer()` value (it fails the field's validation): a "number".
      if (typeof value === "number") return new Set([Number.isSafeInteger(value) ? "integer" : "number"]);
      if (typeof value === "string") return new Set(["string"]);
      if (typeof value === "boolean") return new Set(["boolean"]);
      return undefined;
    }
    case "arith":
    case "neg": {
      // A null operand counts as 0 on every engine; a division (or a fraction anywhere) may leave one.
      const operands = all(node.type === "arith" ? node.operands : [node.operand]);
      if (within(operands, ["integer", "null"]) && (node.type === "neg" || node.op !== "/")) return new Set(["integer"]);
      return within(operands, ["integer", "number", "null"]) ? new Set(["number"]) : undefined;
    }
    case "concat":
      return within(all(node.operands), ["string", "null"]) ? new Set(["string"]) : undefined;
    case "coalesce":
      return all(node.operands);
    case "cond":
      return all([node.then, node.otherwise]);
    case "switch":
      return all([...node.branches.map((branch) => branch.then), node.otherwise]);
    case "datepart":
      return new Set(["integer", "null"]);
    case "datestring":
      return new Set(["string", "null"]);
    case "fn":
      if (node.fn === "toInt" || node.fn === "length") return new Set(["integer", "null"]);
      if (node.fn === "md5" || node.fn === "fold") return new Set(["string", "null"]);
      return new Set([node.fn === "toNumber" ? "number" : "string", "null"]);
    case "vcompare":
    case "vand":
    case "vor":
    case "vnot":
      return new Set(["boolean"]);
  }
}

function asArray(value: JsonValue | undefined): JsonValue[] {
  return Array.isArray(value) ? [...value] : [];
}

function toNumber(value: JsonValue | undefined): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Whether an `inc`/`mul` is 64-bit integer arithmetic: on a `bigint()` key, or by one (`core/bigint.ts`). */
function bigintMath(before: JsonValue | undefined, by: number | string): boolean {
  return typeof by === "string" || isBigintKey(before as unknown);
}

/** A value of 64-bit integer arithmetic as a bigint: a key, a missing value (0), or an integer number. */
function bigintOf(value: JsonValue | undefined | number | string): bigint {
  if (value === null || value === undefined) return 0n;
  if (isBigintKey(value as unknown)) return bigintOfKey(value as string);
  if (typeof value === "number" && Number.isInteger(value)) return BigInt(value);
  throw new TypeError(`Not a 64-bit integer: ${JSON.stringify(value)}`);
}

/** Whether an `inc` adds exact amounts: by a `decimal()` key (`core/decimal.ts`), or onto one. */
function decimalMath(before: JsonValue | undefined, by: number | string): boolean {
  return isDecimalKey(by as unknown) || isDecimalKey(before as unknown);
}

/** `before + by`, in smallest units at the field's scale (from whichever is a key); a missing value is 0. */
function decimalSum(before: JsonValue | undefined, by: string | number): string {
  const spec = isDecimalKey(by as unknown) ? decimalOfKey(by as string) : decimalOfKey(before as string);
  const units = (value: unknown): bigint => {
    if (value === null || value === undefined) return 0n;
    if (isDecimalKey(value)) return decimalOfKey(value).units;
    const parsed = decimalUnits(value, spec.precision, spec.scale);
    if (typeof parsed === "string") throw new TypeError(parsed);
    return parsed;
  };
  return decimalKey(units(before) + units(by), spec.precision, spec.scale);
}

/** An amount times an integer factor (a `bigint()` key or an integer number), exact at its scale. */
function decimalProduct(before: string, by: number | string): string {
  const { units, precision, scale } = decimalOfKey(before);
  const factor = isBigintKey(by as unknown) ? bigintOfKey(by as string) : Number.isInteger(by) ? BigInt(by as number) : null;
  if (factor === null) throw new TypeError(`mul(${String(by)}) on a decimal: only an integer factor keeps it exact`);
  return decimalKey(units * factor, precision, scale);
}
