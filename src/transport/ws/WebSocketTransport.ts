import type { Context } from "../../core/types.ts";
import type { Transport, WireRequest, WireResponse, WireUnsubscribe } from "../../core/Transport.ts";
import { deliverEvent } from "../deliverEvent.ts";

/** Minimal browser-style WebSocket surface, so the transport works with the global or `ws`. */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
}
export type WebSocketCtor = new (url: string) => WebSocketLike;

const OPEN = 1;

export interface WebSocketTransportOptions {
  /** WebSocket constructor (defaults to the global; inject `ws` in Node tests). */
  WebSocket?: WebSocketCtor;
  /** Make the socket yourself (to pass headers, or a proxy or undici dispatcher); used instead of `WebSocket`. */
  connect?: (url: string) => WebSocketLike | Promise<WebSocketLike>;
  /** Called each time a connection closes (or is dropped by the heartbeat). */
  onClose?: () => void;
  /**
   * Reopen the change feed when the connection drops (default on): after `initialDelayMs` (default
   * 500), doubling up to `maxDelayMs` (default 30,000), until a connection has stayed open for ten seconds
   * or the feed is closed. `false` leaves a dropped feed closed until the next request opens a new connection.
   */
  reconnect?: false | { initialDelayMs?: number; maxDelayMs?: number };
  /**
   * Ping the server this often while connected (default 25,000 ms; `0` turns it off), and drop a
   * connection that hasn't answered anything for twice as long — what a proxy or a sleeping laptop
   * leaves behind looks open but delivers nothing. A dropped connection reconnects (`reconnect`).
   */
  heartbeatMs?: number;
  /**
   * Called each time the change feed is back after a drop. Changes made while it was down are not
   * replayed: refetch what the app shows (or `liveQuery`'s `refetch()`) here.
   */
  onReconnect?: () => void;
}

interface ResponseMessage {
  type: "response";
  id: number;
  response: WireResponse;
}
interface EventMessage {
  type: "event";
  event: unknown;
  /** The event's position in the subscription, sent back as `resume` after a reconnect. */
  id?: string;
}

/**
 * WebSocket client transport (ARCHITECTURE.md §10): a duplex alternative to the HTTP+SSE transport
 * implementing the same `Transport` contract. Request/response messages are correlated by id over
 * the single connection; server-pushed `event` messages drive the change feed. Lazily connects on
 * first use and works with the global `WebSocket` (browser, Node ≥ 22) or an injected one.
 */
export class WebSocketTransport implements Transport {
  private socket: WebSocketLike | null = null;
  private connecting: Promise<WebSocketLike> | null = null;
  private nextId = 0;
  private readonly pending = new Map<
    number,
    { resolve: (response: WireResponse) => void; reject: (error: Error) => void }
  >();
  private readonly listeners = new Set<(event: unknown) => void>();

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = 0;
  /** When the connection in use opened. */
  private openedAt = 0;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private lastHeard = 0;
  /** The server on this connection answers pings. */
  private pongSeen = false;
  /** Set by `close()`: no reconnect after the caller closed the transport. */
  private closed = false;
  /** A connection was lost while the feed was open, so the next one that opens is a reconnect. */
  private lostFeed = false;

  constructor(
    private readonly url: string,
    private readonly options: WebSocketTransportOptions = {}
  ) {}

