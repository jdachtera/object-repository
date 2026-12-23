import type { Context } from "../../core/types.ts";
import { SYSTEM_CONTEXT } from "../../core/types.ts";
import type { TransportAdapter, WireError, WireRequest } from "../../core/Transport.ts";
import { CHANGES, INTERNAL, subscribeSafely, tell } from "../answer.ts";
import { errorFrame, eventFrame, replyToFrame } from "../ws/frames.ts";
import { attachLineReader, DEFAULT_MAX_FRAME_BYTES, type DuplexLike } from "./ndjson.ts";

export interface StreamHello {
  [key: string]: unknown;
}

export interface StreamServerLike {
  on(event: "connection", listener: (socket: DuplexLike) => void): unknown;
}

export interface StreamServerOptions {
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

function sendFrame(socket: DuplexLike, frame: string): void {
  socket.write(frame + "\n");
}

function closeWithError(socket: DuplexLike, error: WireError): void {
  sendFrame(socket, errorFrame(error));
  if (socket.end) socket.end();
  else socket.destroy?.();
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
    let ctx: Context | null = null;
    let authStarted = false;
    let closed = false;
    const early: string[] = [];
    let unsubscribe: (() => void) | null = null;

    const admit = (schema: WireRequest["schema"], resolved: Context): WireError | null => {
      const refusal = adapter.admitSubscriber?.(schema) ?? null;
      if (refusal) {
        unsubscribe?.();
        unsubscribe = null;
        return refusal;
      }
      unsubscribe ??= subscribeSafely(adapter, (event: unknown) => {
        if (!closed) sendFrame(socket, eventFrame(event));
      }, resolved);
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

    const handleAuthedLine = (line: string, resolved: Context): void => {
      let msg: { type?: unknown; op?: unknown; schema?: WireRequest["schema"] };
      try {
        msg = JSON.parse(line) as typeof msg;
      } catch {
        sendFrame(socket, errorFrame({ code: "BAD_FRAME", message: "Invalid JSON frame." }));
        return;
      }
      if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
        sendFrame(socket, errorFrame({ code: "BAD_FRAME", message: "Expected a JSON object frame." }));
        return;
      }
      if (msg.type === "subscribe") {
        const error = tryAdmit(msg.schema, resolved);
        if (error) sendFrame(socket, errorFrame(error));
        return;
      }
      if (msg.type === "request" && msg.op && typeof msg.op === "object") {
        void replyToFrame(adapter, line, resolved)
          .then((reply) => {
            if (!closed && reply !== null) sendFrame(socket, reply);
          })
          .catch(() => {});
        return;
      }
      sendFrame(socket, errorFrame({ code: "BAD_FRAME", message: "Unrecognized stream frame." }));
    };

    const startAuth = (helloObj: StreamHello, sendReply: boolean): void => {
      authStarted = true;
      void Promise.resolve()
        .then(() => contextFor(helloObj))
        .then(async (resolved) => {
          if (closed) return;
          ctx = resolved;
          if (sendReply && options.hello !== undefined) {
            const payload =
              typeof options.hello === "function" ? await options.hello(helloObj, resolved) : options.hello;
            if (!closed) sendFrame(socket, JSON.stringify({ ...payload, type: "hello" }));
          }
          if (closed) return;
          if (tryAdmit(undefined, resolved) === INTERNAL) return closeWithError(socket, INTERNAL);
          for (const buffered of early.splice(0)) handleAuthedLine(buffered, resolved);
        })
        .catch(() => {
          if (!closed) closeWithError(socket, { code: "UNAUTHORIZED", message: "Connection could not be authenticated." });
        });
    };

    if (!options.context && options.hello === undefined) startAuth({}, false);

    attachLineReader(socket, {
      maxFrameBytes,
      onLine: (line) => {
        if (closed) return;
        // A page in any browser can send a POST to a TCP port it can reach, and each line of its body would be a frame.
        if (/^[A-Z]+ \S+ HTTP\/\d/.test(line)) {
          closeWithError(socket, { code: "BAD_FRAME", message: "This is no HTTP server." });
          closed = true;
          return;
        }
        if (ctx) {
          handleAuthedLine(line, ctx);
          return;
        }
        let parsed: { type?: unknown } | null = null;
        try {
          parsed = JSON.parse(line) as { type?: unknown };
        } catch {
          sendFrame(socket, errorFrame({ code: "BAD_FRAME", message: "Invalid JSON frame." }));
          return;
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          sendFrame(socket, errorFrame({ code: "BAD_FRAME", message: "Expected a JSON object frame." }));
          return;
        }
        if (parsed.type === "hello") {
          if (authStarted) {
            sendFrame(socket, errorFrame({ code: "BAD_FRAME", message: "Duplicate or late hello frame." }));
            return;
          }
          startAuth(parsed as StreamHello, true);
          return;
        }
        if (!authStarted) startAuth({}, false);
        early.push(line);
      },
      onOversize: () => {
        if (!closed) closeWithError(socket, { code: "FRAME_TOO_LARGE", message: `Frame exceeds ${maxFrameBytes} bytes.` });
      },
      onClose: () => {
        closed = true;
        unsubscribe?.();
        unsubscribe = null;
      },
      onError: () => {
        closed = true;
        unsubscribe?.();
        unsubscribe = null;
      },
    });
  });
}
