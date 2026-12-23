import type { JsonObject } from "../core/types.ts";
import type { Backend } from "../core/Backend.ts";
import type { PendingWrites } from "./pendingWrites.ts";
import type { TransactionMode, TransactionState } from "./Repository.ts";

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
  /** A write-batching transaction's held writes (`UnitOfWork.heldRows`), for reading its own writes. */
  heldRows?: (model: string) => Map<string, JsonObject | null>;
  /** Run `queue`, whose writes are the transaction's from then on (`UnitOfWork.atOnce`). */
  atOnce?: (queue: () => void) => void;
  /**
   * Set once the callback has returned or thrown. Work it started may still run in its async context
   * (a timer, a fire-and-forget write): that work is no longer inside the transaction.
   */
  closed?: boolean;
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
  /** The transaction of `owner` that the calling code runs inside, if any. */
  current(owner: TransactionState): ActiveTransaction | undefined {
    const active = storage?.getStore();
    return active && active.owner === owner && !active.closed ? active : undefined;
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
        if (active.closed) {
          throw new Error(`A transaction's repository (tx.repository(…)) was used after the transaction ended (${String(property)}). Use the outer repository, or start a new transaction.`);
        }
        return method(...args);
      };
    }
  });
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
