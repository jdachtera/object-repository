import type { SyncPushResult, SyncRejection } from "../core/SyncTarget.ts";

/**
 * An all-or-nothing push that doesn't fit a unique key of the server's own tables fails, for the server's code that made
 * it. A client would push the same again for good, so what pushes for one answers it as refused instead. The error says
 * with what: it reaches that through whatever wraps the target.
 */
const refusals = new WeakMap<object, SyncRejection[]>();

/** `error`, for a push all changes of which are `rejected`. */
export function refusing(error: Error, rejected: SyncRejection[]): Error {
  refusals.set(error, rejected);
  return error;
}

/** What a client is answered whose push failed with `error`; throws it where it isn't about what was pushed. */
export function answerRefused(error: unknown): SyncPushResult {
  const rejected = typeof error === "object" && error !== null ? refusals.get(error) : undefined;
  if (!rejected) throw error;
  return { acknowledged: [], conflicts: [], rejected };
}
