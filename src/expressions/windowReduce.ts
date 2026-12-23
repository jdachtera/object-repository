/**
 * The reference computation for a `WindowPlan` — ranking functions over a filtered row set
 * (ARCHITECTURE.md §11). This is the single source of truth for what `rowNumber`/`rank`/`denseRank`
 * *mean*: a backend that pushes the window down (SQL `OVER (…)`, Mongo `$setWindowFields`) must produce
 * the same numbers this produces over the same rows. Lives in the expression layer (value-node
 * evaluation only) so both the in-memory fallback and any server-side reducer share it.
 *
 * Semantics (matching SQL / Mongo): rows are partitioned by the evaluated `partitionBy` tuple, ordered
 * within each partition by `order`, then numbered — `rowNumber` is 1,2,3… (ties broken by input
 * order), `rank` is 1,1,3 (ties share a rank, then a gap), `denseRank` is 1,1,2 (ties share, no gap).
 * Rows are returned in their *input* order with the window columns merged in.
 */
import type { SortKey, JsonObject, JsonValue } from "../core/types.ts";
import type { WindowPlan, WindowFn } from "../core/QueryPlan.ts";
import { HeldTexts, valueReader } from "./values.ts";
import { compareText, primitive } from "./nodes.ts";
import { TextKeys } from "./textKeys.ts";
import { orderComparator } from "./order.ts";

/** Compare two rows by the plan's order keys (null placement as `scan.ts` orders). Returns -1/0/1. */
const rankComparator = (order: readonly SortKey[]) => orderComparator(order, compareForRank);

/** Ordering used for ranking: null/undefined sort first, then natural `<`; mismatched types are equal. */
function compareForRank(a: JsonValue | undefined, b: JsonValue | undefined): number {
  const an = a === null || a === undefined;
  const bn = b === null || b === undefined;
  if (an || bn) return an === bn ? 0 : an ? -1 : 1;
  if (typeof a !== typeof b) return 0;
  if (typeof a === "string") return compareText(a, b as string); // by code point, as the stores rank
  const [x, y] = [primitive(a), primitive(b)];
  return x < y ? -1 : x > y ? 1 : 0;
}

/**
 * Assign one window function's value across an *already-ordered* partition. Two rows are peers (tie for
 * a rank) where `cmp` finds them equal: they share every order-key value.
 */
function assign(fn: WindowFn, cmp: (a: JsonObject, b: JsonObject) => number, ordered: readonly JsonObject[]): Map<JsonObject, number> {
  const out = new Map<JsonObject, number>();
  let rank = 0;
  let dense = 0;
  for (let i = 0; i < ordered.length; i++) {
    const row = ordered[i]!;
    const isNewPeerGroup = i === 0 || cmp(ordered[i - 1]!, row) !== 0;
    if (isNewPeerGroup) dense += 1;
    if (isNewPeerGroup) rank = i + 1; // rank jumps to the 1-based position at the start of a peer group
    out.set(row, fn.kind === "rowNumber" ? i + 1 : fn.kind === "rank" ? rank : dense);
  }
  return out;
}

/**
 * Compute `plan.functions` over `rows`, returning each row (in input order) with the window columns
 * merged in. `rows` are the already-filtered set; the plan's own `order` defines the ranking order.
 */
export function computeWindow(plan: WindowPlan, rows: readonly JsonObject[]): JsonObject[] {
  const held = new HeldTexts();
  const partitionKeys = plan.partitionBy.map((node) => valueReader(node, held));
  const order = plan.order;

  // Partition by the evaluated key tuple (hashed the way GROUP BY / $setWindowFields dedupe keys).
  const partitions = new Map<string, JsonObject[]>();
  const keys = new TextKeys();
  for (const row of rows) {
    const hash = partitionKeys.map((read) => keys.of(read(row))).join();
    (partitions.get(hash) ?? partitions.set(hash, []).get(hash)!).push(row);
  }

  const values = new Map<JsonObject, Record<string, number>>();
  const cmp = rankComparator(order);
  for (const partition of partitions.values()) {
    const ordered = [...partition].sort(cmp);
    for (const fn of plan.functions) {
      const assigned = assign(fn, cmp, ordered);
      for (const [row, n] of assigned) {
        const bag = values.get(row) ?? {};
        bag[fn.name] = n;
        values.set(row, bag);
      }
    }
  }

  // Emit in input order with the window columns merged (leave the source rows untouched).
  const out = rows.map((row) => ({ ...row, ...values.get(row) }));
  const keep = plan.keep;
  return keep ? out.filter((row) => (row[keep.name] as number) <= keep.max) : out;
}
