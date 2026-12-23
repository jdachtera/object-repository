import type { ChangeEvent } from "./Backend.ts";
import type { SchemaAdvertisement } from "./schema.ts";
import type { Context } from "./types.ts";

/**
 * Transport-as-backend boundary (ARCHITECTURE.md §10).
 *
 * The `Backend` contract is serializable, so it doubles as the network protocol. A transport
 * carries a serialized backend operation across a process boundary and returns the response.
 * The same backend stack runs:
 *
 *   - embedded            → `InProcessTransport` (direct call, no serialization, fully testable)
 *   - client/server       → `HttpTransport`      (request/response: query/save/pull/push)
 *   - with live updates   → `WebSocketTransport`/SSE (the server→client `changes()` feed)
 *
 * Swapping embedded ↔ client/server is a transport choice, not a rewrite.
 */
export interface Transport {
  /** Send one request/response operation and await the serialized reply. */
  request(op: WireRequest, ctx: Context): Promise<WireResponse>;

  /**
   * Open a server→client stream for the change feed; transports without push semantics leave this
   * undefined. `onEnd`, when given, is called once if the feed is refused or ends on its own (not when
   * the subscriber unsubscribes), so the subscriber can stop counting on it.
   */
  subscribe?(op: WireRequest, onEvent: (event: unknown) => void, ctx: Context, onEnd?: () => void): WireUnsubscribe;
}

/** The backend methods that travel over the wire, tagged for dispatch on the server adapter. */
export type WireMethod =
  | "handshake"
  | "query"
  | "queryUuids"
  | "count"
  | "aggregate"
  | "textSearch"
  | "vectorSearch"
  | "save"
  | "remove"
  | "persist"
  | "patchMany"
  | "upsert"
  | "changes"
  | "command"
  | "pull"
  | "push"
  | "migrationState";

export interface WireRequest {
  method: WireMethod;
  /**
   * The client's schema advertisement, sent with every request so a versioned server can refuse a
   * client it no longer serves on any request — not only at the handshake, which a client may skip.
   */
  schema?: SchemaAdvertisement;
  /**
   * Method arguments (e.g. a serialized QueryPlan). Typed `unknown` rather than `JsonValue`: the
   * payload must be JSON-serializable, but that is a runtime contract the transport enforces (the
   * in-process transport JSON round-trips it) — `JsonValue` at compile time fights every named
   * interface and forces casts at each boundary.
   */
  params: unknown;
}

export interface WireResponse {
  ok: boolean;
  /** Present when `ok`; the return value (JSON-serializable; see `WireRequest.params`). */
  result?: unknown;
  /** Present when `!ok`; a transport/authz/store error description. */
  error?: WireError;
}

export interface WireError {
  code: string;
  message: string;
  /**
   * Structured detail a client rebuilds a typed error from: `{ issues }` for `VALIDATION_FAILED`,
   * `{ model, fields }` for `UNIQUE_CONSTRAINT`, and what a command's `CommandError` carried. Absent otherwise.
   */
  details?: Record<string, unknown>;
}

export type WireUnsubscribe = () => void;

/**
 * Server-side counterpart: receives a deserialized `WireRequest`, applies authentication,
 * and dispatches to the wrapped backend. Authorization lives separately in a PolicyBackend
 * decorator below the adapter, not here (ARCHITECTURE.md §8).
 */
export interface TransportAdapter {
  handle(request: WireRequest, ctx: Context): Promise<WireResponse>;
  /**
   * Optional server→client stream for the change feed. A backend adapter implements it; a plain
   * request/response adapter (e.g. one fronting a `SyncTarget`, which is pull/push only) leaves it
   * undefined, and transports that need it check for its presence.
   */
  /**
   * `id`, when given, is the event's position in this subscription: a transport sends it with the event
   * and, after a dropped connection, passes the last one it delivered as `resume`. The subscription it
   * returns tells, as `resumed`, whether it took up from there (the events after `resume` are delivered
   * first) or starts over — when the client has to refetch, as after any reconnect.
   *
   * A transport calls the subscription when the connection is lost, and `end`, where there is one, when the
   * subscriber won't come back for it: another one takes its place, or it is refused. One that has no way to
   * resume passes `false` as `resume`, and nothing is kept for it. `session` is what the ids of the
   * subscription's events begin with (`<session>.<number>`): a client that asks to resume the one it has, has it.
   */
  subscribe?(
    onEvent: (event: unknown, id?: string) => void,
    ctx: Context,
    resume?: string | false
  ): WireUnsubscribe & { resumed?: boolean; session?: string; end?: () => void };
  /**
   * Judge a change-feed subscriber's schema advertisement as a request would be judged: the refusal
   * to send it, or `null` to admit it. A feed carries the same records a query returns, so a client
   * refused on requests must not keep receiving them as events.
   */
  admitSubscriber?(schema: SchemaAdvertisement | undefined): WireError | null;
  /**
   * Told of what went wrong in the host rather than in `handle`: an answer or an event that can't be written as
   * JSON, say. The client gets an answer without the error's text; the adapters here pass it to their `onError`.
   */
  report?(error: unknown, request: WireRequest, ctx: Context): void;
  /**
   * What a subscriber with `ctx` gets of a change this adapter's own feed doesn't carry, one an application
   * tells a host about (`DurableObjectSocketHost.publish`): the event without what the feed would keep from
   * it, or `null` for nothing. Whether `ctx` may see the record is for the application to say.
   */
  published?(event: ChangeEvent, ctx: Context): unknown;
}

/** The header an HTTP change-feed request carries the client's schema advertisement in (JSON). */
export const SCHEMA_HEADER = "x-object-repository-schema";
