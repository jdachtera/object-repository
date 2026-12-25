import type { Backend, PersistResult } from "../core/Backend.ts";
import type { JsonObject, Uuid } from "../core/types.ts";
import { ReferenceRestrictError, TransactionConflictError } from "../core/errors.ts";
import { UniqueConstraintError } from "../backends/util/unique.ts";
import { Batch, note, saveOf, together, type InstanceHolder, type QueuedWrite, type Removal, type TakenWrites } from "./batch.ts";
import { StoreQueue, canSetApart, type Queueing } from "./storeQueue.ts";
import { runningCommand, type RunningCommand } from "./commandScope.ts";
import { HELD } from "./unitOfWork.ts";

/** How many queued writes are set aside while others are queued that stand or fall together (`PendingWrites.together`). */
const MOVED_WRITES = 1000;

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
 * has its own. A second manager over the same backend has a tracker of its own too, though their writes meet on
 * one queue: that knows of all of them (`StoreQueue`), and whichever flushes it tells the others what became of theirs.
 */
export class PendingWrites {
  /** What is queued and no flush has been asked for yet. */
  private current = new Batch(this);
  /** That, while something else is queued to be stored by itself (`StoreQueue.within`): the last is of the innermost. */
  private readonly asides: Batch[] = [];
  /** The batches whose flush is waiting for its turn, set apart from the queue; and what another's flush takes along. */
  private readonly waiting = new Set<Batch>();
  /** What the flushes under way carry. */
  private readonly flying = new Set<Batch>();
  /** In a transaction: what it has flushed (or holds, where it only does that at the end) and not committed. */
  private uncommitted: TakenWrites = new Map();
  /**
   * What failed flushes carried, by the record it was to change as last known here, and for as long as that is all that is
   * known of it: a store that wasn't reached may have kept it queued (IndexedDB does), and one whose answer was lost may
   * have stored it, whatever succeeds after it. All of one record as one write: a store can be down for long. (Shared with
   * the transactions on the same repositories, whose commit can fail like that too.)
   */
  private failed = new WeakMap<JsonObject, QueuedWrite>();
  /** How many flushes have failed, and up to which of them one that succeeded has answered. */
  private failures = 0;
  private answered = 0;
  /** The transactions open on the same repositories, which may hold writes of these instances too. */
  private readonly transactions = new Set<PendingWrites>();
  /** Puts back what a transaction has changed here ahead of its commit; run if its writes are dropped. `batch`: of what goes with that. */
  private undo: Array<{ run: () => void; batch?: Batch }> = [];
  /** What is to be done then after all of those, in this order. */
  private dropped: Array<() => void> = [];
  /** The flushes of this queue that haven't settled (`exclusive`), and what settles, whatever they come to, once the last has. */
  private readonly flushes = new Set<Promise<unknown>>();
  private tail: Promise<unknown> = Promise.resolve();
  /** See `refuse`. `isOfCommand`: what the manager's command has left was dropped with it (`abandon`). */
  private refused?: { reason: unknown; isOfCommand?: boolean };
  /** The last time what was asked for was queued again, for the store couldn't begin its flush (`StoreQueue.requeue`). */
  requeued?: { reason: unknown };
  /** The queue the writes are on; a transaction's is its own. */
  readonly store: StoreQueue;
  /** The client's command that the manager was made in and that alone writes with it: what it queues is that command's (`claim`). */
  command: RunningCommand | undefined = runningCommand();
  /** When what still runs of that command, since it has failed, wrote here last. */
  lateAt = 0;

  /** (`outer`: of a transaction inside another, the tracker of that one.) */
  constructor(backend?: Backend, readonly inTransaction = false, private readonly outer?: PendingWrites) {
    this.store = backend ? StoreQueue.of(backend) : new StoreQueue();
    if (backend) this.command?.queues.set(this.store, backend);
  }

  /** It is written with here: from another command than its own, it is one that the application shares. */
  used(): void {
    if (!this.command) return;
    if (runningCommand() === this.command) {
      if (this.command.failedAt !== undefined) this.lateAt = Date.now();
      return;
    }
    this.command = undefined;
    if (this.refused?.isOfCommand) this.refused = undefined; // nothing of the others'
  }

