import type { Uuid } from "../core/types.ts";

/** An identity map the tracker can drop instances from (one per repository). */
export interface InstanceHolder {
  /** Stop serving `uuid` from the identity map, so the next read goes to the store. */
  forget(uuid: Uuid): void;
}

/** What one flush carried: per identity map, the uuids it held a queued write for. */
export type TakenWrites = Map<InstanceHolder, Set<Uuid>>;

/**
 * The instances a group of repositories sharing one write queue has queued writes for, since that
 * queue was last flushed.
 *
 * `save()` puts an instance in the identity map before the store has seen it. Every backend takes its
 * whole queue when it flushes, and drops it when the flush fails or a transaction discards it — so
 * after a refused or discarded write the identity map still holds an instance the store never got (or
 * no longer agrees with): `get(uuid)` would keep returning it for the life of the repository. Each
 * flush takes what it carries from here, and the caller drops exactly that from the identity maps if
 * the flush fails, so the next read goes back to the store.
 *
 * Shared by every repository that writes through the same queue: a save cascades across models, and
 * one `persist()` flushes them all. A manager's outer repositories share one; each transaction scope
 * has its own.
 */
export class PendingWrites {
  private queued: TakenWrites = new Map();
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

  /** `holder` queued a write for `uuid`. */
  add(holder: InstanceHolder, uuid: Uuid): void {
    const uuids = this.queued.get(holder);
    if (uuids) uuids.add(uuid);
    else this.queued.set(holder, new Set([uuid]));
  }

  /** Whether `holder` has a write to `uuid` queued and not yet confirmed. */
  has(holder: InstanceHolder, uuid: Uuid): boolean {
    return this.queued.get(holder)?.has(uuid) ?? false;
  }

  /** The store confirmed a write to `uuid` (its change event): a later failure no longer concerns it. */
  confirm(holder: InstanceHolder, uuid: Uuid): void {
    this.queued.get(holder)?.delete(uuid);
  }

  /**
   * Take everything queued so far, for the flush about to start. Call it in the same synchronous turn
   * as that flush, which is when every backend takes its own queue.
   */
  take(): TakenWrites {
    const taken = this.queued;
    this.queued = new Map();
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

  /** The flush (or discard) that took `taken` didn't store it: drop all of it from the identity maps. */
  static drop(taken: TakenWrites): void {
    for (const [holder, uuids] of taken) for (const uuid of uuids) holder.forget(uuid);
  }
}
