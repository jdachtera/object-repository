import type { Backend, MigrationTargeting, PersistResult } from "../core/Backend.ts";
import type { Context, JsonObject, Uuid } from "../core/types.ts";
import { forgetFlush, notBegun } from "../backends/util/keptFlush.ts";
import { Batch } from "./batch.ts";
import type { PendingWrites } from "./pendingWrites.ts";

/**
 * A batch that is being queued to. What a hook of a layer below writes meanwhile belongs to it, whichever manager it
 * writes with: they stand or fall together, and nothing of it is flushed before it is whole.
 */
export class Queueing {
  /** What becomes of it, where that isn't told by a flush of the batch itself. */
  outcome?: Promise<unknown>;
  /** Whether a hook has asked for it to be stored. */
  isAsked = false;

  constructor(readonly batch: Batch) {}

  /** What becomes of it: for a hook, which is called before it is whole. */
  async settled(): Promise<void> {
    await null; // whole, and under way, by then
    await (this.outcome ?? this.batch.outcome);
  }

  /** Once it is stored, or refused: for what a hook has stored at once, which comes after it. */
  async over(): Promise<void> {
    await this.settled().catch(() => {});
  }
}

/** The layers with a queue of their own, from which a flush passes the writes on (`keepsQueue`). */
const keepers = new WeakSet<Backend>();
const queues = new WeakMap<Backend, StoreQueue>();

/** `layer` holds what is queued through it itself, until it is flushed: that isn't on the queue of the store beneath it (`passOn`). */
export const keepsQueue = (layer: Backend): void => void keepers.add(layer);

/** Whose queue the writes made on `backend` are on: that of a layer that keeps one, or of the store beneath those that don't. */
function holderOf(backend: Backend): Backend {
  let current = backend as Backend & Partial<MigrationTargeting>;
  for (;;) {
    if (keepers.has(current) || typeof current.migrationTarget !== "function") return current;
    try {
      const next = current.migrationTarget();
      if (next === current) return current;
      current = next;
    } catch {
      return current; // over more than one: it passes the writes on to each
    }
  }
}

/**
 * Who has what on one queue. A store, or a layer that keeps its own, has one for all who write to it, and a flush takes all
 * that is on it. So everything that takes writes off it, or sets them aside to have something stored by itself, goes
 * through here: it keeps each manager's notes of its own writes (`PendingWrites`) in step with where they are, and has each
 * told what became of them, whoever flushed them.
 */
export class StoreQueue {
  /** The managers with writes on it. */
  readonly writers = new Set<PendingWrites>();
  /** What is being queued to, until its flush has begun. */
  queueing: Queueing | undefined;
  /** The batch whose flush begins, in the turn it does. */
  private launching: Batch | undefined;
  /** The batches taken off it for a flush that waits for its turn, in the order they were taken. */
  readonly waiting = new Set<Batch>();
  /** What the flushes under way carry, each manager's part by itself. */
  readonly flying = new Set<Batch>();

  static of(backend: Backend): StoreQueue {
    const holder = holderOf(backend);
    const queue = queues.get(holder) ?? new StoreQueue();
    queues.set(holder, queue);
    return queue;
  }

  /** For a layer that keeps its queue, as `persist()` is called: whether it is to store one caller's writes alone (`passOn`). */
  get isAlone(): boolean {
    return this.launching !== undefined && this.launching.isApart && !this.launching.isShared;
  }

  /**
   * The record a change event tells of. That of a save has the fields the save didn't write as the manager knew them that made
   * it, so that is asked: they may have been written since. `known` is what the one who hears it holds of the record.
   */
  told(model: string, uuid: Uuid, record: JsonObject, known: JsonObject | undefined): JsonObject {
    for (const { writes } of this.flying) {
      for (const [holder, queued] of writes) {
        const write = holder.model === model ? queued.get(uuid) : undefined;
        if (write) return holder.asStored(uuid, write, record, known);
      }
    }
    return record;
  }

