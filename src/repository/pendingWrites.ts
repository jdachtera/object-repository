import type { Backend, InsertMode, PendingQueue, PersistResult } from "../core/Backend.ts";
import type { Context, JsonObject, Uuid } from "../core/types.ts";
import { ReferenceRestrictError } from "../core/errors.ts";
import { UniqueConstraintError } from "../backends/util/unique.ts";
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

/** A hard removal, to be settled against the relations' `onDelete` before the flush that carries it. */
export interface Removal {
  model: string;
  uuid: Uuid;
}

/** What one flush is to carry. */
export class Batch {
  readonly writes: TakenWrites = new Map();
  removals: Removal[] = [];
  /** The models of both. */
  readonly models = new Set<string>();
  /**
   * Saves made while the journal was being read (`WindowState.known`), in order, each ready to write itself once it
   * has been. Of every repository of the manager: a save cascades across models, and one `persist` writes them all.
   */
  readonly held = new Map<object, () => void>();
  /** Its part of the backend's queue, while that is set apart from what others queue (`PendingWrites.claim`). */
  queue?: PendingQueue;
  /** What its flush comes to, once begun: for every `persist()` that waits for this batch. */
  outcome?: Promise<PersistResult>;
  /** Why it can't be stored any more: something of it went ahead, and was refused (`PendingWrites.refuse`). */
  refused?: { reason: unknown };
  /** Whether what it carried is queued again, since its flush couldn't begin (`PendingWrites.requeue`). */
  isRequeued = false;
  /** Up to which failed flush this one takes along what they may have left on the backend's queue (`PendingWrites.failures`). */
  retried = 0;

  /** Write the held saves. The batch has to be the current one (`PendingWrites.within`). */
  release(): void {
    const writes = [...this.held.values()];
    this.held.clear();
    for (const write of writes) write();
  }

  /** Have it carry what `later` does too, which was queued after it. */
  join(later: Batch): void {
    for (const [holder, writes] of later.writes) for (const [uuid, write] of writes) note(this.writes, holder, uuid, write);
    this.removals.push(...later.removals);
    for (const model of later.models) this.models.add(model);
    for (const [instance, write] of later.held) if (!this.held.has(instance)) this.held.set(instance, write);
  }
}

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
 * what became of the last save (`outstanding`), and keeps the writes of several flushes at once apart, so
 * that each can tell its caller what became of the caller's own (`Batch`).
 *
 * Shared by every repository that writes through the same queue: a save cascades across models, and
 * one `persist()` flushes them all. A manager's outer repositories share one; each transaction scope
 * has its own.
 */
export class PendingWrites {
  /** What is queued and no flush has been asked for yet. */
  private current = new Batch();
  /** That, while another batch is the one that is queued to (`within`). */
  private others: Batch | undefined;
  /** The batch `within` queues to, until its flush has begun: what a hook of a layer below writes meanwhile belongs to it. */
  queueing: Batch | undefined;
  /** The batches whose flush is waiting for its turn, set apart from the queue. */
  private readonly waiting = new Set<Batch>();
  /** What the flushes under way carry. */
  private readonly flying = new Set<Batch>();
  /** In a transaction: what it has flushed (or holds, where it only does that at the end) and not committed. */
  private uncommitted: TakenWrites = new Map();
  /**
   * What failed flushes carried, until one of the whole queue succeeds: a store that wasn't reached may have kept it
   * queued (IndexedDB does), and one whose answer was lost may have stored it. All of one record as one write, with the
   * last flush it was part of: a store can be down for long.
   */
  private readonly failed = new Map<InstanceHolder, Map<Uuid, { write: QueuedWrite; at: number }>>();
  /** How many flushes have failed, and up to which of them one that succeeded has answered. */
  private failures = 0;
  private answered = 0;
  /** The transactions open on the same repositories, which may hold writes of these instances too. */
  private readonly transactions = new Set<PendingWrites>();
  /** Puts back what a transaction has changed here ahead of its commit; run if its writes are dropped. */
  private undo: Array<() => void> = [];
  /** The flushes of this queue that haven't settled (`exclusive`), and what settles, whatever they come to, once the last has. */
  private readonly flushes = new Set<Promise<unknown>>();
  private tail: Promise<unknown> = Promise.resolve();
  /** See `refuse`. */
  private refused?: { reason: unknown };

  constructor(readonly inTransaction = false) {}

  /** A hard removal of `model`'s `uuid` was queued. */
  noteRemoval(model: string, uuid: Uuid): void {
    this.current.removals.push({ model, uuid });
    this.current.models.add(model);
  }

  /** Take the removals noted so far, to settle them before the flush that carries them. */
  takeRemovals(): Removal[] {
    return this.current.removals.splice(0);
  }

