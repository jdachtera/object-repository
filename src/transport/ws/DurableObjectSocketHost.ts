import type { ChangeEvent } from "../../core/Backend.ts";
import type { SchemaAdvertisement } from "../../core/schema.ts";
import type { TransportAdapter, WireError } from "../../core/Transport.ts";
import type { Context } from "../../core/types.ts";
import { SYSTEM_CONTEXT } from "../../core/types.ts";
import { generateUuid } from "../../core/uuid.ts";
import { CHANGES, INTERNAL, subscribeSafely, tell } from "../answer.ts";
import { foreignUpgrade, type AllowedOrigins } from "../crossSite.ts";
import { Connection, endFeed, replaceFeed, type ConnectionLimits, type Feed } from "../connection.ts";
import { errorFrame, eventFrame, isPing, replyToFrame, subscribeMessage, subscribedFrame } from "./frames.ts";

/**
 * The server socket as the Workers hibernation API hands it out. Structural, so the library needs
 * neither `@cloudflare/workers-types` nor a runtime dependency; workerd's `WebSocket` satisfies it.
 */
export interface HibernatableSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
  /** Where the runtime tells it, a client that doesn't read is noticed (`maxFeedBacklogBytes`). */
  readonly bufferedAmount?: number;
}

/** The slice of `DurableObjectState` the host uses. */
export interface DurableObjectStateLike<S extends HibernatableSocket> {
  acceptWebSocket(socket: S, tags?: string[]): void;
  getWebSockets(tag?: string): S[];
}

/** Workers' `WebSocketPair`: index 0 goes back to the client, index 1 is the server end. */
type WebSocketPairCtor<S> = new () => { 0: unknown; 1: S };

export interface DurableObjectSocketHostOptions extends ConnectionLimits {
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
   * Gate for events handed to `publish()`: whether `ctx` may see the record. Feed events from the adapter
   * are already filtered by any `PolicyBackend` below it; published events bypass the backend, so this is
   * the only thing to choose their readers. (The fields the policy hides from a reader are taken out all
   * the same.) Defaults to delivering every published event to every socket.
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
  /** Applications read it to find a user's sockets (docs/durable-object-host.md). */
  ctx: Context;
  /** The schema advertisement of the socket's last `subscribe` frame; judged again on every wake. */
  schema?: SchemaAdvertisement;
}

