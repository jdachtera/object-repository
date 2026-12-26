import type { Backend, CheckingBackend, InsertMode, PersistResult, RewritingBackend, UnmetRemoval } from "../core/Backend.ts";
import { TransactionConflictError } from "../core/errors.ts";
import type { ExpressionNode } from "../core/QueryPlan.ts";
import type { Context, JsonObject, JsonValue, Uuid } from "../core/types.ts";
import { RESERVED_RECORD_FIELDS } from "../core/types.ts";
import { asOne, withFields } from "../backends/util/ontoStored.ts";
import { isDerivedName } from "./derived.ts";
import { HELD } from "./pendingWrites.ts";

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
export type Check = Pick<Reliance, "model" | "uuid" | "ctx"> & {
  check: (stored: JsonObject | undefined) => void;
  /** Whether it went by there being none. */
  isAbsent?: boolean;
};

type Rows = Map<string, HeldRecord | null>;

/** Writes in the order they were made, and what they leave of each record. */
class Held {
  readonly writes: HeldWrite[] = [];
  /** By model and uuid; `null` for a record that is removed. Kept as they come: a transaction may hold thousands, and is asked at each. */
  readonly rows = new Map<string, Rows>();
  /** How many of the writes a `persist()` has asked for: they are only dropped with the transaction. */
  persisted = 0;

  row(model: string, uuid: string): HeldRecord | null | undefined {
    return this.rows.get(model)?.get(uuid);
  }

  add(write: HeldWrite): void {
    this.writes.push(write);
    if (write.kind === "resave") return;
    const rows = this.rows.get(write.model) ?? new Map<string, HeldRecord | null>();
    this.rows.set(write.model, rows);
    const uuid = String(write.record.uuid);
    rows.set(uuid, write.kind === "remove" ? null : over(rows.get(uuid), { record: write.record, dirty: write.dirty })!);
  }
}

/** What is left of a record that was `before`, by an earlier write or around this one, and then `then`. (`undefined`: not written.) */
function over(before: HeldRecord | null | undefined, then: HeldRecord | null | undefined): HeldRecord | null | undefined {
  return before && then ? asOne([before, then]) : then === undefined ? before : then;
}

/** Whether `now` is still what the transaction went by, or a patch that is stored by itself (`Repository.patchSerially`). */
export function stands(by: Omit<Reliance, "model" | "uuid" | "ctx">, now: JsonObject | undefined): boolean {
  const { stored, fields, allBut, same } = by;
  if (!stored || !now) return stored === now;
  const names = new Set(fields);
  if (allBut) for (const name of [...Object.keys(stored), ...Object.keys(now)]) if (!allBut.has(name) && !isKeptBeneath(name)) names.add(name);
  return [...names].every((name) => name === "uuid" || same(name, stored[name], now[name]));
}

/** Whether a field is one that the library keeps for itself beside the application's: it changes with these, or says nothing of them. */
const isKeptBeneath = (name: string): boolean => RESERVED_RECORD_FIELDS.has(name) || isDerivedName(name);