  /** Whether any removal is waiting to be settled. */
  hasRemovals(): boolean {
    return this.current.removals.length > 0;
  }

  /** `holder` queued a write for `uuid` (`write`, where it is one to tell apart from later edits). */
  add(holder: InstanceHolder, uuid: Uuid, write?: QueuedWrite): void {
    note(this.current.writes, holder, uuid, write);
    this.current.models.add(holder.model);
  }

  /** Keep a save of `instance` back until the journal has been read (`Batch.held`). */
  hold(instance: object, write: () => void): void {
    if (!this.current.held.has(instance)) this.current.held.set(instance, write);
  }

  /** The journal has been read: queue the saves kept back that no flush has been asked for yet. */
  release(): void {
    this.current.release();
  }

  /** Whether anything is waiting for a flush to be asked for. */
  get isQueued(): boolean {
    return this.current.writes.size > 0 || this.current.removals.length > 0;
  }

  /** Whether a flush that waits for its turn, or is under way, carries writes of `model`. */
  isFlushing(model: string): boolean {
    return [...this.flying, ...this.waiting].some((batch) => batch.models.has(model));
  }

  /** Whether the backend's queue may hold more than that: what a failed flush left on it. */
  get hasFailed(): boolean {
    return this.failures > this.answered;
  }

  /** What isn't stored yet, for all this process knows, in the order it was queued. */
  private unstored(): TakenWrites[] {
    const queued = this.others ? [this.others, this.current] : [this.current];
    return [this.uncommitted, ...[...this.flying, ...this.waiting, ...queued].map((batch) => batch.writes)];
  }

  /**
   * The save of `model`'s `uuid` that goes to the store with `batch` (with all that is queued, and in a transaction with
   * all it wrote, where none is given), if any does.
   */
  saving(model: string, uuid: Uuid, batch?: Batch): QueuedWrite | undefined {
    const carried = batch ? [this.uncommitted, batch.writes] : this.unstored();
    let last: QueuedWrite | undefined;
    for (const writes of carried) for (const [holder, queued] of writes) if (holder.model === model) last = queued.get(uuid) ?? last;
    return last;
  }

  /** Whether `holder` has a write to `uuid` queued and not yet stored. */
  has(holder: InstanceHolder, uuid: Uuid): boolean {
    return this.unstored().some((writes) => writes.get(holder)?.has(uuid));
  }

  /** Whether a flush under way carries a write of `holder` to `uuid`. */
  carries(holder: InstanceHolder, uuid: Uuid): boolean {
    if ([...this.flying].some((batch) => batch.writes.get(holder)?.has(uuid))) return true;
    return [...this.transactions].some((tx) => tx.carries(holder, uuid));
  }

  /** The save of `uuid` that a flush under way carries. */
  sent(holder: InstanceHolder, uuid: Uuid): QueuedWrite | undefined {
    for (const batch of this.flying) if (batch.writes.get(holder)?.has(uuid)) return batch.writes.get(holder)!.get(uuid);
    return undefined;
  }

  /** The saves of `uuid` the store may still take on top of `baseline`, the record it last said to hold. */
  outstanding(holder: InstanceHolder, uuid: Uuid, baseline: JsonObject): QueuedWrite[] {
    const found = this.unstored().flatMap((writes) => writes.get(holder)?.get(uuid) ?? []);
    const failed = this.failed.get(holder)?.get(uuid)?.write;
    if (failed?.baseline === baseline) found.push(failed); // else it has been read, or told of, since
    for (const tx of this.transactions) found.push(...tx.outstanding(holder, uuid, baseline));
    return found;
  }

  /**
   * The store holds `record` for `uuid` (its change event): if that is what the queued write says, another
   * caller of the backend has flushed it, and a later failure no longer concerns it.
   */
  confirm(holder: InstanceHolder, uuid: Uuid, isStored: (write: QueuedWrite) => boolean): void {
    const queued = this.current.writes.get(holder);
    if (!queued?.has(uuid)) return;
    const write = queued.get(uuid);
    if (!write || isStored(write)) queued.delete(uuid);
  }

  /**
   * The batch a `persist()` called now stores, and answers for: everything queued so far, and nothing that is
   * queued before its turn comes (`exclusive`), which would share its fate and find nothing left to persist. It is
   * taken off the backend's queue for that. Where the backend can't (`Backend.takePending`), the batch goes on
   * growing until it is flushed, by whoever is first: `outcome` tells all who wait for it.
   */
  claim(backend: Backend): Batch {
    const batch = this.current;
    batch.queue = backend.restorePending && backend.takePending?.();
    if (batch.queue === undefined) return batch;
    batch.retried = this.failures;
    this.current = new Batch();
    this.waiting.add(batch);
    return batch;
  }

