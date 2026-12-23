/**
 * The portable nearest-vector search (docs/VECTOR_SEARCH.md), over nothing but `Backend.query`: rank the
 * matching records' compact copies, or their full vectors, in pages; then score the best on their stored
 * vectors. A store with a vector search of its own answers instead (`VectorSearchingBackend`).
 */
import type { Backend } from "../core/Backend.ts";
import type { ExpressionNode, QueryPlan } from "../core/QueryPlan.ts";
import type { Context, JsonObject } from "../core/types.ts";
import { ScanLimitError } from "../core/errors.ts";
import { compactScorer, isFlatCopy, parseVector, vectorScore, type VectorMetric } from "../core/vector.ts";
import { and, gt, inList, isNotNull } from "../expressions/builders.ts";
import { compareText } from "../expressions/nodes.ts";
import { parse } from "../expressions/parse.ts";

/** Options of `nearest()`. */
export interface NearestOptions {
  /** How many records to return, best first (default 10). */
  limit?: number;
  /** How vectors are compared (default: the index's metric, else `"cosine"`). */
  metric?: VectorMetric;
  /** A declared vector index over the field, by name (default: the first one with the metric). */
  index?: string;
  /** Compare every matching record's vector in full, instead of going through an approximate index or copy. */
  exact?: boolean;
  /**
   * How many records an approximate search weighs; more find more of the true nearest. Through compact copies,
   * how many are scored in full (default: 20 × `limit`, at least 200). Through HNSW on Postgres, its
   * `hnsw.ef_search` (default: 4 × `limit`; at least 100, at most 1,000).
   */
  candidates?: number;
  /**
   * How many records the portable search may read before it fails with `ScanLimitError` (default: 20,000
   * full vectors, 200,000 compact copies). Doesn't apply where the store searches itself.
   */
  maxScan?: number;
}

export interface PortableSearch {
  /** The stored field holding the vectors. */
  field: string;
  /** The stored field holding their compact copies, if the search may use it. */
  compact: string | null;
  vector: readonly number[];
  metric: VectorMetric;
  limit: number;
  candidates: number;
  maxScan?: number;
}

const FULL_SCAN = 20_000;
const COMPACT_SCAN = 200_000;
/** Records per read: under a `BackendAdapter`'s default `maxRows`, and some megabytes of full vectors. */
const PAGE = 500;
const COMPACT_PAGE = 5_000;

interface Hit {
  uuid: string;
  score: number;
}

/** Best first; equal scores by uuid, so the answer is the same on every engine. */
const byScore = (a: Hit, b: Hit): number => b.score - a.score || compareText(a.uuid, b.uuid);

/** The best `size` hits offered. */
class Best {
  private hits: Hit[] = [];
  constructor(private readonly size: number) {}
  offer(uuid: string, score: number | null): void {
    if (score === null || Number.isNaN(score)) return;
    this.hits.push({ uuid, score });
    if (this.hits.length >= this.size * 2 + 1000) this.hits = this.sorted();
  }
  sorted(): Hit[] {
    return this.hits.sort(byScore).slice(0, this.size);
  }
}

