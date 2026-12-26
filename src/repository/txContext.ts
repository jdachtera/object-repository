import type { Backend } from "../core/Backend.ts";
import type { PendingWrites } from "./pendingWrites.ts";
import type { StoreQueue } from "./storeQueue.ts";
import type { RelationResolver, Repository, TransactionMode, TransactionState } from "./Repository.ts";
import type { HeldRecord, UnitOfWork } from "./unitOfWork.ts";
import type { Uuid } from "../core/types.ts";

/** What the application had changed on an instance when it saved it in a transaction: the fields `dirty` (or all), as `record` has them. */
export type SavedEdits = HeldRecord & {
  /**
   * Of a record that a call was given (`create`, `upsert`), and made as a new one: what the application has changed on its instance since.
   */
  since?: readonly string[];
};

/**
 * The transaction a piece of code is running inside: `RepositoryManager.transaction` runs its callback
 * with one of these as the async context, so it follows the callback through every `await` and into
 * everything the callback starts, but never into a concurrent request's code.
 *
 * It has repositories of its own, one for each model, with an identity map of their own. Whatever is done in it is done with these, also
 * where it is called on the manager's repositories, or on those of a transaction around it. So nothing of it shows anywhere else before
 * it is done: then what they hold goes over to the repositories around it, or, where it is taken back, they are dropped.
 */
export interface ActiveTransaction {
  /** The manager that opened it (its `TransactionState`): another manager's repositories ignore it. */
  owner: TransactionState;
  mode: Exclude<TransactionMode, "none">;
  /** Where the transaction's writes go: the transaction's connection, or its unit of work. */
  backend: Backend;
  /** The tracker of what is queued there. */
  pending: PendingWrites;
  /** A write-batching transaction's: the writes it holds. */
  unit?: UnitOfWork;
  /**
   * The records that have been written in it, by model: of a database's as it is told, with those that the one around it has read beside
   * that; of a write-batching one's once it is done.
   */
  written: Map<string, Set<Uuid>>;
  /** Whose flushes the change feed tells of that its own repositories hear (`StoreQueue.told`). */
  store: StoreQueue;
  /** Its repositories: `resolve` makes one on its first use, `repositories` are those there are. */
  resolve: RelationResolver;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  repositories: ReadonlyMap<string, Repository<any>>;
  /** Those around it: of the transaction it is inside, or the manager's own. */
  outside: RelationResolver;
  /** Of one inside another of the same manager: that one, which it is a part of. */
  parent?: ActiveTransaction;
  /** What the code that began it runs inside of itself, whichever manager's that is (one that was still open). */
  around?: ActiveTransaction;
  /** The one inside it that is running: they take turns, each waiting for the `turn` of the one before. */
  child?: ActiveTransaction;
  turn?: Promise<unknown>;
  /** Which of its writes and of the ones inside it run at a time. */
  turns: Turns;
  /** Why it can't be committed although its callback goes on: a part of it that failed couldn't be taken back by itself. */
  spoiled?: { reason: unknown };
  /** Set once the callback has returned or thrown: no other one begins inside it. */
  ending?: boolean;
  /**
   * Set once all it has begun is done, too. Work the callback started may still run in its async context
   * (a timer, a fire-and-forget write): that work is no longer inside the transaction, but in the one it was part of.
   */
  closed?: boolean;
  /** Set where it is taken back. */
  failed?: boolean;
}

/**
 * On a database's connection a savepoint takes back all that has run since. So the writes of a transaction and the transactions
 * inside it don't run at once: one inside it begins when the writes that run are done, and those made meanwhile wait for its end. (It
 * mustn't wait for one of these in turn.) What the outer one only reads isn't held up: it may see what isn't there in the end.
 * Where the writes are held until the commit it is the same: two that compute from what they have read would both go by what was
 * there before, and one of them be lost.
 */
export class Turns {
  /** The transactions inside whose turn it is, each until it is done. (More than one only where one has gone ahead.) */
  private readonly open = new Set<Promise<void>>();
  /** The writes that have been called for, and those of them that run. */
  private readonly called = new Set<Promise<unknown>>();
  private readonly running = new Set<Promise<unknown>>();
  private isOver = false;

