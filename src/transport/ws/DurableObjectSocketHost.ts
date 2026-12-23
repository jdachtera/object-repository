import type { ChangeEvent, Unsubscribe } from "../../core/Backend.ts";
import type { SchemaAdvertisement } from "../../core/schema.ts";
import type { TransportAdapter, WireError } from "../../core/Transport.ts";
import type { Context } from "../../core/types.ts";
import { SYSTEM_CONTEXT } from "../../core/types.ts";
import { generateUuid } from "../../core/uuid.ts";
import { CHANGES, INTERNAL, subscribeSafely, tell } from "../answer.ts";
import { FOREIGN_ORIGIN, foreignUpgrade, type AllowedOrigins } from "../crossSite.ts";
import { errorFrame, eventFrame, replyToFrame, subscribeMessage, subscribedFrame } from "./frames.ts";

/**
 * The server socket as the Workers hibernation API hands it out. Structural, so the library needs
 * neither `@cloudflare/workers-types` nor a runtime dependency; workerd's `WebSocket` satisfies it.
 */
export interface HibernatableSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
}

/** The slice of `DurableObjectState` the host uses. */
export interface DurableObjectStateLike<S extends HibernatableSocket> {
  acceptWebSocket(socket: S, tags?: string[]): void;
  getWebSockets(tag?: string): S[];
}

/** Workers' `WebSocketPair`: index 0 goes back to the client, index 1 is the server end. */
type WebSocketPairCtor<S> = new () => { 0: unknown; 1: S };

export interface DurableObjectSocketHostOptions {
  /**
   * Resolve the connection's context from the upgrade request (the authentication seam, as on the
   * `ws` host). A throw rejects the upgrade with 401. Defaults to the anonymous `SYSTEM_CONTEXT`.
   */
  context?: (request: Request) => Context | Promise<Context>;
  /**
   * The other origins whose pages may connect with the user's cookie, as on the `ws` host: `upgrade()` answers any
   * other 403, before `context` runs.
   */
  allowedOrigins?: AllowedOrigins;
  /**
   * Gate for events handed to `publish()`. Feed events from the adapter are already filtered by any
   * `PolicyBackend` below it; published events bypass the backend, so this is their only filter.
   * Defaults to delivering every published event to every socket.
   */
  visible?: (event: ChangeEvent, ctx: Context) => boolean;
  /** `WebSocketPair` constructor; defaults to the Workers global. Inject it in tests. */
  WebSocketPair?: WebSocketPairCtor<HibernatableSocket>;
}

/**
 * What the host stores on each socket. It must live on the socket, not in this object: hibernation
 * evicts the Durable Object from memory while its sockets stay open, so anything held here is gone
 * when the next message wakes it. Kept small: workerd caps an attachment at a few KB.
 */
interface Attachment {
  host: "object-repository";
  id: string;
  ctx: Context;
  /** The schema advertisement of the socket's last `subscribe` frame; judged again on every wake. */
  schema?: SchemaAdvertisement;
}

// Only 1000 and the application range may be passed to `close()`; 1005/1006 etc. throw.
const closeCodeFor = (code: number): number => (code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000);

/**
 * Runs the server side of `WebSocketTransport` inside a Cloudflare Durable Object using the
 * hibernation API (`state.acceptWebSocket`), so idle connections cost nothing. Construct it in the
 * Durable Object's constructor and forward the socket handlers:
 *
 * ```ts
 * export class Room {
 *   private host: DurableObjectSocketHost<WebSocket>;
 *   constructor(state: DurableObjectState, env: Env) {
 *     this.host = new DurableObjectSocketHost(state, new BackendAdapter(backendFor(env)), { context: auth });
 *   }
 *   fetch(request: Request) { return this.host.upgrade(request); }
 *   webSocketMessage(ws: WebSocket, msg: string | ArrayBuffer) { return this.host.webSocketMessage(ws, msg); }
 *   webSocketClose(ws: WebSocket, code: number, reason: string) { this.host.webSocketClose(ws, code, reason); }
 *   webSocketError(ws: WebSocket) { this.host.webSocketError(ws); }
 * }
 * ```
 *
 * Hibernation-safe by construction: no listener is attached to a socket. Each socket's identity and
 * context ride its attachment, and the per-socket change-feed subscriptions (which do live in
 * memory) are rebuilt from `state.getWebSockets()` whenever the host is constructed, i.e. on every
 * wake. The feed only sees writes made through this object's backend; writes made elsewhere (another
 * Worker writing the same D1) reach the sockets through `publish()`.
 */
