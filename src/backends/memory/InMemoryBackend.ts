import type {
  Backend,
  ChangeEvent,
  ChangeListener,
  CheckingBackend,
  IndexSpec,
  InsertMode,
  LeasingBackend,
  PersistResult,
  PersistedChange,
  RewritingBackend,
  Rewritten,
  SchemaAwareBackend,
  UnmetRemoval,
  Unsubscribe, PendingQueue
} from "../../core/Backend.ts";
import type { Capabilities, Context, JsonObject, JsonValue, Uuid } from "../../core/types.ts";
import type { QueryPlan } from "../../core/QueryPlan.ts";
import { generateUuid } from "../../core/uuid.ts";
import { queuedCheck, queuedRewrite, resolveRewrites, splitQueue } from "../util/rewrites.ts";
import { scan, uuidsNamed } from "../util/scan.ts";
import { applyPatch } from "../../repository/patch.ts";
import type { ExpressionNode } from "../../core/QueryPlan.ts";
import type { PatchOp } from "../../core/Backend.ts";
import { RemovalConditions } from "../util/removals.ts";
import { asStored, ontoStored } from "../util/ontoStored.ts";
import { UniqueConstraintError, uniqueKey, uniqueKeySpecs, type UniqueKeySpec } from "../util/unique.ts";
import { TextMap } from "../../expressions/textKeys.ts";

// Re-exported for importers of this module (`backends/index.ts` and consumers); it lives in `util/unique.ts`.
export { UniqueConstraintError } from "../util/unique.ts";

const CAPABILITIES: Capabilities = {
  indexes: false,
  ranges: false,
  sortPushdown: false,
  joins: false,
  transactions: true,
  changeFeed: true,
  insertOnly: true
};

/**
 * The reference backend (ARCHITECTURE.md §3).
 *
 * A scan-only store: it keeps records as plain JSON keyed by model + uuid and executes queries
 * with the in-memory `scan()` evaluator (no push-down). It is the simplest end of the capability
 * spectrum and the proof that a `QueryPlan` runs end to end against the `Backend` contract.
 *
 * Writes follow the unit-of-work pattern: `save`/`remove` queue, `persist` flushes atomically
 * and emits change events. `remove` deletes the record (no tombstone) and emits a `removed` event.
 */
export class InMemoryBackend implements Backend, SchemaAwareBackend, LeasingBackend, RewritingBackend, CheckingBackend {
  readonly capabilities = CAPABILITIES;

  private readonly store = new Map<string, Map<Uuid, JsonObject>>();
  /** Each record's place in the order the records were added in, which is the order of a read that asks for none. */
  private readonly places = new Map<string, Map<Uuid, number>>();
  private added = 0;
  /**
   * Per model, the keys that must be unique (single-field hints + compound `unique` indexes), each with
   * its partial-index predicate: a record outside it holds no key.
   */
  private readonly uniqueKeys = new Map<string, UniqueKeySpec[]>();
  private readonly indexSpecs = new Map<string, IndexSpec[]>();
  /** Live value→uuid index per unique key-set (`uniqueIndex[model][keySetIndex]`), maintained on
   *  persist so `checkUnique` is an O(batch) lookup instead of an O(store) rescan every flush. */
  private readonly uniqueIndex = new Map<string, Map<number, TextMap<string, Uuid>>>();
  private saveQueue: PersistedChange[] = [];
  private removeQueue: PersistedChange[] = [];
  private readonly listeners = new Set<ChangeListener>();

  /** Learn which fields carry a unique constraint so `persist` can enforce it (the reference backend). */
  registeredIndexes(model: string): IndexSpec[] | undefined {
    return this.indexSpecs.get(model);
  }

  registerModel(model: string, indexes: IndexSpec[]): void {
    this.indexSpecs.set(model, indexes);
    const keys = uniqueKeySpecs(indexes);
    this.uniqueKeys.set(model, keys);
    // (Re)build the value→uuid index from whatever is already stored (usually empty at define time).
    const perKeySet = new Map<number, TextMap<string, Uuid>>();
    keys.forEach((_, ki) => perKeySet.set(ki, new TextMap()));
    for (const [uuid, record] of this.modelStore(model)) {
      keys.forEach((spec, ki) => {
        const key = uniqueKey(record, spec);
        if (key !== null) perKeySet.get(ki)!.set(key, uuid);
      });
    }
    this.uniqueIndex.set(model, perKeySet);
  }