  /** `active`: the transaction whose turns these are. */
  constructor(private readonly active: () => ActiveTransaction) {}

  async write<T>(write: () => Promise<T>): Promise<T> {
    if (this.isOver) {
      throw new Error("A write was made after the transaction ended, by what its callback had left running, or with its repositories. Await there what belongs to it, or use the outer repository.");
    }
    const call = (async () => {
      const isAhead = goesAhead(this.active());
      while (this.isHeld(isAhead)) await Promise.race(this.open);
      const run = write();
      this.running.add(run);
      return run.finally(() => this.running.delete(run));
    })();
    this.called.add(call);
    try {
      return await call;
    } finally {
      this.called.delete(call);
    }
  }

  /** The callback has returned or thrown: no other write begins, and once this resolves none runs any more. */
  async end(): Promise<void> {
    this.isOver = true;
    while (this.called.size) await Promise.allSettled(this.called);
  }

  async inside<T>(inner: () => Promise<T>): Promise<T> {
    if (goesAhead(this.active())) while (this.isHeld(true)) await Promise.race(this.open);
    else while (this.running.size) await Promise.allSettled(this.running);
    let done!: () => void;
    const turn = new Promise<void>((resolve) => (done = resolve));
    this.open.add(turn);
    try {
      return await inner();
    } finally {
      this.open.delete(turn);
      done();
    }
  }

  /** Whether one inside is open; for what goes ahead, one that has begun. (To be asked in the turn in which the next one begins.) */
  private isHeld(isAhead: boolean): boolean {
    return this.open.size > 0 && (!isAhead || runningInside(this.active()) !== undefined);
  }
}

/**
 * Whether the calling code runs in another manager's transaction that is inside `active`, a database's. Where both are on one connection,
 * those asked for in `active` meanwhile wait there for that one, although it is their turn; so it goes ahead of them, or they would wait
 * for each other.
 */
export function goesAhead(active: ActiveTransaction): boolean {
  const { around } = txContext;
  if (active.unit || around === active) return false;
  for (let at = around; at; at = at.around) if (at === active) return true;
  return false;
}

/** Whether `active` is `outer`, or a part of it. */
function isWithin(active: ActiveTransaction | undefined, outer: ActiveTransaction): boolean {
  for (; active; active = active.parent) if (active === outer) return true;
  return false;
}

/** Have `active` begin inside `outer`, a transaction of the same manager, if any, and inside what the calling code runs in. */
export function beginInside(active: ActiveTransaction, outer: ActiveTransaction | undefined): void {
  const { around } = txContext;
  active.around = around;
  if (!outer) return;
  let at = around;
  while (at && at !== outer) at = at.around;
  if (!at) active.around = outer; // begun through its scope, from somewhere else
  active.parent = outer;
  outer.child = active;
}

interface Storage<T> {
  run<R>(store: T, fn: () => R): R;
  getStore(): T | undefined;
}

type StorageClass = new <T>() => Storage<T>;

/**
 * `AsyncLocalStorage`, where the runtime has it: Node, Deno, Bun, and Cloudflare Workers with Node
 * compatibility. Looked up at run time, so a browser bundle doesn't pull in a Node module.
 */
export function findStorage(): StorageClass | undefined {
  const global = globalThis as {
    AsyncLocalStorage?: StorageClass;
    process?: { getBuiltinModule?: (name: string) => { AsyncLocalStorage?: StorageClass } | undefined };
  };
  if (typeof global.AsyncLocalStorage === "function") return global.AsyncLocalStorage;
  try {
    return global.process?.getBuiltinModule?.("node:async_hooks")?.AsyncLocalStorage;
  } catch {
    return undefined;
  }
}

const Found = findStorage();
let storage: Storage<ActiveTransaction> | undefined = Found ? new Found<ActiveTransaction>() : undefined;

/**
 * Which code is inside which transaction. Without `AsyncLocalStorage` (a browser), nothing can tell a
 * transaction's own code from a concurrent caller's: `available` is false, and the manager falls back
 * to treating everything on it as inside while any transaction is open.
 */
