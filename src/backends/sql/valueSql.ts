/**
 * Shared SQL construction for the value-expression operators whose semantics MUST agree across every
 * SQL backend (the columnar Postgres/MySQL compiler in `compile.ts` and the JSON-blob SQLite compiler
 * in `SQLiteBackend.ts`). Those two backends store data differently — real columns vs `json_extract`
 * of a blob — and traverse the AST differently (a nullable node-recursion that can decline push-down,
 * vs a total visitor), so their field access, literals, and date functions rightly differ. But the
 * *operator* rules — how arithmetic coerces null operands, the divide-by-zero guard, concat's null
 * substitution — are exactly the parity contract the cross-backend tests pin. These assemblers take
 * operands that each backend already compiled to `{ sql, params }` fragments and combine them, so that
 * rule lives in one place.
 */
import type { JsonValue } from "../../core/types.ts";
import type { ArithOp, Comparator, ValueNode } from "../../core/QueryPlan.ts";
import type { SqlDialect } from "./dialect.ts";

/** Stored-type tags whose values are always numbers (a `date` is stored as epoch milliseconds). */
const NUMERIC_TYPES: ReadonlySet<string> = new Set(["integer", "float", "date"]);

/**
 * Whether a value expression is a number or null on every row, as far as the stored types of the fields
 * it reads show. `fieldType` gives a property's stored-type tag (`undefined` where it isn't a declared
 * top-level field).
 *
 * `sum`/`avg`/`min`/`max` reduce finite numbers only and ignore every other value (the reference,
 * `aggregateReduce.ts`). SQL's aggregates don't: MAX over text returns the text, MySQL's SUM reads '42'
 * as 42 and a boolean as 0/1, and Postgres refuses SUM(text) and COALESCE(MAX(text), 0). So the SQL
 * backends push one of these down only over an operand this proves numeric, and reduce any other in
 * memory with the reference. A field of any other type, a string or boolean literal, a comparison or a
 * concatenation is not; arithmetic is when its operands are (the SQL arithmetic coalesces a NULL operand
 * to 0 the way the reference does, but over text it differs or fails); `cond`/`switch` when each branch
 * value is (their tests may be anything); `coalesce` when each operand is.
 */
export function numericOperand(node: ValueNode, fieldType: (path: string) => string | undefined): boolean {
  const numeric = (n: ValueNode): boolean => numericOperand(n, fieldType);
  switch (node.type) {
    case "field":
      return NUMERIC_TYPES.has(fieldType(node.path) ?? "");
    case "lit":
      return node.value === null || typeof node.value === "number";
    case "arith":
    case "coalesce":
      return node.operands.every(numeric);
    case "neg":
    case "datepart":
      return numeric(node.operand);
    case "cond":
      return numeric(node.then) && numeric(node.otherwise);
    case "switch":
      return node.branches.every((branch) => numeric(branch.then)) && numeric(node.otherwise);
    case "fn":
      return node.fn === "toNumber" || node.fn === "toInt" || node.fn === "length";
    default:
      return false; // concat / datestring (text), vcompare / vand / vor / vnot (boolean)
  }
}

/** What a value expression is on every row where it isn't null: `mixed` where that depends on the row. */
export type ValueKind = "number" | "text" | "boolean" | "null" | "mixed";

/**
 * The kind of value `node` has, as far as the stored types of the fields it reads show; `undefined` where they
 * don't (a field with no declared type, a type of a dialect's own). A typed column holds one kind, and an
 * operator over operands of another is either refused by the engine (Postgres: `COALESCE(count, 'none')`) or
 * reads them as it sees fit (MySQL: `'12' = 12`), where the reference takes each value for what it is.
 */
export function valueKind(node: ValueNode, fieldType: (path: string) => string | undefined): ValueKind | undefined {
  const common = (nodes: readonly ValueNode[]): ValueKind | undefined => {
    const kinds = new Set(nodes.map((n) => valueKind(n, fieldType)));
    kinds.delete("null");
    if (kinds.size > 1) return kinds.has(undefined) ? undefined : "mixed";
    return kinds.size ? [...kinds][0] : "null";
  };
  switch (node.type) {
    case "field": {
      const type = node.path === "uuid" ? "text" : fieldType(node.path);
      if (type === "text" || type === "json") return "text"; // a json() column holds the text the reference reads
      return type === "boolean" ? "boolean" : NUMERIC_TYPES.has(type ?? "") ? "number" : undefined;
    }
    case "lit":
      if (node.value === null) return "null";
      return typeof node.value === "number" ? "number" : typeof node.value === "string" ? "text" : typeof node.value === "boolean" ? "boolean" : undefined;
    case "arith":
    case "neg":
    case "datepart":
      return "number";
    case "concat":
    case "datestring":
      return "text";
    case "fn":
      return node.fn === "toNumber" || node.fn === "toInt" || node.fn === "length" ? "number" : "text";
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
    default:
      return undefined;
  }
}

export interface SqlFragment {
  sql: string;
  params: JsonValue[];
}

/** Stands for the operand while a dialect's truncation is rendered; never valid SQL, so never a clash. */
const OPERAND = "\u0000operand\u0000";

