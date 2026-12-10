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
function findStorage(): StorageClass | undefined {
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
    return active && active.owner === owner ? active : undefined;
  }
};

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
