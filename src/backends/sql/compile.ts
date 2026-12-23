/**
 * Portable SQL compiler for the columnar Postgres / MySQL backends (ARCHITECTURE.md §3, §11).
 *
 * Walks the serialized `ExpressionNode` / `ValueNode` AST and emits a fragment with `?` placeholders
 * (the dialect renumbers them). Because each scalar field is a real, natively-typed column, filters
 * and value expressions are plain column references — no JSON extraction or casts. It **returns
 * `null` when it can't fully push a node down** (the backend then fetches rows and evaluates in
 * memory, so every query stays correct). Pushed down: `all`, comparators, `in`/`nin`,
 * `between`, `and`/`or`/`not`, computed `expr`, case-sensitive `textmatch` over a text column (to
 * `LIKE`), and the arithmetic/`coalesce`/`cond`/`switch` value ops. Not pushed down: `exists`/`size`/
 * `contains`/`any`, case-insensitive or metacharacter text search, date parts, and a value expression over
 * operands of another kind than its operator takes (`valueKind`): they scan-fallback.
 *
 * A column holding a JSON encoding of its value (`scalar()`, arrays, embedded subdocuments) is compared
 * by `=`/IN on that encoding and never ordered, read by a value expression or ranged over (see
 * `JSON_ENCODED`). An IN list is bound once per distinct value, and past `INLINE_LIST_MAX` values as one
 * array parameter where the dialect can (`compileIn`). A `sum`/`avg`/`min`/`max` pushes down only over
 * an operand the column types prove numeric (`compileAggregate`).
 */
import type { AggregatePlan, Comparator, ExpressionNode, ValueNode, WindowPlan, WindowFnKind } from "../../core/QueryPlan.ts";
import type { JsonValue, SortKey } from "../../core/types.ts";
import { nullsFirst } from "../../expressions/order.ts";
import { bigintOfKey, isBigintKey } from "../../core/bigint.ts";
import { decimalSpec, isDecimalKey } from "../../core/decimal.ts";
import { OVERFLOW_COLUMN, encodeValue, jsonText, type SqlDialect } from "./dialect.ts";
import { asciiLower } from "../../expressions/nodes.ts";
import { LONGEST_FOUND_BY_STORE } from "../../expressions/findText.ts";
import { applyFn, parseValue } from "../../expressions/values.ts";
import { hasNode, holdsData } from "../../expressions/names.ts";
import { swells, textGrowth } from "../../expressions/textGrowth.ts";
import { conjuncts } from "../util/scan.ts";
import { formatVector, parseVector, vectorDimensions } from "../../core/vector.ts";
import { applied, arithFragment, coalesceFragment, compareFragment, concatFragment, double, negFragment, truncated } from "./valueSql.ts";
import { nullability, numericOperand, valueKind } from "./valueSql.ts";

export interface SqlFrag {
  sql: string;
  params: JsonValue[];
}

const OP: Record<Comparator, string> = { "=": "=", "!=": "<>", ">": ">", "<": "<", ">=": ">=", "<=": "<=" };
const AGG = { sum: "SUM", avg: "AVG", min: "MIN", max: "MAX" } as const;
const TOP = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Column types that hold a JSON *encoding* of the stored value (`encodeValue`): a `scalar()` value, an
 * array, an embedded subdocument. The column's text is not the value the reference reads, so a value
 * expression over one, an ORDER BY on one or a range on one can't push down; `=`/IN on a `scalar` column
 * compare the comparand's encoding instead. (A `json()` column is different: the codec's own JSON string
 * is the stored value.)
 */
const JSON_ENCODED: ReadonlySet<string> = new Set(["scalar", "array", "embedded"]);

/**
 * Whether ORDER BY (or a range) over `property` orders as the reference does: the uuid, or a real column
 * holding the value itself — not a JSON encoding of it (`"10"` sorts before `"9"`, and a quoted string by
 * its quote), and not a field with no column (a to-one relation in `_extra`). Without `columns` (schema
 * unknown) any top-level property is taken as a column.
 */
export function sortableColumn(property: string, columns?: ReadonlyMap<string, string>): boolean {
  if (property === "uuid") return true;
  if (!TOP.test(property)) return false;
  if (!columns) return true;
  const type = columns.get(property);
  return type !== undefined && !JSON_ENCODED.has(type) && vectorDimensions(type) === null; // a vector's text orders by its digits
}

/**
 * The longest IN list bound as a placeholder per value. A longer one binds as a single array parameter
 * where the dialect can (`SqlDialect.anyOf`, Postgres): a statement holds at most 65,535 parameters
 * there (node-postgres writes the count in 16 bits, so 65,536 wraps to 0), and the library's own
 * relation filters and `getMany` build lists as long as the rows they match.
 */
export const INLINE_LIST_MAX = 1000;

/** The longest `in`/`nin` value list in a filter, so a backend can tell whether it needs `anyOf`. */
export function longestList(node: ExpressionNode): number {
  switch (node.type) {
    case "in":
    case "nin":
      return node.values.length;
    case "and":
    case "or":
      return node.expressions.reduce((longest, child) => Math.max(longest, longestList(child)), 0);
    case "not":
      return longestList(node.expression);
    default:
      return 0;
  }
}

/**
 * Compile a filter AST to a WHERE fragment, or `null` if any part can't be pushed down.
 *
 * `columns` maps the model's real columns to their stored type. It gates two schema-aware push-downs:
 * text search (`textmatch`) only pushes over a `text` column, and a **dotted path** into an embedded
 * subdocument (a `json`/`array`/`scalar` column, or the `_extra` overflow for an undeclared field)
 * compiles to a type-exact JSON extraction. Omitting it (schema unknown) keeps both on the scan path.
 */
export function compileWhere(node: ExpressionNode, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  switch (node.type) {
    case "all":
      return { sql: "1=1", params: [] };
    case "and":
    case "or": {
      if (node.expressions.length === 0) return { sql: node.type === "and" ? "1=1" : "0=1", params: [] };
      if (node.type === "and" && mayFail(node, d)) return guarded(node, d, columns);
      const { merged, others } = textsInOneArray(node, d, columns);
      const parts = [...merged, ...others.map((e) => compileWhere(e, d, columns))];
      if (parts.some((p) => p === null)) return null;
      const join = node.type === "and" ? " AND " : " OR ";
      return { sql: `(${parts.map((p) => p!.sql).join(join)})`, params: parts.flatMap((p) => p!.params) };
    }
    case "not": {
      // The reference negates a two-valued match: an inner test that is unknown (NULL, over an absent
      // field) counts as false, so its negation holds. SQL's NOT of NULL is NULL, which drops the row.
      const inner = compileWhere(node.expression, d, columns);
      return inner && { sql: `NOT COALESCE((${inner.sql}), FALSE)`, params: inner.params };
    }
    case "compare":
      return compileCompare(node.property, node.comparator, node.value, d, columns);
    case "in":
    case "nin":
      return compileIn(node.type, node.property, node.values, d, columns);
    case "between":
      if (decimalSpec(columns?.get(node.property))) {
        const type = columns!.get(node.property)!;
        const { precision, scale } = decimalSpec(type)!;
        if (!isDecimalKey(node.lowerEnd as unknown) || !isDecimalKey(node.upperEnd as unknown)) return null;
        const hole = d.decimalHole(precision, scale);
        return {
          sql: `${d.column(node.property)} BETWEEN ${hole} AND ${hole}`,
          params: [encodeValue(type, node.lowerEnd, d) as JsonValue, encodeValue(type, node.upperEnd, d) as JsonValue]
        };
      }
      if (columns?.get(node.property) === "bigint") {
        if (!isBigintKey(node.lowerEnd as unknown) || !isBigintKey(node.upperEnd as unknown)) return null;
        return {
          sql: `${d.column(node.property)} BETWEEN ${d.bigintHole} AND ${d.bigintHole}`,
          params: [bigintOfKey(node.lowerEnd as string).toString(), bigintOfKey(node.upperEnd as string).toString()]
        };
      }
      if (typeof node.lowerEnd !== "number" || typeof node.upperEnd !== "number" || !sortableColumn(node.property, columns)) return null;
      return {
        sql: `${d.column(node.property)} BETWEEN ${numberHole(d, columns, node.property, node.lowerEnd)} AND ${numberHole(d, columns, node.property, node.upperEnd)}`,
        params: [node.lowerEnd, node.upperEnd]
      };
    case "isNull":
      return compileIsNull(node.property, node.negated, d, columns);
    case "textmatch":
      return node.fold ? null : compileTextMatch(node, d, columns); // `fold`: in memory
    case "expr":
      // A comparison against a number near the float range's end (`Repository.rangeGuard`'s
      // `x * 10 <= 1.79e308`) is computed in memory: the database overflows on such arithmetic and
      // raises where the reference just compares Infinity, and pg-mem can't parse the literal.
      if (hasHugeLiteral(node.left) || hasHugeLiteral(node.right)) return null;
      return compileComparison(node.comparator, node.left, node.right, d, columns);
    case "exists":
      return compileExists(node.property, node.shouldExist, d, columns);
    case "related":
      return d.related ? d.related(node) : null;
    case "size":
    case "contains": {
      if (!d.json || !TOP.test(node.property) || columns?.get(node.property) !== "array") return null;
      if (node.type === "size") return Number.isSafeInteger(node.length) && node.length >= 0 ? { sql: d.json.size(d.column(node.property), node.length), params: [] } : null;
      // Scalars only: an object or array element would need deep equality the engines don't share.
      const value = node.value;
      if (value !== null && typeof value === "object") return null;
      if (typeof value === "number" && !Number.isFinite(value)) return null;
      return d.json.contains(d.column(node.property), value);
    }
    default:
      return null; // any → scan fallback
  }
}