  async request(op: WireRequest, _ctx: Context): Promise<WireResponse> {
    const socket = await this.connect();
    const id = this.nextId++;
    return new Promise<WireResponse>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ type: "request", id, op }));
    });
  }

  /** Reject every in-flight request — the socket closed or errored, so their replies will never come. */
  private failAllPending(reason: string): void {
    if (this.pending.size === 0) return;
    const error = new Error(reason);
    const waiters = [...this.pending.values()];
    this.pending.clear();
    for (const { reject } of waiters) reject(error);
  }

  /** The advertisement the change feed was opened with, re-sent on every new socket. */
  private feedSchema: WireRequest["schema"];

  subscribe(op: WireRequest, onEvent: (event: unknown) => void, _ctx: Context): WireUnsubscribe {
    this.listeners.add(onEvent);
    // A versioned server pushes events only once this client's schema advertisement is accepted: send
    // it now, and again on every new socket (see `connect`), or a reconnect would end the feed.
    this.feedSchema = op.schema;
    if (this.socket && this.socket.readyState === OPEN) this.sendSubscribe(this.socket);
    else void this.connect().catch(() => {});
    return () => {
      this.listeners.delete(onEvent);
      if (this.listeners.size === 0) this.cancelReconnect();
    };
  }

  private sendSubscribe(socket: WebSocketLike): void {
    // `resume`: the last event delivered, so a server that kept the subscription replays what was missed.
    if (!this.feedSchema && !this.lastEventId) return;
    socket.send(JSON.stringify({ type: "subscribe", schema: this.feedSchema, ...(this.lastEventId ? { resume: this.lastEventId } : {}) }));
  }

  /** The id of the last change event delivered (`resume`). */
  private lastEventId: string | undefined;
  /** After a reconnect that asked to resume: `onReconnect` waits for the server's answer (or its absence). */
  private awaitingResume: ReturnType<typeof setTimeout> | null = null;

  private reconnected(): void {
    try {
      this.options.onReconnect?.();
    } catch {
      // the app's callback must not break the connection
    }
  }

  close(): void {
    this.closed = true;
    if (this.awaitingResume) clearTimeout(this.awaitingResume);
    this.awaitingResume = null;
    this.cancelReconnect();
    this.stopHeartbeat();
    this.socket?.close();
    this.socket = null;
    this.connecting = null;
    this.failAllPending("WebSocket transport closed");
  }

  /** Sockets already handled as lost (by the heartbeat or their close event): handled once. */
  private readonly dropped = new WeakSet<WebSocketLike>();

  /** A connection is gone: forget it, fail what waited on it, and reconnect an open feed. */
  private lost(socket: WebSocketLike, reason?: unknown): void {
    if (this.dropped.has(socket)) return;
    this.dropped.add(socket);
    // One that stayed up a while starts the backoff over. One closed at once (by a server that refuses this
    // client only then) keeps backing off, or it would be reopened twice a second for good.
    if (this.socket === socket && Date.now() - this.openedAt > 10_000) this.reconnectDelay = 0;
    if (this.socket === socket || this.socket === null) {
      this.socket = null;
      this.connecting = null;
    }
    this.stopHeartbeat();
    this.failAllPending(closedFor(reason));
    try {
      this.options.onClose?.();
    } catch {
      // the app's callback must not stop the reconnect
    }
    if (this.listeners.size > 0 && !this.closed) {
      this.lostFeed = true;
      this.scheduleReconnect();
    }
  }

  private cancelReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectDelay = 0;
  }

  /** After a drop, while a feed is open: try again, after a delay that grows until a connection has stayed up. */
  private scheduleReconnect(): void {
    const options = this.options.reconnect;
    if (options === false || this.closed || this.listeners.size === 0 || this.reconnectTimer) return;
    const initial = options?.initialDelayMs ?? 500;
    const max = options?.maxDelayMs ?? 30_000;
    this.reconnectDelay = this.reconnectDelay ? Math.min(this.reconnectDelay * 2, max) : initial;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch(() => this.scheduleReconnect());
    }, this.reconnectDelay);
  }

  private startHeartbeat(socket: WebSocketLike): void {
    const every = this.options.heartbeatMs ?? 25_000;
    this.stopHeartbeat();
    if (!(every > 0)) return;
    this.lastHeard = Date.now();
    this.pongSeen = false;
    this.heartbeat = setInterval(() => {
      if (this.socket !== socket) return this.stopHeartbeat();
      // Only a server that has answered a ping before is expected to (one older than the heartbeat
      // ignores it): until then, silence proves nothing.
      if (this.pongSeen && Date.now() - this.lastHeard > every * 2) {
        // Silent for two beats: dead, whatever its readyState says. Its close event may take as long as
        // the closing handshake does (a half-open connection never answers), so it is lost now.
        this.lost(socket);
        socket.close();
        return;
      }
      try {
        socket.send(JSON.stringify({ type: "ping" }));
      } catch {
        socket.close();
      }
    }, every);
    // A heartbeat must never keep a Node process alive on its own.
    (this.heartbeat as { unref?: () => void }).unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private connect(): Promise<WebSocketLike> {
    if (this.socket && this.socket.readyState === OPEN) return Promise.resolve(this.socket);
    if (this.connecting) return this.connecting;

    let made: WebSocketLike | Promise<WebSocketLike>;
    if (this.options.connect) {
      try {
        made = this.options.connect(this.url);
      } catch (error) {
        return Promise.reject(error);
      }
    } else {
      const Ctor = this.options.WebSocket ?? (globalThis as { WebSocket?: WebSocketCtor }).WebSocket;
      if (!Ctor) throw new Error("No WebSocket implementation available; pass options.WebSocket or options.connect.");
      made = new Ctor(this.url);
    }
    // A socket in hand is wired up at once, before any of its events can fire; a factory's promise
    // when it resolves.
    const connecting: Promise<WebSocketLike> =
      typeof (made as Promise<WebSocketLike>).then === "function"
        ? (made as Promise<WebSocketLike>).then(
            (socket) => new Promise<WebSocketLike>((resolve, reject) => this.attach(socket, resolve, reject)),
            (error: unknown) => {
              if (this.connecting === connecting) this.connecting = null;
              this.failAllPending("WebSocket connection failed");
              throw error;
            }
          )
        : new Promise<WebSocketLike>((resolve, reject) => this.attach(made as WebSocketLike, resolve, reject));
    this.connecting = connecting;
    return connecting;
  }

  /** Wire a new socket up; `resolve` once it is open (it may already be, from a `connect` factory). */
  private attach(socket: WebSocketLike, resolve: (socket: WebSocketLike) => void, reject: (error: Error) => void): void {
    let settled = false;
    const opened = () => {
      if (settled) return;
      settled = true;
      this.socket = socket;
      this.openedAt = Date.now();
      this.startHeartbeat(socket);
      const resuming = !!this.lastEventId;
      if (this.listeners.size > 0) this.sendSubscribe(socket);
      if (this.lostFeed && this.listeners.size > 0) {
        this.lostFeed = false;
        // Asked to resume: the server's `subscribed` answer says whether anything was missed. A server
        // that doesn't answer (an older one) can't have resumed: the app refetches as before.
        if (resuming) {
          if (this.awaitingResume) clearTimeout(this.awaitingResume);
          this.awaitingResume = setTimeout(() => {
            this.awaitingResume = null;
            this.reconnected();
          }, 3_000);
          (this.awaitingResume as { unref?: () => void }).unref?.();
        } else this.reconnected();
      }
      resolve(socket);
    };
    socket.addEventListener("open", opened);
    socket.addEventListener("error", () => {
      if (!settled) {
        settled = true;
        this.connecting = null;
        reject(new Error("WebSocket connection failed"));
      }
      this.failAllPending("WebSocket connection error");
    });
    socket.addEventListener("message", (event) => this.handleMessage(String(event.data ?? "")));
    socket.addEventListener("close", (event) => {
      const reason = (event as { reason?: unknown } | undefined)?.reason; // (a socket of the application's own may tell nothing)
      if (!settled) {
        settled = true;
        reject(new Error(closedFor(reason)));
      }
      this.lost(socket, reason);
    });
    if (socket.readyState === OPEN) opened();
  }

  private handleMessage(data: string): void {
    this.lastHeard = Date.now();
    let message: ResponseMessage | EventMessage;
    try {
      message = JSON.parse(data) as ResponseMessage | EventMessage;
    } catch {
      return; // a malformed server frame must not throw out of the socket's message handler
    }
    if (typeof message !== "object" || message === null) return;
    if ((message as { type?: string }).type === "pong") {
      this.pongSeen = true;
      return;
    }
    if (message.type === "response") {
      const entry = this.pending.get(message.id);
      if (entry) {
        this.pending.delete(message.id);
        entry.resolve(message.response);
      }
    } else if (message.type === "event") {
      deliverEvent(message.event, this.listeners);
      if (message.id && typeof message.id === "string") this.lastEventId = message.id;
    } else if ((message as { type?: string }).type === "subscribed" && this.awaitingResume) {
      clearTimeout(this.awaitingResume);
      this.awaitingResume = null;
      if (!(message as { resumed?: boolean }).resumed) this.reconnected();
    }
  }
}

/** What the requests under way fail with. A server that sends its client away says why, and nobody else hears that. */
const closedFor = (reason: unknown): string => `WebSocket connection closed${typeof reason === "string" && reason ? `: ${reason}` : ""}`;