const recordKey = (model: string, uuid: unknown): string => `${model}\0${String(uuid)}`;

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
  private held = new Held();
  /** What this one goes on to write while one inside it is open, which doesn't see that: it comes after what the inner one writes. */
  private since: Held | undefined;
  /** By record. (More than one of a record where it was read again without anything held of it, and had changed.) */
  private readonly relied = new Map<string, Relied[]>();
  /** What to look at where the commit was refused for a uuid that is taken: whether it was by one of these (`noteInserted`). */
  readonly inserted: Check[] = [];
  private making = false;
  readonly view: Backend;

  /** `tell`: that a record has been written, for the transaction's repositories, as a database's change feed tells them of its writes. */
  constructor(
    private readonly backend: Backend,
    private readonly outer?: UnitOfWork,
    tell: (model: string, uuid: Uuid) => void = () => {}
  ) {
    if (outer) outer.since = new Held();
    const hold = (write: HeldWrite) => {
      this.hold(this.making ? { ...write, made: true } : write);
      if (write.kind !== "resave") tell(write.model, String(write.record.uuid));
    };
    const overrides: Partial<Backend> = {
      save: (model, record, ctx, dirty, insert) => hold({ kind: "save", model, record, ctx, dirty, insert }),
      resave: backend.resave && ((model, record, ctx) => hold({ kind: "resave", model, record, ctx })),
      remove: (model, record, ctx, where, unmet) => hold({ kind: "remove", model, record, ctx, where, unmet }),
      // Held until the transaction commits: nothing it writes is in the store before then.
      persist: async (): Promise<PersistResult> => {
        this.now.persisted = this.now.writes.length;
        return HELD;
      },
      discardPending: () => {
        const { writes, persisted } = this.now;
        const kept = heldOf(writes.filter((write, i) => i < persisted || write.made));
        kept.persisted = kept.writes.length;
        if (this.since) this.since = kept;
        else this.held = kept;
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

  /** Where what is written now goes. */
  private get now(): Held {
    return this.since ?? this.held;
  }

  /**
   * Hold `write`. Of a save of some fields, the others are as the transaction has left them, whichever of its repositories makes it: a
   * store that keeps whole records takes the whole of it. A save that changes nothing has nothing to add to one that is held.
   */
  private hold(write: HeldWrite): void {
    const { model, kind } = write;
    const before = this.row(model, String(write.record.uuid));
    if (kind === "resave" && before !== undefined) return;
    if (kind === "save" && write.dirty && before) write = { ...write, record: asOne([before, write as HeldRecord]).record };
    // (One that has been removed meanwhile is made again, with all it has.)
    if (kind === "save" && before === null) write = { ...write, dirty: undefined };
    this.now.add(write);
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

  /** Whether what is written now is (`atOnce`). */
  get isMaking(): boolean {
    return this.making;
  }

  /**
   * What the transaction has written of the record and not committed: `null` where it removes it, `undefined` where it hasn't
   * written it. Lets a write inside the transaction read its own earlier writes, and those of the ones around it.
   */
  row(model: string, uuid: Uuid): HeldRecord | null | undefined {
    return over(this.begun(model, uuid), this.since?.row(model, uuid));
  }

  /** `row`, for a transaction inside this one: as it was when that began. */
  private begun(model: string, uuid: Uuid): HeldRecord | null | undefined {
    return over(this.outer?.begun(model, uuid), this.held.row(model, uuid));
  }

  /** By uuid, all the records of `model` that the transaction has written, as `row` has them. */
  rows(model: string): Map<string, HeldRecord | null> {
    return this.rowsInside(undefined, model);
  }

  /** The records of `model` as `rows` has them, of those written in this transaction or one around it that is inside `outer` (any, without). */
  rowsInside(outer: UnitOfWork | undefined, model: string): Map<string, HeldRecord | null> {
    const layers = this.since ? [this.since] : [];
    for (let unit: UnitOfWork | undefined = this; unit && unit !== outer; unit = unit.outer) layers.push(unit.held);
    // (In the order the records were written first, as a reader is given them.)
    const uuids = new Set(layers.reverse().flatMap(({ rows }) => [...(rows.get(model)?.keys() ?? [])]));
    return new Map([...uuids].map((uuid) => [uuid, this.row(model, uuid)!]));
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
      return { model, uuid, ctx, check, isAbsent: relied.some(({ stored }) => !stored) };
    });
  }

  /** It inserts a record under a uuid it was given, having seen that there is none. */
  noteInserted(model: string, uuid: Uuid, ctx: Context): void {
    this.inserted.push({ model, uuid, ctx, check: (now) => {
      if (now) throw new TransactionConflictError(model, uuid);
    } });
  }

  /**
   * The transaction is done: what it has written, and gone by, is the outer one's from now on. That comes before what the outer one
   * has written meanwhile, as on a database, where its writes wait for the end of the one inside it.
   */
  finish(): void {
    const outer = this.outer!;
    for (const write of this.held.writes) outer.held.add({ ...write, made: true });
    for (const relied of this.relied.values()) relied.forEach((one) => outer.rely(one));
    outer.inserted.push(...this.inserted);
    this.leave();
  }

  /** The transaction is over, with nothing of it left. */
  leave(): void {
    const { outer } = this;
    if (!outer?.since) return;
    const { writes, persisted } = outer.since;
    outer.since = undefined;
    outer.held.persisted = outer.held.writes.length;
    writes.forEach((write, i) => {
      outer.hold(write);
      if (i < persisted) outer.held.persisted = outer.held.writes.length;
    });
  }

  /**
   * Queue the held writes on the backend, in the order they were made. Flush it in the same turn. A flush makes its
   * removals after all of its saves, though: a record that was removed in the transaction and made again after that is only
   * saved, over the one that is there: whole, and then what it was changed in since.
   *
   * `known`: the record as it was last known to be stored. A write of some fields goes with the others as they are there, for those who
   * are told of it by a store that only sees the ones that are written (`asStored` in ontoStored.ts).
   */
  replay(known: (model: string, uuid: Uuid) => JsonObject | undefined): void {
    const { writes } = this.held;
    this.held = new Held();
    const keyOf = ({ model, record }: HeldWrite) => recordKey(model, record.uuid);
    /** Of each record that some fields of are written, which by now. */
    const written = new Map<string, Set<string>>();
    const withOthers = ({ model, record }: HeldSave, key: string, dirty: readonly string[]): JsonObject => {
      const fields = written.get(key) ?? new Set();
      written.set(key, fields);
      for (const name of dirty) fields.add(name);
      const stored = known(model, String(record.uuid));
      return stored ? withFields(stored, record, [...fields]) : record;
    };
    const lastSave = new Map(writes.flatMap((write, i) => (write.kind === "save" ? [[keyOf(write), i] as const] : [])));
    const madeAgain = new Set<string>();
    const wholly = new Set<string>();
    writes.forEach((write, i) => {
      const key = keyOf(write);
      if (write.kind === "save") {
        const { dirty, insert } = madeAgain.delete(key) ? ({} as Partial<typeof write>) : write;
        const isWhole = !dirty || insert !== undefined || wholly.has(key);
        if (isWhole) wholly.add(key);
        this.backend.save(write.model, isWhole ? write.record : withOthers(write, key, dirty), write.ctx, dirty, insert);
      } else if (write.kind === "resave") this.backend.resave!(write.model, write.record, write.ctx);
      else if (lastSave.get(key)! > i) madeAgain.add(key);
      else this.backend.remove(write.model, write.record, write.ctx, write.where, write.unmet);
    });
  }
}

/** `writes`, held again in the same order. */
function heldOf(writes: readonly HeldWrite[]): Held {
  const held = new Held();
  for (const write of writes) held.add(write);
  return held;
}
