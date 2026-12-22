import type { InsertMode, PersistResult } from "../core/Backend.ts";
import type { JsonObject, Uuid } from "../core/types.ts";
import { HELD } from "./unitOfWork.ts";

/** A save as a repository queued it. */
export interface QueuedWrite {
  /** The record as it was then: a copy, since a layer below may change the one it is given. */
  record: JsonObject;
  /** The fields it writes; all of them where that isn't said. */
  dirty?: readonly string[];
  insert?: InsertMode;
  /** The repository's write baseline before it (of several, before the first). */
  baseline: JsonObject | undefined;
}

/** An identity map the tracker keeps in step with its writes (one per repository). */
export interface InstanceHolder {
  readonly model: string;
  /** Whether it is of a transaction's own repositories, which read what the transaction wrote and end with it. */
  readonly scoped: boolean;
  /** Stop serving `uuid` from the identity map, so the next read goes to the store. */
  forget(uuid: Uuid): void;
  /** `write` is stored: `stored` is the record as the flush says it is now (`null`: removed), if it says. */
  settle(uuid: Uuid, write: QueuedWrite, stored: JsonObject | null | undefined): void;
}

/** What one flush carried: per identity map, the uuids it held a queued write for. */
export type TakenWrites = Map<InstanceHolder, Map<Uuid, QueuedWrite | undefined>>;

/** Whether `write` names `field` among those it writes. */
export const writes = (write: QueuedWrite, field: string): boolean => !write.dirty || write.dirty.includes(field);

/**
 * The instances a group of repositories sharing one write queue has queued writes for, since that
 * queue was last flushed.
 *
 * `save()` puts an instance in the identity map before the store has seen it. Every backend takes its
 * whole queue when it flushes, and drops it when the flush fails or a transaction discards it — so
 * after a refused or discarded write the identity map still holds an instance the store never got (or
 * no longer agrees with): `get(uuid)` would keep returning it for the life of the repository. Each
 * flush takes what it carries from here, and the caller drops exactly that from the identity maps if
 * the flush fails, so the next read goes back to the store; or settles it, which brings the instances to
 * what the store has made of them.
 *
 * It also tells what an instance is to be compared with when it is saved again before the store has said
 * what became of the last save (`outstanding`).
 *
 * Shared by every repository that writes through the same queue: a save cascades across models, and
 * one `persist()` flushes them all. A manager's outer repositories share one; each transaction scope
 * has its own.
 */
export class PendingWrites {
  private queued: TakenWrites = new Map();
  /** What the flushes under way carry. */
  private readonly flying = new Set<TakenWrites>();
  /** What failed flushes carried, until one succeeds: a store that wasn't reached may have kept it queued (IndexedDB does). */
  private failed: TakenWrites[] = [];
  /** The transactions open on the same repositories, which may hold writes of these instances too. */
  private readonly transactions = new Set<PendingWrites>();
  /** Puts back what a transaction has changed here ahead of its commit; run if its writes are dropped. */
  private undo: Array<() => void> = [];
  /** The last flush of this queue to start (`exclusive`). */
  private tail: Promise<unknown> = Promise.resolve();
  /** Hard removals queued and not yet settled against the relations' `onDelete` (`settleRemovals`). */
  private removals: Array<{ model: string; uuid: Uuid }> = [];

  /** A hard removal of `model`'s `uuid` was queued. */
  noteRemoval(model: string, uuid: Uuid): void {
    this.removals.push({ model, uuid });
  }

  /** Take the removals noted so far, to settle them before the flush that carries them. */
  takeRemovals(): Array<{ model: string; uuid: Uuid }> {
    const taken = this.removals;
    this.removals = [];
    return taken;
  }

  /** Whether any removal is waiting to be settled. */
  hasRemovals(): boolean {
    return this.removals.length > 0;
  }

  /** `holder` queued a write for `uuid` (`write`, where it is one to tell apart from later edits). */
  add(holder: InstanceHolder, uuid: Uuid, write?: QueuedWrite): void {
    const queued = this.queued.get(holder) ?? new Map<Uuid, QueuedWrite | undefined>();
    this.queued.set(holder, queued);
    queued.set(uuid, together(queued.get(uuid), write));
  }

  /** Whether anything is waiting for a flush. */
  get isQueued(): boolean {
    return this.queued.size > 0 || this.removals.length > 0;
  }

  /** Whether `holder` has a write to `uuid` queued and not yet confirmed. */
  has(holder: InstanceHolder, uuid: Uuid): boolean {
    return this.queued.get(holder)?.has(uuid) ?? false;
  }

