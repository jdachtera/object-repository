/**
 * The compatibility window: keeping a renamed field readable by builds that don't know the new name
 * (ARCHITECTURE.md §13).
 *
 * A gated rename leaves both fields in the store for as long as the window is open. The question that
 * decides everything else is which of the two is authoritative, and the answer is **the legacy one**.
 *
 * Mirroring can only ever be one-way, because only the newer build knows both names. If the canonical
 * field were authoritative, an older build updating the legacy field would leave the canonical one
 * present but stale — and nothing in the record could say which was fresher, so a reader coalescing
 * `canonical ?? legacy` would confidently return the stale value. The legacy field is the one *both*
 * generations write, which makes it the only one always current. So the new build writes through to
 * it and reads back from it, and the canonical field it exposes is a projection.
 *
 * Because the legacy field holds the value, a query naming the canonical field is rewritten to name
 * the legacy one — a pure **name substitution**, not a coalesce. That matters for two reasons: it is
 * exact for every comparator, sort key, projection entry and group key without a per-operator table,
 * and it preserves index push-down. A coalesce isn't even expressible here — `ExpressionNode`
 * predicates carry a `property: string`, not a value expression, so it would mean downgrading a
 * comparison to an opaque computed expression and losing the index with it.
 */
import type { AggregatePlan, ExpressionNode, QueryPlan, ValueNode, WindowPlan } from "../core/QueryPlan.ts";
import type { JsonObject, SortKey } from "../core/types.ts";
import { holdsData } from "../expressions/names.ts";

/** canonical field name → the legacy field that actually holds its value. */
export type Mirrors = ReadonlyMap<string, string>;

/** The path that holds the value of `path`: itself, or the same path under a mirrored field's legacy name. */
export function storedPath(path: string, mirrors: Mirrors): string {
  if (mirrors.size === 0) return path;
  for (let end = path.length; end > 0; end = path.lastIndexOf(".", end - 1)) {
    const legacy = mirrors.get(path.slice(0, end));
    if (legacy !== undefined) return legacy + path.slice(end);
  }
  return path;
}

/**
 * `record` as a rule that names the canonical fields should judge it: each takes the value its legacy field holds,
 * and is absent where that is.
 */
export function authoritative(record: JsonObject, mirrors: Mirrors): JsonObject {
  if (mirrors.size === 0) return record;
  const view = { ...record };
  for (const [canonical, legacy] of mirrors) {
    if (record[legacy] === undefined) delete view[canonical];
    else view[canonical] = record[legacy]!;
  }
  return view;
}

/** Rewrite a plan so every reference to a mirrored field names the field that holds the value. */
export function substitutePlan(plan: QueryPlan, mirrors: Mirrors): QueryPlan {
  if (mirrors.size === 0) return plan;
  const next: QueryPlan = { ...plan, where: substituteNode(plan.where, mirrors), order: substituteOrder(plan.order, mirrors) };
  if (plan.project) next.project = plan.project.map((field) => mirrors.get(field) ?? field);
  return next;
}

/** The aggregate-plan equivalent: filter, grouping keys and every aggregated value expression. */
export function substituteAggregate(plan: AggregatePlan, mirrors: Mirrors): AggregatePlan {
  if (mirrors.size === 0) return plan;
  return {
    ...plan,
    where: substituteNode(plan.where, mirrors),
    groupBy: plan.groupBy.map((value) => substituteValue(value, mirrors)),
    aggregates: plan.aggregates.map((stage) =>
      stage.value ? { ...stage, value: substituteValue(stage.value, mirrors) } : stage
    )
  };
}

/** The window-plan equivalent: filter, ordering, and each function's partition and order keys. */
export function substituteWindow(plan: WindowPlan, mirrors: Mirrors): WindowPlan {
  if (mirrors.size === 0) return plan;
  return {
    ...plan,
    where: substituteNode(plan.where, mirrors),
    order: substituteOrder(plan.order, mirrors),
    partitionBy: plan.partitionBy.map((value) => substituteValue(value, mirrors))
  };
}

function substituteOrder(order: SortKey[], mirrors: Mirrors): SortKey[] {
  return order.map((key) => {
    if (key.expr) return { ...key, expr: substituteValue(key.expr, mirrors) };
    const property = storedPath(key.property, mirrors);
    return property === key.property ? key : { ...key, property };
  });
}

/**
 * Rewrite every property reference in a predicate tree.
 *
 * Structural recursion over the node union rather than a per-type table: any node carrying a
 * `property` gets it substituted, and any node carrying children recurses. A node shape added later
 * without a matching case here would silently miss substitution, so the field is copied generically.
 */
export function substituteNode(node: ExpressionNode, mirrors: Mirrors): ExpressionNode {
  return rewrite(node, mirrors) as ExpressionNode;
}

/** Rewrite field references inside a computed value expression. */
export function substituteValue(value: ValueNode, mirrors: Mirrors): ValueNode {
  return rewrite(value, mirrors) as ValueNode;
}

/**
 * Rewrite every field reference in an AST, whatever its shape.
 *
 * Deliberately shape-agnostic rather than a case per node type. The union has predicates keyed on
 * `property`, field value-expressions keyed on `path`, and children under differently-named keys
 * (`expressions`, `value`, …) — enumerating those is exactly how a substitution silently misses a
 * node kind that gets added later, and a missed one doesn't fail loudly, it just reads the wrong
 * field. So: recurse into anything that looks like a node, and rewrite both reference keys wherever
 * they appear.
 *
 * The one thing left alone is what a node holds of the application's data (`holdsData`): a compared object
 * may look like a node.
 */
function rewrite(node: unknown, mirrors: Mirrors): unknown {
  if (mirrors.size === 0 || !isNode(node)) return node;
  const source = node as Record<string, unknown>;
  // A pushed-down semi-join names the other model's fields, already in their stored names.
  if (source.type === "related") return node;
  const out: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(source)) {
    if (holdsData(source, key)) {
      out[key] = value;
    } else if ((key === "property" || key === "path") && typeof value === "string") {
      out[key] = storedPath(value, mirrors);
    } else if (source.type === "any" && key === "predicate") {
      // `any(items, pred)`: the predicate names fields of each *element*, not of this model, so the
      // model's windows don't apply inside it.
      out[key] = value;
    } else if (key === "branches" && Array.isArray(value)) {
      // `switch` branches are plain `{ when, then }` pairs, not nodes — rewrite inside each.
      out[key] = value.map((branch) =>
        typeof branch === "object" && branch !== null
          ? Object.fromEntries(Object.entries(branch as Record<string, unknown>).map(([k, v]) => [k, rewrite(v, mirrors)]))
          : branch
      );
    } else if (Array.isArray(value)) {
      out[key] = value.map((item) => (isNode(item) ? rewrite(item, mirrors) : item));
    } else if (isNode(value)) {
      out[key] = rewrite(value, mirrors);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function isNode(candidate: unknown): boolean {
  return typeof candidate === "object" && candidate !== null && typeof (candidate as { type?: unknown }).type === "string";
}