/**
 * The branches of an `or` that look for a text each in the same array, as one condition per array with one parameter
 * (`json.containsAny`), and the other branches. A text search asks for each of its words so: more than D1 binds
 * parameters, and SQLite would take the list apart again for every one. The conditions of an `and` that each want a
 * text not to be there (`notInList` on an array) are the negation of one such condition.
 */
function textsInOneArray(
  node: Extract<ExpressionNode, { type: "and" | "or" }>,
  d: SqlDialect,
  columns?: ReadonlyMap<string, string>
): { merged: SqlFrag[]; others: ExpressionNode[] } {
  const containsAny = d.json?.containsAny;
  if (!containsAny) return { merged: [], others: node.expressions };
  const negated = node.type === "and";
  const textOf = (child: ExpressionNode): { property: string; value: string } | null => {
    const test = !negated ? child : child.type === "not" ? child.expression : null;
    if (test?.type !== "contains" || typeof test.value !== "string") return null;
    return TOP.test(test.property) && columns?.get(test.property) === "array" ? { property: test.property, value: test.value } : null;
  };
  const texts = new Map<string, Set<string>>();
  for (const child of node.expressions) {
    const text = textOf(child);
    if (text) texts.set(text.property, (texts.get(text.property) ?? new Set()).add(text.value));
  }
  const several = [...texts].filter(([, values]) => values.size > 1);
  const names = new Set(several.map(([name]) => name));
  return {
    merged: several.map(([name, values]) => {
      const any = containsAny(d.column(name), [...values]);
      return negated ? { sql: `NOT COALESCE(${any.sql}, FALSE)`, params: any.params } : any;
    }),
    others: node.expressions.filter((child) => !names.has(textOf(child)?.property ?? ""))
  };
}

/**
 * A presence test, as the reference has it: present means not absent, a stored JSON `null` included. A
 * declared column stores an absent field as SQL `NULL` and reads `NULL` back as absent, so it is
 * `IS NOT NULL`; a path into an embedded column or the `_extra` overflow is a JSON path test.
 */
function compileExists(property: string, shouldExist: boolean, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  if (property === "uuid") return { sql: shouldExist ? "1=1" : "0=1", params: [] };
  let present: string | null = null;
  if (TOP.test(property) && columns?.has(property)) present = `${d.column(property)} IS NOT NULL`;
  else {
    const json = jsonSource(property, columns);
    if (json && d.json) present = d.json.has(d.column(json.column), json.path);
  }
  if (!present) return null;
  return { sql: shouldExist ? `COALESCE((${present}), FALSE)` : `NOT COALESCE((${present}), FALSE)`, params: [] };
}

/** Whether a condition computes a number, which Postgres and MySQL refuse, with the whole statement, where it is out of range. */
function canFail(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(canFail);
  if (typeof node !== "object" || node === null) return false;
  let known = failing.get(node);
  if (known === undefined) {
    const { type, fn } = node as { type?: unknown; fn?: unknown };
    known =
      type === "arith" ||
      (type === "fn" && fn === "toInt") ||
      Object.entries(node).some(([key, child]) => !holdsData(node, key) && canFail(child));
    failing.set(node, known);
  }
  return known;
}

/** What `canFail` said of a node. It is asked at each level a condition is nested in, of all that is beneath. */
const failing = new WeakMap<object, boolean>();

/**
 * An `and` with conditions that can fail: they are tested only on the rows the others keep, as the reference
 * stops at the first condition that doesn't hold. A database is free to test them in any order, so a
 * computation beside an access policy's read filter would otherwise fail over a row the filter leaves out, and
 * tell of it. `CASE` is evaluated in order; the others stand beside it, too, for the indexes that serve them,
 * and a semi-join only there: within, it would be a query for every row.
 */
function guarded(node: ExpressionNode, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  const all = (nodes: ExpressionNode[]): SqlFrag | null => {
    const parts = nodes.map((child) => compileWhere(child, d, columns));
    if (parts.some((part) => part === null)) return null;
    return { sql: parts.map((part) => part!.sql).join(" AND "), params: parts.flatMap((part) => part!.params) };
  };
  const conditions = conjuncts(node);
  const safe = conditions.filter((child) => !canFail(child));
  const [beside, first, failing] = [all(safe), all(safe.filter((child) => !hasNode(child, "related"))), all(conditions.filter(canFail))];
  if (!beside || !first || !failing) return null;
  const computed = first.sql ? { sql: `CASE WHEN ${first.sql} THEN ${failing.sql} ELSE FALSE END`, params: [...first.params, ...failing.params] } : failing;
  if (!beside.sql) return { sql: `(${computed.sql})`, params: computed.params };
  return { sql: `(${beside.sql} AND ${computed.sql})`, params: [...beside.params, ...computed.params] };
}

/** Whether a value expression holds a numeric literal past 1e300 (see the `expr` case of `compileWhere`). */
function hasHugeLiteral(node: unknown): boolean {
  if (Array.isArray(node)) return node.some(hasHugeLiteral);
  if (typeof node !== "object" || node === null) return false;
  const value = node as { type?: unknown; value?: unknown };
  if (value.type === "lit" && typeof value.value === "number" && Math.abs(value.value) > 1e300) return true;
  return Object.values(node).some(hasHugeLiteral);
}

/**
 * A filter that compiles and matches at least the rows `node` matches, for one `compileWhere` can't compile
 * whole: each conjunct that can't be compiled is left out (read as "all"), and the rows it returns are
 * filtered again in memory by the reference. So one uncompilable condition (a `LIKE` with `_` in the
 * pattern, a case-insensitive match) doesn't turn the whole query into a read of the table: the
 * conditions beside it still narrow the read. `null` when nothing narrows it — an `or` with an
 * uncompilable branch, or a `not` around one, can't be widened safely except to "all".
 *
 * A condition that can fail is left out with it: the database would compute it on rows the uncompilable one
 * leaves out, an access policy's read filter say, and its failure tell of them (see `guarded`).
 */
export function supersetOf(
  node: ExpressionNode,
  d: SqlDialect,
  columns?: ReadonlyMap<string, string>,
  known: Compiles = new Map()
): ExpressionNode | null {
  if (node.type === "and") {
    const left = new Set(leftToMemory(node, d, columns, known));
    const kept = conjuncts(node).flatMap((part) => {
      if (!left.has(part)) return part;
      return mayFail(part, d) ? [] : (supersetOf(part, d, columns, known) ?? []);
    });
    return kept.length ? { type: "and", expressions: kept } : null;
  }
  // An `or()` of none says something too: that no record matches.
  if (node.type !== "or" || !node.expressions.length) return compiles(node, d, columns, known) ? node : null;
  const parts = node.expressions.map((e) => supersetOf(e, d, columns, known));
  if (parts.some((part) => part === null)) return null;
  return { type: "or", expressions: parts as ExpressionNode[] };
}