  async query(plan: QueryPlan, _ctx: Context): Promise<JsonObject[]> {
    // Scan the live records (the matcher/order/paging only *read* them), then clone just the rows
    // that survive — filtering before cloning turns an O(table) deep-clone into O(page).
    const matched = scan(this.candidates(plan.model, plan.where), plan);
    return matched.map((record) => {
      const isolated = clone(record);
      return plan.project ? pickFields(isolated, plan.project!) : isolated;
    });
  }

  /** The records a filter has to look at: those it names by uuid, or all of them. */
  private candidates(model: string, where: ExpressionNode): JsonObject[] {
    const store = this.modelStore(model);
    const named = uuidsNamed(where);
    if (!named || named.length > store.size) return [...store.values()];
    const places = this.places.get(model);
    return named.filter((uuid) => store.has(uuid)).sort((a, b) => places!.get(a)! - places!.get(b)!).map((uuid) => store.get(uuid)!);
  }

  async queryUuids(plan: QueryPlan, ctx: Context): Promise<Uuid[]> {
    const items = await this.query(plan, ctx);
    return items.map((item) => String(item.uuid));
  }

  save(model: string, record: JsonObject, _ctx: Context, dirty?: readonly string[], insert?: InsertMode): void {
    this.saveQueue.push({ model, record, dirty, insert });
  }

  remove(model: string, record: JsonObject, _ctx: Context, where?: ExpressionNode, unmet?: UnmetRemoval): void {
    this.removeQueue.push(where ? { model, record, where, unmet } : { model, record });
  }

  /** The persist runs without yielding, so what `change` gets is what its result replaces. */
  queueRewrite(model: string, uuid: Uuid, change: (stored: JsonObject) => Rewritten, _ctx: Context): void {
    this.saveQueue.push(queuedRewrite(model, uuid, change));
  }

  queueCheck(model: string, uuid: Uuid, check: (stored: JsonObject | undefined) => void, _ctx: Context): void {
    this.saveQueue.push(queuedCheck(model, uuid, check));
  }

  async persist(_ctx: Context): Promise<PersistResult> {
    const { checks, rewrites, saves } = splitQueue(this.saveQueue);
    const removals = this.removeQueue;
    this.saveQueue = [];
    this.removeQueue = [];

    const storedOf = ({ model, record }: PersistedChange) => {
      const stored = this.modelStore(model).get(String(record.uuid));
      return stored && clone(stored);
    };
    for (const queued of checks) queued.check(storedOf(queued));
    const rewritten = resolveRewrites(rewrites, rewrites.map(storedOf));
    const queued = [...rewritten.saved, ...saves];

    for (const change of queued) {
      if (typeof change.record.uuid !== "string" || change.record.uuid.length === 0) {
        change.record.uuid = generateUuid();
      }
    }
    // Insert-only writes: decide against the store *and* the earlier writes of this batch, before
    // anything is mutated, so "fail" leaves the store untouched and "ignore" drops the write.
    const saved = ontoStored(this.applyInsertModes(queued), ({ model, record }) => this.modelStore(model).get(String(record.uuid)));
    const conditions = new RemovalConditions(saved);
    const met = removals.filter((change) => conditions.isMet(change, this.modelStore(change.model).get(String(change.record.uuid))));
    const removed = [...rewritten.removed, ...met];

    // Enforce unique constraints *before* mutating the store, so a violation leaves it untouched.
    this.checkUnique(saved, removed);

    // The unique index follows each write, in their order: a record saved twice gives up the first value, and
    // one that is saved and removed both.
    for (const { model, record } of saved) {
      this.removeFromUniqueIndex(model, String(record.uuid));
      this.put(model, clone(record));
      this.addToUniqueIndex(model, record);
    }
    for (const { model, record } of removed) {
      this.removeFromUniqueIndex(model, String(record.uuid));
      this.drop(model, String(record.uuid));
    }

    for (const change of saved) {
      this.emit({
        model: change.model,
        uuid: String(change.record.uuid),
        kind: "saved",
        record: asStored(clone(change.record))
      });
    }
    for (const change of removed) {
      this.emit({ model: change.model, uuid: String(change.record.uuid), kind: "removed" });
    }

    return { saved, removed };
  }

