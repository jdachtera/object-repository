import type { Context } from "../../core/types.ts";
import { SYSTEM_CONTEXT } from "../../core/types.ts";
import type { TransportAdapter, WireError, WireRequest } from "../../core/Transport.ts";
import { CHANGES, INTERNAL, subscribeSafely, tell } from "../answer.ts";
import { foreignUpgrade, type AllowedOrigins } from "../crossSite.ts";
import { Connection, endFeed, replaceFeed, type ConnectionLimits, type Feed } from "../connection.ts";
import { errorFrame, eventFrame, isPing, replyToFrame, subscribeMessage, subscribedFrame } from "./frames.ts";

/** Minimal `ws`-style socket/server surfaces, so this stays free of a runtime `ws` dependency. */
interface SocketLike {
  send(data: string, sent?: () => void): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  pause?(): void;
  resume?(): void;
  readonly bufferedAmount?: number;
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

export interface WebSocketServerOptions extends ConnectionLimits {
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
   * (1008), before `context` runs. One without a cookie (a token, a client that is no browser) isn't judged. Without
   * a `context` every page of another host has to be allowed: whoever gets through is let in for the system itself.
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
  const foreign = foreignUpgrade(options.allowedOrigins, !options.context);

  server.on("connection", (socket, request) => {
    // A socket emits `error` for a malformed frame or a broken connection, and an `error` event with no
    // listener is thrown — one bad client would crash the process and drop every other connection.
    socket.on("error", () => socket.close());

    const connection = new Connection(
      {
        write: (frame, sent) => socket.send(frame, sent),
        unsent: () => socket.bufferedAmount,
        ...(socket.pause && socket.resume ? { pause: () => socket.pause!(), resume: () => socket.resume!() } : {}),
        end: () => (socket.terminate ? socket.terminate() : socket.close())
      },
      options
    );
    const refusal = foreign((name) => request?.headers?.[name]?.toString());
    if (refusal) {
      socket.close(1008, refusal);
      return connection.refuse();
    }
    let closed = false;
    let feed: Feed | null = null;
    const deliver = (event: unknown, id?: string) => void connection.event(eventFrame(event, id));
    // The change feed runs while the subscriber is admitted: from the start when the server needs no
    // schema advertisement, else from a `subscribe` message carrying one it accepts. Every such message
    // is judged afresh, so a client that goes on to advertise a version the server refuses loses the
    // feed, just as its requests are refused.
    const admit = (schema: WireRequest["schema"], resolved: Context, resume?: string): WireError | null => {
      const refusal = adapter.admitSubscriber?.(schema) ?? null;
      if (refusal) {
        endFeed(feed);
        feed = null;
        return refusal;
      }
      // A resume replaces the feed this connection started with: the events it delivered meanwhile are
      // delivered again by the resumed one, which the client's listeners take as they take any event.
      if (resume || !feed) feed = replaceFeed(adapter, feed, deliver, resolved, resume);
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
    const receive = (data: string, resolved: Context): Promise<void> | void => {
      const subscribe = subscribeMessage(data);
      if (!subscribe) return handleMessage(adapter, connection, data, resolved);
      if (closed) return; // it waited for its turn until the client was gone
      const error = tryAdmit(subscribe.schema, resolved, subscribe.resume);
      connection.send(error ? errorFrame(error) : subscribedFrame(!!subscribe.resume && !!feed?.resumed));
    };
    // Listen from the start: frames that arrive while an async `context()` is still resolving are
    // held and answered once it has, rather than dropped, which would leave that client hanging.
    socket.on("message", (data) => {
      const frame = String(data);
      connection.receive(frame, isPing(frame));
    });
    socket.on("close", () => {
      closed = true;
      connection.leave();
      feed?.();
    });

    // Resolve the (possibly async) per-connection context before serving anything; a failure means
    // the connection couldn't be authenticated, so close it rather than run under a default.
    void Promise.resolve()
      .then(() => contextFor(request))
      .then((resolved) => {
        if (closed) return; // gone during authentication: subscribing now would leak the subscription
        if (tryAdmit(undefined, resolved) === INTERNAL) {
          socket.close();
          connection.refuse();
        } else connection.open((frame) => receive(frame, resolved));
      })
      .catch(() => {
        socket.close(1008, "Unauthorized");
        connection.refuse();
      });
  });
}

async function handleMessage(
  adapter: TransportAdapter,
  connection: Connection,
  data: string,
  ctx: Context
): Promise<void> {
  const reply = await replyToFrame(adapter, data, ctx);
  if (reply !== null) connection.send(reply);
}
