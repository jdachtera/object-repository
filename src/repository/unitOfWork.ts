import type { Backend, CheckingBackend, InsertMode, PersistResult, RewritingBackend, UnmetRemoval } from "../core/Backend.ts";
import type { ExpressionNode } from "../core/QueryPlan.ts";
import type { Context, JsonObject } from "../core/types.ts";
import { asOne } from "../backends/util/ontoStored.ts";

interface HeldSave {
  kind: "save";
  model: string;
  record: JsonObject;
  ctx: Context;
  dirty?: readonly string[];
  insert?: InsertMode;
}
type HeldWrite = (
  | HeldSave
  | { kind: "resave"; model: string; record: JsonObject; ctx: Context }
  | { kind: "remove"; model: string; record: JsonObject; ctx: Context; where?: ExpressionNode; unmet?: UnmetRemoval }
) & {
  /** Made at once (`UnitOfWork.atOnce`): it has been told to be made, whatever becomes of what is queued beside it. */
  made?: boolean;
};

/** What a unit of work's `persist()` answers: nothing is stored yet, all of it is still held. */
export const HELD: PersistResult = Object.freeze({ saved: [], removed: [] });

/**
 * One write-batching transaction's own write queue, in front of a backend that has no interactive
 * transaction (in-memory, IndexedDB, SQLite, Mongo).
 *
 * Such a backend has a single queue, shared by everything that writes through it. A transaction that
 * queued its writes there, and ended by flushing or discarding that queue, would take every other
 * in-flight transaction's writes with it: a failing transaction would discard a concurrent one's writes,
 * and a committing one would store another's half-done work. The transaction's repositories write to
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
  /** How many of them a `persist()` has asked for: they are only dropped with the transaction. */
  private persisted = 0;
  private making = false;
  readonly view: Backend;

  constructor(private readonly backend: Backend) {
    const hold = (write: HeldWrite) => void this.held.push(this.making ? { ...write, made: true } : write);
    const overrides: Partial<Backend> = {
      save: (model, record, ctx, dirty, insert) => hold({ kind: "save", model, record, ctx, dirty, insert }),
      resave: backend.resave && ((model, record, ctx) => hold({ kind: "resave", model, record, ctx })),
      remove: (model, record, ctx, where, unmet) => hold({ kind: "remove", model, record, ctx, where, unmet }),
      // Held until the transaction commits: nothing it writes is in the store before then.
      persist: async (): Promise<PersistResult> => {
        this.persisted = this.held.length;
        return HELD;
      },
      discardPending: () => {
        this.held.push(...this.held.splice(this.persisted).filter((write) => write.made));
        this.persisted = this.held.length;
      },
      // (The backend's queue isn't the unit's: nothing of what others queued there may be touched here.)
      takePending: () => undefined,
      restorePending: () => {}
    };
    // Not a rewrite, computed only at the commit: the transaction couldn't read what it will make of the record. Nor a
    // check, which would go on the backend's own queue.
    (overrides as Partial<RewritingBackend & CheckingBackend>).queueRewrite = undefined;
    (overrides as Partial<RewritingBackend & CheckingBackend>).queueCheck = undefined;
    this.view = new Proxy(backend, {
      get(target, property) {
        if (Object.prototype.hasOwnProperty.call(overrides, property)) return overrides[property as keyof Backend];
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
  }

  /** Hold what `queue` writes as made: for a call that does so at once (`create`, `patch`), not at the next `persist()`. */
  atOnce(queue: () => void): void {
    this.making = true;
    try {
      queue();
    } finally {
      this.making = false;
    }
  }

  /**
   * The records of `model` the transaction has written and not committed, by uuid, as they will be
   * stored — `null` for one it removes. Lets a write inside the transaction read its own earlier writes.
   */
  heldRows(model: string): Map<string, JsonObject | null> {
    const last = new Map<string, HeldSave | null>();
    for (const write of this.held) {
      if (write.model !== model || write.kind === "resave") continue;
      const uuid = String(write.record.uuid);
      const before = last.get(uuid);
      // (Another repository of the transaction's may have saved another field of it before.)
      last.set(uuid, write.kind === "remove" ? null : before ? asOne([before, write]) : write);
    }
    return new Map([...last].map(([uuid, save]) => [uuid, save && save.record]));
  }

  /**
   * Queue the held writes on the backend, in the order they were made. Flush it in the same turn. A flush makes its
   * removals after all of its saves, though: a record that was removed in the transaction and made again after that is only
   * saved, whole, over the one that is there.
   */
  replay(): void {
    const held = this.held;
    this.held = [];
    const keyOf = ({ model, record }: HeldWrite) => `${model}\0${String(record.uuid)}`;
    const lastSave = new Map(held.flatMap((write, i) => (write.kind === "save" ? [[keyOf(write), i] as const] : [])));
    const madeAgain = new Set<string>();
    held.forEach((write, i) => {
      const key = keyOf(write);
      if (write.kind === "save") {
        const { dirty, insert } = madeAgain.has(key) ? {} : (write as Partial<typeof write>);
        this.backend.save(write.model, write.record, write.ctx, dirty, insert);
      } else if (write.kind === "resave") this.backend.resave!(write.model, write.record, write.ctx);
      else if (lastSave.get(key)! > i) madeAgain.add(key);
      else this.backend.remove(write.model, write.record, write.ctx, write.where, write.unmet);
    });
  }
}