  /** Whether a flush under way carries a write of `holder` to `uuid`. */
  carries(holder: InstanceHolder, uuid: Uuid): boolean {
    return [...this.flying].some((taken) => taken.get(holder)?.has(uuid)) || [...this.transactions].some((tx) => tx.carries(holder, uuid));
  }

  /** The saves of `uuid` the store may still take on top of `baseline`, the record it last said to hold. */
  outstanding(holder: InstanceHolder, uuid: Uuid, baseline: JsonObject): QueuedWrite[] {
    const found = [...this.flying, this.queued].flatMap((taken) => taken.get(holder)?.get(uuid) ?? []);
    for (const taken of this.failed) {
      const write = taken.get(holder)?.get(uuid);
      if (write?.baseline === baseline) found.push(write); // else it has been read, or told of, since
    }
    for (const tx of this.transactions) found.push(...tx.outstanding(holder, uuid, baseline));
    return found;
  }

  /**
   * The store holds `record` for `uuid` (its change event): if that is what the queued write says, another
   * caller of the backend has flushed it, and a later failure no longer concerns it.
   */
  confirm(holder: InstanceHolder, uuid: Uuid, isStored: (write: QueuedWrite) => boolean): void {
    const queued = this.queued.get(holder);
    if (!queued?.has(uuid)) return;
    const write = queued.get(uuid);
    if (!write || isStored(write)) queued.delete(uuid);
  }

  /**
   * Take everything queued so far, for the flush about to start. Call it in the same synchronous turn
   * as that flush, which is when every backend takes its own queue; then `settle` or `drop` it.
   */
  take(): TakenWrites {
    const taken = this.queued;
    this.queued = new Map();
    this.flying.add(taken);
    return taken;
  }

  /**
   * Run `fn` (a flush of this queue) once every flush started before it has settled. A flush takes the
   * whole queue, so two at once would leave the second with nothing to write: its `persist()` would
   * resolve while the first is still writing, and a `create()` would find its record carried by the
   * other flush (and its conflict failing that one). `fn` must not wait on another `exclusive` call.
   */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }

  /**
   * The flush that took `taken` succeeded with `result`: each instance takes what the store has made of it.
   * What a transaction hasn't committed waits for that (`commit`): all of it where it only holds its writes,
   * else that of the repositories outside of it.
   */
  settle(taken: TakenWrites, result: PersistResult, inTransaction = false): void {
    this.flying.delete(taken);
    if (!inTransaction) {
      this.failed = [];
      this.undo = [];
    }
    const stored = new Map<string, JsonObject | null>();
    for (const { model, record } of result.saved) stored.set(`${model}\0${String(record.uuid)}`, record);
    for (const { model, record } of result.removed) stored.set(`${model}\0${String(record.uuid)}`, null);
    for (const [holder, queued] of taken) {
      if (inTransaction && (result === HELD || !holder.scoped)) {
        const later = this.queued.get(holder);
        for (const [uuid, write] of later ?? []) queued.set(uuid, together(queued.get(uuid), write));
        this.queued.set(holder, queued);
      } else for (const [uuid, write] of queued) if (write) holder.settle(uuid, write, stored.get(`${holder.model}\0${uuid}`));
    }
  }

  /** The flush (or discard) that took `taken` didn't store it: drop all of it from the identity maps. */
  drop(taken: TakenWrites): void {
    this.flying.delete(taken);
    this.failed.push(taken);
    for (const [holder, queued] of taken) for (const uuid of queued.keys()) holder.forget(uuid);
    for (const undo of this.undo.splice(0).reverse()) undo();
  }

  /** Have `undo` run if what is queued is dropped. */
  onDrop(undo: () => void): void {
    this.undo.push(undo);
  }

  /** The tracker of a transaction opened on these repositories, until `end`. */
  begin(): PendingWrites {
    const transaction = new PendingWrites();
    this.transactions.add(transaction);
    return transaction;
  }

  /** `transaction` is committed, or rolled back. */
  end(transaction: PendingWrites): void {
    this.transactions.delete(transaction);
  }
}

/** Two saves of one record queued one after the other, as one. */
function together(first: QueuedWrite | undefined, then: QueuedWrite | undefined): QueuedWrite | undefined {
  if (!first || !then) return then ?? first;
  return { ...then, dirty: first.dirty && then.dirty && [...new Set([...first.dirty, ...then.dirty])], baseline: first.baseline };
}
