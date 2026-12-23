/**
 * Hand what a server sent as an event to a client's listeners. A server may send anything, and what isn't an
 * object is no event. A listener that throws is reported and keeps nothing from the others: it is called from
 * a socket's own handler, where the error would end a Node process.
 */
export function deliverEvent(event: unknown, listeners: Iterable<(event: unknown) => void>, report?: (error: Error) => void): void {
  if (typeof event !== "object" || event === null) return;
  for (const listener of listeners) {
    try {
      listener(event);
    } catch (error) {
      if (report) report(error instanceof Error ? error : new Error(String(error)));
      else console.error("[object-repository] a change-feed listener failed", error);
    }
  }
}