/** The conditions of `node` that rows read by `supersetOf(node)` have yet to be held to. */
export function leftToMemory(
  node: ExpressionNode,
  d: SqlDialect,
  columns?: ReadonlyMap<string, string>,
  known: Compiles = new Map()
): ExpressionNode[] {
  const parts = conjuncts(node);
  const whole = new Set(parts.filter((part) => compiles(part, d, columns, known)));
  return whole.size === parts.length ? [] : parts.filter((part) => !whole.has(part) || mayFail(part, d));
}

/** By node, whether it compiles. */
type Compiles = Map<ExpressionNode, boolean>;

/**
 * Whether `compileWhere` can compile `node`: an `and`, an `or` and a `not` where it can what they are made of. Asked at
 * each level of a filter, so each node is compiled once: compiled anew at every level, one a thousand levels deep, 60 KB
 * of a request, took a minute with no record in the table.
 */
function compiles(node: ExpressionNode, d: SqlDialect, columns: ReadonlyMap<string, string> | undefined, known: Compiles): boolean {
  let answer = known.get(node);
  if (answer === undefined) {
    if (node.type === "and" || node.type === "or") answer = node.expressions.every((child) => compiles(child, d, columns, known));
    else if (node.type === "not") answer = compiles(node.expression, d, columns, known);
    else answer = compileWhere(node, d, columns) !== null;
    known.set(node, answer);
  }
  return answer;
}

/** Whether `d`'s database can fail on a row over what `node` computes (`canFail`). SQLite never does. */
export const mayFail = (node: ExpressionNode, d: SqlDialect): boolean => d.name !== "sqlite" && canFail(node);

