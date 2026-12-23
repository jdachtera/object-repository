import type { Context } from "../../core/types.ts";
import { SYSTEM_CONTEXT } from "../../core/types.ts";
import type { TransportAdapter, WireError, WireRequest } from "../../core/Transport.ts";
import { CHANGES, INTERNAL, subscribeSafely, tell } from "../answer.ts";
import { FOREIGN_ORIGIN, foreignUpgrade, type AllowedOrigins } from "../crossSite.ts";
import { errorFrame, eventFrame, replyToFrame, subscribeMessage, subscribedFrame } from "./frames.ts";

/** Minimal `ws`-style socket/server surfaces, so this stays free of a runtime `ws` dependency. */
interface SocketLike {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: unknown) => void): void;
  on(event: "close", listener: () => void): void;
  on(event: "error", listener: (error: unknown) => void): void;
}
/** The upgrade request `ws` hands to the `connection` listener (an `http.IncomingMessage` at runtime) —
 *  structurally typed so `context()` can read a token/cookie without a hard `node:http` dependency. */
export interface UpgradeRequest {
  readonly headers: Record<string, string | string[] | undefined>;
  readonly url?: string;
}
interface ServerLike {
  on(event: "connection", listener: (socket: SocketLike, request: UpgradeRequest) => void): void;
}

export interface WebSocketServerOptions {
  /**
   * Build the request context from a new connection — the authentication seam (§8). Receives the WS
   * *upgrade request*, so a per-connection identity can be resolved from its headers/cookies/token
   * (parity with the HTTP listener). May be async. Defaults to the anonymous `SYSTEM_CONTEXT`.
   */
  context?: (request: UpgradeRequest) => Context | Promise<Context>;
  /**
   * The other origins whose pages may connect with the user's cookie: a list (`["https://app.example.com"]`), or a
   * function that judges one. A browser sends the cookie whichever page connects, so a connection with a cookie
   * from an origin that is neither the server's own (`Host`, `X-Forwarded-Host`) nor allowed here is closed
   * (1008), before `context` runs. One without a cookie (a token, a client that is no browser) isn't judged.
   */
  allowedOrigins?: AllowedOrigins;
}

/**
 * Attach a `BackendAdapter` (or a `SyncTargetAdapter`) to a `ws`-style WebSocket server (ARCHITECTURE.md §10). Each connection
 * gets a change-feed subscription pushed as `event` messages; incoming `request` messages are
 * dispatched to the adapter and answered with a correlated `response`. Typed against minimal
 * structural interfaces, so the library needs no runtime `ws` dependency.
 */
export function attachWebSocketServer(
  server: ServerLike,
  adapter: TransportAdapter,
  options: WebSocketServerOptions = {}
): void {
  const contextFor = options.context ?? ((): Context => SYSTEM_CONTEXT);
  const foreign = foreignUpgrade(options.allowedOrigins);

  server.on("connection", (socket, request) => {
    // A socket emits `error` for a malformed frame or a broken connection, and an `error` event with no
    // listener is thrown — one bad client would crash the process and drop every other connection.
    socket.on("error", () => socket.close());
    if (foreign((name) => request?.headers?.[name]?.toString())) return socket.close(1008, FOREIGN_ORIGIN);

    // Listen from the start: frames that arrive while an async `context()` is still resolving are
    // held and answered once it has, rather than dropped, which would leave that client hanging.
    let ctx: Context | null = null;
    let closed = false;
    const early: string[] = [];
    let unsubscribe: (() => void) | null = null;
    // The change feed runs while the subscriber is admitted: from the start when the server needs no
    // schema advertisement, else from a `subscribe` message carrying one it accepts. Every such message
    // is judged afresh, so a client that goes on to advertise a version the server refuses loses the
    // feed, just as its requests are refused.
    let resumed = false;
    const admit = (schema: WireRequest["schema"], resolved: Context, resume?: string): WireError | null => {
      const refusal = adapter.admitSubscriber?.(schema) ?? null;
      if (refusal) {
        unsubscribe?.();
        unsubscribe = null;
        return refusal;
      }
      // A resume replaces the feed this connection started with: the events it delivered meanwhile are
      // delivered again by the resumed one, which the client's listeners take as they take any event.
      if (resume) {
        unsubscribe?.();
        unsubscribe = null;
      }
      if (!unsubscribe) {
        const subscription = subscribeSafely(
          adapter,
          (event: unknown, id?: string) => {
            socket.send(eventFrame(event, id));
          },
          resolved,
          resume
        );
        resumed = !!subscription?.resumed;
        unsubscribe = subscription;
      }
      return null;
    };
    /** `admit`, whatever goes wrong in it answered as an error: thrown here, it would end the process. */
    const tryAdmit: typeof admit = (schema, resolved, resume) => {
      try {
        return admit(schema, resolved, resume);
      } catch (error) {
        tell(adapter, error, CHANGES, resolved);
        return INTERNAL;
      }
    };
    const receive = (data: string, resolved: Context): void => {
      const subscribe = subscribeMessage(data);
      if (subscribe) {
        const error = tryAdmit(subscribe.schema, resolved, subscribe.resume);
        socket.send(error ? errorFrame(error) : subscribedFrame(!!subscribe.resume && resumed));
        return;
      }
      // Never let a malformed frame or a failed send become an unhandled rejection. Contain it.
      void handleMessage(adapter, socket, data, resolved).catch(() => {});
    };
    socket.on("message", (data) => {
      if (ctx) receive(String(data), ctx);
      else early.push(String(data));
    });
    socket.on("close", () => {
      closed = true;
      unsubscribe?.();
    });

    // Resolve the (possibly async) per-connection context before serving anything; a failure means
    // the connection couldn't be authenticated, so close it rather than run under a default.
    void Promise.resolve()
      .then(() => contextFor(request))
      .then((resolved) => {
        if (closed) return; // gone during authentication: subscribing now would leak the subscription
        ctx = resolved;
        if (tryAdmit(undefined, resolved) === INTERNAL) return socket.close();
        for (const data of early.splice(0)) receive(data, resolved);
      })
      .catch(() => socket.close());
  });
}

async function handleMessage(
  adapter: TransportAdapter,
  socket: SocketLike,
  data: string,
  ctx: Context
): Promise<void> {
  const reply = await replyToFrame(adapter, data, ctx);
  if (reply !== null) socket.send(reply);
}
