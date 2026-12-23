/**
 * Plans, filters, value expressions and patch ops from outside, rebuilt from the keys their types have and
 * nothing else, with a report of the fields they read.
 *
 * Whoever decides what a node may read and the store that then runs it each go by their own idea of a node's
 * shape. One that carries more than its type has (`{ op: "max", type: "lit", value: <a field> }`), or a name
 * that is no string (`["secret"]`), is one thing to the first and another to the second. So the two never see
 * the same untrusted node: what is checked is what was rebuilt here, by the walk that reports its names, and
 * the store gets that. Where a store writes a part of a node into its own language (an operator, a mode), it
 * is one of the known ones.
 *
 * What a node holds of the application's data (a compared value, a literal) is kept as it is.
 */
import type {
  AggregateOp,
  AggregatePlan,
  ArithOp,
  Comparator,
  DatePart,
  ExpressionNode,
  QueryPlan,
  TextMode,
  ValueFn,
  ValueNode,
  WindowFnKind,
  WindowPlan
} from "../core/QueryPlan.ts";
import type { PatchOp } from "../core/Backend.ts";
import type { JsonValue, Paging, SortKey } from "../core/types.ts";
import { textGrowth } from "./textGrowth.ts";
import { checkFnArgs, checkTimezone } from "./values.ts";

/** Not a plan, a node or a patch op: the mistake of whoever sent it. */
export class MalformedNode extends TypeError {}

/**
 * A node over another model's records (`existsIn`, `outer`, `relatedCount`). A repository resolves it by a read
 * of that model before a plan leaves it; left in one, it would reach past that model's own rules.
 */
export class NamesAnotherModel extends MalformedNode {}

/** The fields of the model's own records a rebuilt node reads, in the order met. */
export type Names = string[];

const shown = (value: unknown): string => (JSON.stringify(value) ?? String(value)).slice(0, 60);

function object(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new MalformedNode(`${what} must be an object, not ${shown(value)}.`);
  return value as Record<string, unknown>;
}

function list<T>(value: unknown, what: string, item: (value: unknown) => T): T[] {
  if (!Array.isArray(value)) throw new MalformedNode(`${what} must be a list, not ${shown(value)}.`);
  return value.map((entry) => item(entry));
}

function text(value: unknown, what: string): string {
  if (typeof value !== "string") throw new MalformedNode(`${what} must be text, not ${shown(value)}.`);
  return value;
}

function flag(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") throw new MalformedNode(`${what} must be true or false, not ${shown(value)}.`);
  return value;
}

/**
 * How many names deep a path may lead: MySQL and Mongo hold no value nested deeper. A store may look at each of the places
 * on the way, whose names are as long as the way to them.
 */
const MAX_DEPTH = 100;

/** A field name or path, reported to `names`. */
function name(value: unknown, names: Names): string {
  const path = text(value, "A field name");
  if (path.length > MAX_DEPTH && path.split(".").length > MAX_DEPTH) throw new MalformedNode(`A field's path is at most ${MAX_DEPTH} names deep.`);
  names.push(path);
  return path;
}

/** One of `all`. A table by the type it checks, so that one added to the type can't be forgotten here. */
function oneOf<T extends string>(what: string, all: Record<T, true>): (value: unknown) => T {
  const known: ReadonlySet<unknown> = new Set(Object.keys(all));
  return (value) => {
    if (!known.has(value)) throw new MalformedNode(`${shown(value)} isn't ${what}.`);
    return value as T;
  };
}

const comparator = oneOf<Comparator>("a comparator", { "=": true, "!=": true, ">": true, "<": true, ">=": true, "<=": true });
const textMode = oneOf<TextMode>("a text match", { prefix: true, suffix: true, substring: true });
const arithOp = oneOf<ArithOp>("an arithmetic operator", { "+": true, "-": true, "*": true, "/": true, "%": true, "&": true, "|": true, "^": true });
const datePart = oneOf<DatePart>("a date part", { year: true, month: true, dayOfMonth: true, dayOfWeek: true, hour: true, minute: true, second: true });
const valueFn = oneOf<ValueFn>("a value function", { lower: true, upper: true, toNumber: true, toInt: true, length: true, substr: true, replaceAll: true, fold: true, md5: true });
const windowFn = oneOf<WindowFnKind>("a window function", { rowNumber: true, rank: true, denseRank: true });
const aggregateOp = oneOf<AggregateOp>("an aggregate", {
  count: true,
  countDistinct: true,
  sum: true,
  avg: true,
  min: true,
  max: true,
  minText: true,
  maxText: true,
  collect: true
});

const absent = (value: unknown): value is null | undefined => value === undefined || value === null;