/** The records matching `where` nearest to `search.vector`, as stored rows with their scores, best first. */
export async function nearestRows(
  backend: Backend,
  ctx: Context,
  model: string,
  where: ExpressionNode,
  search: PortableSearch
): Promise<Array<{ row: JsonObject; score: number }>> {
  const { field, compact, vector, metric, limit } = search;
  const scored = (row: JsonObject) => {
    const stored = parseVector(row[field]);
    return stored && vectorScore(metric, vector, stored);
  };
  const having = and(parse(where), isNotNull(field));
  let read = 0;
  const count = (rows: number, max: number, advice: string) => {
    read += rows;
    if (read > max) throw new ScanLimitError(model, max, advice);
  };
  const best = new Best(compact === null ? limit : Math.max(limit, search.candidates));
  const others: Hit[] = [];

  if (compact === null) {
    const max = search.maxScan ?? FULL_SCAN;
    for await (const rows of pages(backend, ctx, model, having.serialize(), [field], PAGE, max)) {
      count(rows.length, max, `Narrow the collection, give the index portable: "compact", use Postgres with pgvector (and a filter the database can run), or raise maxScan.`);
      for (const row of rows) best.offer(String(row.uuid), scored(row));
    }
  } else {
    const max = search.maxScan ?? COMPACT_SCAN;
    const rank = compactScorer(metric, vector);
    const unfilled: string[] = [];
    // All-zero and constant vectors: each has the score its copy says, so more than `limit` of them would only
    // take the places of candidates whose score is an estimate.
    const flat = new Best(limit);
    for await (const rows of pages(backend, ctx, model, having.serialize(), [compact], COMPACT_PAGE, max)) {
      count(rows.length, max, "Narrow the collection, use Postgres with pgvector (and a filter the database can run), or raise maxScan.");
      for (const row of rows) {
        const copy = row[compact];
        const score = typeof copy === "string" ? rank(copy) : null;
        if (score === null) unfilled.push(String(row.uuid));
        else (isFlatCopy(copy as string) ? flat : best).offer(String(row.uuid), score);
      }
    }
    // No compact copy yet (a migration hasn't reached them): compared in full, and candidates beside the
    // others, whose estimates their scores can't be compared with.
    const maxFull = Math.min(max, search.maxScan ?? FULL_SCAN);
    if (unfilled.length > maxFull) {
      throw new ScanLimitError(model, maxFull, "Most records have no compact copy yet: fill them with a migration's addIndex, or raise maxScan.");
    }
    const full = new Best(limit);
    for (let at = 0; at < unfilled.length; at += PAGE) {
      const rows = await byUuid(backend, ctx, model, having.serialize(), unfilled.slice(at, at + PAGE), [field]);
      for (const row of rows) full.offer(String(row.uuid), scored(row));
    }
    others.push(...flat.sorted(), ...full.sorted());
  }

  // Whole rows for the candidates, scored on what is stored now and still under the filter.
  const uuids = [...best.sorted(), ...others].map((hit) => hit.uuid);
  const found = new Map<string, JsonObject>();
  const final = new Best(limit);
  for (let at = 0; at < uuids.length; at += PAGE) {
    for (const row of await byUuid(backend, ctx, model, having.serialize(), uuids.slice(at, at + PAGE))) {
      found.set(String(row.uuid), row);
      final.offer(String(row.uuid), scored(row));
    }
  }
  return final.sorted().map(({ uuid, score }) => ({ row: found.get(uuid)!, score }));
}

/** The records named by `uuids` that `where` matches, whole or their uuid and `project`. */
export function byUuid(backend: Backend, ctx: Context, model: string, where: ExpressionNode, uuids: string[], project?: string[]): Promise<JsonObject[]> {
  const plan: QueryPlan = { model, where: and(parse(where), inList("uuid", uuids)).serialize(), order: [], paging: { start: 0 } };
  return backend.query(project ? { ...plan, project } : plan, ctx);
}

/**
 * The matching records' uuid and `project`, in pages by uuid, up to a record past `max`. A store that sorts
 * in memory reads everything for each page, so there it is one read.
 */
export async function* pages(
  backend: Backend,
  ctx: Context,
  model: string,
  where: ExpressionNode,
  project: string[],
  size: number,
  max: number
): AsyncGenerator<JsonObject[]> {
  if (!backend.capabilities.sortPushdown) {
    yield await backend.query({ model, where, order: [], paging: { start: 0, end: max + 1 }, project }, ctx);
    return;
  }
  let after: string | null = null;
  for (let read = 0; read <= max; ) {
    const scoped: ExpressionNode = after === null ? where : and(parse(where), gt("uuid", after)).serialize();
    const end = Math.min(size, max + 1 - read);
    const rows: JsonObject[] = await backend.query({ model, where: scoped, order: [{ property: "uuid", descending: false }], paging: { start: 0, end }, project }, ctx);
    if (rows.length === 0) return;
    yield rows;
    if (rows.length < end) return;
    read += rows.length;
    after = String(rows[rows.length - 1]!.uuid);
  }
}
