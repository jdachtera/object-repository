import type { PersistedChange, Rewritten } from "../../core/Backend.ts";
import type { JsonObject, Uuid } from "../../core/types.ts";

/** A rewrite on a backend's save queue (`RewritingBackend`): a save whose record is known only once it is written. */
export interface QueuedRewrite extends PersistedChange {
  rewrite: (stored: JsonObject) => Rewritten;
}

export const queuedRewrite = (model: string, uuid: Uuid, rewrite: QueuedRewrite["rewrite"]): QueuedRewrite => ({ model, record: { uuid }, rewrite });

/** A look at a stored record on a backend's save queue (`CheckingBackend`), taken before the flush writes anything. */
export interface QueuedCheck extends PersistedChange {
  check: (stored: JsonObject | undefined) => void;
}

export const queuedCheck = (model: string, uuid: Uuid, check: QueuedCheck["check"]): QueuedCheck => ({ model, record: { uuid }, check });

/** Split a save queue into its checks, its rewrites and the saves proper. */
export function splitQueue(
  queue: readonly PersistedChange[]
): { checks: QueuedCheck[]; rewrites: QueuedRewrite[]; saves: PersistedChange[] } {
  const isCheck = (change: PersistedChange): change is QueuedCheck => "check" in change;
  const isRewrite = (change: PersistedChange): change is QueuedRewrite => "rewrite" in change;
  const saves = queue.filter((change) => !isCheck(change) && !isRewrite(change));
  return { checks: queue.filter(isCheck), rewrites: queue.filter(isRewrite), saves };
}

/** The saves and removals a persist's rewrites come to. */
export interface Resolved {
  saved: PersistedChange[];
  removed: PersistedChange[];
}

/** What `rewrites` make of the records they name, `stored[i]` being the one of `rewrites[i]`: in the order queued. */
export function resolveRewrites(rewrites: readonly QueuedRewrite[], stored: ReadonlyArray<JsonObject | undefined>): Resolved {
  const saved: PersistedChange[] = [];
  const removed: PersistedChange[] = [];
  rewrites.forEach(({ model, record: { uuid }, rewrite }, i) => {
    const after = stored[i] && rewrite(stored[i]!);
    if (!after) return;
    if ("remove" in after) removed.push({ model, record: { uuid: uuid! } });
    else saved.push({ model, record: after.save, dirty: after.dirty });
  });
  return { saved, removed };
}
