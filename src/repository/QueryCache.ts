import { fnv1a } from "../core/hash.ts";
import type { JsonObject, Uuid } from "../core/types.ts";
import { lengthOf } from "../backends/util/batches.ts";

/** How much a repository keeps of the records it has only heard of (`hearBaseline`), in characters, about. */
const MOST_HEARD = 2_000_000;
/** What one of them takes besides its values. */
const PER_RECORD = 200;
/** How many of the records that were removed last a repository remembers (`wasRemovedSince`). */
const MOST_REMOVED = 1_000;
/** The bits that say which of them have been let go (`mayHaveForgotten`). */
const FORGOTTEN_BITS = 1 << 20;

/**
 * Whether a cached result can be affected by a write: given the result's filter (its `matcher`, `null`
 * when it can't be tested precisely) and the uuids it holds.
 */
export type ResultAffected = (matcher: ResultMatcher | null, uuids: ReadonlySet<Uuid>) => boolean;

/** Tests a stored record against a cached result's filter. */
export interface ResultMatcher {
  match(record: JsonObject): boolean;
}

/** What is known of a record as it is stored. */
export interface Known {
  readonly record: JsonObject;
  /**
   * At which change event the record was so (`QueryCache.events`): that which told of it, or the last one before the store was asked for
   * it. (Not before it answered: a read that has begun later, and is over, knows better.)
   */
  readonly since: number;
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
  /** How many change events all the repositories have heard: which of two things they know is the later one (`Known`). */
  static events = 0;
  /** Rows that a read has asked for again, each with how many that were then. */
  private static readonly asked = new WeakMap<JsonObject, number>();
  private readonly instances = new Map<Uuid, T>();
  private readonly results = new Map<string, CachedResult<T>>();
  private readonly baseline = new Map<Uuid, Known>();
  /** The baselines of records that are only heard of, the longest ago first, each with its length; and of all of them. */
  private readonly heard = new Map<Uuid, number>();
  private heardLength = 0;
  /** By a hash of their uuids. */
  private forgotten: Uint8Array | undefined;
  /** The records that were removed last, each with the event that told of it. */
  private readonly removed = new Map<Uuid, number>();

  /** Every cached instance, by uuid. */
  instanceEntries(): IterableIterator<[Uuid, T]> {
    return this.instances.entries();
  }

  getInstance(uuid: Uuid): T | undefined {
    return this.instances.get(uuid);
  }
  setInstance(uuid: Uuid, instance: T): void {
    this.instances.set(uuid, instance);
    this.unhear(uuid);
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
    return this.baseline.get(uuid)?.record;
  }
  /**
   * Copied one level deep: what is nested is shared with `record`, never with an instance, which holds copies of
   * its own (`ScalarProperty.decode`). `since`: see `Known`.
   */
  setBaseline(uuid: Uuid, record: JsonObject, since: number = QueryCache.events): void {
    this.unhear(uuid);
    this.baseline.set(uuid, { record: { ...record }, since });
  }
  /** The write baseline, and since when it is known. */
  known(uuid: Uuid): Known | undefined {
    return this.baseline.get(uuid);
  }
  /** At which event the record was as its write baseline says (`Known`); 0 where there is none. */
  knownSince(uuid: Uuid): number {
    return this.baseline.get(uuid)?.since ?? 0;
  }
  /** `row`, a stored record, was asked for after the event `since`, whatever else has been in the same read. */
  static askedFor(row: JsonObject, since: number): void {
    QueryCache.asked.set(row, since);
  }
  /** After which event it was, where that was said. */
  static askedSince(row: JsonObject): number | undefined {
    return QueryCache.asked.get(row);
  }
  /**
   * `setBaseline` for a record a change event tells of. One that nobody has loaded here is kept only among the last such:
   * a server's repositories hear of every record its clients write, and would otherwise hold each of them until it ends.
   */
  hearBaseline(uuid: Uuid, record: JsonObject): void {
    const isLoaded = this.instances.has(uuid) || (this.baseline.has(uuid) && !this.heard.has(uuid));
    this.setBaseline(uuid, record);
    if (isLoaded) return;
    const length = lengthOf(record) + PER_RECORD;
    this.heard.set(uuid, length);
    this.heardLength += length;
    if (this.heardLength <= MOST_HEARD) return;
    // (Several at once: to find the first key of a map that has lost those before it takes a time that goes by how many.)
    for (const oldest of this.heard.keys()) {
      if (this.heardLength <= MOST_HEARD * 0.9) break;
      this.deleteBaseline(oldest);
      this.forgotten ??= new Uint8Array(FORGOTTEN_BITS / 8);
      const bit = bitOf(oldest);
      this.forgotten[bit >> 3]! |= 1 << (bit & 7);
    }
  }
  /** A change event tells that the record is removed. */
  hearRemoval(uuid: Uuid): void {
    this.deleteBaseline(uuid);
    this.removed.delete(uuid);
    if (this.removed.size >= MOST_REMOVED) this.removed.delete(this.removed.keys().next().value!);
    this.removed.set(uuid, QueryCache.events);
  }
  /** Whether that was told after the event `since`, and nothing of the record after it. */
  wasRemovedSince(uuid: Uuid, since: number): boolean {
    return !this.baseline.has(uuid) && (this.removed.get(uuid) ?? 0) > since;
  }
  /** Whether `uuid` may be one that has been heard of, and let go: what it was before a change isn't known then. */
  mayHaveForgotten(uuid: Uuid): boolean {
    if (!this.forgotten || this.baseline.has(uuid)) return false;
    const bit = bitOf(uuid);
    return (this.forgotten[bit >> 3]! & (1 << (bit & 7))) !== 0;
  }
  private unhear(uuid: Uuid): void {
    if (this.heard.size === 0) return;
    this.heardLength -= this.heard.get(uuid) ?? 0;
    this.heard.delete(uuid);
  }
  /** Apply an out-of-band change of the stored shape to every baseline (a migration dropped a field). */
  editBaselines(edit: (record: JsonObject) => void): void {
    for (const { record } of this.baseline.values()) edit(record);
  }
  /** The uuids that have a write baseline. */
  baselineUuids(): Uuid[] {
    return [...this.baseline.keys()];
  }
  clearBaselines(): void {
    this.baseline.clear();
    this.heard.clear();
    this.heardLength = 0;
  }
  deleteBaseline(uuid: Uuid): void {
    this.unhear(uuid);
    this.baseline.delete(uuid);
  }
}

const bitOf = (uuid: Uuid): number => parseInt(fnv1a(uuid), 16) % FORGOTTEN_BITS;
