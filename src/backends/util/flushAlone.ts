import type { Backend, PersistResult } from "../../core/Backend.ts";
import type { Context } from "../../core/types.ts";

/**
 * Store what `queue` queues on `backend`, by itself: what others have queued there and not persisted yet is taken off
 * the queue meanwhile, and put back in the turn the flush starts, which takes the queue in its first step. Stored
 * along, it would be lost with a refused write of this caller's, and its own `persist()` find nothing left to tell of.
 */
export async function flushAlone(backend: Backend, queue: () => void, ctx: Context): Promise<PersistResult> {
  const others = backend.restorePending && backend.takePending?.();
  try {
    queue();
    return backend.persist(ctx);
  } catch (error) {
    // Refused as it was queued (a policy, a hook): what went before it is on the queue, for the next persist to store.
    backend.discardPending?.();
    throw error;
  } finally {
    if (others !== undefined) backend.restorePending!(others);
  }
}

/**
 * The layers with a write queue of their own, whose flush leaves alone what others have queued on the store beneath
 * (`PolicyBackend`). Whatever writes through another layer writes to the queue of what is beneath that.
 */
export const keepsQueue = new WeakSet<object>();
