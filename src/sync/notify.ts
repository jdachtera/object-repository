import type { SyncChange, SyncChangesListener } from "../core/SyncTarget.ts";

/** Tell every listener about `changes`; one that throws doesn't stop the others or the push. */
export function notifyAll(listeners: Iterable<SyncChangesListener>, changes: readonly SyncChange[]): void {
  for (const listener of [...listeners]) {
    try {
      listener(changes);
    } catch {
      // a listener's failure is its own; the push already happened
    }
  }
}
