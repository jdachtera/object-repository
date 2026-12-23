import type { Context } from "../../core/types.ts";
import { SYSTEM_CONTEXT } from "../../core/types.ts";
import type { TransportAdapter, WireError, WireRequest } from "../../core/Transport.ts";
import { CHANGES, INTERNAL, subscribeSafely, tell } from "../answer.ts";
import { Connection, type ConnectionLimits, type Feed } from "../connection.ts";
import { errorFrame, eventFrame, replyToFrame } from "../ws/frames.ts";
import { attachLineReader, DEFAULT_MAX_FRAME_BYTES, type DuplexLike } from "./ndjson.ts";

export interface StreamHello {
  [key: string]: unknown;
}

export interface StreamServerLike {
  on(event: "connection", listener: (socket: DuplexLike) => void): unknown;
}

export interface StreamServerOptions extends ConnectionLimits {
  /**
   * Build the per-connection `Context` from the client's `hello` frame (or `{}` if the client
   * skipped `hello` and sent a request directly). May be async; throwing closes the socket.
   */
  context?: (hello: StreamHello) => Context | Promise<Context>;
  /** Optional server `hello` payload sent back when a client sends `{ type: "hello", ... }`. */
  hello?: StreamHello | ((clientHello: StreamHello, ctx: Context) => StreamHello | Promise<StreamHello>);
  /** Maximum incoming NDJSON frame size in bytes (default 8 MiB). */
  maxFrameBytes?: number;
}

/**
 * Attach a `BackendAdapter` (or a `SyncTargetAdapter`) to a `net.Server`-like stream server (e.g. a Unix domain socket).
 * Each connection speaks NDJSON with the same `request`/`response`/`event`/`subscribe`/`error`
 * frame format as `attachWebSocketServer`, plus an optional initial `hello` handshake.
 */
export function attachStreamServer(
  server: StreamServerLike,
  adapter: TransportAdapter,
  options: StreamServerOptions = {}
): void {
  const contextFor = options.context ?? ((): Context => SYSTEM_CONTEXT);
  const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;

  server.on("connection", (socket) => {
    const connection = new Connection(
      {
        write: (frame, sent) => void socket.write(frame + "\n", sent),
        unsent: () => socket.writableLength,
        ...(socket.pause && socket.resume ? { pause: () => void socket.pause!(), resume: () => void socket.resume!() } : {}),
        end: () => (socket.destroy ? socket.destroy() : socket.end?.())
      },
      options
    );
    let admitted = false;
    let closed = false;
    let feed: Feed | null = null;

    const badFrame = (message: string): void => void connection.send(errorFrame({ code: "BAD_FRAME", message }));
    /** Tell the client why, and close; it is cut if it doesn't close its end, and nothing it still sends is kept. */
    const closeWithError = (error: WireError): void => {
      connection.send(errorFrame(error));
      if (socket.end) socket.end();
      else socket.destroy?.();
      connection.refuse();
    };

    const admit = (schema: WireRequest["schema"], resolved: Context): WireError | null => {
      const refusal = adapter.admitSubscriber?.(schema) ?? null;
      if (refusal) {
        feed?.();
        feed = null;
        return refusal;
      }
      // `false`: this protocol has no way to resume a feed, so nothing needs to be kept for it.
      feed ??= subscribeSafely(adapter, (event) => void connection.event(eventFrame(event)), resolved, false);
      return null;
    };
    /** `admit`, whatever goes wrong in it answered as an error: thrown here, it would end the process. */
    const tryAdmit: typeof admit = (schema, resolved) => {
      try {
        return admit(schema, resolved);
      } catch (error) {
        tell(adapter, error, CHANGES, resolved);
        return INTERNAL;
      }
    };

    const parsed = (line: string): { type?: unknown; op?: unknown; schema?: WireRequest["schema"] } | null => {
      let msg: unknown;
      try {
        msg = JSON.parse(line);
      } catch {
        badFrame("Invalid JSON frame.");
        return null;
      }
      if (msg && typeof msg === "object" && !Array.isArray(msg)) return msg;
      badFrame("Expected a JSON object frame.");
      return null;
    };

    const handleAuthedLine = (line: string, resolved: Context): Promise<void> | void => {
      const msg = parsed(line);
      if (!msg || (closed && msg.type !== "request")) return;
      if (msg.type === "subscribe") {
        const error = tryAdmit(msg.schema, resolved);
        if (error) connection.send(errorFrame(error));
      } else if (msg.type === "request" && msg.op && typeof msg.op === "object") {
        return replyToFrame(adapter, line, resolved).then((reply) => {
          if (!closed && reply !== null) connection.send(reply);
        });
      } else badFrame(msg.type === "hello" ? "Duplicate or late hello frame." : "Unrecognized stream frame.");
    };

    /** Resolve the connection's context; until it is, what the client goes on sending waits. */
    const startAuth = (helloObj: StreamHello, sendReply: boolean): void => {
      void Promise.resolve()
        .then(() => contextFor(helloObj))
        .then(async (resolved) => {
          if (closed) return;
          if (sendReply && options.hello !== undefined) {
            const payload =
              typeof options.hello === "function" ? await options.hello(helloObj, resolved) : options.hello;
            if (closed) return;
            connection.send(JSON.stringify({ ...payload, type: "hello" }));
          }
          if (tryAdmit(undefined, resolved) === INTERNAL) return closeWithError(INTERNAL);
          admitted = true;
          connection.open((line) => handleAuthedLine(line, resolved));
        })
        .catch(() => {
          if (!closed) closeWithError({ code: "UNAUTHORIZED", message: "Connection could not be authenticated." });
        });
    };

    if (!options.context && options.hello === undefined) startAuth({}, false);
    else {
      connection.open((line) => {
        const msg = parsed(line);
        if (!msg) return;
        const hello = msg.type === "hello";
        connection.hold(hello ? undefined : line);
        startAuth(hello ? (msg as StreamHello) : {}, hello);
      });
    }

    const gone = (): void => {
      closed = true;
      if (admitted) connection.leave();
      else connection.drop();
      feed?.();
      feed = null;
    };
    attachLineReader(socket, {
      maxFrameBytes,
      onLine: (line) => {
        if (closed) return;
        // A page in any browser can send a POST to a TCP port it can reach, and each line of its body would be a frame.
        if (/^[A-Z]+ \S+ HTTP\/\d/.test(line)) {
          closeWithError({ code: "BAD_FRAME", message: "This is no HTTP server." });
          closed = true;
        } else connection.receive(line);
      },
      onOversize: () => {
        if (!closed) closeWithError({ code: "FRAME_TOO_LARGE", message: `Frame exceeds ${maxFrameBytes} bytes.` });
      },
      onClose: gone,
      onError: gone
    });
  });
}