/** `sql`, rendered around `OPERAND`, with `operand` in its place: its params bound once for each time it is there. */
function withOperand(sql: string, operand: SqlFragment): SqlFragment {
  const pieces = sql.split(OPERAND);
  return { sql: pieces.join(operand.sql), params: pieces.slice(1).flatMap(() => operand.params) };
}

/** `truncate(q)`, with q's params bound once for every place the truncation names it (see `SqlDialect.truncate`). */
export function truncated(q: SqlFragment, truncate: (sql: string) => string): SqlFragment {
  return withOperand(truncate(OPERAND), q);
}

/**
 * What `call`, a dialect's rendering of a function, makes of `operand`: with the operand's params once for every
 * place it is named in, and the function's own (`replaceAll`'s texts) where its placeholders are. `call` is given
 * a stand-in, for an operand that is a bare `?` can't be told from those. `null` where the dialect has no such
 * function, or its placeholders and params don't pair up.
 */
export function applied(operand: SqlFragment, call: (sql: string) => SqlFragment | string | null | undefined): SqlFragment | null {
  const rendered = call(OPERAND);
  if (!rendered) return null;
  const { sql, params } = typeof rendered === "string" ? { sql: rendered, params: [] } : rendered;
  const pieces = sql.split(OPERAND);
  const bound: JsonValue[] = [];
  let own = 0;
  pieces.forEach((piece, i) => {
    if (i > 0) bound.push(...operand.params);
    const holes = piece.split("?").length - 1;
    bound.push(...params.slice(own, own + holes));
    own += holes;
  });
  return own === params.length ? { sql: pieces.join(operand.sql), params: bound } : null;
}

/** SQL around compiled operands, each with its params where it stands. */
function sqlOf(texts: TemplateStringsArray, ...parts: SqlFragment[]): SqlFragment {
  return { sql: parts.reduce((sql, part, i) => sql + part.sql + texts[i + 1]!, texts[0]!), params: parts.flatMap((part) => part.params) };
}

/** What the arithmetic of a SQL dialect goes by. */
export type Arithmetic = Pick<SqlDialect, "name" | "truncate" | "bitwise">;

/**
 * An operand as the double the reference computes with. Postgres and MySQL compute whole numbers in 64 bits, and
 * fail the statement over a product past them: one record with a large number would fail everybody's query. SQLite
 * goes on in doubles by itself.
 */
export function double(part: SqlFragment, d: Pick<SqlDialect, "name">): SqlFragment {
  return d.name === "postgres" ? sqlOf`${part}::double precision` : d.name === "mysql" ? sqlOf`(${part} * 1e0)` : part;
}

/**
 * Arithmetic over already-compiled operands. Each operand is `COALESCE`d to 0 because the in-memory
 * reference coerces a null/missing operand to 0 (`num()`) — a bare `a + b` would NULL-propagate. The
 * reference is JS arithmetic, so:
 *  - it is in doubles: the first operand is one (`double`), and so is what is computed with it.
 *  - `/` is **float** division (`b === 0 ? 0 : a / b`); a bare `a / b` truncates on SQLite for integer operands.
 *  - `%` is the JS remainder (`b === 0 ? 0 : a % b`), truncated toward zero. Of two `whole` numbers it is the
 *    engine's own `%`, which is exact. Otherwise it is `a - b * trunc(a / b)`: a bare `%` errors on Postgres for
 *    floats and truncates to integer on SQLite. (MySQL's is the remainder of doubles, too; pg-mem has none.)
 *    `truncate` is dialect-supplied, and may name its argument more than once (see `truncated`).
 * Both are wrapped in a `CASE` that returns 0 for a zero divisor. Division/modulo are binary here. An operand named
 * twice is there twice with all it is computed from: see `compileValue` for what keeps that in bounds.
 */
export function arithFragment(op: ArithOp, parts: SqlFragment[], d: Arithmetic, whole = false): SqlFragment {
  // Written into the statement as it is, from a plan that may come from a client: only a known one.
  if (!ARITH_OPS.has(op)) throw new Error(`Unknown arithmetic operator ${JSON.stringify(op)}.`);
  const [a, ...rest] = parts.map((part) => sqlOf`COALESCE(${part}, 0)`) as [SqlFragment, ...SqlFragment[]];
  const b = rest[0];
  if (b && op === "%" && whole && d.bitwise !== false) return sqlOf`(CASE WHEN ${b} = 0 THEN 0 ELSE ${a} % ${b} END)`;
  const A = double(a, d);
  if (b && op === "%" && d.name === "mysql") return sqlOf`(CASE WHEN ${b} = 0 THEN 0 ELSE ${A} % ${b} END)`;
  if (b && (op === "/" || op === "%")) {
    const quotient = d.name === "sqlite" ? sqlOf`${A} * 1.0 / ${b}` : sqlOf`${A} / ${b}`;
    const result = op === "/" ? quotient : sqlOf`${A} - ${b} * ${truncated(quotient, d.truncate)}`;
    return sqlOf`(CASE WHEN ${b} = 0 THEN 0 ELSE (${result}) END)`;
  }
  return { sql: `(${[A, ...rest].map((part) => part.sql).join(` ${op} `)})`, params: parts.flatMap((part) => part.params) };
}

