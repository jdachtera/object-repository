import type { InsertMode, PendingQueue, PersistResult } from "../core/Backend.ts";
import type { JsonObject, Uuid } from "../core/types.ts";
import { asOne } from "../backends/util/ontoStored.ts";
import type { PendingWrites } from "./pendingWrites.ts";

/** A save as a repository queued it. */
export interface QueuedWrite {
  /** The record as it was then: a copy, since a layer below may change the one it is given. */
  record: JsonObject;
  /** The fields it writes; all of them where that isn't said. */
  dirty?: readonly string[];
  insert?: InsertMode;
  /** The repository's write baseline before it (of several, before the first). */
  baseline: JsonObject | undefined;
  /** The instance that was saved; of several, where all are of that one (it is read anew after a flush that was refused). */
  instance?: object;
  /** Of several saves as one (`together`): each of them. */
  saves?: QueuedWrite[];
  /** Of one that a write-batching transaction commits: all that this has written of the record, with whichever repository. */
  within?: Pick<QueuedWrite, "dirty">;
  /** Whether the store holds just that already, by the last change event of the record (`PendingWrites.confirm`). */
  isStored?: boolean;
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
  /**
   * What a change event tells of its save `write` (`record`), as far as it is known better here; `known`: by who hears it.
   * `undefined` where it is another write of the record that the event tells of.
   */
  asStored(uuid: Uuid, write: QueuedWrite, record: JsonObject, known: JsonObject | undefined): JsonObject | undefined;
}

/** What one flush carried: per identity map, the uuids it held a queued write for. */
export type TakenWrites = Map<InstanceHolder, Map<Uuid, QueuedWrite | undefined>>;

/** Whether `write` names `field` among those it writes. */
export const writes = (write: Pick<QueuedWrite, "dirty">, field: string): boolean => !write.dirty || write.dirty.includes(field);

/** A hard removal, to be settled against the relations' `onDelete` before the flush that carries it. */
export interface Removal {
  model: string;
  uuid: Uuid;
}

/** What one flush is to carry: the writes of one manager (`tracker`), and with them what others had on the queue (`carried`). */
export class Batch {
  /** (None: it is of a caller that keeps no instances, as a server is that stores what a client sent.) */
  constructor(readonly tracker?: PendingWrites) {}

  readonly writes: TakenWrites = new Map();
  /** How many writes have been queued for it. */
  size = 0;
  readonly removals: Removal[] = [];
  /** The models of both. */
  readonly models: Set<string> = new Set();
  /**
   * Saves made while the journal was being read (`WindowState.known`), in order, each ready to write itself once it
   * has been. Of every repository of the manager: a save cascades across models, and one `persist` writes them all.
   */
  readonly held: Map<object, () => void> = new Map();
  /**
   * Whether it is set apart from what others queue: then its part of the backend's queue is in `queue` while it isn't being
   * queued to. Else it is what is on the queue, all of it, and grows until it is flushed.
   */
  isApart = false;
  /** Whether it was taken off the queue with all that others had there (`StoreQueue.claim`), and isn't one caller's alone. */
  isShared = false;
  queue?: PendingQueue;
  /** Whether its flush has begun: `queue` is the store's by then. */
  isLaunched = false;
  /** Tell the backend that `queue` won't come back, whose queue it is off: a `SyncBackend` keeps account of what waits. */
  forgetQueue?: () => void;
  /**
   * Of one caller's writes on a layer that keeps its queue (`keepsQueue`): what a hook above that layer wrote for them on the
   * queue of the store beneath. It goes along when the layer passes them on.
   */
  beneath?: Batch;
  /** What its flush comes to, once begun: for every `persist()` that waits for this batch. */
  outcome?: Promise<PersistResult>;
  /** Why it can't be stored any more: something of it went ahead, and was refused (`PendingWrites.refuse`). */
  refused?: { reason: unknown };
  /** Whether what it carried is queued again, since the store couldn't begin the flush (`StoreQueue.requeue`). */
  isRequeued = false;
  /** Up to which failed flush this one takes along what they may have left on the backend's queue (`PendingWrites.failures`). */
  retried = 0;
  /** What others had on the queue it was taken from, or wrote as it was queued to: stored or refused with it. */
  readonly carried: Batch[] = [];
  /** Of a part that another's flush carries: its turn among the flushes of its own manager has come. */
  turn?: Promise<void>;
  /** Of such a part: have its manager told what became of it. */
  tell?: (refused?: { reason: unknown }) => void;

