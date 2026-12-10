import type { Backend, InsertMode, PersistResult } from "../core/Backend.ts";
import type { Context, JsonObject } from "../core/types.ts";

export type HeldWrite =
  | { kind: "save"; model: string; record: JsonObject; ctx: Context; dirty?: readonly string[]; insert?: InsertMode }
  | { kind: "remove"; model: string; record: JsonObject; ctx: Context };

/**
 * One write-batching transaction's own write queue, in front of a backend that has no interactive
 * transaction (in-memory, IndexedDB, SQLite, Mongo).
 *
 * Such a backend has a single queue, shared by everything that writes through it. A transaction that
 * queued its writes there, and ended by flushing or discarding that queue, would take every other
 * in-flight transaction's writes with it: a failing transaction discarded a concurrent one's writes,
 * and a committing one stored another's half-done work. The transaction's repositories write to
 * `view` instead — the backend, except that `save`/`remove` are held here, and `persist()` keeps them
 * held until the transaction ends (it can't flush part of a transaction that may still roll back).
 * Reads, the change feed and everything else go straight to the backend.
 *
 * At commit, `replay()` hands the held writes to the backend's queue; the caller flushes it in the same
 * synchronous turn, which is when every backend takes its queue, so no other transaction's writes can
 * slip in between. On a throw the unit is simply dropped.
 *
 * So a layer that checks writes as they are queued (a `PolicyBackend`'s write rule, a hook's
 * `beforeSave`) sees the transaction's writes at commit, not at each `save()`: a refusal then fails the
 * whole transaction rather than the one call.
 */
export class UnitOfWork {
  private held: HeldWrite[] = [];
  readonly view: Backend;

  constructor(private readonly backend: Backend) {
    const overrides: Partial<Backend> = {
      save: (model, record, ctx, dirty, insert) => void this.held.push({ kind: "save", model, record, ctx, dirty, insert }),
      remove: (model, record, ctx) => void this.held.push({ kind: "remove", model, record, ctx }),
      // Held until the transaction commits: nothing it writes is in the store before then.
      persist: async (): Promise<PersistResult> => ({ saved: [], removed: [] }),
      discardPending: () => void (this.held = [])
    };
    this.view = new Proxy(backend, {
      get(target, property) {
        if (Object.prototype.hasOwnProperty.call(overrides, property)) return overrides[property as keyof Backend];
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
  }

  /** Queue the held writes on the backend, in the order they were made. Flush it in the same turn. */
  replay(): void {
    const held = this.held;
    this.held = [];
    for (const write of held) {
      if (write.kind === "save") this.backend.save(write.model, write.record, write.ctx, write.dirty, write.insert);
      else this.backend.remove(write.model, write.record, write.ctx);
    }
  }
}

/** The outer writes queued on each write-batching backend and not yet flushed, shared by its managers. */
const outerQueues = new WeakMap<Backend, HeldWrite[]>();

/**
 * The writes a write-batching backend's outer repositories have queued on its own queue, so that a
 * transaction's commit can flush its own writes alone.
 *
 * That backend has one queue, and a commit flushes it whole. Writes another caller queued and hasn't
 * persisted yet (a request between its `save()` and its `persist()`) would be committed with the
 * transaction, ahead of that caller's own flush; and if the commit failed, the backend would drop them
 * with it, while that caller's later `persist()` resolved as if they were stored. So the commit sets
 * them aside first (`setAside`) and puts them back in the same synchronous turn as it starts its flush
 * (`restore`), in their order, ahead of anything queued after.
 *
 * Writes reach the queue through `view` (the backend, recording `save`/`remove`); a flush or discard
 * through `view` clears the record. Putting writes back queues them again through the backend, so a
 * layer that checks writes as they are queued (a hook's `beforeSave`, a policy) sees them a second time.
 * A writer that holds the backend itself, rather than a manager's repository, isn't recorded: a commit
 * can still sweep up what it queued.
 */
export class OuterQueue {
  readonly view: Backend;
  private readonly held: HeldWrite[];

  constructor(private readonly backend: Backend) {
    let held = outerQueues.get(backend);
    if (!held) outerQueues.set(backend, (held = []));
    this.held = held;
    const overrides: Partial<Backend> = {
      save: (model, record, ctx, dirty, insert) => {
        backend.save(model, record, ctx, dirty, insert);
        this.held.push({ kind: "save", model, record, ctx, dirty, insert });
      },
      remove: (model, record, ctx) => {
        backend.remove(model, record, ctx);
        this.held.push({ kind: "remove", model, record, ctx });
      },
      persist: (ctx) => {
        this.clear();
        return backend.persist(ctx);
      },
      discardPending: () => {
        this.clear();
        backend.discardPending?.();
      }
    };
    this.view = new Proxy(backend, {
      get(target, property) {
        if (Object.prototype.hasOwnProperty.call(overrides, property)) return overrides[property as keyof Backend];
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
  }

  /** The backend's queue was flushed or dropped some other way: nothing recorded is queued any more. */
  clear(): void {
    this.held.length = 0;
  }

  /** Take the recorded writes off the backend's queue (which then holds nothing), to `restore` later. */
  setAside(): HeldWrite[] {
    const writes = this.held.splice(0);
    if (writes.length) this.backend.discardPending?.();
    return writes;
  }

  /** Queue writes set aside again, in their order, recording them as before. */
  restore(writes: HeldWrite[]): void {
    for (const write of writes) {
      if (write.kind === "save") this.view.save(write.model, write.record, write.ctx, write.dirty, write.insert);
      else this.view.remove(write.model, write.record, write.ctx);
    }
  }
}