const ARITH_OPS: ReadonlySet<string> = new Set<ArithOp>(["+", "-", "*", "/", "%", "&", "|", "^"]);

/** Negation, with the operand coerced to 0 (so `-null` is 0, not NULL) — matches `-num(x)`. */
export function negFragment(inner: SqlFragment): SqlFragment {
  return { sql: `(-COALESCE(${inner.sql}, 0))`, params: inner.params };
}

/**
 * String concatenation with each operand coerced to `''` (the reference substitutes `""` for null).
 * `join` builds the engine's concatenation from the coerced operand SQLs — `||` for SQLite/Postgres,
 * `CONCAT(...)` for MySQL (passed in by the caller so the dialect stays the owner of that choice).
 */
export function concatFragment(parts: SqlFragment[], join: (sqls: string[]) => string): SqlFragment {
  return { sql: join(parts.map((part) => `COALESCE(${part.sql}, '')`)), params: parts.flatMap((part) => part.params) };
}

/** `COALESCE(a, b, …)` — first non-null operand; no per-operand coercion (that IS the operator). */
export function coalesceFragment(parts: SqlFragment[]): SqlFragment {
  return { sql: `COALESCE(${parts.map((part) => part.sql).join(", ")})`, params: parts.flatMap((part) => part.params) };
}

/**
 * Whether a value expression can be null: `always` for the null literal; `never` for any other literal
 * and for the operators that never yield null on any engine — arithmetic and negation (a null operand
 * counts as 0), concatenation (as `""`) and a comparison (two-valued, `compareFragment`); `maybe` for
 * anything else (a field, absent or null on some row; `coalesce`, `cond`, … over one). The comparison
 * compilers leave out a null test that can't hold.
 */
export type Nullability = "never" | "always" | "maybe";

export function nullability(node: ValueNode): Nullability {
  switch (node.type) {
    case "lit":
      return node.value === null ? "always" : "never";
    case "arith":
    case "neg":
    case "concat":
    case "vcompare":
      return "never";
    default:
      return "maybe";
  }
}

const COMPARE_OP: Record<Comparator, string> = { "=": "=", "!=": "<>", ">": ">", "<": "<", ">=": ">=", "<=": "<=" };
const TRUE: SqlFragment = { sql: "TRUE", params: [] };
const FALSE: SqlFragment = { sql: "FALSE", params: [] };

/** `part IS NULL`, folded to a constant where the nullability decides it. */
function isNullFragment(part: SqlFragment, can: Nullability): SqlFragment {
  if (can === "never") return FALSE;
  if (can === "always") return TRUE;
  return { sql: `(${part.sql} IS NULL)`, params: part.params };
}

function andFragment(a: SqlFragment, b: SqlFragment): SqlFragment {
  if (a === FALSE || b === FALSE) return FALSE;
  if (a === TRUE) return b;
  if (b === TRUE) return a;
  return { sql: `(${a.sql} AND ${b.sql})`, params: [...a.params, ...b.params] };
}

function notFragment(a: SqlFragment): SqlFragment {
  if (a === TRUE) return FALSE;
  if (a === FALSE) return TRUE;
  return { sql: `(NOT ${a.sql})`, params: a.params };
}

/**
 * A comparison of two compiled value expressions, two-valued as the reference's `compareJson` is — a
 * missing field reads as null there, and is SQL NULL here:
 *  - `=` holds when the sides are equal or both null, and `!=` is its negation (so `5 != null` holds);
 *  - `<` and `>` hold only between two present values;
 *  - `<=` and `>=` hold when the sides are equal — both null included — or ordered.
 * Bare SQL is three-valued: `x = NULL` is NULL, which a WHERE or a CASE takes as false and `NOT` keeps
 * NULL, so `cmp(x, "=", null)` would never hold and `x != 5` would miss a null `x`. Here the comparison is the bare
 * one when both sides are present, and `COALESCE`s to what it is with a null side. Each side's
 * `Nullability` keeps out a test that can't hold — and a `? IS NULL` over a bound string, a parameter
 * Postgres can't type. (Operands of different types still compare as the engine compares them.)
 */
export function compareFragment(op: Comparator, left: SqlFragment, leftCan: Nullability, right: SqlFragment, rightCan: Nullability): SqlFragment {
  const bothNull = andFragment(isNullFragment(left, leftCan), isNullFragment(right, rightCan));
  const whenNull = op === "<" || op === ">" ? FALSE : op === "!=" ? notFragment(bothNull) : bothNull;
  // A comparison with the null literal is NULL whatever the other side holds: only the null case is left.
  if (leftCan === "always" || rightCan === "always") return whenNull;
  const bare: SqlFragment = { sql: `(${left.sql} ${COMPARE_OP[op]} ${right.sql})`, params: [...left.params, ...right.params] };
  if (leftCan === "never" && rightCan === "never") return bare;
  return { sql: `COALESCE(${bare.sql}, ${whenNull.sql})`, params: [...bare.params, ...whenNull.params] };
}
