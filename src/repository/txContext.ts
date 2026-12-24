import type { Backend } from "../core/Backend.ts";
import type { PendingWrites } from "./pendingWrites.ts";
import type { Repository, TransactionMode, TransactionState } from "./Repository.ts";
import type { UnitOfWork } from "./unitOfWork.ts";

/**
 * The transaction a piece of code is running inside: `RepositoryManager.transaction` runs its callback
 * with one of these as the async context, so it follows the callback through every `await` and into
 * everything the callback starts, but never into a concurrent request's code.
 */
export interface ActiveTransaction {
  /** The manager that opened it (its `TransactionState`): another manager's repositories ignore it. */
  owner: TransactionState;
  mode: Exclude<TransactionMode, "none">;
  /** Where the transaction's writes go: the transaction's connection, or its unit of work. */
  backend: Backend;
  /** The tracker of the instances those writes carry, dropped from the identity maps on a rollback. */
  pending: PendingWrites;
  /** A write-batching transaction's: the writes it holds. */
  unit?: UnitOfWork;
  /** Those of its scope, by model. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  repositories: ReadonlyMap<string, Repository<any>>;
  /** Those of the scopes around it that are used in it (`Repository.nested`). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  guests?: Set<Repository<any>>;
  /** Of one inside another of the same manager: that one, which it is a part of. */
  parent?: ActiveTransaction;
  /** What the code that began it runs inside of itself, whichever manager's that is (one that was still open). */
  around?: ActiveTransaction;
  /** The one inside it that is running: they take turns, each waiting for the `turn` of the one before. */
  child?: ActiveTransaction;
  turn?: Promise<unknown>;
  /** Of a database's: which of its writes and of the ones inside it run at a time. */
  turns?: Turns;
  /** Why it can't be committed although its callback goes on: a part of it that failed couldn't be taken back by itself. */
  spoiled?: { reason: unknown };
  /** Set once the callback has returned or thrown: no other one begins inside it. */
  ending?: boolean;
  /**
   * Set once all it has begun is done, too. Work the callback started may still run in its async context
   * (a timer, a fire-and-forget write): that work is no longer inside the transaction, but in the one it was part of.
   */
  closed?: boolean;
}

/**
 * On a database's connection a savepoint takes back all that has run since. So the writes of a transaction and the transactions
 * inside it don't run at once: one inside it begins when the writes that run are done, and those made meanwhile wait for its end. (It
 * mustn't wait for one of these in turn.) What the outer one only reads isn't held up: it may see what isn't there in the end.
 */
export class Turns {
  private open: Promise<void> | undefined;
  private readonly writes = new Set<Promise<unknown>>();

  async write<T>(write: () => Promise<T>): Promise<T> {
    while (this.open) await this.open;
    const run = write();
    this.writes.add(run);
    try {
      return await run;
    } finally {
      this.writes.delete(run);
    }
  }

  async inside<T>(inner: () => Promise<T>): Promise<T> {
    while (this.writes.size) await Promise.allSettled(this.writes);
    let done!: () => void;
    this.open = new Promise((resolve) => (done = resolve));
    try {
      return await inner();
    } finally {
      this.open = undefined;
      done();
    }
  }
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
  /** The transaction the calling code runs inside, whichever manager's it is. */
  get around(): ActiveTransaction | undefined {
    let active = storage?.getStore();
    while (active?.closed) active = active.around;
    return active;
  },
  /**
   * The transaction that a call through the scope of `active` is part of: that one, or the one inside it that the calling code
   * runs in. Without an async context, the one that runs inside it now: the calls made meanwhile are taken to be its.
   */
  innermost(active: ActiveTransaction): ActiveTransaction {
    if (!storage) {
      while (active.child && !active.child.closed) active = active.child;
      return active;
    }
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