  /**
   * Take all that is on the queue off it, into `batch` (behind what that has already). Not so where the backend can't
   * (`Backend.takePending`): the batch goes on growing there until it is flushed, by whoever is first. (`isTold`: see `carry`.)
   */
  claim(batch: Batch, backend: Backend, isTold: (writer: PendingWrites) => boolean = () => true): void {
    if (batch.queue !== undefined) backend.restorePending!(batch.queue);
    batch.queue = backend.restorePending && backend.takePending?.();
    if (batch.queue === undefined) return;
    batch.isApart = batch.isShared = true;
    this.carry(batch, isTold);
  }

  /**
   * What the managers have on the queue goes with `batch`. Where they wrote it for themselves, each is told what became of it
   * (`isTold`), in its turn; what a hook wrote for the batch is for the batch's caller to tell of.
   */
  private carry(batch: Batch, isTold: (writer: PendingWrites) => boolean): void {
    for (const writer of this.writers) {
      const part = writer === batch.tracker ? undefined : writer.handOver(isTold(writer));
      if (part) batch.carried.push(part);
    }
    this.writers.clear();
  }

  /**
   * Run `queue` with `batch` as the one that is queued to, on the backend and in every manager's notes: what it queues joins
   * that batch, and what is on the queue already is set aside meanwhile and put back as it is (nothing runs again, see
   * `Backend.takePending`). Where it begins the flush of the batch (`launch`), what is queued after that joins the others':
   * a backend that tells of its writes in the same turn (the in-memory one) has a change listener queue its own in here.
   * With `joins`, all of it does, and only if none of it is refused.
   *
   * Where nothing can be set aside, the batch is what is on the queue, with all the others' writes.
   */
  within<T>(batch: Batch, backend: Backend, queue: () => T, joins = false): T {
    const { queueing: outer, launching: before, writers } = this;
    const { tracker } = batch;
    const others = tracker?.isCurrent(batch) ? undefined : backend.restorePending && backend.takePending?.();
    const inside = (this.queueing = new Queueing(batch));
    if (others === undefined) {
      try {
        return queue();
      } catch (error) {
        inside.outcome = rejected(error);
        throw error;
      } finally {
        this.queueing = outer;
        this.launching = before;
      }
    }
    batch.isApart = true;
    const waiting = [...writers];
    const aside = new Set(tracker ? [...waiting, tracker] : waiting);
    for (const writer of aside) writer.setAside(writer === tracker ? batch : undefined);
    writers.clear();
    if (batch.queue !== undefined) backend.restorePending!(batch.queue);
    let isQueued = false;
    try {
      const result = queue();
      isQueued = true;
      return result;
    } catch (error) {
      inside.outcome = rejected(error);
      throw error;
    } finally {
      const stays = joins && isQueued;
      if (this.queueing === inside && !stays) {
        this.carry(batch, () => false);
        batch.queue = backend.takePending!();
      }
      for (const writer of aside) writer.putBack(stays ? undefined : batch);
      for (const writer of waiting) writers.add(writer);
      backend.restorePending!(others);
      this.queueing = outer;
      this.launching = before;
    }
  }

  /**
   * `batch` goes to the store: call it in the same synchronous turn as `backend.persist()`, which is when every
   * backend takes its own queue; then `settle` or `drop` it.
   */
  launch(batch: Batch): void {
    if (this.queueing?.batch === batch) {
      this.queueing = undefined;
      this.launching = batch; // (until `within` ends)
    }
    this.waiting.delete(batch);
    batch.tracker?.launched(batch);
    this.carry(batch, () => !batch.isApart);
    for (const part of batch.carried) part.tracker!.launched(part);
  }

  /** `batch` won't be launched: drop it, off the backend's queue too, as a flush that fails would. */
  discard(batch: Batch, backend: Backend, reason: unknown): void {
    this.waiting.delete(batch);
    if (!batch.isApart) {
      backend.discardPending?.();
      this.launch(batch);
    }
    batch.drop(reason);
  }