  private applyInsertModes(queued: PersistedChange[]): PersistedChange[] {
    if (!queued.some((change) => change.insert)) return queued;
    const claimed = new Set<string>();
    const kept: PersistedChange[] = [];
    for (const change of queued) {
      const key = `${change.model}\u0000${String(change.record.uuid)}`;
      if (change.insert) {
        if (claimed.has(key) || this.modelStore(change.model).has(change.record.uuid as Uuid)) {
          if (change.insert === "fail") throw new UniqueConstraintError(change.model, ["uuid"]);
          continue;
        }
      }
      claimed.add(key);
      kept.push(change);
    }
    return kept;
  }

  /** Patch one record (see `patchMany`); a uuid that names none patches nothing. */
  async patch(model: string, uuid: Uuid, ops: Record<string, PatchOp>, ctx: Context): Promise<void> {
    await this.patchMany(model, { type: "compare", property: "uuid", comparator: "=", value: uuid }, ops, ctx);
  }

  /**
   * Apply `ops` to every record matching `where`, as one step: the records are found, patched
   * (`applyPatch`), checked against the unique keys and written without yielding, so no other write
   * lands in between — concurrent `inc`s all count, and a `where` guard admits one writer. Returns the
   * number of records patched.
   */
  async patchMany(model: string, where: ExpressionNode, ops: Record<string, PatchOp>, _ctx: Context): Promise<number> {
    const matched = scan(this.candidates(model, where), { model, where, order: [], paging: { start: 0 } });
    const saved: PersistedChange[] = matched.map((stored) => {
      const record = clone(stored);
      applyPatch(record, ops);
      return { model, record };
    });
    if (saved.length === 0) return 0;
    this.checkUnique(saved, []);
    for (const { record } of saved) {
      this.removeFromUniqueIndex(model, String(record.uuid));
      this.put(model, clone(record));
      this.addToUniqueIndex(model, record);
    }
    for (const { record } of saved) this.emit({ model, uuid: String(record.uuid), kind: "saved", record: asStored(clone(record)) });
    return saved.length;
  }

  discardPending(): void {
    this.saveQueue = [];
    this.removeQueue = [];
  }

  takePending(): PendingQueue {
    const taken = { saves: this.saveQueue, removes: this.removeQueue };
    this.saveQueue = [];
    this.removeQueue = [];
    return taken as unknown as PendingQueue;
  }

  restorePending(taken: PendingQueue): void {
    const { saves, removes } = taken as unknown as Record<"saves" | "removes", never[]>;
    this.saveQueue = [...saves, ...this.saveQueue];
    this.removeQueue = [...removes, ...this.removeQueue];
  }

  /** Check-and-claim in one synchronous step, so no other caller in this process can interleave. */
  async acquireLease(model: string, key: string, owner: string, now: number, ttlMs: number, _ctx: Context): Promise<boolean> {
    const store = this.modelStore(model);
    const held = store.get(key);
    if (held && String(held.owner) !== owner && Number(held.expiresAt ?? 0) > now) return false;
    this.put(model, { ...held, uuid: key, owner, expiresAt: now + ttlMs });
    return true;
  }

  async releaseLease(model: string, key: string, owner: string, _ctx: Context): Promise<void> {
    const store = this.modelStore(model);
    if (String(store.get(key)?.owner) === owner) this.drop(model, key);
  }

