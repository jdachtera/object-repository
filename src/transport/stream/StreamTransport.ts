import type { Context } from "../../core/types.ts";
import type { Transport, WireError, WireRequest, WireResponse, WireUnsubscribe } from "../../core/Transport.ts";
import { deliverEvent } from "../deliverEvent.ts";
import { attachLineReader, type DuplexLike } from "./ndjson.ts";

export type { DuplexLike } from "./ndjson.ts";

export interface StreamTransportOptions {
  /** Optional hello frame sent on connect (`{ type: "hello", ...hello }`). */
  hello?: Record<string, unknown>;
  /** Maximum incoming NDJSON line size in bytes (default 8 MiB). */
  maxFrameBytes?: number;
  /** Called if the server sends a `{ type: "hello", ... }` frame back. */
  onHello?: (hello: Record<string, unknown>) => void;
  /** Called when the underlying stream closes. */
  onClose?: () => void;
  /** Called when the server sends an `{ type: "error", error }` frame, the stream errors, or a listener of the change feed throws. */
  onError?: (error: WireError | Error) => void;
}

interface ResponseMessage {
  type: "response";
  id: number;
  response: WireResponse;
}
interface EventMessage {
  type: "event";
  event: unknown;
}
interface ErrorMessage {
  type: "error";
  error: WireError;
}
interface HelloMessage {
  type: "hello";
  [key: string]: unknown;
}

type ServerMessage = ResponseMessage | EventMessage | ErrorMessage | HelloMessage;

/**
 * NDJSON stream client transport over any `Duplex` (e.g. a `net.Socket` Unix socket or a
 * `PassThrough` pair). Uses the same `request`/`response`/`event`/`subscribe`/`error` frame
 * shapes as `WebSocketTransport`, with one JSON frame per `\n`-delimited line.
 */
export class StreamTransport implements Transport {
  private stream: DuplexLike | null = null;
  private connecting: Promise<DuplexLike> | null = null;
  private closed = false;
  private nextId = 0;
  private feedSchema: WireRequest["schema"];
  private readonly pending = new Map<
    number,
    { resolve: (response: WireResponse) => void; reject: (error: Error) => void }
  >();
  private readonly listeners = new Set<(event: unknown) => void>();
  /** What an `error` frame said that nothing has followed yet: why the server closes the connection, if it does. */
  private lastError: string | undefined;
  public serverHello: Record<string, unknown> | null = null;

  constructor(
    private readonly target: DuplexLike | (() => DuplexLike | Promise<DuplexLike>),
    private readonly options: StreamTransportOptions = {}
  ) {
    // Attach immediately to a pre-opened stream so early server events or hellos are never missed.
    if (typeof target !== "function") {
      this.wire(target);
      this.stream = target;
    }
  }

  async request(op: WireRequest, _ctx: Context): Promise<WireResponse> {
    const stream = await this.connect();
    const id = this.nextId++;
    return new Promise<WireResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      stream.write(JSON.stringify({ type: "request", id, op }) + "\n");
    });
  }

  subscribe(op: WireRequest, onEvent: (event: unknown) => void, _ctx: Context): WireUnsubscribe {
    this.listeners.add(onEvent);
    this.feedSchema = op.schema;
    if (this.stream && !this.closed) this.sendSubscribe(this.stream);
    else void this.connect().catch(() => {});
    return () => {
      this.listeners.delete(onEvent);
    };
  }

  close(): void {
    this.closed = true;
    const s = this.stream;
    this.stream = null;
    this.connecting = null;
    if (s) {
      if (s.end) s.end();
      else s.destroy?.();
    }
    this.failAllPending("Stream transport closed");
  }

  private sendSubscribe(stream: DuplexLike): void {
    const frame: { type: "subscribe"; schema?: WireRequest["schema"] } = { type: "subscribe" };
    if (this.feedSchema !== undefined) frame.schema = this.feedSchema;
    stream.write(JSON.stringify(frame) + "\n");
  }

  private wire(stream: DuplexLike): void {
    this.lastError = undefined;
    if (this.options.hello) {
      stream.write(JSON.stringify({ ...this.options.hello, type: "hello" }) + "\n");
    }
    if (this.listeners.size > 0) {
      this.sendSubscribe(stream);
    }
    attachLineReader(stream, {
      maxFrameBytes: this.options.maxFrameBytes,
      onLine: (line) => this.handleLine(line),
      onOversize: () => {
        const err = new Error("Incoming stream frame exceeded maximum size");
        this.options.onError?.(err);
        stream.destroy?.(err);
      },
      onClose: () => {
        if (this.stream === stream) this.stream = null;
        this.connecting = null;
        this.failAllPending(this.lastError ?? "Stream connection closed");
        this.options.onClose?.();
      },
      onError: (err) => {
        this.options.onError?.(err);
        this.failAllPending(this.lastError ?? (err.message || "Stream connection error"));
      },
    });
  }

  private connect(): Promise<DuplexLike> {
    if (this.closed) return Promise.reject(new Error("Stream transport closed"));
    if (this.stream) return Promise.resolve(this.stream);
    if (this.connecting) return this.connecting;
    if (typeof this.target !== "function") {
      return Promise.reject(new Error("Stream connection closed"));
    }
    const factory = this.target;
    this.connecting = Promise.resolve()
      .then(() => factory())
      .then(
        (stream) => {
          if (this.closed) {
            stream.end?.();
            throw new Error("Stream transport closed");
          }
          this.stream = stream;
          this.connecting = null;
          this.wire(stream);
          return stream;
        },
        (err) => {
          this.connecting = null;
          throw err;
        }
      );
    return this.connecting;
  }

  private failAllPending(reason: string): void {
    if (this.pending.size === 0) return;
    const error = new Error(reason);
    const waiters = [...this.pending.values()];
    this.pending.clear();
    for (const { reject } of waiters) reject(error);
  }

  private handleLine(line: string): void {
    let message: ServerMessage;
    try {
      message = JSON.parse(line) as ServerMessage;
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    this.lastError = undefined;
    if (message.type === "response") {
      const entry = this.pending.get(message.id);
      if (entry) {
        this.pending.delete(message.id);
        entry.resolve(message.response);
      }
    } else if (message.type === "event") {
      deliverEvent(message.event, this.listeners, this.options.onError);
    } else if (message.type === "hello") {
      this.serverHello = message;
      this.options.onHello?.(message);
    } else if (message.type === "error") {
      // It answers no request: the server refuses a feed opened before the handshake, say, and answers the
      // handshake all the same. Where it is about the connection, the server closes that, and the requests fail with it.
      const { code, message: text } = (message.error ?? {}) as { code?: unknown; message?: unknown };
      this.lastError = typeof text === "string" ? text : "Stream protocol error";
      this.options.onError?.(typeof code === "string" && text === this.lastError ? message.error : new Error(this.lastError));
    }
  }
}