  /**
   * The store couldn't begin the flush of `batch`, and is to be asked again (`keptFlush.ts`): what it carried is queued for
   * its managers' next `persist()`, as it was before it was taken. So is what has been taken since and waits: stored ahead
   * of it, that would be written over by what was saved before it. Whoever waits for one of them is told `error`.
   */
  requeue(batch: Batch, backend: Backend, error: unknown): void {
    this.waiting.delete(batch);
    const later = [...this.waiting];
    this.waiting.clear();
    for (const one of [batch, ...later].reverse()) {
      one.isRequeued = true;
      one.outcome ??= rejected(error);
      for (const part of [one, ...one.carried.splice(0)]) {
        part.tracker?.takeBack(part, error);
        if (part.tracker) this.writers.add(part.tracker);
        part.tell?.();
      }
      backend.restorePending!(one.queue!); // each goes ahead of what is there
    }
  }
}

/** A promise that has failed with `reason`, for whoever asks for it. */
export function rejected(reason: unknown): Promise<never> {
  const promise = Promise.reject(reason);
  promise.catch(() => {});
  return promise;
}

/** Whether what is on `backend`'s queue can be taken off it, and put back. */
export function canSetApart(backend: Backend): boolean {
  const queue = backend.restorePending && backend.takePending?.();
  if (queue === undefined) return false;
  backend.restorePending!(queue);
  return true;
}

/**
 * Store what `queue` queues on `backend` by itself, begun in this turn: for a caller that keeps no notes of its writes. What
 * others have queued there and not persisted yet is neither stored with it, nor dropped with it when it is refused, nor
 * told of in the answer; what a hook writes as it is queued goes with it. (`own`: what is to go with it otherwise;
 * `isPassedOn`: see `passOn`.)
 *
 * It is the caller's to make again when it fails: a store that couldn't begin the flush doesn't keep it for the next one.
 */
export async function flushAlone(
  backend: Backend,
  queue: () => void,
  ctx: Context,
  own = new Batch(),
  isPassedOn = false
): Promise<PersistResult> {
  const store = StoreQueue.of(backend);
  const along = { queue: own.queue, parts: own.carried.length };
  let isLaunched = false;
  try {
    own.outcome = store.within(own, backend, () => {
      queue();
      store.launch(own);
      isLaunched = true;
      return backend.persist(ctx);
    });
    const result = await own.outcome;
    own.settle(result);
    return result;
  } catch (error) {
    const isKept = forgetFlush(error);
    if (isPassedOn && along.queue !== undefined && (isKept || !isLaunched)) {
      // Nothing of it was tried: what a layer passes on is dropped, or kept there, and what went along is queued where it was.
      for (const part of own.carried.splice(along.parts)) part.drop(error);
      own.queue = along.queue;
      store.requeue(own, backend, error);
    } else if (isLaunched) own.drop(error);
    else store.discard(own, backend, error); // a layer refused one of the writes: what was queued before that is dropped
    throw isKept ? notBegun(error) : error;
  }
}

/**
 * For a layer that keeps its queue (`keepsQueue`): store what a flush of it passes on, which `queue` queues on the `store`
 * beneath. Where that flush is of one caller's writes alone (`isAlone`, of the layer's queue as its `persist()` was called), a
 * client's request say, so is this one. Else it takes along what is queued on the store itself, as every `persist()` there
 * would, and those who queued it are told what became of it.
 */
export async function passOn(store: Backend, isAlone: boolean, queue: () => void, ctx: Context): Promise<PersistResult> {
  const own = new Batch();
  if (!isAlone) {
    const { waiting } = StoreQueue.of(store);
    StoreQueue.of(store).claim(own, store);
    if (own.isApart) waiting.add(own);
    if (own.carried.length) await own.ready();
    if (own.isRequeued) await own.outcome!.catch((error: unknown) => Promise.reject(notBegun(error))); // with one before it
  }
  return flushAlone(store, queue, ctx, own, true);
}
