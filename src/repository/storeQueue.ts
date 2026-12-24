import type { Backend, MigrationTargeting, PendingQueue, PersistResult } from "../core/Backend.ts";
import type { Context, JsonObject, Uuid } from "../core/types.ts";
import { forgetFlush, keptFor, notBegun } from "../backends/util/keptFlush.ts";
import { isAsStored } from "../backends/util/ontoStored.ts";
import { Batch } from "./batch.ts";
import { runningCommand, type RunningCommand } from "./commandScope.ts";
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

  /** `whole`: what it is stored with, where that is on the queue of a layer above (`Batch.beneath`). */
  constructor(readonly batch: Batch, private readonly whole = batch) {}

  /** What becomes of it: for a hook, which is called before it is whole. */
  async settled(): Promise<void> {
    await null; // whole, and under way, by then
    await (this.outcome ?? this.whole.outcome);
  }

  /** Once it is stored, or refused: for what a hook has stored at once, which comes after it. */
  async over(): Promise<void> {
    await this.settled().catch(() => {});
  }
}

/** The layers with a queue of their own, from which a flush passes the writes on (`keepsQueue`), and the store beneath each. */
const keepers = new WeakMap<Backend, Backend>();
const queues = new WeakMap<Backend, StoreQueue>();
/** Whose a write is (`of`), and with whose manager it was made (`by`): a hook writes with its own for the one it runs for. */
export interface Writer {
  of: PendingWrites;
  by: PendingWrites;
}
/** By such a layer, how to part what `takePending` took off its queue: the writes whose `StoreQueue.writer` `isOwn`, and the others. */
type Split = (queue: PendingQueue, isOwn: (writer: Writer | undefined) => boolean) => [own: PendingQueue, others: PendingQueue];
const splits = new WeakMap<Backend, Split>();

/**
 * `layer` holds what is queued through it itself, until it is flushed: that isn't on the queue of the `store` beneath it
 * (`passOn`). `isInOrder`: it carries out the calls of its `persist()` one after the other, as they are made. `split`: it notes
 * who has queued each write (`StoreQueue.writer`).
 */
export function keepsQueue(layer: Backend, store: Backend, options: { isInOrder?: boolean; split?: Split } = {}): void {
  const { isInOrder, split } = options;
  keepers.set(layer, store);
  if (isInOrder) StoreQueue.of(layer).isInOrder = true;
  if (split) splits.set(layer, split);
}