export const txContext = {
  get available(): boolean {
    return storage !== undefined;
  },
  run<R>(active: ActiveTransaction, fn: () => R): R {
    return storage ? storage.run(active, fn) : fn();
  },
  /** The transaction of `owner` that the calling code runs inside, if any: the innermost, where there are several. */
  current(owner: TransactionState): ActiveTransaction | undefined {
    let active = txContext.around;
    while (active && (active.closed || active.owner !== owner)) active = active.around;
    return active;
  },
  /** The transaction the calling code was begun in, whether that is still open or not. */
  get innermostEver(): ActiveTransaction | undefined {
    return storage?.getStore();
  },
  /** The transaction the calling code runs inside, whichever manager's it is. */
  get around(): ActiveTransaction | undefined {
    let active = storage?.getStore();
    while (active?.closed) active = active.around;
    return active;
  },
  /**
   * The transaction that a call through the scope of `active` is part of: that one, or the one inside it that the calling code
   * runs in. Without an async context that can't be told, and only the scope says it (`refuseBeside`).
   */
  innermost(active: ActiveTransaction): ActiveTransaction {
    let current = txContext.around;
    while (current && (current.closed || !isWithin(current, active))) current = current.around;
    return current ?? active;
  }
};

/**
 * `backend` as a transaction's own repositories use it: once the transaction has ended, every call
 * throws. A tx-scoped SQL backend's connection has gone back to the pool by then (a write on it could
 * run inside another request's transaction), and a unit of work's writes would be dropped unseen.
 */
export function closedAfter(backend: Backend, active: ActiveTransaction): Backend {
  return new Proxy(backend, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") return value;
      const method = (value as (...args: unknown[]) => unknown).bind(target);
      // The repositories subscribe once, when the scope is built, and unsubscribe when it is disposed.
      if (property === "changes") return method;
      return (...args: unknown[]) => {
        refuseEnded(active, "A transaction's repository (tx.repository(…))", ` (${String(property)})`);
        return method(...args);
      };
    }
  });
}

/** The transaction inside `active`, or inside one of those and so on, that runs now, if any does. */
export function runningInside(active: ActiveTransaction): ActiveTransaction | undefined {
  let running: ActiveTransaction | undefined;
  for (let child = active.child; child && !child.closed; child = child.child) running = child;
  return running;
}

/**
 * Without an async context, refuse to write (`what`) with the scope of `active` while a transaction inside that runs. Nothing tells whether
 * the call is made in there or beside it. Beside it, it would have to wait for its end, and in there for itself; and taken to be a part of
 * it, what is written beside it would be lost if it fails.
 */
export function refuseBeside(active: ActiveTransaction | undefined, what: string): void {
  if (txContext.available || !active || !runningInside(active)) return;
  throw new Error(
    `${what} through the scope of a transaction while one inside it runs: without AsyncLocalStorage it can't be told whether that is meant to be ` +
      "a part of the inner one. In there, use the scope that its callback was given; beside it, await it first."
  );
}

/**
 * Refuse to write (`what`) for code that a transaction inside another has left running, once that has failed: it would be a part of the
 * one around it, and stored with that though the inner one was taken back. (Once the outermost has ended, it can be part of none.)
 */
export function refuseLeft(owner: TransactionState, what: string): void {
  let failed: ActiveTransaction | undefined;
  for (let active = txContext.innermostEver; active; active = active.around) {
    if (active.owner !== owner) continue;
    if (active.closed) failed ??= active.failed ? active : undefined;
    else if (!failed) return;
    else {
      throw new Error(
        `${what} was called after the transaction it is part of had failed, by what its callback had left running: it would be stored ` +
          "with the transaction around that one. Await there what belongs to it: with Promise.all, the others go on when one fails " +
          "(Promise.allSettled waits for all)."
      );
    }
  }
}

/** Refuse the use of what a transaction gave its callback once it has ended. */
export function refuseEnded(active: ActiveTransaction, what: string, how = ""): void {
  if (!active.closed) return;
  throw new Error(`${what} was used after the transaction ended${how}. Use the outer repository, or start a new transaction.`);
}

/** Tests only: run `fn` as a runtime without `AsyncLocalStorage` would. */
export async function withoutAsyncContext<T>(fn: () => Promise<T>): Promise<T> {
  const saved = storage;
  storage = undefined;
  try {
    return await fn();
  } finally {
    storage = saved;
  }
}
