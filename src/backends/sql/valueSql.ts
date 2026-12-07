/**
 * Shared SQL construction for the value-expression operators whose semantics MUST agree across every
 * SQL backend (the columnar Postgres/MySQL compiler in `compile.ts` and the JSON-blob SQLite compiler
 * in `SQLiteBackend.ts`). Those two backends store data differently — real columns vs `json_extract`
 * of a blob — and traverse the AST differently (a nullable node-recursion that can decline push-down,
 * vs a total visitor), so their field access, literals, and date functions rightly differ. But the
 * *operator* rules — how arithmetic coerces null operands, the divide-by-zero guard, concat's null
 * substitution — are exactly the parity contract the cross-backend tests pin, and a divergence here is
 * the class of bug the review found. These assemblers take operands that each backend already compiled
 * to `{ sql, params }` fragments and combine them, so that rule lives in one place.
 */
import type { JsonValue } from "../../core/types.ts";
import type { ArithOp, ValueNode } from "../../core/QueryPlan.ts";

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
    default:
      return false; // concat / datestring (text), vcompare / vand / vor / vnot (boolean)
  }
}

export interface SqlFragment {
  sql: string;
  params: JsonValue[];
}

const zero = (part: SqlFragment): string => `COALESCE(${part.sql}, 0)`;

/** Truncate-toward-zero for the mod formula. SQLite's default (`CAST … AS INTEGER`) truncates; the SQL
 *  engines pass their own (a corrected CAST / `truncate(x,0)`) because CAST *rounds* there. */
const defaultTruncate = (sql: string): string => `CAST(${sql} AS INTEGER)`;

/** Stands for the operand while a dialect's truncation is rendered; never valid SQL, so never a clash. */
const OPERAND = "\u0000operand\u0000";

/**
 * `truncate(q)`, with q's params bound once for every place the truncation names it: Postgres's builds
 * on CAST and comparisons and repeats its argument (see `SqlDialect.truncate`).
 */
function truncated(q: SqlFragment, truncate: (sql: string) => string): SqlFragment {
  const pieces = truncate(OPERAND).split(OPERAND);
  return { sql: pieces.join(q.sql), params: pieces.slice(1).flatMap(() => q.params) };
}

/**
 * Arithmetic over already-compiled operands. Each operand is `COALESCE`d to 0 because the in-memory
 * reference coerces a null/missing operand to 0 (`num()`) — a bare `a + b` would NULL-propagate. The
 * reference is JS arithmetic, so:
 *  - `/` is **float** division (`b === 0 ? 0 : a / b`); a bare `a / b` truncates on Postgres and SQLite
 *    for integer operands, so force float with `* 1.0`.
 *  - `%` is the JS remainder (`b === 0 ? 0 : a % b`), truncated toward zero — `a - b * trunc(a / b)`.
 *    A bare `%` errors on Postgres for floats and truncates to integer on SQLite; this formula matches
 *    the reference on every engine. `truncate` is dialect-supplied (see `defaultTruncate`), and may
 *    name its argument more than once (see `truncated`).
 * Both are wrapped in a `CASE` that returns 0 for a zero divisor. Division/modulo are binary here.
 */
export function arithFragment(op: ArithOp, parts: SqlFragment[], truncate: (sql: string) => string = defaultTruncate): SqlFragment {
  if ((op === "/" || op === "%") && parts.length === 2) {
    const [a, b] = parts as [SqlFragment, SqlFragment];
    const A = zero(a);
    const B = zero(b);
    if (op === "/") {
      return {
        sql: `(CASE WHEN ${B} = 0 THEN 0 ELSE (${A} * 1.0 / ${B}) END)`,
        params: [...b.params, ...a.params, ...b.params] // WHEN(b), then a, b in the ELSE
      };
    }
    const t = truncated({ sql: `${A} * 1.0 / ${B}`, params: [...a.params, ...b.params] }, truncate);
    return {
      sql: `(CASE WHEN ${B} = 0 THEN 0 ELSE (${A} - ${B} * ${t.sql}) END)`,
      params: [...b.params, ...a.params, ...b.params, ...t.params] // WHEN(b), a, b, then the truncation's
    };
  }
  return { sql: `(${parts.map(zero).join(` ${op} `)})`, params: parts.flatMap((part) => part.params) };
}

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