/** Whose queue the writes made on `backend` are on: that of a layer that keeps one, or of the store beneath those that don't. */
export function queueHolder(backend: Backend): Backend {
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
  readonly writers: Set<PendingWrites> = new Set();
  /** What is being queued to, until its flush has begun. */
  queueing: Queueing | undefined;
  /** The batch whose flush begins, in the turn it does. */
  private launching: Batch | undefined;
  /** The batches taken off it for a flush that waits for its turn, in the order they were taken. */
  readonly waiting: Set<Batch> = new Set();
  /** What the flushes under way carry, each manager's part by itself. */
  readonly flying: Set<Batch> = new Set();
  /** See `keepsQueue`: a flush needn't wait for those under way, then. */
  isInOrder = false;
  /** See `by`. */
  private writing: Writer | undefined;

  /** (None: a transaction's own, `holder` is whose queue it is.) */
  constructor(private readonly holder?: Backend) {}

  static of(backend: Backend): StoreQueue {
    const holder = queueHolder(backend);
    const queue = queues.get(holder) ?? new StoreQueue(holder);
    queues.set(holder, queue);
    return queue;
  }

  /**
   * For a layer that keeps its queue, as `persist()` is called: where it is to store one caller's writes alone, what is to go
   * with them beneath it (`Batch.beneath`); `null` where it isn't (`passOn`).
   */
  get alone(): Batch | null {
    const { launching } = this;
    return launching?.isApart && !launching.isShared ? (launching.beneath ??= new Batch()) : null;
  }

  /**
   * The record a change event tells of. That of a save may have the fields the save didn't write as the manager knew them that
   * made it (`asStored` in ontoStored.ts), so that is asked: they may have been written since. `known` is what the one who hears
   * it holds of the record.
   */
  told(model: string, uuid: Uuid, record: JsonObject, known: JsonObject | undefined): JsonObject {
    if (isAsStored(record)) return record;
    for (const { writes } of this.flying) {
      for (const [holder, queued] of writes) {
        const write = holder.model === model ? queued.get(uuid) : undefined;
        const stored = write && holder.asStored(uuid, write, record, known);
        if (stored) return stored;
      }
    }
    return record;
  }

  /**
   * Take all that is on the queue off it, into `batch` (behind what that has already). Not so where the backend can't
   * (`Backend.takePending`): the batch goes on growing there until it is flushed, by whoever is first. (`isTold`: see `carry`.)
   *
   * What the managers of a client's command have queued on a layer that tells is that command's (`PendingWrites.command`): it
   * takes nothing else, and nobody else takes that. Else a command that is refused would take other users' writes down with
   * it, and what one has saved before it refuses would be stored all the same. (But for what a hook has written for it with
   * a manager of its own, and asks for by a `persist()`: that says that it is stored.)
   */
  claim(batch: Batch, backend: Backend, isTold: (writer: PendingWrites) => boolean = () => true): void {
    if (batch.queue !== undefined) backend.restorePending!(batch.queue);
    batch.queue = backend.restorePending && backend.takePending?.();
    if (batch.queue === undefined) return;
    batch.tracker?.used();
    const command = commandOf(batch.tracker);
    // (Asked for by a hook, that is what it has written for the same command; by the application, all of it.)
    const { writing } = this;
    const asking = writing ? writing.of.command : runningCommand();
    const isAsked = ({ of, by }: Writer) => by === batch.tracker && (of.command === asking || (!asking && !writing));
    const parted = this.parted(batch.queue, (writer) => !writer || commandOf(writer.of) === command || isAsked(writer));
    if (parted) {
      batch.queue = parted.own;
      backend.restorePending!(parted.others);
    }
    this.setApart(batch, backend);
    batch.isShared = true;
    this.carry(batch, isTold, (writer) => !parted || commandOf(writer) === command || parted.isAllOf(writer));
  }

  /** `queue`, off a layer that tells, in two; `isAllOf`: whether the first, and that alone, has something made with that manager. */
  private parted(queue: PendingQueue, isOwn: (writer: Writer | undefined) => boolean) {
    const split = this.holder && splits.get(this.holder);
    if (!split) return undefined;
    const [here, there] = [new Set<PendingWrites>(), new Set<PendingWrites>()];
    const [own, others] = split(queue, (writer) => {
      const is = isOwn(writer);
      if (writer) (is ? here : there).add(writer.by);
      return is;
    });
    return { own, others, isAllOf: (by: PendingWrites) => here.has(by) && !there.has(by) };
  }

  /** Who queues a write now, for the layer to note with it; `undefined` where it is queued on the backend itself. */
  get writer(): Writer | undefined {
    const of = this.queueing?.batch.tracker ?? this.writing?.of;
    return of && { of, by: this.writing?.by ?? of };
  }

  /** Run `queue`, which queues a write of `writer`'s. (What a hook writes with another manager as it does is for that one.) */
  by<T>(writer: PendingWrites, queue: () => T): T {
    writer.used();
    const before = this.writing;
    this.writing = { of: before?.of ?? writer, by: writer };
    try {
      return queue();
    } finally {
      this.writing = before;
    }
  }

  /** Drop what `command` has left here (`dropOf`), and what still ran of one that has failed before, and has left for long. */
  dropOf(command: RunningCommand, backend: Backend, reason: unknown): void {
    if (!this.holder || !splits.has(this.holder)) return;
    const queue = backend.restorePending && backend.takePending?.();
    if (queue === undefined) return;
    const now = command.failedAt!;
    const isLeft = (writer?: PendingWrites) => {
      const of = writer?.command;
      return of?.failedAt !== undefined && (of === command || Math.max(of.failedAt, writer!.lateAt) < now - AFTER_FAILURE);
    };
    const { others, isAllOf } = this.parted(queue, (writer) => isLeft(writer?.of))!;
    backend.restorePending!(others);
    for (const writer of this.writers) {
      if (!isLeft(writer) && !isAllOf(writer)) continue;
      this.writers.delete(writer);
      writer.abandon(reason);
    }
  }

  private setApart(batch: Batch, backend: Backend): void {
    batch.isApart = true;
    batch.forgetQueue = () => {
      const { queue } = batch;
      batch.queue = undefined;
      if (queue === undefined) return;
      const others = backend.takePending!()!;
      backend.restorePending!(queue);
      backend.discardPending?.();
      backend.restorePending!(others);
    };
  }

  /**
   * What the managers have on the queue goes with `batch`. Where they wrote it for themselves, each is told what became of it
   * (`isTold`), in its turn; what a hook wrote for the batch is for the batch's caller to tell of.
   */
  private carry(batch: Batch, isTold: (writer: PendingWrites) => boolean, isOf: (writer: PendingWrites) => boolean = () => true): void {
    for (const writer of this.writers) {
      if (!isOf(writer)) continue;
      this.writers.delete(writer);
      const part = writer === batch.tracker ? undefined : writer.handOver(isTold(writer));
      if (part) batch.carried.push(part);
    }
  }

  /**
   * Run `queue` with `batch` as the one that is queued to, on the backend and in every manager's notes: what it queues joins
   * that batch, and what is on the queue already is set aside meanwhile and put back as it is (nothing runs again, see
   * `Backend.takePending`). Where it begins the flush of the batch (`launch`), what is queued after that joins the others':
   * a backend that tells of its writes in the same turn (the in-memory one) has a change listener queue its own in here.
   * With `joins`, all of it does, and only if none of it is refused.
   *
   * Where nothing can be set aside, the batch is what is on the queue, with all the others' writes.
   *
   * On a layer that keeps its queue, a hook above it may write to the store beneath: what it writes there for one caller's
   * writes is set apart in the same way, and waits for these to be passed on (`Batch.beneath`).
   */
  within<T>(batch: Batch, backend: Backend, queue: () => T, joins = false, whole = batch): T {
    const store = this.holder && keepers.get(this.holder);
    if (!store || joins || batch.isShared) return this.queueTo(batch, backend, queue, joins, whole);
    batch.beneath ??= new Batch();
    return StoreQueue.of(store).within(batch.beneath, store, () => this.queueTo(batch, backend, queue, false, whole), false, whole);
  }

  private queueTo<T>(batch: Batch, backend: Backend, queue: () => T, joins: boolean, whole: Batch): T {
    const { queueing: outer, launching: before, writers } = this;
    const { tracker } = batch;
    tracker?.used();
    const others = tracker?.isCurrent(batch) ? undefined : backend.restorePending && backend.takePending?.();
    const inside = (this.queueing = new Queueing(batch, whole));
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
    this.setApart(batch, backend);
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

  /** Begin the flush of `batch`, which is on the queue of `backend`; then `settle` or `drop` it. */
  flush(batch: Batch, backend: Backend, ctx: Context): Promise<PersistResult> {
    this.launch(batch);
    const begin = () => backend.persist(ctx);
    // (Set apart, it is queued again from here where the store can't begin it: `requeue`.)
    return batch.isApart && this.holder ? keptFor(this.holder, begin) : begin();
  }

  /** `batch` goes to the store: in the same turn as `backend.persist()`, which is when every backend takes its own queue. */
  launch(batch: Batch): void {
    batch.isLaunched = true;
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
      one.forgetQueue = undefined;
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

/** The command that what `writer` has queued is of. (What one leaves there that has succeeded is the application's.) */
const commandOf = (writer?: PendingWrites): RunningCommand | undefined => (writer?.command?.isDone ? undefined : writer?.command);

/**
 * `command` has failed, for `reason`: what it has queued and not asked to be stored is dropped, for nobody else is to store it.
 * On each policy it has written through, which needn't be the one that clients' requests go through.
 */
export function dropOf(command: RunningCommand, reason: unknown): void {
  command.failedAt = Date.now();
  for (const [queue, backend] of command.queues) queue.dropOf(command, backend, reason);
}

/**
 * For how long what still runs of a failed command may store what it has queued (ms): what is left then goes with the next
 * one's. (From its last write: a worker that the command has started may run for as long as the server.)
 */
const AFTER_FAILURE = 60_000;

/** Store what is queued on `backend`, as a `persist()` does, for one who hasn't queued it: those who have are told of it. */
export const flushQueued = (backend: Backend, ctx: Context): Promise<PersistResult> => passOn(backend, null, () => undefined, ctx);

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
 * What a layer has to queue instead where the flush of what it queued failed with `error`, and is to be made once more: the
 * records it had judged its writes by have changed since (`PolicyBackend`). `undefined`: it has failed.
 */
export type Again = (error: unknown) => Promise<(() => void) | undefined>;

/**
 * `flush` what `queue` queues for `own`, and then what `again` has it queue instead, until it is stored or has failed. For
 * everybody else it is one flush: what goes along with it is told what became of the last. `carried`: how much `own` carried
 * before; what it carries besides are writes of hooks, which run again: each is told of the flush it wrote for (`outcome`).
 */
async function repeatedly(
  own: Batch,
  queue: () => void,
  flush: (queue: () => void) => Promise<PersistResult>,
  again?: Again,
  carried = 0
): Promise<PersistResult> {
  for (;;) {
    try {
      return await (own.outcome = flush(queue));
    } catch (error) {
      const next = await again?.(error);
      if (!next) throw error;
      for (const part of own.carried.splice(carried)) part.drop(error);
      own.isLaunched = false;
      queue = next;
    }
  }
}

/**
 * Store what `queue` queues on `backend` by itself, begun in this turn: for a caller that keeps no notes of its writes. What
 * others have queued there and not persisted yet is neither stored with it, nor dropped with it when it is refused, nor
 * told of in the answer; what a hook writes as it is queued goes with it. (`own`: what is to go with it otherwise; `again`:
 * see there.)
 *
 * It is the caller's to make again when it fails: a store that couldn't begin the flush doesn't keep it for the next one.
 */
export async function flushAlone(
  backend: Backend,
  queue: () => void,
  ctx: Context,
  own = new Batch(),
  again?: Again
): Promise<PersistResult> {
  const store = StoreQueue.of(backend);
  const flush = (queue: () => void) => store.within(own, backend, () => {
    queue();
    return store.flush(own, backend, ctx);
  });
  try {
    const result = await repeatedly(own, queue, flush, again, own.carried.length);
    own.settle(result);
    return result;
  } catch (error) {
    const isKept = forgetFlush(error);
    if (own.isLaunched) own.drop(error);
    else store.discard(own, backend, error); // a layer refused one of the writes: what was queued before that is dropped
    throw isKept ? notBegun(error) : error;
  }
}

/**
 * For a layer that keeps its queue (`keepsQueue`): store what a flush of it passes on, which `queue` queues on the `store`
 * beneath. Where that flush is of one caller's writes alone (`alone`: `StoreQueue.alone` of the layer's queue as its `persist()`
 * was called), a client's request say, so is this one. Else it takes along what is queued on the store itself, as every
 * `persist()` there would, and those who queued it are told what became of it.
 */
export async function passOn(store: Backend, alone: Batch | null, queue: () => void, ctx: Context, again?: Again): Promise<PersistResult> {
  if (alone || !canSetApart(store)) return flushAlone(store, queue, ctx, alone ?? undefined, again);
  const waiting = StoreQueue.of(store);
  const own = new Batch();
  own.isShared = true;
  try {
    waiting.within(own, store, queue);
  } catch (error) {
    waiting.discard(own, store, error); // a layer beneath refused one of them as it was queued: that is nobody else's affair
    throw error;
  }
  // What is on the queue goes ahead of it, but is kept by itself: where the store can't begin the flush, that is queued again
  // for those who queued it, and the rest is for the layer to keep.
  const along = new Batch();
  waiting.claim(along, store);
  waiting.waiting.add(along);
  /** Whether what failed last was the judging or queueing of `own` alone, for another flush: the store has nothing against the rest. */
  let isOwn = false;
  const judged = again && (async (error: unknown) => {
    if (isOwn) return undefined; // a layer beneath refused one of the writes that are queued instead
    isOwn = true;
    const next = await again(error);
    if (!next) isOwn = false;
    return next;
  });
  const flush = async (now: () => void): Promise<PersistResult> => {
    if (now === queue) {
      if (along.carried.length && !(waiting.isInOrder && waiting.waiting.size === 1)) await along.ready();
      if (along.isRequeued) await along.outcome!.catch((error: unknown) => Promise.reject(notBegun(error))); // with one before it
    } else {
      own.queue = undefined;
      waiting.within(own, store, now);
      isOwn = false;
    }
    return waiting.within(own, store, () => {
      store.restorePending!(along.queue!);
      waiting.launch(along);
      return waiting.flush(own, store, ctx);
    });
  };
  try {
    const result = await repeatedly(own, queue, flush, judged);
    along.settle(result);
    own.settle(result);
    return result;
  } catch (error) {
    const isKept = forgetFlush(error);
    own.drop(error);
    if (isKept && !along.isRequeued) waiting.requeue(along, store, error);
    else if (!isOwn) along.drop(error);
    else {
      const rest = (async () => waiting.within(along, store, () => waiting.flush(along, store, ctx)))();
      await rest.then(
        (result) => along.settle(result),
        (reason: unknown) => (forgetFlush(reason) ? waiting.requeue(along, store, reason) : along.drop(reason))
      );
    }
    throw isKept ? notBegun(error) : error;
  }
}
