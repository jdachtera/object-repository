import type { Context } from "../core/types.ts";
import type { TransportAdapter, WireError, WireRequest, WireResponse } from "../core/Transport.ts";

/**
 * How every host (HTTP, `fetch`, WebSocket, stream, Durable Object) answers a request and feeds a subscriber,
 * so that none of it, however the client made it fail, gets out of the host: there it would end a process that
 * serves everybody else too.
 */

/**
 * How deep a request may be nested. Walking a value, to store, compare or write it as JSON, takes the stack a
 * few thousand levels down, so an answer has to stay well below that whatever the request put into it. A chain
 * of `or(or(a, b), c)` takes two levels for each condition: this leaves room for some five hundred.
 */
const MAX_LEVELS = 1_000;

function nestedTooDeep(value: unknown): boolean {
  let level = [value];
  for (let depth = 0; level.length > 0; depth++) {
    const inner: unknown[] = [];
    for (const holder of level) {
      if (typeof holder !== "object" || holder === null) continue;
      if (depth === MAX_LEVELS) return true;
      for (const held of Array.isArray(holder) ? (holder as unknown[]) : Object.values(holder)) if (typeof held === "object" && held !== null) inner.push(held);
    }
    level = inner;
  }
  return false;
}

/** What a client is told of a failure in the host; `TransportAdapter.report` hears what it was. */
export const INTERNAL: WireError = { code: "INTERNAL", message: "The request could not be handled." };

/** Pass a failure of the host on to `TransportAdapter.report`, which must not add one of its own. */
export function tell(adapter: TransportAdapter, error: unknown, request: WireRequest, ctx: Context): void {
  try {
    adapter.report?.(error, request, ctx);
  } catch {
    // it was told
  }
}

/**
 * The answer to a client's request as the text to send, and its HTTP status. `frame` puts it into what the host
 * sends. The text is made here, before anything is sent, since an answer may have none (a command that returns
 * a bigint). Never rejects.
 */
export async function answer(
  adapter: TransportAdapter,
  request: WireRequest,
  ctx: Context,
  frame: (response: WireResponse) => unknown = (response) => response
): Promise<{ status: number; text: string }> {
  const refusal = (status: number, error: WireError) => ({ status, text: JSON.stringify(frame({ ok: false, error })) });
  if (nestedTooDeep(request)) return refusal(400, { code: "INVALID_REQUEST", message: `A request can't be nested deeper than ${MAX_LEVELS} levels.` });
  try {
    return { status: 200, text: JSON.stringify(frame(await adapter.handle(request, ctx))) };
  } catch (error) {
    tell(adapter, error, request, ctx);
    return refusal(500, INTERNAL);
  }
}

/** The request a subscription stands for, where `onError` is told of one. */
export const CHANGES: WireRequest = { method: "changes", params: {} };

/**
 * `adapter.subscribe` (null where the adapter has none), with what `onEvent` throws reported: an event is
 * delivered while the write it tells of runs, which would fail with it. The subscriber goes without that event.
 */
export function subscribeSafely(
  adapter: TransportAdapter,
  onEvent: (event: unknown, id?: string) => void,
  ctx: Context,
  resume?: string
): ReturnType<NonNullable<TransportAdapter["subscribe"]>> | null {
  const deliver = (event: unknown, id?: string) => {
    try {
      onEvent(event, id);
    } catch (error) {
      tell(adapter, error, CHANGES, ctx);
    }
  };
  return adapter.subscribe?.(deliver, ctx, resume) ?? null;
}