/** A scalar the JSON push-down can bind type-exactly (matches the reference's strict comparison). */
function isJsonScalar(value: JsonValue): value is string | number | boolean {
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

/**
 * Resolve a property to a JSON extraction against the `_extra` overflow — but only for an
 * **undeclared** head (or a dotted path into a declared `embedded` subdocument), whose value the
 * in-memory reference's `getPath` actually traverses. A path whose head is a *declared* scalar column
 * is rejected (`null` → scan): scalar columns can't be descended, and `json`/`array` columns store an
 * opaque JSON *string* the reference can't reach into either, so pushing them down would return matches
 * the reference doesn't (parity).
 *
 * A **top-level undeclared** property lives whole in `_extra` — e.g. a to-one relation reference
 * (stored under the relation name) or any undeclared field. Routing it here lets a relation filter push
 * down (`(_extra -> 'customer') = ?`) instead of hitting a non-existent column, matching `getPath`
 * exactly for scalar `=`/`$in`. Provisioning keys a unique index over such a field the same way.
 */
export function jsonSource(property: string, columns?: ReadonlyMap<string, string>): { column: string; path: string[] } | null {
  if (!columns) return null;
  const segments = property.split(".");
  if (!segments.every((s) => TOP.test(s))) return null; // identifier-only segments (injection guard)
  const head = segments[0]!;
  if (head === "uuid") return null; // the uuid primary key has its own column, never in _extra
  const headType = columns.get(head);
  if (headType === "embedded") return { column: head, path: segments.slice(1) }; // extract from the subdocument column
  if (headType !== undefined) return null; // any other declared column → opaque/untraversable → scan
  return { column: OVERFLOW_COLUMN, path: segments }; // embedded object in the overflow → getPath traverses it
}

/**
 * Compile a null-or-absent test. A declared scalar column stores both an absent field and an explicit
 * null as SQL `NULL`, and the columnar reader decodes a NULL column back to an absent field — so
 * `col IS NULL` is exactly the reference's `getPath(...) == null` for a real column. A nested/undeclared
 * path (the `_extra` overflow) can't: a JSON extraction returns SQL NULL for an absent key but a JSON
 * `'null'` for a present null, which `IS NULL` would treat differently from the reference — so those
 * scan-fall-back (return `null`).
 */
function compileIsNull(property: string, negated: boolean, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  if (!TOP.test(property)) return null; // nested/dotted path → scan
  if (columns && property !== "uuid" && !columns.has(property)) return null; // undeclared (_extra) → scan
  return { sql: `${d.column(property)} IS ${negated ? "NOT NULL" : "NULL"}`, params: [] };
}

/** LIKE metacharacters — a value containing one scans instead (avoids needing an ESCAPE clause). */
const LIKE_META = /[%_\\]/;

function compileTextMatch(
  node: { property: string; value: string; mode: "prefix" | "suffix" | "substring"; caseInsensitive: boolean },
  d: SqlDialect,
  columns?: ReadonlyMap<string, string>
): SqlFrag | null {
  if (!TOP.test(node.property) || columns?.get(node.property) !== "text") return null;
  if (node.mode !== "prefix" && node.value.length > LONGEST_FOUND_BY_STORE) return null;
  // An engine with its own exact matching (SQLite: `instr`/`substr`) takes every case, folded ones too.
  if (d.textMatch) {
    // Only a string matches, as in the reference: a text column can still hold another type on SQLite.
    const match = d.textMatch(d.column(node.property), node.caseInsensitive ? asciiLower(node.value) : node.value, node.mode, node.caseInsensitive);
    return { sql: `(typeof(${d.column(node.property)}) = 'text' AND ${match.sql})`, params: match.params };
  }
  // Case-insensitive (ASCII-only in the reference) and non-text columns can't match `LIKE` exactly,
  // and a value carrying a LIKE metacharacter would need escaping the emulators don't support — scan.
  if (node.caseInsensitive) return null;
  if (LIKE_META.test(node.value)) return null;
  const pattern = node.mode === "prefix" ? `${node.value}%` : node.mode === "suffix" ? `%${node.value}` : `%${node.value}%`;
  return { sql: d.likeMatch(d.column(node.property)), params: [pattern] };
}

function compileCompare(property: string, op: Comparator, value: JsonValue, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  const json = jsonSource(property, columns);
  if (json) {
    // Only equality of a scalar pushes down type-exactly, and its negation, which a field that is absent
    // (SQL NULL) or of another type matches; other comparators keep the scan fallback.
    if ((op !== "=" && op !== "!=") || !isJsonScalar(value)) return null;
    const equal = `${d.jsonExtract(json.column, json.path)} = ${d.jsonValue()}`;
    return { sql: op === "=" ? equal : `NOT COALESCE((${equal}), FALSE)`, params: [jsonText(value, d)] };
  }
  if (!TOP.test(property)) return null;
  // An array or subdocument column holds JSON text; ordering it would order the text, where the
  // reference orders no array or object at all.
  const kind = columns?.get(property);
  if ((kind === "array" || kind === "embedded") && op !== "=" && op !== "!=") return null;
  const decimal = decimalSpec(kind);
  if (decimal) {
    // An exact decimal column, compared with the amount a stored key names (`core/decimal.ts`).
    if (!isDecimalKey(value as unknown)) return null;
    const col = d.column(property);
    const hole = d.decimalHole(decimal.precision, decimal.scale);
    const param = encodeValue(kind!, value, d) as JsonValue;
    if (op === "!=") return { sql: `(${col} <> ${hole} OR ${col} IS NULL)`, params: [param] };
    return { sql: `${col} ${OP[op]} ${hole}`, params: [param] };
  }
  if (kind === "bigint") {
    // A 64-bit integer column, compared with the integer a stored key names (`core/bigint.ts`). Anything
    // else (a comparand the repository didn't key) is left to the reference.
    if (!isBigintKey(value as unknown)) return null;
    const col = d.column(property);
    const digits = bigintOfKey(value as string).toString();
    if (op === "!=") return { sql: `(${col} <> ${d.bigintHole} OR ${col} IS NULL)`, params: [digits] };
    return { sql: `${col} ${OP[op]} ${d.bigintHole}`, params: [digits] };
  }
  if (vectorDimensions(kind) !== null) {
    const numbers = vectorNumbers(value);
    if (numbers === null || (op !== "=" && op !== "!=")) return null;
    const col = `${d.column(property)}::real[]`;
    return op === "=" ? { sql: `${col} = ?::real[]`, params: [numbers] } : { sql: `(${col} <> ?::real[] OR ${d.column(property)} IS NULL)`, params: [numbers] };
  }
  if (kind === "scalar") {
    // A `scalar()` column holds its stored value JSON-encoded (`encodeValue`: the string 5 as `"5"`,
    // quotes included), so compare the comparand's encoding: equal values encode equal, and `5` and
    // `"5"` stay apart, as in the reference. A range would order the JSON text (by the quote, `10`
    // before `9`), so it scans.
    if ((op !== "=" && op !== "!=") || !isJsonScalar(value)) return null;
    const col = d.column(property);
    const encoded = JSON.stringify(value);
    return op === "=" ? { sql: `${col} = ?`, params: [encoded] } : { sql: `(${col} <> ? OR ${col} IS NULL)`, params: [encoded] };
  }
  if (typeof value === "number" || typeof value === "string") {
    const col = d.column(property);
    // `!=` also matches a missing field (stored NULL), like the in-memory reference and Mongo `$ne`;
    // a bare `col <> ?` would drop those rows (SQL 3-valued logic), diverging from the reference.
    const hole = numberHole(d, columns, property, value);
    if (op === "!=") return { sql: `(${col} ${OP[op]} ${hole} OR ${col} IS NULL)`, params: [value] };
    return { sql: `${col} ${OP[op]} ${hole}`, params: [value] };
  }
  return null; // boolean / null → scan fallback (rare; per-dialect boolean binding differs)
}

/**
 * A comparand of a native vector column (pgvector's type), whose value elsewhere is the text `[0.1,0.2]`: the
 * numbers as a Postgres array literal. Arrays have operators of their own on every server, while pgvector's
 * would have to be named with its schema. `null` for a text no stored vector has.
 */
function vectorNumbers(value: JsonValue): string | null {
  const vector = parseVector(value);
  return vector && formatVector(vector) === value ? `{${(value as string).slice(1, -1)}}` : null;
}

/**
 * The placeholder for a number compared with a real column. Postgres infers an untyped parameter's type
 * from the column, so a fractional or huge number (bound as text, `'1.5'`, `'1e+21'`) compared with an
 * `integer()`/`date()` (bigint) column fails to parse; `?::double precision` compares it as the double it is, as the
 * reference does. Every other case binds as is.
 */
function numberHole(d: SqlDialect, columns: ReadonlyMap<string, string> | undefined, property: string, value: JsonValue): string {
  const type = columns?.get(property);
  return d.name === "postgres" && typeof value === "number" && !Number.isSafeInteger(value) && (type === "integer" || type === "date") ? "?::double precision" : "?";
}

/**
 * Compile `in`/`nin`. The list is deduplicated first: membership has set semantics, and a repeated
 * value only lengthens the statement (pg-mem even returns a row once per repeat of its value in an IN
 * list over an indexed column). A `Set` keeps `1` and `"1"` apart, as the reference's `includes` does.
 * A list longer than `INLINE_LIST_MAX` binds as one array parameter where the dialect can (`anyOf`).
 */
function compileIn(kind: "in" | "nin", property: string, list: JsonValue[], d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  let values = [...new Set(list)];
  const json = jsonSource(property, columns);
  if (json) {
    // A nested `$in` pushes down type-exactly; `nin` (which also matches a missing field) stays a scan.
    if (kind !== "in") return null;
    if (values.length === 0) return { sql: "0=1", params: [] };
    if (!values.every(isJsonScalar)) return null;
    const extract = d.jsonExtract(json.column, json.path);
    const encoded = values.map((v) => jsonText(v, d));
    if (d.anyOf && encoded.length > (d.inlineListMax ?? INLINE_LIST_MAX)) return d.anyOf(extract, encoded, "jsonb");
    return { sql: `${extract} IN (${encoded.map(() => d.jsonValue()).join(", ")})`, params: encoded };
  }
  if (!TOP.test(property)) return null;
  if (values.length === 0) return { sql: kind === "in" ? "0=1" : "1=1", params: [] };
  if (columns?.get(property) === "bigint") return compileBigintIn(kind, property, values, d);
  const decimal = decimalSpec(columns?.get(property));
  if (decimal) {
    if (!values.every((value) => isDecimalKey(value as unknown))) return null;
    const type = columns!.get(property)!;
    const params = values.map((value) => encodeValue(type, value, d) as JsonValue);
    const col = d.column(property);
    const member = decimalMember(col, params, d) ?? {
      sql: `${col} IN (${params.map(() => d.decimalHole(decimal.precision, decimal.scale)).join(", ")})`,
      params
    };
    return kind === "in" ? member : { sql: `(${col} IS NULL OR NOT (${member.sql}))`, params: member.params };
  }
  if (vectorDimensions(columns?.get(property)) !== null) {
    const params = values.map(vectorNumbers);
    if (params.includes(null)) return null;
    const member = `${d.column(property)}::real[] IN (${params.map(() => "?::real[]").join(", ")})`;
    return { sql: kind === "in" ? member : `(${d.column(property)} IS NULL OR NOT (${member}))`, params };
  }
  if (columns?.get(property) === "scalar") {
    // Compare the JSON encoding a `scalar()` column holds, as `compileCompare` does — a uniform list of
    // strings then, whatever the values' types.
    if (!values.every(isJsonScalar)) return null;
    values = [...new Set(values.map((v) => JSON.stringify(v)))];
  }
  // A typed column can't mix number and string members — push down only a uniform list.
  const allNum = values.every((v) => typeof v === "number");
  const allStr = values.every((v) => typeof v === "string");
  if (!allNum && !allStr) return null;
  // An integer()/date() column holds only safe integers, so a fractional or huge member matches no row
  // (and, bound as text, Postgres can't parse it as bigint): drop it.
  const type = columns?.get(property);
  if (allNum && (type === "integer" || type === "date")) {
    values = values.filter((v) => Number.isSafeInteger(v));
    if (values.length === 0) return { sql: kind === "in" ? "0=1" : "1=1", params: [] };
  }
  const col = d.column(property);
  // `nin` also matches a missing field (NULL), like the in-memory reference and Mongo `$nin`. The list
  // holds no NULL (it is all numbers or all strings), so `NOT (col = ANY(…))` is NOT IN.
  if (d.anyOf && values.length > (d.inlineListMax ?? INLINE_LIST_MAX)) {
    const any = d.anyOf(col, values as (string | number)[]);
    return kind === "in" ? any : { sql: `(${col} IS NULL OR NOT (${any.sql}))`, params: any.params };
  }
  const holes = values.map(() => "?").join(", ");
  return kind === "in"
    ? { sql: `${col} IN (${holes})`, params: values }
    : { sql: `(${col} IS NULL OR ${col} NOT IN (${holes}))`, params: values };
}

/**
 * Compile a value expression to a column-based SQL fragment, or `null` if it can't push down.
 *
 * With `columns` (the model's real columns and their stored types), a field must be one whose column
 * holds the value itself: one with no column (a to-one relation or undeclared field, kept in `_extra`)
 * or a JSON-encoded one (`JSON_ENCODED`) returns `null`, so the backend evaluates in memory instead of
 * naming a missing column or computing over JSON text. Without it (schema unknown) any top-level field
 * is taken as a column.
 */
export function compileValue(node: ValueNode, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  const outermost = allowed === 0;
  if (outermost) {
    if (textGrowth(node) > MAX_GROWTH) return null;
    allowed = allowance(node);
  }
  try {
    const compiled = compileNode(node, d, columns);
    return compiled && sizeOf(compiled) <= allowed ? compiled : null;
  } finally {
    if (outermost) allowed = 0;
  }
}

/**
 * How large the SQL of the value expression that is being compiled may get, its parameters included; 0 while none is.
 * A fragment that names its operand twice (a divisor, both sides of a comparison) is there twice with everything
 * the operand is computed from, so that a dozen of them in one another, a few hundred bytes, made a statement that
 * no database gets through. So each fragment is measured as it is put together, and one that has grown far beyond
 * the expression isn't sent: the records are read and the expression is computed here, once for each.
 */
let allowed = 0;

/**
 * How many times as long as what it is made of a database may make a text (`textGrowth`). It has no bound of its own for
 * one, SQLite makes it within this process, and in memory there is one (`applyFn`).
 */
const MAX_GROWTH = 20;

/** What any expression may take, and what each of its nodes adds. (MySQL folds case with 26 `REPLACE`s.) */
const BASE_SIZE = 10_000;
const NODE_SIZE = 700;

function allowance(node: ValueNode): number {
  let size = BASE_SIZE;
  const add = (part: unknown): void => {
    if (typeof part === "string") size += 3 * part.length;
    else if (Array.isArray(part)) part.forEach(add);
    else if (typeof part === "object" && part !== null) {
      size += NODE_SIZE;
      Object.values(part).forEach(add);
    }
  };
  add(node);
  return size;
}

const sizeOf = ({ sql, params }: SqlFrag): number =>
  params.reduce<number>((size, param) => size + (typeof param === "string" ? param.length : 1), sql.length);

/** The operands compiled, or `null` where one can't be, or they are too large together (`allowed`). */
function compileAll(nodes: readonly ValueNode[], compile: (node: ValueNode) => SqlFrag | null): SqlFrag[] | null {
  const parts: SqlFrag[] = [];
  let size = 0;
  for (const node of nodes) {
    const part = compile(node);
    if (!part || (size += sizeOf(part)) > allowed) return null;
    parts.push(part);
  }
  return parts;
}

function compileNode(node: ValueNode, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  const value = (operand: ValueNode) => compileValue(operand, d, columns);
  // A column, and what is computed from it, has one type: a value that is now a number and now text has none.
  if (valueKind(node, (path) => columns?.get(path)) === "mixed") return null;
  switch (node.type) {
    case "field": {
      if (!TOP.test(node.path)) return null;
      if (columns && node.path !== "uuid") {
        const type = columns.get(node.path);
        // A bigint() column holds the integer, where the expression would compare its stored key; so with a
        // decimal's amount and a native vector's numbers.
        if (type === undefined || JSON_ENCODED.has(type) || type === "bigint" || decimalSpec(type) || vectorDimensions(type) !== null) return null;
      }
      return { sql: d.column(node.path), params: [] };
    }
    case "lit":
      // Inline numeric / boolean / null literals: as bound params they'd be untyped, and Postgres
      // infers untyped params as text in ambiguous spots (e.g. `CASE … THEN ?`), which fails inside
      // `SUM(CASE …)`. Numbers/booleans/null can't carry injection, so inlining them is safe.
      if (typeof node.value === "number") return { sql: String(node.value), params: [] };
      if (typeof node.value === "boolean") return { sql: node.value ? "TRUE" : "FALSE", params: [] };
      if (node.value === null) return { sql: "NULL", params: [] };
      if (isBigintKey(node.value as unknown) || isDecimalKey(node.value as unknown)) return null; // no column holds a key
      return { sql: "?", params: [node.value] };
    case "arith": {
      if (d.arithmetic === false) return null;
      const ps = compileAll(node.operands, (operand) => numberValue(operand, d, columns));
      if (!ps?.length) return null;
      // Only a binary division/modulo pushes down (the shared assembler guards a zero divisor); a
      // longer chain scans (rare). Null-coercion + the divide guard live in `valueSql` so this stays
      // in exact parity with the SQLite compiler and the in-memory reference.
      if ((node.op === "/" || node.op === "%") && ps.length !== 2) return null;
      const whole = node.operands.map((operand) => isWhole(operand, columns));
      if (node.op === "&" || node.op === "|" || node.op === "^") return d.bitwise === false ? null : bitwiseFragment(node.op, ps, whole, d);
      return arithFragment(node.op, ps, d, whole.every(Boolean));
    }
    case "neg": {
      const i = numberValue(node.operand, d, columns);
      return i && negFragment(i);
    }
    case "concat": {
      const ps = compileAll(node.operands, (operand) => textValue(operand, d, columns));
      return ps && concatFragment(ps, (sqls) => d.concat(sqls));
    }
    case "coalesce": {
      const ps = compileAll(node.operands, value);
      return ps && coalesceFragment(ps);
    }
    case "vcompare":
      return compileComparison(node.op, node.left, node.right, d, columns);
    case "vand":
    case "vor": {
      const ps = compileAll(node.operands, (operand) => compileTruth(operand, d, columns));
      if (!ps) return null;
      if (ps.length === 0) return { sql: node.type === "vand" ? "TRUE" : "FALSE", params: [] };
      const join = node.type === "vand" ? " AND " : " OR ";
      return { sql: `(${ps.map((p) => p.sql).join(join)})`, params: ps.flatMap((p) => p.params) };
    }
    case "vnot": {
      const i = compileTruth(node.operand, d, columns);
      return i && { sql: `(NOT ${i.sql})`, params: i.params };
    }
    case "cond": {
      const parts = [compileTruth(node.test, d, columns), value(node.then), value(node.otherwise)];
      if (parts.some((p) => !p)) return null;
      return {
        sql: `CASE WHEN ${parts[0]!.sql} THEN ${parts[1]!.sql} ELSE ${parts[2]!.sql} END`,
        params: parts.flatMap((p) => p!.params)
      };
    }
    case "switch": {
      const tests = compileAll(node.branches.map((branch) => branch.when), (when) => compileTruth(when, d, columns));
      const values = tests && compileAll(node.branches.map((branch) => branch.then), value);
      const e = values && value(node.otherwise);
      if (!tests || !values || !e) return null;
      return {
        sql: `CASE ${tests.map((test, i) => `WHEN ${test.sql} THEN ${values[i]!.sql}`).join(" ")} ELSE ${e.sql} END`,
        params: [...tests.flatMap((test, i) => [...test.params, ...values[i]!.params]), ...e.params]
      };
    }
    case "fn": {
      if (node.fn === "toInt" && d.arithmetic === false) return null;
      if (node.operand.type === "lit") {
        const constant = workedOut(node);
        return constant.type === "lit" && constant.value === null ? null : value(constant); // Postgres sums no bare NULL
      }
      let operand = value(node.operand);
      if (!operand) return null;
      const { fn } = node;
      // A text column can still hold another type on SQLite, whose `length(5)` is 1 and `lower(5)` '5'.
      if (d.name === "sqlite" && node.operand.type === "field" && textOperand(node.operand, columns)) {
        operand = { sql: `CASE typeof(${operand.sql}) WHEN 'text' THEN ${operand.sql} END`, params: [] };
      }
      if (fn === "length" || fn === "substr" || fn === "replaceAll" || fn === "md5") {
        if (!textOperand(node.operand, columns)) return null;
        if (fn === "replaceAll" && String(node.args?.[0]).length > LONGEST_FOUND_BY_STORE) return null;
        return applied(operand, (sql) => d.stringFn?.(fn, sql, node.args ?? []));
      }
      if (fn === "lower" || fn === "upper") {
        return applied(operand, (sql) => d.caseFold?.(sql, fn === "upper", textOperand(node.operand, columns)));
      }
      // Casting text differs per engine (SQLite reads '12abc' as 12, Postgres refuses it): only a value
      // already numeric on every row compiles; text casts run in memory.
      if (!numericOperand(node.operand, (path) => columns?.get(path))) return null;
      if (fn === "toNumber") return operand;
      return applied(operand, (sql) => `(${d.truncate(sql)} + 0)`);
    }
    default:
      return null; // datepart / datestring → scan fallback
  }
}

/** A function of a literal as the literal it gives: its parameter can't be told from those of the function's arguments. */
const workedOut = (node: ValueNode): ValueNode =>
  node.type === "fn" && node.operand.type === "lit" ? { type: "lit", value: applyFn(node.fn, node.operand.value, node.args) } : node;

/**
 * An operand of arithmetic. The reference reads each with `Number()`: true is 1, and text is the number it
 * spells, which the engines each read by rules of their own, or refuse: computed in memory.
 */
function numberValue(node: ValueNode, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  const kind = valueKind(node, (path) => columns?.get(path));
  if (kind === "text") return null;
  const compiled = compileValue(node, d, columns);
  return compiled && kind === "boolean" ? { sql: `(CASE WHEN ${compiled.sql} THEN 1 ELSE 0 END)`, params: compiled.params } : compiled;
}

/**
 * An operand of a concatenation, as text. Only a whole number is written alike everywhere: a fraction or a large
 * number, and true, are what each engine prints (`1e15`, `1000000000000000.0`, `1`), so they join in memory. So
 * does any number on Postgres, which takes the text of `COALESCE(count, '')` for one, and whose cast to text
 * sorts by the database's collation.
 */
function textValue(node: ValueNode, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  if (node.type === "lit" && node.value !== null && typeof node.value !== "string") return { sql: "?", params: [String(node.value)] };
  const kind = valueKind(node, (path) => columns?.get(path));
  if (kind === "boolean" || (kind === "number" && (d.name === "postgres" || numericKind(node, columns) !== "integer"))) return null;
  return compileValue(node, d, columns);
}

/** Whether a value expression is a 64-bit integer (or null) on every row, to the engine as well. */
function isWhole(node: ValueNode, columns?: ReadonlyMap<string, string>): boolean {
  if (node.type === "arith" && node.op === "%") return node.operands.every((operand) => isWhole(operand, columns));
  if (node.type === "arith") return "&|^".includes(node.op);
  if ((node.type === "fn" && node.fn === "length") || (node.type === "lit" && node.value === null)) return true;
  return numericKind(node, columns) === "integer";
}

/** Whether the text `node` gives comes from a text column, whose collation it is then compared by. */
function readsText(node: ValueNode, columns?: ReadonlyMap<string, string>): boolean {
  const reads = (value: ValueNode): boolean => readsText(value, columns);
  switch (node.type) {
    case "field":
      return node.path === "uuid" || ["text", "json"].includes(columns?.get(node.path) ?? ""); // a json() column is a text
    case "concat":
    case "coalesce":
      return node.operands.some(reads);
    case "cond":
      return reads(node.then) || reads(node.otherwise);
    case "switch":
      return reads(node.otherwise) || node.branches.some((branch) => reads(branch.then));
    case "fn":
      return node.fn !== "md5" && reads(node.operand);
    default:
      return false;
  }
}

/** `compileValue` for a value that is compared, sorted or grouped by: a text from no column by code point (`SqlDialect.codePoint`). */
function byCodePoint(node: ValueNode, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  const value = compileValue(node, d, columns);
  if (!value || !d.codePoint || readsText(node, columns) || valueKind(node, (path) => columns?.get(path)) !== "text") return value;
  return { sql: d.codePoint(value.sql), params: value.params };
}

/** Whether a value expression is text (or null) on every row: a text column, a string, a concatenation. */
function textOperand(node: ValueNode, columns?: ReadonlyMap<string, string>): boolean {
  switch (node.type) {
    case "field":
      return columns?.get(node.path) === "text" || node.path === "uuid";
    case "lit":
      return node.value === null || typeof node.value === "string";
    case "concat":
    case "datestring":
      return true;
    case "fn":
      return node.fn === "lower" || node.fn === "upper" || node.fn === "substr" || node.fn === "replaceAll" || node.fn === "md5";
    case "coalesce":
      return node.operands.every((operand) => textOperand(operand, columns));
    case "cond":
      return textOperand(node.then, columns) && textOperand(node.otherwise, columns);
    case "switch":
      return node.branches.every((branch) => textOperand(branch.then, columns)) && textOperand(node.otherwise, columns);
    default:
      return false;
  }
}

/**
 * `node` as the reference reads it for `cond`/`switch`/`vand`/`vor`/`vnot` (`truthy`): false, null, 0 and
 * a missing value are false, anything else true (a string too, the empty one included). A two-valued SQL
 * boolean, so a NULL never makes a test unknown. `null` where the type of `node` isn't known well enough
 * to say (a field with no column of a fixed type, a concatenation…): the expression is then evaluated in
 * memory.
 */
function compileTruth(node: ValueNode, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  if (node.type === "lit") {
    const value = node.value;
    return { sql: value !== false && value !== null && value !== 0 ? "TRUE" : "FALSE", params: [] };
  }
  const frag = compileValue(node, d, columns);
  if (!frag) return null;
  // A comparison or a combination of tests: two-valued already (`compileComparison`, and the operands of
  // vand/vor/vnot are read through here).
  if (node.type === "vcompare" || node.type === "vand" || node.type === "vor" || node.type === "vnot") return frag;
  if (node.type === "field" && columns?.get(node.path) === "boolean") return { sql: `COALESCE(${frag.sql}, FALSE)`, params: frag.params };
  if (numericOperand(node, (path) => columns?.get(path))) return { sql: `COALESCE((${frag.sql}) <> 0, FALSE)`, params: frag.params };
  // Every string is true, the empty one included.
  if (node.type === "field" && (node.path === "uuid" || columns?.get(node.path) === "text")) return { sql: `(${frag.sql} IS NOT NULL)`, params: frag.params };
  return null;
}

/**
 * A comparison of two value expressions, two-valued as in the reference (`compareFragment`, the rule the
 * SQLite compiler shares): a null or absent column equals null, differs from 5, and orders nowhere.
 */
function compileComparison(op: Comparator, left: ValueNode, right: ValueNode, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  // Values of two kinds are never equal and have no order, where an engine reads one as the other: in memory.
  const [leftKind, rightKind] = [left, right].map((node) => valueKind(node, (path) => columns?.get(path)));
  if (leftKind && rightKind && leftKind !== rightKind && leftKind !== "null" && rightKind !== "null") return null;
  if (isConstant(left) && isConstant(right)) {
    return { sql: parseValue({ type: "vcompare", op, left, right }).evaluate({}) === true ? "TRUE" : "FALSE", params: [] };
  }
  [left, right] = [workedOut(left), workedOut(right)];
  // The collation of one side is that of the comparison.
  const bare = readsText(left, columns) || readsText(right, columns);
  const l = bare || isConstant(left) ? compileValue(left, d, columns) : byCodePoint(left, d, columns);
  const r = bare || isConstant(right) ? compileValue(right, d, columns) : byCodePoint(right, d, columns);
  return l && r ? compareFragment(op, l, nullability(left), r, nullability(right)) : null;
}

export interface AggregateSql {
  columns: string;
  groupBy: string;
  params: JsonValue[];
  /**
   * The group-key params a trailing GROUP BY binds a second time. Empty unless `repeatKeys` was asked for:
   * a key that binds a parameter is otherwise grouped by its select-list position.
   */
  groupParams: JsonValue[];
  /** The group keys that select a JSON value as text (SQLite's `jsonKey`), for the backend to parse. */
  jsonKeys?: boolean[];
  /**
   * How each aggregate's `a<i>` column becomes its value, parallel to `plan.aggregates` (`finishAggregate`):
   * absent or `undefined` is the column itself; `"values"` a group's values, summed (or averaged) with
   * the reference's compensated sum; `"ratio"` an exact `SUM` (`a<i>`) over a `COUNT` (`c<i>`).
   */
  finish?: Array<"values" | "ratio" | "text" | undefined>;
}

/**
 * A group key: a value expression, or a field kept as JSON — one with no column (a to-one relation's
 * uuid, an undeclared field, in `_extra`) or a field of an embedded subdocument — as its JSON value
 * (`SqlDialect.jsonKey`), which the drivers return parsed: the relation's uuid string, as on SQLite and
 * Mongo, not a column that doesn't exist.
 */
function compileGroupKey(node: ValueNode, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  const json = node.type === "field" ? jsonSource(node.path, columns) : null;
  if (json && json.path.length > 0) return { sql: d.jsonKey(json.column, json.path), params: [] };
  return isConstant(node) ? compileValue(node, d, columns) : byCodePoint(node, d, columns);
}

/**
 * What a sum/avg reduces over, as far as the SQL is concerned: `"integer"` for an integer-valued column
 * (`integer()`, `date()` epoch ms) or literal, whose `SUM` is exact; `"number"` for any other numeric
 * value, whose native `SUM`/`AVG` (a plain double sum in scan order) is not; `null` when it can't be told.
 * Only consulted once `numericOperand` has proved the operand numeric.
 */
function numericKind(node: ValueNode, columns?: ReadonlyMap<string, string>): "integer" | "number" | null {
  const branches = (nodes: ValueNode[]): "integer" | "number" | null => {
    const kinds = nodes.filter((o) => !(o.type === "lit" && o.value === null)).map((o) => numericKind(o, columns));
    if (kinds.length === 0 || kinds.some((kind) => kind === null)) return null;
    return kinds.every((kind) => kind === "integer") ? "integer" : "number";
  };
  switch (node.type) {
    case "field": {
      const type = columns?.get(node.path);
      return type === "integer" || type === "date" ? "integer" : type === "float" ? "number" : null;
    }
    case "lit":
      return typeof node.value === "number" ? (Number.isSafeInteger(node.value) ? "integer" : "number") : null;
    case "arith":
    case "neg":
      return "number"; // a null operand counts as 0 (`valueSql`), so it is always a number
    case "coalesce":
      return branches(node.operands) === null ? null : "number";
    case "cond":
      return branches([node.then, node.otherwise]);
    case "switch":
      return branches([...node.branches.map((branch) => branch.then), node.otherwise]);
    default:
      return null;
  }
}

/**
 * Compile the SELECT list + GROUP BY for an aggregate, or `null` if any key/value can't push down (the
 * backend then reduces in memory with the reference, `reduceAggregatePlan`).
 *
 * `repeatKeys` writes each group key out again in GROUP BY (binding its params a second time) instead of by
 * its select-list position.
 *
 * `columns` maps the model's real columns to their stored types. A `sum`/`avg`/`min`/`max` pushes down
 * only over an operand they prove numeric (`numericOperand`): the reference ignores every value that
 * isn't a number, and SQL doesn't (MAX of text is text; Postgres refuses SUM(text)). Without `columns`
 * no field is known to be numeric, so those reductions don't push down.
 *
 * `sum`/`avg` must equal the reference's compensated sum (`compensatedSum`), and Postgres and MySQL add
 * plainly in scan order (0.1 + 0.2 + 0.3 is 0.6000000000000001 there). So a sum over a non-integer number
 * returns the group's values instead (`array_agg` / `JSON_ARRAYAGG`) for the backend to sum; an integer
 * `SUM` stays (exact), and an integer `AVG` becomes that exact `SUM` over a `COUNT`, divided by the
 * backend (MySQL's own `AVG` keeps four decimals).
 */
export function compileAggregate(
  plan: AggregatePlan,
  d: SqlDialect,
  columns?: ReadonlyMap<string, string>,
  repeatKeys = false
): AggregateSql | null {
  const fieldType = (path: string) => columns?.get(path);
  const most = plan.aggregates.flatMap(({ op, value }) => (value && (op === "minText" || op === "maxText") ? [value] : []));
  if (swells([...plan.groupBy, ...most].filter((node) => mayBeText(node, columns)))) return null;
  const keyParams: JsonValue[] = [];
  const groupParams: JsonValue[] = [];
  const groupExprs: string[] = [];
  const groupCols: string[] = [];
  const jsonKeys: boolean[] = [];
  for (let i = 0; i < plan.groupBy.length; i++) {
    const g = compileGroupKey(plan.groupBy[i]!, d, columns);
    if (!g) return null;
    const key = plan.groupBy[i]!;
    const json = key.type === "field" ? jsonSource(key.path, columns) : null;
    jsonKeys[i] = d.name === "sqlite" && !!json && json.path.length > 0;
    keyParams.push(...g.params);
    groupCols.push(`${g.sql} AS g${i}`);
    // A constant key (a comparison the repository folded to its answer) splits nothing, and Postgres
    // refuses a constant in GROUP BY (or takes a whole number for a position): it is selected only. pg-mem (asked for `repeatKeys`) crashes on
    // such a select, so there the aggregate is reduced in memory. (So is one an operator makes of its operands: an
    // ordering against null never holds.)
    if (isConstant(plan.groupBy[i]!) || g.sql === "TRUE" || g.sql === "FALSE") {
      if (repeatKeys) return null;
      continue;
    }
    // A key that binds a parameter is grouped by its position in the select list: repeating it would bind
    // fresh placeholders, which Postgres takes for a different expression ("must appear in the GROUP BY
    // clause"), and its alias `g<i>` would name a model column of that name instead (Postgres and MySQL
    // read an ambiguous GROUP BY name as the input column). pg-mem crashes on a position, so it is asked
    // for `repeatKeys` and gets the expression again.
    if (g.params.length > 0 && !repeatKeys) groupExprs.push(String(i + 1));
    else {
      groupExprs.push(g.sql);
      groupParams.push(...g.params);
    }
  }
  const aggParams: JsonValue[] = [];
  const aggCols: string[] = [];
  const finish: Array<"values" | "ratio" | "text" | undefined> = [];
  for (let i = 0; i < plan.aggregates.length; i++) {
    const agg = plan.aggregates[i]!;
    if (agg.op === "count") {
      aggCols.push(`COUNT(*) AS a${i}`);
      continue;
    }
    if (agg.op === "collect") return null; // a sorted set: reduced in memory
    if (agg.op === "minText" || agg.op === "maxText") {
      // A text column's own collation is code-point order on every engine (COLLATE "C", utf8mb4_bin,
      // BINARY), as the reference compares; a computed value would take the server's default collation.
      if (agg.value?.type !== "field" || columns?.get(agg.value.path) !== "text") return null;
      const v = compileValue(agg.value, d, columns);
      if (!v) return null;
      aggParams.push(...v.params);
      aggCols.push(`${agg.op === "minText" ? "MIN" : "MAX"}(${v.sql}) AS a${i}`);
      finish[i] = "text";
      continue;
    }
    if (agg.op !== "countDistinct" && !numericOperand(agg.value!, fieldType)) return null;
    const v = byCodePoint(agg.value!, d, columns);
    if (!v) return null;
    aggParams.push(...v.params);
    if (agg.op === "countDistinct") {
      // COUNT(DISTINCT x) skips NULL on every engine — matches the reference's present-values-only set.
      aggCols.push(`COUNT(DISTINCT ${v.sql}) AS a${i}`);
      continue;
    }
    const kind = agg.op === "sum" || agg.op === "avg" ? numericKind(agg.value!, columns) : null;
    if (kind === "number") {
      aggCols.push(`${d.name === "mysql" ? "JSON_ARRAYAGG" : d.name === "sqlite" ? "json_group_array" : "array_agg"}(${v.sql}) AS a${i}`);
      finish[i] = "values";
      continue;
    }
    // SQLite's SUM of integers is an integer: past 2^53 the driver can't read it as a number (and past
    // 2^63 it overflows). TOTAL adds in floating point, as the reference does once a sum leaves the
    // safe integers.
    const SUM = d.name === "sqlite" ? "TOTAL" : "SUM";
    if (kind === "integer" && agg.op === "avg") {
      aggParams.push(...v.params); // the value appears twice
      aggCols.push(`${SUM}(${v.sql}) AS a${i}, COUNT(${v.sql}) AS c${i}`);
      finish[i] = "ratio";
      continue;
    }
    aggCols.push(`COALESCE(${agg.op === "sum" ? SUM : AGG[agg.op as keyof typeof AGG]}(${v.sql}), 0) AS a${i}`);
  }
  if (finish.filter((how) => how === "values").length > MAX_LISTS) return null;
  // Every key constant: one group, and none at all when no row matches (as the reference has it), not
  // the single row an aggregate with no GROUP BY returns.
  const groupBy = groupExprs.length ? ` GROUP BY ${groupExprs.join(", ")}` : plan.groupBy.length ? " HAVING COUNT(*) > 0" : "";
  const sql: AggregateSql = {
    columns: [...groupCols, ...aggCols].join(", "),
    groupBy,
    params: [...keyParams, ...aggParams],
    groupParams,
    ...(jsonKeys.some(Boolean) ? { jsonKeys } : {})
  };
  return finish.length ? { ...sql, finish } : sql;
}

/** Whether `node` gives a text, or something kept as JSON, for all that is known of the columns. */
const mayBeText = (node: ValueNode, columns?: ReadonlyMap<string, string>): boolean =>
  !["number", "boolean", "null"].includes(valueKind(node, (path) => columns?.get(path)) ?? "");

/** The most sums whose every value the database hands over: with more, the records themselves are read once. */
const MAX_LISTS = 20;

/** Whether a value expression has one value for all records: it reads no field. */
const isConstant = (node: ValueNode): boolean => !hasNode(node, "field");

const WINDOW_FN: Record<WindowFnKind, string> = { rowNumber: "ROW_NUMBER()", rank: "RANK()", denseRank: "DENSE_RANK()" };

/**
 * Compile the window SELECT columns (`ROW_NUMBER()/RANK()/DENSE_RANK() OVER (PARTITION BY … ORDER BY …)
 * AS w<i>`), or `null` if a partition key can't push down or an order key isn't a real column. The
 * caller prepends these to `SELECT *`, so `params` bind *before* the WHERE params.
 */
export function compileWindow(
  plan: WindowPlan,
  d: SqlDialect,
  columns?: ReadonlyMap<string, string>
): { columns: string; params: JsonValue[] } | null {
  const bound: JsonValue[] = [];
  const partitionParts: string[] = [];
  for (const node of plan.partitionBy) {
    const c = byCodePoint(node, d, columns);
    if (!c) return null;
    bound.push(...c.params);
    partitionParts.push(c.sql);
  }
  // Over a real column holding the value, or a computed value of one type (see `compileOrder`).
  const order = compileOrder(plan.order, d, columns);
  if (!order) return null;
  bound.push(...order.params);
  const orderParts = order.keys;
  const over = `OVER (${partitionParts.length ? `PARTITION BY ${partitionParts.join(", ")}` : ""}${
    partitionParts.length && orderParts.length ? " " : ""
  }${orderParts.length ? `ORDER BY ${orderParts.join(", ")}` : ""})`;
  const cols = plan.functions.map((fn, i) => `${WINDOW_FN[fn.kind]} ${over} AS w${i}`).join(", ");
  return { columns: cols, params: plan.functions.flatMap(() => bound) }; // the window is written out for each function
}

/**
 * `ORDER BY` for `order`, or `null` where SQL can't order as the reference does — then the backend sorts in
 * memory. A key is a column holding its value (`sortableColumn`), or a computed value that is text on
 * every row or a number on every row (mixed types order differently per engine). Records without a value
 * go where the key says (`nullsFirst`): Postgres says so (`NULLS FIRST`/`LAST`); SQLite and MySQL order a
 * NULL lowest, so a key that wants otherwise sorts by `<value> IS NULL` first.
 */
export function compileOrder(
  order: readonly SortKey[],
  d: SqlDialect,
  columns?: ReadonlyMap<string, string>
): { sql: string; params: JsonValue[]; keys: string[] } | null {
  const keys: string[] = [];
  const params: JsonValue[] = [];
  if (swells(order.flatMap(({ expr }) => (expr && mayBeText(expr, columns) ? [expr] : [])))) return null;
  for (const key of order) {
    let value: SqlFrag;
    // A constant orders nothing, and one that is a whole number would name a column by its position.
    if (key.expr && isConstant(key.expr)) continue;
    if (key.expr) {
      const typed = textOperand(key.expr, columns) || numericOperand(key.expr, (path) => columns?.get(path));
      const compiled = typed ? byCodePoint(key.expr, d, columns) : null;
      if (!compiled) return null;
      value = compiled;
    } else {
      if (!sortableColumn(key.property, columns)) return null;
      value = { sql: d.column(key.property), params: [] };
    }
    const direction = key.descending ? "DESC" : "ASC";
    const first = nullsFirst(key);
    if (d.name === "postgres") {
      keys.push(`${value.sql} ${direction} NULLS ${first ? "FIRST" : "LAST"}`);
      params.push(...value.params);
    } else if (first === !key.descending) {
      keys.push(`${value.sql} ${direction}`); // where the engine puts NULL already
      params.push(...value.params);
    } else {
      keys.push(`(${value.sql} IS NULL) ${first ? "DESC" : "ASC"}`, `${value.sql} ${direction}`);
      params.push(...value.params, ...value.params);
    }
  }
  return { sql: keys.length ? ` ORDER BY ${keys.join(", ")}` : "", params, keys };
}

/** A long list of `decimal()` values as one parameter, where the dialect binds one: as text on SQLite, whose column is text. */
function decimalMember(col: string, values: JsonValue[], d: SqlDialect): SqlFrag | null {
  if (!d.anyOf || values.length <= (d.inlineListMax ?? INLINE_LIST_MAX)) return null;
  if (d.name === "sqlite") return d.anyOf(col, values as string[]);
  return d.name === "postgres" ? { sql: `${col} = ANY(CAST(? AS numeric[]))`, params: [`{${values.join(",")}}`] } : null;
}

/**
 * `in`/`nin` over a 64-bit integer column (`bigint()`): each stored key as the integer it names, cast to
 * the engine's 64-bit type. A long list binds as one parameter where the dialect binds one: Postgres an
 * array of `bigint`, SQLite a JSON array read with `json_each`. A member that isn't a stored key matches
 * no row (the repository keys every comparand it can), so a list with one is left to the reference.
 */
function compileBigintIn(kind: "in" | "nin", property: string, values: JsonValue[], d: SqlDialect): SqlFrag | null {
  if (!values.every((value) => isBigintKey(value as unknown))) return null;
  const digits = values.map((value) => bigintOfKey(value as string).toString());
  const col = d.column(property);
  let member: SqlFrag;
  if (digits.length > (d.inlineListMax ?? INLINE_LIST_MAX) && d.name === "postgres" && d.anyOf) {
    member = { sql: `${col} = ANY(CAST(? AS bigint[]))`, params: [`{${digits.join(",")}}`] };
  } else if (digits.length > (d.inlineListMax ?? INLINE_LIST_MAX) && d.name === "sqlite") {
    member = { sql: `${col} IN (SELECT CAST(value AS INTEGER) FROM json_each(?))`, params: [JSON.stringify(digits)] };
  } else {
    member = { sql: `${col} IN (${digits.map(() => d.bigintHole).join(", ")})`, params: digits };
  }
  return kind === "in" ? member : { sql: `(${col} IS NULL OR NOT (${member.sql}))`, params: member.params };
}

/**
 * A bitwise operator over operands as signed 64-bit integers, folded left — the reference's `bitwise`.
 * Each operand is coalesced to 0 and cast: Postgres's operators need `bigint` (XOR is `#` there), MySQL's return
 * `BIGINT UNSIGNED` (cast back to signed), and SQLite has no XOR (`(a | b) - (a & b)`). One that isn't a `whole` number
 * is truncated toward zero, and past 64 bits wrapped as the reference wraps it, where the cast would fail the
 * statement on Postgres: less 2^64 as often as it takes (exact in doubles, which are multiples of it out there).
 */
function bitwiseFragment(op: "&" | "|" | "^", parts: SqlFrag[], whole: boolean[], d: SqlDialect): SqlFrag | null {
  const type = d.name === "postgres" ? "bigint" : d.name === "mysql" ? "SIGNED" : "INTEGER";
  const int = (part: SqlFrag, i: number): SqlFrag => {
    const coalesced = { sql: `COALESCE(${part.sql}, 0)`, params: part.params };
    if (whole[i] || d.name === "sqlite") return { sql: `CAST(${coalesced.sql} AS ${type})`, params: part.params };
    const wrap = (x: string) => `${x} - 18446744073709551616e0 * ceil(floor(${x} / 9223372036854775808e0) / 2)`;
    const wrapped = truncated(truncated(double(coalesced, d), wrap), d.truncate);
    return { sql: `CAST(${wrapped.sql} AS ${type})`, params: wrapped.params };
  };
  let result = int(parts[0]!, 0);
  for (let i = 1; i < parts.length; i++) {
    const next = int(parts[i]!, i);
    const params = [...result.params, ...next.params];
    if (d.name === "postgres") result = { sql: `(${result.sql} ${op === "^" ? "#" : op} ${next.sql})`, params };
    else if (d.name === "mysql") result = { sql: `CAST((${result.sql} ${op} ${next.sql}) AS SIGNED)`, params };
    else if (op !== "^") result = { sql: `(${result.sql} ${op} ${next.sql})`, params };
    else result = { sql: `((${result.sql} | ${next.sql}) - (${result.sql} & ${next.sql}))`, params: [...params, ...params] };
    if (sizeOf(result) > allowed) return null;
  }
  return result;
}
