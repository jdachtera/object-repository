import type { JsonObject, Uuid } from "../core/types.ts";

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
 * Invalidation is coarse and correct: the owning repository clears results when the backend's
 * change feed reports a write to its model.
 */
export class QueryCache<T> {
  private readonly instances = new Map<Uuid, T>();
  private readonly results = new Map<string, T[]>();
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
    return cached ? cached.slice() : undefined;
  }
  /** The current generation, to pass back to `setResult` once the read it started has returned. */
  resultGeneration(): number {
    return this.generation;
  }
  /**
   * Cache a result read at `generation`. A write that landed while the read was in flight invalidated
   * the cache after the store answered, so that result may predate it: it isn't kept.
   */
  setResult(hash: string, items: T[], generation: number): void {
    if (generation !== this.generation) return;
    this.results.set(hash, items.slice());
  }
  invalidateResults(): void {
    this.generation += 1;
    this.results.clear();
  }

  getBaseline(uuid: Uuid): JsonObject | undefined {
    return this.baseline.get(uuid);
  }
  setBaseline(uuid: Uuid, record: JsonObject): void {
    this.baseline.set(uuid, { ...record });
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