  /** A hard removal of `model`'s `uuid` was queued. */
  noteRemoval(model: string, uuid: Uuid): void {
    this.current.removals.push({ model, uuid });
    this.current.models.add(model);
    this.store.writers.add(this);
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
    this.current.size++;
    this.current.models.add(holder.model);
    this.store.writers.add(this);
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

  /** Whether `batch` is what is queued here, set apart from nothing. */
  isCurrent(batch: Batch): boolean {
    return batch === this.current;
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
    return [this.uncommitted, ...[...this.flying, ...this.waiting, ...this.asides, this.current].map((batch) => batch.writes)];
  }

  /**
   * The save of `model`'s `uuid` that goes to the store with `batch` (with all that is queued, and in a transaction with
   * all it wrote, where none is given), if any does.
   */
  saving(model: string, uuid: Uuid, batch?: Batch): QueuedWrite | undefined {
    const carried = batch ? [this.uncommitted, batch.writes] : this.unstored();
    let last = this.outer?.saving(model, uuid);
    for (const writes of carried) for (const [holder, queued] of writes) if (holder.model === model) last = queued.get(uuid) ?? last;
    return last;
  }

  /** Whether `holder` has a write to `uuid` queued and not yet stored. */
  has(holder: InstanceHolder, uuid: Uuid): boolean {
    const isIn = (writes: TakenWrites) => {
      const queued = writes.get(holder);
      return queued !== undefined && queued.has(uuid) && !queued.get(uuid)?.isStored;
    };
    if (isIn(this.current.writes) || isIn(this.uncommitted)) return true;
    for (const batches of [this.flying, this.waiting, this.asides]) for (const { writes } of batches) if (isIn(writes)) return true;
    return this.outer?.has(holder, uuid) ?? false;
  }

  /** In a transaction: the last save of `uuid` that was made with `holder` in it, or in one around it. */
  savedBy(holder: InstanceHolder, uuid: Uuid): QueuedWrite | undefined {
    for (const writes of this.unstored().reverse()) {
      const write = writes.get(holder)?.get(uuid);
      if (write) return write;
    }
    return this.outer?.savedBy(holder, uuid);
  }

  /** Whether `holder` has a write to `uuid` that isn't stored yet, here or in a transaction that is open. */
  isAwaited(holder: InstanceHolder, uuid: Uuid): boolean {
    if (this.has(holder, uuid)) return true;
    for (const tx of this.transactions) if (tx.isAwaited(holder, uuid)) return true;
    return false;
  }

  /** The saves of records of `model` that are queued and go to the store with `batch` (all of them, where none is given), by uuid. */
  saves(model: string, batch?: Batch): Map<Uuid, QueuedWrite> {
    const found = new Map<Uuid, QueuedWrite>();
    for (const { writes } of batch ? [batch] : [...this.flying, ...this.waiting, ...this.asides, this.current]) {
      for (const [holder, queued] of writes) if (holder.model === model) for (const [uuid, write] of queued) if (write) found.set(uuid, write);
    }
    return found;
  }

  /** Whether a flush under way carries a write of `holder` to `uuid`. */
  carries(holder: InstanceHolder, uuid: Uuid): boolean {
    if ([...this.flying].some((batch) => batch.writes.get(holder)?.has(uuid))) return true;
    return [...this.transactions].some((tx) => tx.carries(holder, uuid));
  }

  /** The saves of `uuid` (or of its `instance` alone) the store may still take on top of `baseline`, the record it last said to hold. */
  outstanding(holder: InstanceHolder, uuid: Uuid, baseline: JsonObject, instance?: object): QueuedWrite[] {
    const found = this.unstored().flatMap((writes) => writes.get(holder)?.get(uuid) ?? []).filter((write) => !write.isStored);
    const failed = this.failed.get(baseline);
    if (failed) found.push(failed);
    const known = instance ? found.flatMap((write) => saveOf(instance, write) ?? []) : found;
    for (const tx of this.transactions) known.push(...tx.outstanding(holder, uuid, baseline, instance));
    return known;
  }

  /**
   * The store holds something else for `uuid` now (its change event). Where that is what the queued write says (`isStored`),
   * another caller has stored it, and a later failure no longer concerns it: until the record is changed again.
   */
  confirm(holder: InstanceHolder, uuid: Uuid, isStored: (write: QueuedWrite) => boolean): void {
    for (const { writes } of [...this.asides, this.current]) {
      const write = writes.get(holder)?.get(uuid);
      if (write) write.isStored = !write.insert && isStored(write);
    }
  }

  /**
   * The batch a `persist()` called now stores, and answers for: everything queued so far, and nothing that is
   * queued before its turn comes (`exclusive`), which would share its fate and find nothing left to persist. It is
   * taken off the backend's queue for that. Where the backend can't (`Backend.takePending`), the batch goes on
   * growing until it is flushed, by whoever is first: `outcome` tells all who wait for it.
   *
   * What other managers have on the queue goes along. So the flush has to wait for theirs that are under way, too: take its
   * place among this one's in the turn it is claimed in, which is what keeps two of them from waiting for each other.
   */
  claim(backend: Backend): Batch {
    const batch = this.current;
    this.store.claim(batch, backend);
    if (!batch.isApart) return batch;
    batch.retried = this.failures;
    this.current = new Batch(this);
    this.waiting.add(batch);
    this.store.waiting.add(batch);
    return batch;
  }

  /**
   * What is queued here goes with another's batch (`StoreQueue.carry`), if there is anything. `isTold`: the next `persist()`
   * here waits for that flush, and fails if it did: with nothing left to store, it would say that it had stored it.
   */
  handOver(isTold: boolean): Batch | undefined {
    const part = this.current;
    if (part.size === 0 && part.removals.length === 0) return undefined;
    const { isStored } = part; // by somebody else: it goes along all the same, and has its turn
    this.current = new Batch(this);
    // Not on the queue: saves held back, and what is still to follow from the removals.
    this.current.removals.push(...part.removals.splice(0));
    for (const [instance, write] of part.held) this.current.held.set(instance, write);
    part.held.clear();
    this.waiting.add(part);
    if (!isTold) return part;
    part.retried = this.failures;
    const outcome = new Promise<{ reason: unknown } | undefined>((resolve) => (part.tell = resolve));
    // In its turn among the flushes here: a `persist()` called before this isn't the one to be told.
    part.turn = new Promise((resolve) => {
      void this.exclusive(async () => {
        resolve();
        const refused = await outcome;
        if (refused && !isStored) this.refuse(refused.reason);
      });
    });
    return part;
  }

  /**
   * What is queued here is nobody's to store any more, for `reason` (`StoreQueue.dropOf`): drop it, and what isn't on the
   * queue as well. A removal that isn't made mustn't have the next flush here cascade from it. What still runs of the command
   * may call `persist()` yet, which would say that it is stored: it is refused.
   */
  abandon(reason: unknown): void {
    const { isQueued, current } = this;
    this.current = new Batch(this);
    current.drop(reason);
    if (isQueued && this.command) this.refused ??= { reason, isOfCommand: true };
  }

  /** What another's flush was to carry (or one asked for here) is queued again, ahead of what has been since: see `StoreQueue.requeue`. */
  takeBack(part: Batch, reason: unknown): void {
    this.landed(part);
    const again = new Batch(this);
    again.join(part);
    again.join(this.current);
    this.current = again;
    this.requeued = { reason };
  }

  /** Something else is queued to now: `batch`, or what goes with another's (`StoreQueue.within`). */
  setAside(batch: Batch = new Batch(this)): void {
    this.asides.push(this.current);
    this.current = batch;
  }

  /** What is queued is what was before `setAside`, and what has been queued since, but for `batch`. */
  putBack(batch: Batch | undefined): void {
    const since = this.current;
    this.current = this.asides.pop()!;
    if (since !== batch) this.current.join(since);
  }

  /** An empty batch for one caller's writes alone (`within`) — or the current one, where the backend can't set any apart. */
  apart(backend: Backend): Batch {
    return canSetApart(backend) ? new Batch(this) : this.current;
  }

  /**
   * Run `queue`, which queues several writes on `backend` that only make sense together: all of them or, where one is
   * refused as it is queued (by a hook, or a policy), none, for the next `persist()` would store the others. What was queued
   * before is set aside meanwhile, unless that is so much that moving it for each save would take longer than the saves: then
   * the next `persist()` is refused. (A store on its own refuses nothing there: no need to move it.)
   *
   * Returns what was queued to, where a hook has asked for that to be stored: it goes now, and `outcome` has to tell of it.
   */
  together(backend: Backend, queue: () => void): Queueing | undefined {
    const { current, store } = this;
    if (store.queueing) {
      queue(); // part of something already that stands or falls together
      return undefined;
    }
    const isLayered = (backend as { migrationTarget?: unknown }).migrationTarget !== undefined;
    const own = isLayered && current.size < MOVED_WRITES ? new Batch(this) : current;
    const { size } = current;
    let queueing: Queueing | undefined;
    const noted = () => {
      queueing = store.queueing;
      queue();
    };
    try {
      store.within(own, backend, noted, true);
    } catch (error) {
      if (own.isApart) own.giveUp(error); // (the application's edits are still to be saved)
      else if (current.size > size) this.refuse(error);
      throw error;
    }
    return queueing!.isAsked ? queueing : undefined;
  }

  /** `batch` is on its way to the store (`StoreQueue.launch`). */
  launched(batch: Batch): void {
    if (batch === this.current) {
      this.current = new Batch(this);
      if (!batch.isApart) batch.retried = this.failures;
    }
    this.waiting.delete(batch);
    this.flying.add(batch);
    this.store.flying.add(batch);
  }

  /** Neither waiting nor under way any more. */
  private landed(batch: Batch): void {
    this.waiting.delete(batch);
    this.flying.delete(batch);
    this.store.flying.delete(batch);
  }

  /** Take everything queued so far — in a transaction, everything it wrote — for the flush about to start (`launch`). */
  take(): Batch {
    const batch = this.current;
    this.store.launch(batch);
    for (const [holder, writes] of batch.writes) for (const [uuid, write] of writes) note(this.uncommitted, holder, uuid, write);
    batch.writes.clear();
    for (const [holder, writes] of this.uncommitted) batch.writes.set(holder, writes);
    this.uncommitted = new Map();
    return batch;
  }

  /**
   * What was queued went ahead of a caller's own write, and was refused. That is for the `persist()` that was to
   * store it to tell, with the outcome it would have had: it fails, and stores nothing of what else is queued by then.
   */
  refuse(reason: unknown): void {
    this.refused ??= { reason };
  }

  /** What `refuse` told of, if what is queued now is to be refused with it. */
  get refusal(): { reason: unknown } | undefined {
    return this.refused;
  }

  /** What `refuse` told of, for the `persist()` that tells it. */
  takeRefused(): { reason: unknown } | undefined {
    const refused = this.refused;
    this.refused = undefined;
    return refused;
  }

  /**
   * Run `fn` (a flush of this queue) once every flush started before it has settled, at once if none is under way:
   * so that writes are stored in the order they were made. `fn` must not wait on another `exclusive` call.
   */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const start = async () => fn();
    const run = this.flushes.size === 0 ? start() : this.tail.then(start);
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
    this.landed(batch);
    if (committed) {
      this.undo = [];
      this.dropped = [];
      this.answered = Math.max(this.answered, batch.retried);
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

  /**
   * The flush (or discard) of `batch` didn't store it, for `reason`: drop all of it from the identity maps. In a transaction that is for
   * what has been noted of each write (`onDrop`): an instance that was only brought up to a patch goes on to be the record's, as it was
   * before. (With two of them, a later patch would show on one alone, and a save of the other write over it.) `isAll`: it is over.
   */
  drop(batch: Batch, reason: unknown, isAll = false): void {
    this.landed(batch);
    const refused = reason instanceof UniqueConstraintError || reason instanceof ReferenceRestrictError || reason instanceof TransactionConflictError;
    if (!refused && batch.writes.size > 0) this.rememberFailed(batch.writes);
    const isIts = (undo: { batch?: Batch }) => isAll || undo.batch === batch;
    if (!this.inTransaction) for (const [holder, queued] of batch.writes) for (const [uuid, write] of queued) if (!write?.isStored) holder.forget(uuid);
    const undone = this.undo.filter(isIts);
    if (undone.length) this.undo = this.undo.filter((undo) => !isIts(undo));
    for (const { run } of undone.reverse()) run();
    if (isAll) for (const run of this.dropped.splice(0)) run();
  }

  private rememberFailed(writes: TakenWrites): void {
    this.failures++;
    for (const queued of writes.values()) {
      for (const write of queued.values()) {
        if (!write?.baseline || write.isStored) continue; // a later save of it is written whole anyway
        const before = this.failed.get(write.baseline);
        this.failed.set(write.baseline, before ? eitherOf(before, write) : write);
      }
    }
  }

  /** Have `run` run if the transaction is taken back: or, for what `isQueued`, if that is refused before. */
  onDrop(run: () => void, isQueued = false): void {
    this.undo.push({ run, batch: isQueued ? this.current : undefined });
  }

  /** Have `run` run once the transaction has been taken back, after all of that. */
  onDropped(run: () => void): void {
    this.dropped.push(run);
  }

  /** The tracker of a transaction opened on these repositories, until `end`. */
  begin(): PendingWrites {
    const transaction = new PendingWrites(undefined, true, this.inTransaction ? this : undefined);
    transaction.failed = this.failed;
    this.transactions.add(transaction);
    return transaction;
  }

  /** `transaction` is committed, or rolled back. */
  end(transaction: PendingWrites): void {
    this.transactions.delete(transaction);
  }

  /** `inner`, a transaction inside this one, is done: what it has written and changed is this one's to commit or to take back. */
  adopt(inner: PendingWrites): void {
    const batch = inner.take();
    inner.landed(batch);
    this.end(inner);
    for (const [holder, writes] of batch.writes) for (const [uuid, write] of writes) note(this.uncommitted, holder, uuid, write);
    for (const undo of inner.undo.splice(0)) this.undo.push(undo);
    for (const run of inner.dropped.splice(0)) this.dropped.push(run);
  }
}

/**
 * Two saves of one record on top of the same baseline, either of which may be stored, as one. Of a field both write it has
 * the first one's value: that isn't the baseline's (or it wouldn't have been written), as the second one's can be.
 */
function eitherOf(first: QueuedWrite, then: QueuedWrite): QueuedWrite {
  const written = Object.fromEntries((first.dirty ?? Object.keys(first.record)).map((field) => [field, first.record[field]!]));
  return { ...together(first, then)!, record: { ...then.record, ...written }, saves: undefined }; // (a store can be down for long)
}