  /** An empty batch for one caller's writes alone (`within`) — or the current one, where the backend can't set any apart. */
  apart(backend: Backend): Batch {
    return canSetApart(backend) ? new Batch() : this.current;
  }

  /**
   * Run `queue` with `batch` as the one that is queued to, here and on the backend: what it queues joins that batch.
   * Where it has begun the flush of it (`launch`), what is queued after that joins the others': a backend that tells of
   * its writes in the same turn (the in-memory one) has a change listener queue its own in here.
   */
  within<T>(batch: Batch, backend: Backend, queue: () => T): T {
    if (batch === this.current) {
      this.queueing = batch;
      try {
        return queue();
      } finally {
        this.queueing = undefined;
      }
    }
    const others = this.current;
    const theirs = backend.takePending!()!;
    this.others = others;
    this.current = this.queueing = batch;
    if (batch.queue !== undefined) backend.restorePending!(batch.queue);
    let begun = false;
    try {
      const result = queue();
      begun = this.current !== batch;
      return result;
    } finally {
      if (begun) others.join(this.current);
      else batch.queue = backend.takePending!();
      this.others = this.queueing = undefined;
      this.current = others;
      backend.restorePending!(theirs);
    }
  }

  /**
   * `batch` goes to the store: call it in the same synchronous turn as `backend.persist()`, which is when every
   * backend takes its own queue; then `settle` or `drop` it.
   */
  launch(batch: Batch): void {
    if (batch === this.current) {
      batch.retried = this.failures;
      this.current = new Batch();
    }
    if (batch === this.queueing) this.queueing = undefined;
    this.waiting.delete(batch);
    this.flying.add(batch);
  }

  /**
   * Store what `queue` queues by itself, begun in this turn. What others have queued stays theirs (it is put back as it is:
   * nothing runs again, see `Backend.takePending`), and what a hook writes as it is queued goes with it.
   */
  async flushAlone(backend: Backend, ctx: Context, queue: () => void): Promise<PersistResult> {
    const own = this.apart(backend);
    const begin = async () =>
      this.within(own, backend, () => {
        queue();
        this.launch(own);
        return backend.persist(ctx);
      });
    try {
      const result = await (own.outcome = begin());
      this.settle(own, result);
      return result;
    } catch (error) {
      // A layer may have refused one of the writes as it was queued: then what was queued already is dropped.
      this.discard(own, backend, error);
      throw error;
    }
  }

  /** Take everything queued so far — in a transaction, everything it wrote — for the flush about to start (`launch`). */
  take(): Batch {
    const batch = this.current;
    this.launch(batch);
    for (const [holder, writes] of batch.writes) for (const [uuid, write] of writes) note(this.uncommitted, holder, uuid, write);
    batch.writes.clear();
    for (const [holder, writes] of this.uncommitted) batch.writes.set(holder, writes);
    this.uncommitted = new Map();
    return batch;
  }

  /** `batch` won't be launched: drop it, off the backend's queue too, as a flush that fails would. */
  discard(batch: Batch, backend: Backend, reason: unknown): void {
    if (batch === this.current) backend.discardPending?.();
    this.launch(batch);
    this.drop(batch, reason);
  }

  /**
   * The flush of `batch`, which has failed, hadn't begun, and the store is to be asked again: what `batch` carried is
   * queued for the next `persist()`, ahead of what is queued since, as it was before it was claimed.
   */
  requeue(batch: Batch, backend: Backend): void {
    const again = new Batch();
    again.join(batch);
    again.join(this.current);
    this.current = again;
    backend.restorePending!(batch.queue!);
  }

  /**
   * What was queued went ahead of a caller's own write, and was refused. That is for the `persist()` that was to
   * store it to tell, with the outcome it would have had: it fails, and stores nothing of what else is queued by then.
   */
  refuse(reason: unknown): void {
    this.refused ??= { reason };
  }

  /** Whether what is queued now is to be refused with what `refuse` told of. */
  get isRefused(): boolean {
    return this.refused !== undefined;
  }

  /** What `refuse` told of, for the `persist()` that tells it. */
  takeRefused(): { reason: unknown } | undefined {
    const refused = this.refused;
    this.refused = undefined;
    return refused;
  }

