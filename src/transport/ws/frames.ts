import type { Context } from "../../core/types.ts";
import type { TransportAdapter, WireError, WireRequest } from "../../core/Transport.ts";
import { answer } from "../answer.ts";

/**
 * The server half of the WebSocket wire format, shared by every socket host (`ws` server, Durable
 * Object) so they cannot drift apart: the client (`WebSocketTransport`) speaks exactly one protocol.
 */

/** Encode a pushed change-feed event, with its position in the subscription (`id`) when it has one. */
export function eventFrame(event: unknown, id?: string): string {
  return JSON.stringify(id ? { type: "event", event, id } : { type: "event", event });
}

/** Answer a `subscribe` frame: whether the feed took up where the client's `resume` id left it. */
export function subscribedFrame(resumed: boolean): string {
  return JSON.stringify({ type: "subscribed", resumed });
}

/** Encode a refusal that answers no request (a `subscribe` the server will not admit). */
export function errorFrame(error: WireError): string {
  return JSON.stringify({ type: "error", error });
}

/**
 * A `{ type: "subscribe", schema }` frame — the client (re)opening its change feed with its schema
 * advertisement, sent on every new socket — or `null` for anything else.
 */
export function subscribeMessage(data: string): { schema: WireRequest["schema"]; resume?: string } | null {
  try {
    const message = JSON.parse(data) as { type?: string; schema?: WireRequest["schema"]; resume?: unknown };
    if (message?.type !== "subscribe") return null;
    return typeof message.resume === "string" && message.resume ? { schema: message.schema, resume: message.resume } : { schema: message.schema };
  } catch {
    return null;
  }
}

/** Whether a frame is the client's heartbeat, which has to be answered however busy the connection is. */
export function isPing(data: string): boolean {
  return /^\s*\{\s*"type"\s*:\s*"ping"\s*\}\s*$/.test(data);
}

/**
 * Decode one client frame and, for a `request`, dispatch it to the adapter and return the encoded
 * `response` frame to send back. Returns `null` for anything that needs no reply (garbage, unknown
 * types): a malformed frame from one client must never take the host down. A request always has an answer.
 */
export async function replyToFrame(adapter: TransportAdapter, data: string, ctx: Context): Promise<string | null> {
  let message: { type?: string; id?: unknown; op?: WireRequest };
  try {
    message = JSON.parse(data) as typeof message;
  } catch {
    return null;
  }
  // The client's heartbeat (`WebSocketTransport`'s `heartbeatMs`): answered at once, so it can tell a
  // live connection from one a proxy or a sleeping laptop has silently dropped.
  if (message?.type === "ping") return JSON.stringify({ type: "pong" });
  if (message?.type !== "request" || !message.op) return null;
  // Any client of the library numbers its requests. An id that is an object is nothing to send back.
  const id = typeof message.id === "object" ? undefined : message.id;
  return (await answer(adapter, message.op, ctx, (response) => ({ type: "response", id, response }))).text;
}