export function canonicalFilter(node: unknown, names: Names = []): ExpressionNode {
  const source = object(node, "A filter");
  const type = source.type as ExpressionNode["type"];
  switch (type) {
    case "all":
      return { type };
    case "compare":
      return { type, property: name(source.property, names), comparator: comparator(source.comparator), value: source.value as JsonValue };
    case "in":
    case "nin":
      return { type, property: name(source.property, names), values: list(source.values, `The values of "${type}"`, (value) => value as JsonValue) };
    case "contains":
      return { type, property: name(source.property, names), value: source.value as JsonValue };
    case "between":
      return { type, property: name(source.property, names), lowerEnd: source.lowerEnd as JsonValue, upperEnd: source.upperEnd as JsonValue };
    case "exists":
      return { type, property: name(source.property, names), shouldExist: flag(source.shouldExist, "shouldExist") };
    case "isNull":
      return { type, property: name(source.property, names), negated: flag(source.negated, "negated") };
    case "size":
      // JSON has no NaN: it arrives as null, a length no array has.
      if (typeof source.length !== "number" && source.length !== null) throw new MalformedNode(`A size must be a number, not ${shown(source.length)}.`);
      return { type, property: name(source.property, names), length: source.length as number };
    case "textmatch":
      return {
        type,
        property: name(source.property, names),
        value: text(source.value, "The text to match"),
        mode: textMode(source.mode),
        caseInsensitive: flag(source.caseInsensitive, "caseInsensitive"),
        ...(source.fold === true ? { fold: true as const } : {})
      };
    case "expr":
      return { type, left: canonicalValue(source.left, names), comparator: comparator(source.comparator), right: canonicalValue(source.right, names) };
    case "any":
      // The predicate names fields of each element, under the property already reported.
      return { type, property: name(source.property, names), predicate: canonicalFilter(source.predicate) };
    case "not":
      return { type, expression: canonicalFilter(source.expression, names) };
    case "and":
    case "or":
      return { type, expressions: list(source.expressions, `The conditions of "${type}"`, (child) => canonicalFilter(child, names)) };
    case "related":
      throw new NamesAnotherModel("A filter can't name another model: read that model first.");
    default:
      return unknown(type, "filter");
  }
}

/** What the builders of value expressions refuse, as the mistake of whoever sent the node. */
function refusing(check: () => void): void {
  try {
    check();
  } catch (error) {
    throw new MalformedNode((error as Error).message);
  }
}

/** How many times as long as what it is made of a client may ask for a text to be made (`textGrowth`). */
const MAX_GROWTH = 100;

/**
 * A value expression, all of it. One whose texts could grow far beyond what they are made of is refused: it is
 * computed for every record a store reads.
 */
export function canonicalValue(node: unknown, names: Names = []): ValueNode {
  const value = valueNode(node, names);
  if (textGrowth(value) > MAX_GROWTH) {
    const most = `${MAX_GROWTH} times as long as what it is made of`;
    throw new MalformedNode(`A value expression can't make a text more than ${most}: join or replace less.`);
  }
  return value;
}

function valueNode(node: unknown, names: Names): ValueNode {
  const source = object(node, "A value expression");
  const type = source.type as ValueNode["type"];
  const operand = () => valueNode(source.operand, names);
  const operands = () => list(source.operands, `The operands of "${type}"`, (child) => valueNode(child, names));
  const timezone = () => {
    if (absent(source.timezone)) return {};
    const zone = text(source.timezone, "A timezone");
    refusing(() => checkTimezone(zone));
    return { timezone: zone };
  };
  switch (type) {
    case "field":
      return { type, path: name(source.path, names) };
    case "lit":
      return { type, value: source.value as JsonValue };
    case "arith":
      return { type, op: arithOp(source.op), operands: operands() };
    case "neg":
    case "vnot":
      return { type, operand: operand() };
    case "concat":
    case "coalesce":
    case "vand":
    case "vor":
      return { type, operands: operands() };
    case "vcompare":
      return { type, op: comparator(source.op), left: valueNode(source.left, names), right: valueNode(source.right, names) };
    case "cond":
      return {
        type,
        test: valueNode(source.test, names),
        then: valueNode(source.then, names),
        otherwise: valueNode(source.otherwise, names)
      };
    case "switch":
      return {
        type,
        branches: list(source.branches, "The branches of a switch", (entry) => {
          const branch = object(entry, "A branch");
          return { when: valueNode(branch.when, names), then: valueNode(branch.then, names) };
        }),
        otherwise: valueNode(source.otherwise, names)
      };
    case "datepart":
      return { type, part: datePart(source.part), operand: operand(), ...timezone() };
    case "datestring":
      return { type, format: text(source.format, "A date format"), operand: operand(), ...timezone() };
    case "fn": {
      const fn = valueFn(source.fn);
      const args = absent(source.args) ? [] : list(source.args, `The arguments of ${fn}()`, (arg) => arg as JsonValue);
      refusing(() => checkFnArgs(fn, args));
      return { type, fn, operand: operand(), ...(args.length ? { args } : {}) };
    }
    case "outer":
    case "relatedAggregate":
      throw new NamesAnotherModel("A value expression can't name another model: read that model first.");
    default:
      return unknown(type, "value expression");
  }
}

/** Every type is handled where this is reached: the compiler says so (`never`). */
function unknown(type: never, what: string): never {
  throw new MalformedNode(`${shown(type)} isn't a ${what}.`);
}