  /** Write the held saves. The batch has to be the current one (`StoreQueue.within`). */
  release(): void {
    const writes = [...this.held.values()];
    this.held.clear();
    for (const write of writes) write();
  }

  /** Whether nothing would be lost with it: all of it is known to be stored. */
  get isStored(): boolean {
    return this.removals.length === 0 && [...this.writes.values()].every((writes) => [...writes.values()].every((write) => write?.isStored));
  }

  /** Have it carry what `later` does too, which was queued after it. */
  join(later: Batch): void {
    for (const [holder, writes] of later.writes) for (const [uuid, write] of writes) note(this.writes, holder, uuid, write);
    this.size += later.size;
    this.removals.push(...later.removals);
    for (const model of later.models) this.models.add(model);
    for (const [instance, write] of later.held) if (!this.held.has(instance)) this.held.set(instance, write);
  }

  /** Once the flushes that carry earlier writes of the same managers have settled. (Of its own manager's: `PendingWrites.exclusive`.) */
  async ready(): Promise<void> {
    await Promise.all(this.carried.map((part) => part.turn));
  }

  /** Its flush succeeded with `result`: every manager with writes in it takes what the store has made of them, and is told. */
  settle(result: PersistResult): void {
    this.tracker?.settle(this, result);
    for (const part of this.carried.splice(0)) part.settle(result);
    this.tell?.();
  }

  /** It isn't stored, for `reason`: every manager with writes in it drops them, and is told. */
  drop(reason: unknown): void {
    this.giveUp(reason);
    this.tracker?.drop(this, reason);
    this.tell?.({ reason });
  }

  /** `drop`, but for the writes of its own manager. */
  giveUp(reason: unknown): void {
    if (!this.isLaunched) this.forgetQueue?.();
    this.forgetQueue = undefined;
    this.beneath?.drop(reason); // (nothing, where the layer has passed it on)
    for (const part of this.carried.splice(0)) part.drop(reason);
  }
}

/** Note in `writes` that `holder` has written `uuid`, on top of what is noted of it already. */
export function note(writes: TakenWrites, holder: InstanceHolder, uuid: Uuid, write: QueuedWrite | undefined): void {
  const queued = writes.get(holder) ?? new Map<Uuid, QueuedWrite | undefined>();
  writes.set(holder, queued);
  queued.set(uuid, together(queued.get(uuid), write));
}

/** Two saves of one record queued one after the other, as one. */
export function together(first: QueuedWrite | undefined, then: QueuedWrite | undefined): QueuedWrite | undefined {
  if (!first || !then) return then ?? first;
  const saves = first.saves ?? [first];
  for (const save of then.saves ?? [then]) saves.push(save);
  const instance = first.instance === then.instance ? then.instance : undefined;
  return { ...asOne([first, then]), baseline: first.baseline, instance, saves };
}

/** What `write` says of `instance`: another instance of the record needn't know what is saved of this one. */
export function saveOf(instance: object, write: QueuedWrite): QueuedWrite | undefined {
  if (write.instance === instance) return write;
  const own = (write.saves ?? [write]).filter((save) => isOf(instance, save));
  return own.reduce<QueuedWrite | undefined>(together, undefined);
}

/** The last of the saves that `write` is made of which says something of `instance`, and that `matches`. */
export function lastSaveOf(instance: object, write: QueuedWrite, matches: (save: QueuedWrite) => boolean = () => true): QueuedWrite | undefined {
  const saves = write.saves ?? [write];
  for (let i = saves.length - 1; i >= 0; i--) if (isOf(instance, saves[i]!) && matches(saves[i]!)) return saves[i];
  return undefined;
}

const isOf = (instance: object, save: QueuedWrite): boolean => !save.instance || save.instance === instance;
