import type { Backend, ChangeListener, Unsubscribe } from "../core/Backend.ts";
import type { Context } from "../core/types.ts";

const gone = typeof FinalizationRegistry === "function" ? new FinalizationRegistry<Unsubscribe>((unsubscribe) => unsubscribe()) : undefined;

/**
 * `backend.changes(listener)`, for as long as somebody else holds `listener`. A manager made for one command of a client's is
 * forgotten by its application with the command, which has no reason to tell it so: a server would go on telling each of
 * them of every change there is, and keep them all.
 */
export function changesWhileHeld(backend: Backend, listener: ChangeListener, ctx: Context): Unsubscribe {
  if (!gone) return backend.changes(listener, ctx);
  const held = new WeakRef(listener);
  let stop: Unsubscribe | undefined = backend.changes((event) => held.deref()?.(event), ctx);
  const once = () => {
    stop?.();
    stop = undefined;
  };
  gone.register(listener, once);
  return once;
}
