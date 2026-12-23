import type { Backend } from "../core/Backend.ts";
import type { StoreQueue } from "./storeQueue.ts";
import { findStorage } from "./txContext.ts";

/** A command a client has called, from its start on (`BackendAdapter`). */
export interface RunningCommand {
  /** It has answered: what it has left queued is the application's to store. */
  isDone?: boolean;
  /** It was refused, or has failed (when): nobody is to store what it has left queued, or what of it still runs queues yet. */
  failedAt?: number;
  /** The queues that the managers made in it write to, each with the backend of one of them. */
  readonly queues: Map<StoreQueue, Backend>;
}

const Found = findStorage();
const storage = Found ? new Found<RunningCommand>() : undefined;

/** Run `handle` as `command`: what a manager made in there writes is that command's alone (`StoreQueue.claim`). */
export const asCommand = <R>(command: RunningCommand, handle: () => R): R => (storage ? storage.run(command, handle) : handle());

/** The command the calling code runs for, if any. (None where the runtime has no `AsyncLocalStorage`.) */
export const runningCommand = (): RunningCommand | undefined => storage?.getStore();