  /**
   * Run `fn` (a flush of this queue) once every flush started before it has settled, at once if none is under way:
   * so that writes are stored in the order they were made. `fn` must not wait on another `exclusive` call. (Not at once
   * for a hook that asks for it as a batch is being queued to: that is to be whole first.)
   */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const start = async () => fn();
    const run = this.flushes.size === 0 && !this.queueing ? start() : this.tail.then(start);
    this.flushes.add(run);
    const done = () => void this.flushes.delete(run);
    this.tail = run.then(done, done);
    return run;
  }

  /** Once every flush begun or waiting has settled; rejects if one of them fails. */
  async finished(): Promise<void> {
    while (this.flushes.size > 0) await Promise.all(this.flushes);
  }

  /**
   * The flush of `batch` succeeded with `result`: each instance takes what the store has made of it. In a transaction
   * that waits for the commit (`committed`): all of it where the transaction only holds its writes, else that of the
   * repositories outside of it.
   */
  settle(batch: Batch, result: PersistResult, committed = !this.inTransaction): void {
    this.flying.delete(batch);
    if (committed) {
      this.undo = [];
      this.forgetFailed(batch.retried);
    }
    const stored = new Map<string, JsonObject | null>();
    for (const { model, record } of result.saved) stored.set(`${model}\0${String(record.uuid)}`, record);
    for (const { model, record } of result.removed) stored.set(`${model}\0${String(record.uuid)}`, null);
    for (const [holder, queued] of batch.writes) {
      for (const [uuid, write] of queued) {
        if (!committed && (result === HELD || !holder.scoped)) note(this.uncommitted, holder, uuid, write);
        else if (write) holder.settle(uuid, write, stored.get(`${holder.model}\0${uuid}`));
      }
    }
  }

  /** The flush (or discard) of `batch` didn't store it, for `reason`: drop all of it from the identity maps. */
  drop(batch: Batch, reason: unknown): void {
    this.flying.delete(batch);
    const refused = reason instanceof UniqueConstraintError || reason instanceof ReferenceRestrictError;
    if (!refused && batch.writes.size > 0) this.rememberFailed(batch.writes);
    for (const [holder, queued] of batch.writes) for (const uuid of queued.keys()) holder.forget(uuid);
    for (const undo of this.undo.splice(0).reverse()) undo();
  }

  private rememberFailed(writes: TakenWrites): void {
    const at = ++this.failures;
    for (const [holder, queued] of writes) {
      for (const [uuid, write] of queued) {
        if (!write?.baseline) continue; // a later save of it is written whole anyway
        const failed = this.failed.get(holder) ?? new Map<Uuid, { write: QueuedWrite; at: number }>();
        this.failed.set(holder, failed);
        const before = failed.get(uuid)?.write;
        failed.set(uuid, { write: before?.baseline === write.baseline ? eitherOf(before, write) : write, at });
      }
    }
  }

  /** A flush has succeeded that took along what the first `upTo` that failed may have left. */
  private forgetFailed(upTo: number): void {
    if (upTo <= this.answered) return;
    this.answered = upTo;
    for (const [holder, failed] of this.failed) {
      for (const [uuid, { at }] of failed) if (at <= upTo) failed.delete(uuid);
      if (failed.size === 0) this.failed.delete(holder);
    }
  }

  /** Have `undo` run if what is queued is dropped. */
  onDrop(undo: () => void): void {
    this.undo.push(undo);
  }

  /** The tracker of a transaction opened on these repositories, until `end`. */
  begin(): PendingWrites {
    const transaction = new PendingWrites(true);
    this.transactions.add(transaction);
    return transaction;
  }

  /** `transaction` is committed, or rolled back. */
  end(transaction: PendingWrites): void {
    this.transactions.delete(transaction);
  }
}

/** Whether what is on `backend`'s queue can be taken off it, and put back. */
export function canSetApart(backend: Backend): boolean {
  const queue = backend.restorePending && backend.takePending?.();
  if (queue === undefined) return false;
  backend.restorePending!(queue);
  return true;
}

/** Note in `writes` that `holder` has written `uuid`, on top of what is noted of it already. */
function note(writes: TakenWrites, holder: InstanceHolder, uuid: Uuid, write: QueuedWrite | undefined): void {
  const queued = writes.get(holder) ?? new Map<Uuid, QueuedWrite | undefined>();
  writes.set(holder, queued);
  queued.set(uuid, together(queued.get(uuid), write));
}

/** Two saves of one record queued one after the other, as one. */
function together(first: QueuedWrite | undefined, then: QueuedWrite | undefined): QueuedWrite | undefined {
  if (!first || !then) return then ?? first;
  return { ...then, dirty: first.dirty && then.dirty && [...new Set([...first.dirty, ...then.dirty])], baseline: first.baseline };
}

/**
 * Two saves of one record on top of the same baseline, either of which may be stored, as one. Of a field both write it has
 * the first one's value: that isn't the baseline's (or it wouldn't have been written), as the second one's can be.
 */
function eitherOf(first: QueuedWrite, then: QueuedWrite): QueuedWrite {
  const written = Object.fromEntries((first.dirty ?? Object.keys(first.record)).map((field) => [field, first.record[field]!]));
  return { ...together(first, then)!, record: { ...then.record, ...written } };
}