/** What the host holds of a socket while the object is awake. */
interface Client {
  connection: Connection;
  /** The change-feed subscription, opened in the socket's own context. */
  feed: Feed | null;
  /** Where the feed's events go. */
  deliver: (event: unknown, id?: string) => void;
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
  /** By socket id. */
  private readonly clients = new Map<string, Client>();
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
    const refusal = this.foreign(header);
    if (refusal) return new Response(refusal, { status: 403 });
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
    const data = typeof message === "string" ? message : new TextDecoder().decode(message);
    // The runtime can't be told to leave a socket unread, so frames wait here for their turn, and a client
    // that sends far more than is served in time is cut.
    const { connection } = this.clientOf(socket, attachment.id);
    await new Promise<void>((done) => connection.receive(data, isPing(data), done));
  }

  /** Serve one frame, in its turn. */
  private async serve(socket: S, client: Client, data: string): Promise<void> {
    const attachment = this.attachmentOf(socket);
    if (!attachment) return;
    const { connection } = client;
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
        endFeed(client.feed);
        client.feed = null;
        connection.send(errorFrame(refusal));
        return;
      }
      connection.send(subscribedFrame(this.ensureFeed(socket, client, subscribe.resume)));
      return;
    }
    this.tryFeed(socket, client);
    const reply = await replyToFrame(this.adapter, data, attachment.ctx);
    if (reply !== null) connection.send(reply); // dropped where the socket closed meanwhile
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
   * D1 and notified the Durable Object) to every connected socket that `options.visible` allows. As with
   * the feed, models the adapter doesn't expose aren't told of, and a reader doesn't get the fields the
   * policy hides from it.
   */
  publish(events: readonly ChangeEvent[]): void {
    for (const socket of this.state.getWebSockets()) {
      const attachment = this.attachmentOf(socket);
      if (!attachment || this.refusal(attachment.schema)) continue; // a refused subscriber gets no events
      const connection = this.clients.get(attachment.id)?.connection;
      if (!connection) continue; // closed, though the runtime may still list it
      for (const event of events) {
        const told = this.published(event, attachment.ctx);
        if (told && !connection.event(eventFrame(told))) break;
      }
    }
  }

  /** What `ctx` gets of a published event; nothing if one of the policy's rules throws, as in the feed. */
  private published(event: ChangeEvent, ctx: Context): unknown {
    if (this.options.visible && !this.options.visible(event, ctx)) return null;
    try {
      // An adapter of the application's own may not say; the library's own models are nobody's business.
      return this.adapter.published ? this.adapter.published(event, ctx) : event.model.startsWith("_") ? null : event;
    } catch {
      return null;
    }
  }

  /** Drop every change-feed subscription (for tests and for a Durable Object being torn down). */
  dispose(): void {
    for (const { feed } of this.clients.values()) feed?.();
    this.clients.clear();
  }

  /**
   * The adapter's verdict on a subscriber's schema advertisement (`null`: admitted). A feed carries the
   * same records a query returns, so a client refused on requests must not keep receiving events.
   */
  private refusal(schema: SchemaAdvertisement | undefined): WireError | null {
    return this.adapter.admitSubscriber?.(schema) ?? null;
  }

  /** `ensureFeed` where nobody asked for the feed: one socket whose feed fails must not cost the others theirs on a wake. */
  private tryFeed(socket: S, client?: Client): void {
    try {
      this.ensureFeed(socket, client);
    } catch (error) {
      tell(this.adapter, error, CHANGES, this.attachmentOf(socket)?.ctx ?? SYSTEM_CONTEXT);
    }
  }

  /** Open the socket's feed if it has none; resolves whether it resumed the subscription `resume` names. */
  private ensureFeed(socket: S, client?: Client, resume?: string): boolean {
    const attachment = this.attachmentOf(socket);
    if (!attachment) return false;
    client ??= this.clientOf(socket, attachment.id);
    if (client.feed && !resume) return false;
    if (this.clients.get(attachment.id) !== client) return false; // its frame waited until the socket was gone
    if (this.refusal(attachment.schema)) return false; // not admitted (yet): a `subscribe` frame may admit it
    client.feed = replaceFeed(this.adapter, client.feed, client.deliver, attachment.ctx, resume);
    return !!client.feed?.resumed;
  }

  private clientOf(socket: S, id: string): Client {
    const known = this.clients.get(id);
    if (known) return known;
    const connection = new Connection(
      {
        write: (frame) => socket.send(frame),
        unsent: () => socket.bufferedAmount,
        end: () => this.safeClose(socket, 1008, "Too far behind.")
      },
      this.options
    );
    const client: Client = {
      connection,
      feed: null,
      deliver: (event, eventId) => {
        if (connection.event(eventFrame(event, eventId))) return;
        // A failed send means the socket is gone without a close event reaching us yet; stop feeding it.
        client.feed?.();
        client.feed = null;
      }
    };
    connection.open((data) =>
      this.serve(socket, client, data).catch((error) => {
        tell(this.adapter, error, CHANGES, this.attachmentOf(socket)?.ctx ?? SYSTEM_CONTEXT);
        connection.send(errorFrame(INTERNAL));
      })
    );
    this.clients.set(id, client);
    return client;
  }

  private drop(socket: S): void {
    const id = this.attachmentOf(socket)?.id;
    const client = id === undefined ? undefined : this.clients.get(id);
    if (!client) return;
    this.clients.delete(id!);
    client.feed?.();
    client.feed = null;
    client.connection.leave();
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

  private safeClose(socket: S, code: number, reason: string): void {
    try {
      socket.close(code, reason);
    } catch {
      // already closed
    }
  }
}
