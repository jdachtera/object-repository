import type { JsonObject, Uuid } from "../core/types.ts";

/**
 * Whether a cached result can be affected by a write: given the result's filter (its `matcher`, `null`
 * when it can't be tested precisely) and the uuids it holds.
 */
export type ResultAffected = (matcher: ResultMatcher | null, uuids: ReadonlySet<Uuid>) => boolean;

/** Tests a stored record against a cached result's filter. */
export interface ResultMatcher {
  match(record: JsonObject): boolean;
}

interface CachedResult<T> {
  items: T[];
  uuids: Set<Uuid>;
  matcher: ResultMatcher | null;
}

/**
 * How many results are kept, the last read ones, and how long the text of a query may be whose result is. Queries are built
 * from what users ask for, and one that no write affects would be kept for good, with whatever text was searched for.
 */
const MAX_RESULTS = 1_000;
const MAX_HASH = 20_000;

/**
 * Per-repository cache (ARCHITECTURE.md §7).
 *
 * Three roles:
 *  - **identity map** (`uuid → instance`) so the same record always hydrates to the same object
 *    reference — query results are stable and mutations are shared.
 *  - **query-result cache** (`plan hash → instances`) to skip re-querying unchanged plans.
 *  - **write baseline** (`uuid → last-known-persisted encoded record`) so `save()` can diff a
 *    mutated instance against the backend's last-confirmed state and pass only the changed fields
 *    through (dirty / field-level change tracking — ARCHITECTURE.md §12).
 *
 * Invalidation is precise where it can be: a write reported by the change feed drops only the results
 * it can affect (the record matches the result's filter before or after the write, or is in it), and
 * everything else that changes the store under the cache clears every result.
 */
export class QueryCache<T> {
  private readonly instances = new Map<Uuid, T>();
  private readonly results = new Map<string, CachedResult<T>>();
  private readonly baseline = new Map<Uuid, JsonObject>();

  /** Every cached instance, by uuid. */
  instanceEntries(): IterableIterator<[Uuid, T]> {
    return this.instances.entries();
  }

  getInstance(uuid: Uuid): T | undefined {
    return this.instances.get(uuid);
  }
  setInstance(uuid: Uuid, instance: T): void {
    this.instances.set(uuid, instance);
  }
  deleteInstance(uuid: Uuid): void {
    this.instances.delete(uuid);
  }

  /** Bumped by every invalidation; a read records it before going to the store. */
  private generation = 0;

  getResult(hash: string): T[] | undefined {
    const cached = this.results.get(hash);
    if (!cached) return undefined;
    this.results.delete(hash); // to the end: the first is the one not asked for the longest
    this.results.set(hash, cached);
    return cached.items.slice();
  }
  /** The current generation, to pass back to `setResult` once the read it started has returned. */
  resultGeneration(): number {
    return this.generation;
  }
  /**
   * Cache a result read at `generation`. A write that landed while the read was in flight invalidated
   * the cache after the store answered, so that result may predate it: it isn't kept.
   */
  setResult(hash: string, items: T[], generation: number, uuidOf: (item: T) => Uuid, matcher: ResultMatcher | null = null): void {
    if (generation !== this.generation || hash.length > MAX_HASH) return;
    this.results.delete(hash);
    if (this.results.size >= MAX_RESULTS) this.results.delete(this.results.keys().next().value!);
    this.results.set(hash, { items: items.slice(), uuids: new Set(items.map(uuidOf)), matcher });
  }
  /**
   * Drop the cached results a write affects (`affected`), or every one without it. Either way a read in
   * flight is not cached afterwards (`setResult`): it may have been answered before the write.
   */
  invalidateResults(affected?: ResultAffected): void {
    this.generation += 1;
    if (!affected) {
      this.results.clear();
      return;
    }
    for (const [hash, entry] of this.results) {
      if (affected(entry.matcher, entry.uuids)) this.results.delete(hash);
    }
  }
  /** How many results are cached (for tests). */
  get resultCount(): number {
    return this.results.size;
  }

  getBaseline(uuid: Uuid): JsonObject | undefined {
    return this.baseline.get(uuid);
  }
  /**
   * Copied one level deep: what is nested is shared with `record`, never with an instance, which holds copies of
   * its own (`ScalarProperty.decode`).
   */
  setBaseline(uuid: Uuid, record: JsonObject): void {
    this.baseline.set(uuid, { ...record });
  }
  /** Have `baseline`, which `getBaseline` returned before, stand again: itself, as failed writes are known by it (`PendingWrites`). */
  putBackBaseline(uuid: Uuid, baseline: JsonObject): void {
    this.baseline.set(uuid, baseline);
  }
  /** Apply an out-of-band change of the stored shape to every baseline (a migration dropped a field). */
  editBaselines(edit: (record: JsonObject) => void): void {
    for (const record of this.baseline.values()) edit(record);
  }
  /** The uuids that have a write baseline. */
  baselineUuids(): Uuid[] {
    return [...this.baseline.keys()];
  }
  clearBaselines(): void {
    this.baseline.clear();
  }
  deleteBaseline(uuid: Uuid): void {
    this.baseline.delete(uuid);
  }
}
