import type { JsonObject, JsonValue, Paging, SortKey } from "../../core/types.ts";
import type { ExpressionNode, QueryPlan } from "../../core/QueryPlan.ts";
import { and, gt } from "../../expressions/builders.ts";
import { parse } from "../../expressions/parse.ts";
import { compareText, primitive } from "../../expressions/nodes.ts";
import { orderComparator } from "../../expressions/order.ts";

/**
 * Reference query execution for scan-only backends (in-memory, localStorage, ...): filter by
 * evaluating the expression in memory, then order, then page (ARCHITECTURE.md §3).
 *
 * It runs `parse(plan.where)`, so a plan that arrived serialized over a transport executes here
 * without any special-casing.
 */
export function scan(records: JsonObject[], plan: QueryPlan): JsonObject[] {
  const matcher = parse(plan.where);
  const filtered = records.filter((record) => matcher.match(record));
  const ordered = applyOrder(filtered, plan.order);
  return applyPaging(ordered, plan.paging);
}

/** The top-level fields a serialized filter, order or value names: what a read has to return for it to be evaluated here. */
export function fieldsNamed(node: unknown, into = new Set<string>()): Set<string> {
  if (Array.isArray(node)) for (const item of node) fieldsNamed(item, into);
  else if (typeof node === "object" && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      if ((key === "property" || key === "path" || key === "local") && typeof value === "string") into.add(value.split(".")[0]!);
      else fieldsNamed(value, into);
    }
  }
  return into;
}

/** The conditions of a filter that all have to hold. */
export function conjuncts(where: ExpressionNode): ExpressionNode[] {
  return where.type === "and" ? where.expressions.flatMap(conjuncts) : [where];
}

/**
 * The uuids a filter names, where it can match no other record: by a `uuid = …` or `uuid IN (…)` that has to hold.
 * A store keyed by uuid then reads those records rather than the table. `null` where it names none.
 */
export function uuidsNamed(where: ExpressionNode): string[] | null {
  let named: readonly JsonValue[] | null = null;
  for (const node of conjuncts(where)) {
    const values = node.type === "in" ? node.values : node.type === "compare" && node.comparator === "=" ? [node.value] : null;
    if (values && (node as { property: string }).property === "uuid" && (!named || values.length < named.length)) named = values;
  }
  return named && [...new Set(named.filter((value) => typeof value === "string"))];
}

/** Fewest and most records `scanPage` asks for at once, unless the page itself is larger. */
const MIN_BATCH = 100;
const MAX_BATCH = 2000;

/**
 * A page in uuid order (`pageByUuid`, a portable search) under a filter its store can run only a part of:
 * read in that order a batch at a time, through the store's own query (`read`) with the part it can run
 * (`narrowed`), and held here to the conditions it can't (`residual`), until the page is full. Read whole for
 * every page instead, a table is read as often as it has pages. `null` for any other plan: without an end, or
 * in another order, every record has to be read.
 */
export async function scanPage(
  plan: QueryPlan,
  narrowed: ExpressionNode,
  residual: ExpressionNode,
  read: (plan: QueryPlan) => Promise<JsonObject[]>
): Promise<JsonObject[] | null> {
  const { start, end } = plan.paging;
  const [key, ...more] = plan.order;
  if (end === undefined || more.length || key?.property !== "uuid" || key.descending || key.expr) return null;
  if (end <= start) return [];
  const matcher = parse(residual);
  const project = plan.project && [...new Set([...plan.project, ...fieldsNamed(residual)])];
  const found: JsonObject[] = [];
  let after: string | null = null;
  let wanted = end;
  for (let seen = 0; ; ) {
    const size = Math.max(MIN_BATCH, Math.min(wanted, Math.max(MAX_BATCH, end)));
    const where: ExpressionNode = after === null ? narrowed : and(parse(narrowed), gt("uuid", after)).serialize();
    const rows: JsonObject[] = await read({ model: plan.model, where, order: plan.order, paging: { start: 0, end: size }, ...(project ? { project } : {}) });
    for (const row of rows) if (matcher.match(row) && found.push(row) === end) return found.slice(start);
    if (rows.length < size) return found.slice(start);
    seen += rows.length;
    after = String(rows[rows.length - 1]!.uuid);
    // As many as it takes at the rate they have matched so far, and a little over.
    wanted = found.length ? Math.ceil(((end - found.length) * seen * 1.1) / found.length) : size * 2;
  }
}

export function applyOrder(records: JsonObject[], order: SortKey[]): JsonObject[] {
  if (order.length === 0) {
    return records;
  }
  return [...records].sort(orderComparator(order, compareValues));
}

export function applyPaging(records: JsonObject[], paging: Paging): JsonObject[] {
  return records.slice(paging.start, paging.end);
}

function compareValues(a: unknown, b: unknown): number {
  if (a === b) return 0;
  // Strings by code point, as every store orders them (`compareText`), not by UTF-16 code unit.
  if (typeof a === "string" && typeof b === "string") return compareText(a, b);
  return (primitive(a) as number | string) < (primitive(b) as number | string) ? -1 : 1;
}
