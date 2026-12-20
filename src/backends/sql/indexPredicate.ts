/**
 * A partial unique index's predicate (`IndexSpec.where`) as SQL, for the columnar Postgres / MySQL
 * backends.
 *
 * The predicate is compiled the way a query's filter is (`compileWhere`), so a row is in the index's scope
 * exactly when a query with that `where` would return it — which is how the reference reads it. One
 * addition: an equality with a boolean on a `boolean()` column, which a query leaves to the in-memory
 * scan (bound, a boolean's type differs per driver) but a partial index can't: it is written as the
 * literal `TRUE`/`FALSE`, which both engines compare with their boolean column as the reference does.
 *
 * A predicate that doesn't compile is refused (`partialIndexWhere` throws). Built without its predicate,
 * the index would hold a key on every row and refuse the rows the predicate leaves out.
 */
import type { IndexSpec } from "../../core/Backend.ts";
import type { ExpressionNode } from "../../core/QueryPlan.ts";
import { inlineParams, sqlLiteral } from "../util/inlineSql.ts";
import { uniqueScope } from "../util/unique.ts";
import { compileWhere, type SqlFrag } from "./compile.ts";
import type { SqlDialect } from "./dialect.ts";

const TOP = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Compile a partial index's predicate to a WHERE fragment with `?` placeholders (for the pre-write
 * check, which binds them), or `null` where it has no SQL form here.
 */
export function compileIndexPredicate(node: ExpressionNode, d: SqlDialect, columns?: ReadonlyMap<string, string>): SqlFrag | null {
  switch (node.type) {
    case "and":
    case "or": {
      if (node.expressions.length === 0) return { sql: node.type === "and" ? "1=1" : "0=1", params: [] };
      const parts = node.expressions.map((e) => compileIndexPredicate(e, d, columns));
      if (parts.some((p) => p === null)) return null;
      return { sql: `(${parts.map((p) => p!.sql).join(node.type === "and" ? " AND " : " OR ")})`, params: parts.flatMap((p) => p!.params) };
    }
    case "not": {
      // Two-valued, as in a filter (`compileWhere`): a row whose inner test is unknown (an absent field)
      // is inside `not(...)`, as the reference has it.
      const inner = compileIndexPredicate(node.expression, d, columns);
      return inner && { sql: `NOT COALESCE((${inner.sql}), FALSE)`, params: inner.params };
    }
    case "compare":
      if (typeof node.value === "boolean" && (node.comparator === "=" || node.comparator === "!=") && TOP.test(node.property) && columns?.get(node.property) === "boolean") {
        const col = d.column(node.property);
        const literal = node.value ? "TRUE" : "FALSE";
        // `!=` also matches a missing field, as the reference's does.
        return { sql: node.comparator === "=" ? `${col} = ${literal}` : `(${col} <> ${literal} OR ${col} IS NULL)`, params: [] };
      }
      return compileWhere(node, d, columns);
    // Not in an index: a JSON test's SQL (a `::jsonb` cast, `json_each`, `MEMBER OF`) isn't one an index
    // predicate takes on every engine, nor is presence one the Mongo and in-memory indexes share.
    case "exists":
    case "size":
    case "contains":
      return null;
    default:
      return compileWhere(node, d, columns);
  }
}

/**
 * The SQL predicate to build `index` with, its values written in as literals (DDL binds none):
 * `undefined` for an index that isn't a partial unique one — including one whose `where` only tests that
 * a key field is present, which a unique index already implies (`uniqueScope`). A partial non-unique
 * index is built whole: it serves the same lookups, and a full index refuses nothing. Throws for a
 * predicate with no SQL form.
 */
export function partialIndexWhere(model: string, index: IndexSpec, d: SqlDialect, columns?: ReadonlyMap<string, string>): string | undefined {
  const scope = index.unique ? uniqueScope(index) : undefined;
  if (!scope) return undefined;
  // A list as one placeholder a value, inlined below: an index's WHERE takes no subquery (SQLite's
  // one-parameter `json_each` form) and binds no array parameter.
  const inline: SqlDialect = d.anyOf ? { ...d, anyOf: undefined } : d;
  const fragment = compileIndexPredicate(scope, inline, columns);
  if (!fragment) {
    throw new Error(
      `Can't build the partial unique index "${index.name}" on "${model}": its \`where\` has no ${d.name === "postgres" ? "Postgres" : d.name === "mysql" ? "MySQL" : "SQLite"} SQL form ` +
        `(a test of a field's presence, an array's size or contents, a case-insensitive text match, or a field with no column of a type it can compare). ` +
        `Built without it, the index would refuse the rows its predicate leaves out. Rewrite the predicate with =, !=, <, >, in, between, isNull and and/or/not over the model's columns.`
    );
  }
  return inlineParams(fragment.sql, fragment.params, (value) => sqlLiteral(d.name, value));
}