export function canonicalOrder(order: unknown, names: Names = []): SortKey[] {
  if (absent(order)) return [];
  return list(order, "An order", (entry) => {
    const key = object(entry, "A sort key");
    if (!(absent(key.nulls) || key.nulls === "first" || key.nulls === "last")) throw new MalformedNode(`nulls must be "first" or "last", not ${shown(key.nulls)}.`);
    return {
      // Only a label beside an expression.
      property: name(key.property ?? (absent(key.expr) ? undefined : ""), names),
      descending: absent(key.descending) ? false : flag(key.descending, "descending"),
      ...(absent(key.nulls) ? {} : { nulls: key.nulls }),
      ...(absent(key.expr) ? {} : { expr: canonicalValue(key.expr, names) })
    };
  });
}

/** `names` are those of the filter and the order: a projection finds no record by what it names. */
export function canonicalQuery(plan: unknown, names: Names = []): QueryPlan {
  const { model, where, order, paging, project } = object(plan, "A plan");
  return {
    model: text(model, "A model"),
    where: canonicalFilter(where, names),
    order: canonicalOrder(order, names),
    paging: canonicalPaging(paging),
    ...(absent(project) ? {} : { project: list(project, "A projection", (field) => text(field, "A projected field")) })
  };
}

/** The bounds as given, for who runs or serves the plan to judge. */
function canonicalPaging(paging: unknown): Paging {
  const { start, end } = (absent(paging) ? {} : object(paging, "A paging")) as unknown as Paging;
  return end === undefined ? { start } : { start, end };
}

/** `names` are those of the filter; `read` those the groups and reductions are made of. */
export function canonicalAggregate(plan: unknown, names: Names = [], read: Names = names): AggregatePlan {
  const { model, where, groupBy, aggregates, limit } = object(plan, "A plan");
  if (!absent(limit) && !(Number.isSafeInteger(limit) && (limit as number) > 0)) {
    throw new MalformedNode(`A limit must be a whole number of 1 or more, not ${shown(limit)}.`);
  }
  return {
    model: text(model, "A model"),
    where: canonicalFilter(where, names),
    groupBy: list(groupBy, "The group keys", (key) => canonicalValue(key, read)),
    aggregates: list(aggregates, "The aggregates", (entry) => {
      const stage = object(entry, "An aggregate");
      const op = aggregateOp(stage.op);
      if (absent(stage.value) && op !== "count") throw new MalformedNode(`"${op}" takes a value to reduce.`);
      return { name: text(stage.name, "An aggregate's name"), op, ...(absent(stage.value) ? {} : { value: canonicalValue(stage.value, read) }) };
    }),
    ...(absent(limit) ? {} : { limit: limit as number })
  };
}

/** `names` are those of the filter and the order; `read` those of the partitions. */
export function canonicalWindow(plan: unknown, names: Names = [], read: Names = names): WindowPlan {
  const { model, where, partitionBy, order, functions, keep } = object(plan, "A plan");
  const cut = absent(keep) ? undefined : object(keep, "The rows to keep");
  if (cut && typeof cut.max !== "number") throw new MalformedNode(`The rows to keep must be a number, not ${shown(cut.max)}.`);
  return {
    model: text(model, "A model"),
    where: canonicalFilter(where, names),
    partitionBy: list(partitionBy, "The partition keys", (key) => canonicalValue(key, read)),
    order: canonicalOrder(order, names),
    functions: list(functions, "The window functions", (entry) => {
      const fn = object(entry, "A window function");
      return { name: text(fn.name, "A window column's name"), kind: windowFn(fn.kind) };
    }),
    ...(cut ? { keep: { name: text(cut.name, "A window column's name"), max: cut.max as number } } : {})
  };
}

/** Patch ops by field; `names` are the fields they write and the ones they compute from. */
export function canonicalOps(ops: unknown, names: Names = []): Record<string, PatchOp> {
  const entries = Object.entries(object(ops, "A patch")).map(([field, op]): [string, PatchOp] => {
    if (field === "__proto__") throw new MalformedNode(`"__proto__" isn't a field.`); // assigned, it would lend the record what it holds
    return [name(field, names), canonicalOp(op, field, names)];
  });
  return Object.fromEntries(entries);
}

export function canonicalOp(op: unknown, field: string, names: Names = []): PatchOp {
  const { kind: given, value, by, values } = object(op, `The patch of "${field}"`);
  const kind = given as PatchOp["kind"];
  switch (kind) {
    case "set":
      return { kind, value: value as JsonValue };
    case "unset":
      return { kind };
    case "setExpr":
      return { kind, value: canonicalValue(value, names) };
    case "inc":
    case "mul":
      if ((typeof by === "number" && Number.isFinite(by)) || (typeof by === "string" && by !== "")) return { kind, by };
      throw new MalformedNode(`${kind} on "${field}" takes a finite number.`);
    case "push":
    case "addToSet":
    case "pull":
      return { kind, values: list(values, `The values of ${kind} on "${field}"`, (item) => item as JsonValue) };
    default:
      return unknown(kind, "patch op");
  }
}