export class DurableObjectSocketHost<S extends HibernatableSocket> {
  /** Change-feed subscription per socket id, so each socket gets the events its own context may see. */
  private readonly feeds = new Map<string, Unsubscribe>();
  private readonly foreign: ReturnType<typeof foreignUpgrade>;

  constructor(
    private readonly state: DurableObjectStateLike<S>,
    private readonly adapter: TransportAdapter,
    private readonly options: DurableObjectSocketHostOptions = {}
  ) {
    this.foreign = foreignUpgrade(options.allowedOrigins);
    for (const socket of state.getWebSockets()) this.tryFeed(socket);
  }

  /** Handle the Durable Object's `fetch`: authenticate, accept a hibernatable socket, answer 101. */
  async upgrade(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade.", { status: 426, headers: { Upgrade: "websocket" } });
    }
    const header = (name: string) => request.headers.get(name) ?? (name === "host" ? new URL(request.url).host : null);
    if (this.foreign(header)) return new Response(FOREIGN_ORIGIN, { status: 403 });
    let ctx: Context;
    try {
      ctx = await (this.options.context ?? ((): Context => SYSTEM_CONTEXT))(request);
    } catch {
      // Never fall back to a default context for a connection we failed to authenticate.
      return new Response("Unauthorized", { status: 401 });
    }
    const Pair =
      this.options.WebSocketPair ?? (globalThis as { WebSocketPair?: WebSocketPairCtor<HibernatableSocket> }).WebSocketPair;
    if (!Pair) throw new Error("No WebSocketPair available; run inside workerd or pass options.WebSocketPair.");
    const pair = new Pair();
    this.accept(pair[1] as S, ctx);
    // `webSocket` is a Workers-only ResponseInit field; status 101 is only constructible there too.
    return new Response(null, { status: 101, webSocket: pair[0] } as ResponseInit);
  }

  /**
   * Accept an already-created server socket under `ctx`, for callers that build the pair themselves. They also
   * judge its request themselves: whom it is from and, if a cookie says so, its `Origin` (`allowedOrigins`).
   */
  accept(socket: S, ctx: Context): void {
    this.state.acceptWebSocket(socket);
    socket.serializeAttachment({ host: "object-repository", id: generateUuid(), ctx } satisfies Attachment);
    this.tryFeed(socket);
  }

  /** Forward of the Durable Object's `webSocketMessage`. Never rejects. */
  async webSocketMessage(socket: S, message: string | ArrayBuffer): Promise<void> {
    const attachment = this.attachmentOf(socket);
    if (!attachment) {
      // Not accepted through this host, so there is no authenticated context to run it under.
      this.safeClose(socket, 1008, "Unknown connection.");
      return;
    }
    try {
      await this.receive(socket, attachment, message);
    } catch (error) {
      tell(this.adapter, error, CHANGES, attachment.ctx);
      this.trySend(socket, errorFrame(INTERNAL));
    }
  }

  private async receive(socket: S, attachment: Attachment, message: string | ArrayBuffer): Promise<void> {
    const data = typeof message === "string" ? message : new TextDecoder().decode(message);
    const subscribe = subscribeMessage(data);
    if (subscribe) {
      // The client (re)opening its feed with its schema advertisement: judged afresh every time, as the
      // `ws` host does, and kept on the socket so a wake after hibernation judges the same one.
      const next: Attachment = { ...attachment };
      if (subscribe.schema === undefined) delete next.schema;
      else next.schema = subscribe.schema;
      try {
        socket.serializeAttachment(next);
      } catch {
        // too large to keep: judged now, and the feed is rebuilt from the old one after a wake
      }
      const refusal = this.refusal(subscribe.schema);
      if (refusal) {
        this.unsubscribe(attachment.id);
        this.trySend(socket, errorFrame(refusal));
        return;
      }
      if (subscribe.resume) this.unsubscribe(attachment.id); // the resumed feed replaces this one
      this.trySend(socket, subscribedFrame(this.ensureFeed(socket, subscribe.resume)));
      return;
    }
    this.tryFeed(socket);
    const reply = await replyToFrame(this.adapter, data, attachment.ctx);
    if (reply !== null) this.trySend(socket, reply); // dropped where the socket closed meanwhile
  }

  /** Forward of the Durable Object's `webSocketClose`. */
  webSocketClose(socket: S, code: number, reason: string): void {
    this.drop(socket);
    // Complete the closing handshake; runtimes that already auto-reply make this a no-op or a throw.
    this.safeClose(socket, closeCodeFor(code), reason);
  }

  /** Forward of the Durable Object's `webSocketError`. */
  webSocketError(socket: S): void {
    this.drop(socket);
  }

  /**
   * Push change events that did not come through this host's backend (e.g. a Pages Function wrote
   * D1 and notified the Durable Object) to every connected socket that `options.visible` allows.
   */
  publish(events: readonly ChangeEvent[]): void {
    for (const socket of this.state.getWebSockets()) {
      const attachment = this.attachmentOf(socket);
      if (!attachment || this.refusal(attachment.schema)) continue; // a refused subscriber gets no events
      for (const event of events) {
        if (this.options.visible && !this.options.visible(event, attachment.ctx)) continue;
        if (!this.trySend(socket, eventFrame(event))) break;
      }
    }
  }

  /** Drop every change-feed subscription (for tests and for a Durable Object being torn down). */
  dispose(): void {
    for (const unsubscribe of this.feeds.values()) unsubscribe();
    this.feeds.clear();
  }

  /**
   * The adapter's verdict on a subscriber's schema advertisement (`null`: admitted). A feed carries the
   * same records a query returns, so a client refused on requests must not keep receiving events.
   */
  private refusal(schema: SchemaAdvertisement | undefined): WireError | null {
    return this.adapter.admitSubscriber?.(schema) ?? null;
  }

  /** `ensureFeed` where nobody asked for the feed: one socket whose feed fails must not cost the others theirs on a wake. */
  private tryFeed(socket: S): void {
    try {
      this.ensureFeed(socket);
    } catch (error) {
      tell(this.adapter, error, CHANGES, this.attachmentOf(socket)?.ctx ?? SYSTEM_CONTEXT);
    }
  }

  /** Open the socket's feed if it has none; resolves whether it resumed the subscription `resume` names. */
  private ensureFeed(socket: S, resume?: string): boolean {
    const attachment = this.attachmentOf(socket);
    if (!attachment || this.feeds.has(attachment.id)) return false;
    if (this.refusal(attachment.schema)) return false; // not admitted (yet): a `subscribe` frame may admit it
    const { id } = attachment;
    const subscription = subscribeSafely(
      this.adapter,
      (event: unknown, eventId?: string) => {
        // A failed send means the socket is gone without a close event reaching us yet; stop feeding it.
        if (!this.trySend(socket, eventFrame(event, eventId))) this.unsubscribe(id);
      },
      attachment.ctx,
      resume
    );
    if (!subscription) return false;
    this.feeds.set(id, subscription);
    return !!subscription.resumed;
  }

  private drop(socket: S): void {
    const attachment = this.attachmentOf(socket);
    if (attachment) this.unsubscribe(attachment.id);
  }

  private unsubscribe(id: string): void {
    this.feeds.get(id)?.();
    this.feeds.delete(id);
  }

  private attachmentOf(socket: S): Attachment | null {
    let value: unknown;
    try {
      value = socket.deserializeAttachment();
    } catch {
      return null;
    }
    const candidate = value as Partial<Attachment> | null | undefined;
    if (candidate?.host !== "object-repository" || typeof candidate.id !== "string" || !candidate.ctx) return null;
    return candidate as Attachment;
  }

  private trySend(socket: S, data: string): boolean {
    try {
      socket.send(data);
      return true;
    } catch {
      return false;
    }
  }

  private safeClose(socket: S, code: number, reason: string): void {
    try {
      socket.close(code, reason);
    } catch {
      // already closed
    }
  }
}
