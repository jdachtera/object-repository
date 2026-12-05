import type { Context } from "../../core/types.ts";
import type { ChangeEvent } from "../../core/Backend.ts";
import type { WireRequest } from "../../core/Transport.ts";
import type { BackendAdapter } from "../BackendAdapter.ts";

/**
 * The server half of the WebSocket wire format, shared by every socket host (`ws` server, Durable
 * Object) so they cannot drift apart: the client (`WebSocketTransport`) speaks exactly one protocol.
 */

/** Encode a pushed change-feed event. */
export function eventFrame(event: ChangeEvent): string {
  return JSON.stringify({ type: "event", event });
}

/**
 * Decode one client frame and, for a `request`, dispatch it to the adapter and return the encoded
 * `response` frame to send back. Returns `null` for anything that needs no reply (garbage, unknown
 * types): a malformed frame from one client must never take the host down.
 */
export async function replyToFrame(adapter: BackendAdapter, data: string, ctx: Context): Promise<string | null> {
  let message: { type?: string; id?: number; op?: WireRequest };
  try {
    message = JSON.parse(data) as typeof message;
  } catch {
    return null;
  }
  if (message?.type !== "request" || !message.op) return null;
  // `adapter.handle` turns backend errors into error responses, so this only throws for a
  // structurally invalid `op`; callers contain that.
  const response = await adapter.handle(message.op, ctx);
  return JSON.stringify({ type: "response", id: message.id, response });
}
