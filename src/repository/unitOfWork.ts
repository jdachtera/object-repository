import type { Backend, CheckingBackend, InsertMode, PersistResult, RewritingBackend, UnmetRemoval } from "../core/Backend.ts";
import { TransactionConflictError } from "../core/errors.ts";
import type { ExpressionNode } from "../core/QueryPlan.ts";
import type { Context, JsonObject, JsonValue, Uuid } from "../core/types.ts";
import { RESERVED_RECORD_FIELDS } from "../core/types.ts";
import { asOne } from "../backends/util/ontoStored.ts";
import { isDerivedName } from "./derived.ts";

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

/** What a transaction has written of a record: `record` as the write has it, all of it or its fields `dirty`. */
export type HeldRecord = Pick<HeldSave, "record" | "dirty">;

/** What a patch of a transaction has gone by of a stored record (`UnitOfWork.rely`). */
export interface Reliance {
  model: string;
  uuid: Uuid;
  ctx: Context;
  /** The record as it was stored when the transaction read it, for as long as it goes by that; `undefined`: there was none. */
  stored: JsonObject | undefined;
  /** The top-level fields the patch has gone by. */
  fields: Iterable<string>;
  /** Set where it has gone by all of them: but for these, which the transaction had written itself. */
  allBut?: ReadonlySet<string>;
  /** Whether two stored values of a field are the same (`Repository.sameStored`). */
  same: (field: string, a: JsonValue | undefined, b: JsonValue | undefined) => boolean;
}

/** All that a transaction has gone by of one record as it read it. */
type Relied = Omit<Reliance, "fields"> & { fields: Set<string> };

/** A look at a stored record, to be taken in the flush that commits (`CheckingBackend.queueCheck`). */
export type Check = Pick<Reliance, "model" | "uuid" | "ctx"> & { check: (stored: JsonObject | undefined) => void };

/** Whether `now` is still what the transaction went by. */
function stands({ stored, fields, allBut, same }: Relied, now: JsonObject | undefined): boolean {
  if (!stored || !now) return stored === now;
  const names = new Set(fields);
  if (allBut) for (const name of [...Object.keys(stored), ...Object.keys(now)]) if (!allBut.has(name) && !isKeptBeneath(name)) names.add(name);
  return [...names].every((name) => name === "uuid" || same(name, stored[name], now[name]));
}

/** Whether a field is one that the library keeps for itself beside the application's: it changes with these, or says nothing of them. */
const isKeptBeneath = (name: string): boolean => RESERVED_RECORD_FIELDS.has(name) || isDerivedName(name);

const recordKey = (model: string, uuid: unknown): string => `${model}\0${String(uuid)}`;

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
 *
 * What is written at the end was computed from what was read before. So it keeps account of what that was too (`rely`), and
 * the commit has the store look at those records once more as it writes (`checks`): a transaction whose patches went by
 * something that isn't so any more is refused.
 *
 * A transaction inside another has a unit in front of the `outer` one's: finished, it hands over what it holds (`finish`).
 */
export class UnitOfWork {
  private held: HeldWrite[] = [];
  /** By record: what the last of them does. */
  private readonly last = new Map<string, "save" | "remove">();
  /** By record. (More than one of a record where it was read again without anything held of it, and had changed.) */
  private readonly relied = new Map<string, Relied[]>();
  /** How many of them a `persist()` has asked for: they are only dropped with the transaction. */
  private persisted = 0;
  private making = false;
  readonly view: Backend;

  constructor(
    private readonly backend: Backend,
    private readonly outer?: UnitOfWork
  ) {
    const hold = (write: HeldWrite) => this.hold(this.making ? { ...write, made: true } : write);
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
        const kept = this.held.filter((write, i) => i < this.persisted || write.made);
        this.held = [];
        this.last.clear();
        for (const write of kept) this.hold(write);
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

  private hold(write: HeldWrite): void {
    this.held.push(write);
    if (write.kind !== "resave") this.last.set(recordKey(write.model, write.record.uuid), write.kind);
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

  /** What is held, by the transactions around this one too, in the order it was made. */
  private all(): readonly HeldWrite[] {
    return this.outer ? [...this.outer.all(), ...this.held] : this.held;
  }

  /**
   * What the transaction has written of the records of `model` and not committed, by uuid: `null` for one it removes.
   * Lets a write inside the transaction read its own earlier writes, and those of the ones around it.
   */
  heldRows(model: string): Map<string, HeldRecord | null> {
    const last = new Map<string, HeldSave | null>();
    for (const write of this.all()) {
      if (write.model !== model || write.kind === "resave") continue;
      const uuid = String(write.record.uuid);
      const before = last.get(uuid);
      // (Another repository of the transaction's may have saved another field of it before.)
      last.set(uuid, write.kind === "remove" ? null : before ? asOne([before, write]) : write);
    }
    return last;
  }

  /** Whether the last that was made of the record here is a removal. */
  removes(model: string, uuid: Uuid): boolean {
    const last = this.last.get(recordKey(model, uuid));
    return last ? last === "remove" : (this.outer?.removes(model, uuid) ?? false);
  }

  /** The records of `model` as `heldRows` has them, of those written in this transaction or one around it that is inside `outer`. */
  rowsInside(outer: UnitOfWork, model: string): Map<string, HeldRecord | null> {
    const inside = new Set<string>();
    for (let unit: UnitOfWork | undefined = this; unit && unit !== outer; unit = unit.outer) {
      for (const write of unit.held) if (write.model === model && write.kind !== "resave") inside.add(String(write.record.uuid));
    }
    return inside.size ? new Map([...this.heldRows(model)].filter(([uuid]) => inside.has(uuid))) : new Map();
  }

  /**
   * The record as it was stored when a patch of the transaction first read it: what the transaction goes on to go by, where it
   * hasn't written it itself. `undefined` where none has.
   */
  readAs(model: string, uuid: Uuid): JsonObject | undefined {
    return this.outer?.readAs(model, uuid) ?? this.relied.get(recordKey(model, uuid))?.[0]?.stored;
  }

  /** A patch has gone by the record `of` as it was stored, and is only to be stored while that is so. */
  rely(of: Reliance): void {
    const key = recordKey(of.model, of.uuid);
    const known = this.relied.get(key) ?? [];
    this.relied.set(key, known);
    const same = known.find((one) => one.stored === of.stored);
    if (!same) return void known.push({ ...of, fields: new Set(of.fields) });
    for (const field of of.fields) same.fields.add(field);
    if (of.allBut) same.allBut = same.allBut ? new Set([...same.allBut].filter((name) => of.allBut!.has(name))) : of.allBut;
  }

  /** What the commit has to have the store look at: each throws a `TransactionConflictError` where the record isn't what was gone by. */
  checks(): Check[] {
    return [...this.relied.values()].map((relied) => {
      const { model, uuid, ctx } = relied[0]!;
      const check = (now: JsonObject | undefined) => {
        if (!relied.every((one) => stands(one, now))) throw new TransactionConflictError(model, uuid);
      };
      return { model, uuid, ctx, check };
    });
  }

  /** The records the transaction inserts under a uuid it was given, because there was none. */
  get inserted(): Array<Pick<Reliance, "model" | "uuid">> {
    return [...this.relied.values()].flat().filter(({ stored }) => !stored);
  }

  /** The transaction is done: what it has written, and gone by, is the outer one's from now on. */
  finish(): void {
    const outer = this.outer!;
    for (const write of this.held.splice(0)) outer.hold({ ...write, made: true });
    for (const relied of this.relied.values()) relied.forEach((one) => outer.rely(one));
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