  changes(listener: ChangeListener, _ctx: Context): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ChangeEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  /**
   * Validate the batch's unique constraints against the store and against itself, throwing on the
   * first conflict. A key with any null/absent component is not enforced (NULLs distinct, like a plain
   * SQL unique index), nor is one on a record outside its partial index's `where`; a save whose uuid
   * matches an existing record updates it (no self-conflict).
   *
   * The batch is held to its unique indexes as every store does: its saves are written in the order they were
   * queued, each against the records as they stand after the saves before it, and its removals only after
   * all of them. So a save may take a value an earlier save of the batch gave up, but not one a later
   * save gives up (a swap of two records' values, or a removal freeing one for a save, is refused): a
   * store's unique index checks each write as it lands.
   */
  private checkUnique(saved: PersistedChange[], _removed: PersistedChange[]): void {
    const byModel = new Map<string, PersistedChange[]>();
    for (const change of saved) {
      const list = byModel.get(change.model);
      if (list) list.push(change);
      else byModel.set(change.model, [change]);
    }
    for (const [model, changes] of byModel) {
      const keySets = this.uniqueKeys.get(model);
      if (!keySets || keySets.length === 0) continue;
      const index = this.uniqueIndex.get(model)!;
      const store = this.modelStore(model);
      keySets.forEach((spec, ki) => {
        const stored = index.get(ki)!; // key → uuid for records already in the store
        const owners = new TextMap<string, Uuid | null>(); // key → uuid as the batch has left it (null: given up)
        const holding = new Map<Uuid, string | null>(); // uuid → the key it holds as the batch has left it
        const ownerOf = (key: string) => (owners.has(key) ? owners.get(key)! : stored.get(key));
        const keyOf = (uuid: Uuid): string | null => {
          if (holding.has(uuid)) return holding.get(uuid)!;
          const before = store.get(uuid);
          return before ? uniqueKey(before, spec) : null;
        };
        for (const change of changes) {
          const uuid = String(change.record.uuid);
          const old = keyOf(uuid);
          if (old !== null) owners.set(old, null);
          const key = uniqueKey(change.record, spec);
          holding.set(uuid, key);
          if (key === null) continue;
          const owner = ownerOf(key);
          if (owner !== undefined && owner !== null && owner !== uuid) throw new UniqueConstraintError(model, spec.fields);
          owners.set(key, uuid);
        }
      });
    }
  }

  /**
   * Drop a record's current index entries (read from the store before it is mutated/removed). A record
   * moving out of a partial index's `where` frees its key here: its new version adds none back.
   */
  private removeFromUniqueIndex(model: string, uuid: Uuid): void {
    const index = this.uniqueIndex.get(model);
    const old = this.modelStore(model).get(uuid);
    if (!index || !old) return;
    this.uniqueKeys.get(model)!.forEach((spec, ki) => {
      const key = uniqueKey(old, spec);
      const map = index.get(ki)!;
      if (key !== null && map.get(key) === uuid) map.delete(key); // only if still ours
    });
  }

  /** Add a saved record's index entries under its new values. */
  private addToUniqueIndex(model: string, record: JsonObject): void {
    const index = this.uniqueIndex.get(model);
    if (!index) return;
    const uuid = String(record.uuid);
    this.uniqueKeys.get(model)!.forEach((spec, ki) => {
      const key = uniqueKey(record, spec);
      if (key !== null) index.get(ki)!.set(key, uuid);
    });
  }

  private put(model: string, record: JsonObject): void {
    const store = this.modelStore(model);
    const uuid = record.uuid as Uuid;
    if (!store.has(uuid)) {
      if (!this.places.has(model)) this.places.set(model, new Map());
      this.places.get(model)!.set(uuid, this.added++);
    }
    store.set(uuid, record);
  }

  private drop(model: string, uuid: Uuid): void {
    this.modelStore(model).delete(uuid);
    this.places.get(model)?.delete(uuid);
  }

  private modelStore(model: string): Map<Uuid, JsonObject> {
    let store = this.store.get(model);
    if (!store) {
      store = new Map();
      this.store.set(model, store);
    }
    return store;
  }
}

function clone(record: JsonObject): JsonObject {
  return structuredClone(record);
}

/** Keep only the named fields (plus uuid) — the in-memory projection. */
export function pickFields(record: JsonObject, fields: string[]): JsonObject {
  const picked: JsonObject = {};
  for (const field of ["uuid", ...fields]) {
    const value = record[field];
    if (value !== undefined) picked[field] = value;
  }
  return picked;
}
