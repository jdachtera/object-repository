import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { WebSocketTransport } from "./ws/WebSocketTransport.js";
import { DurableObjectSocketHost, type HibernatableSocket, type DurableObjectSocketHostOptions } from "./ws/DurableObjectSocketHost.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { command, commandClient } from "./command.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { eq, gt } from "../expressions/builders.js";
import type { Backend, ChangeEvent } from "../core/Backend.ts";
import type { Context } from "../core/types.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { generateUuid } from "../core/uuid.js";
import type { TransportAdapter } from "../core/Transport.js";
import type { SyncTarget } from "../core/SyncTarget.js";
import { SyncTargetAdapter } from "./SyncTargetAdapter.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { RemoteSyncTarget } from "../sync/RemoteSyncTarget.js";
import { SyncBackend } from "../sync/SyncBackend.js";

/*
 * A fake Durable Object runtime: a socket pair whose server end follows the hibernation API
 * (attachments are JSON round-tripped, as workerd serializes them), a `state` that can "hibernate"
 * (every server socket object is replaced by a fresh one carrying only its attachment, and the host
 * is rebuilt), and a client end that `WebSocketTransport` can drive.
 */

type Listener = (event: { data?: unknown }) => void;

/** One connection; both ends route through it so hibernation can swap the server object. */
class Link {
  client?: FakeClient;
  server!: FakeServerSocket;
  closed = false;
  /** What the server sent before the client end was connected; workerd delivers it once it is. */
  early: string[] = [];
}

class FakeServerSocket implements HibernatableSocket {
  attachment: string | undefined;
  closedWith: { code?: number; reason?: string } | null = null;
  sent: string[] = [];
  failSends = false;

  constructor(readonly link: Link) {}

  send(data: string): void {
    if (this.failSends || this.link.closed) throw new Error("socket closed");
    this.sent.push(data);
    if (this.link.client) this.link.client.receive(data);
    else this.link.early.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
  }
  serializeAttachment(value: unknown): void {
    this.attachment = JSON.stringify(value);
  }
  deserializeAttachment(): unknown {
    return this.attachment === undefined ? null : JSON.parse(this.attachment);
  }
}

class FakeState {
  sockets: FakeServerSocket[] = [];
  acceptWebSocket(socket: FakeServerSocket): void {
    this.sockets.push(socket);
  }
  getWebSockets(): FakeServerSocket[] {
    return this.sockets.filter((s) => !s.link.closed);
  }
  /** Hibernation: in-memory objects are gone; each socket comes back as a new object with its attachment. */
  rehydrate(): void {
    this.sockets = this.sockets.map((old) => {
      const fresh = new FakeServerSocket(old.link);
      fresh.attachment = old.attachment;
      old.link.server = fresh;
      return fresh;
    });
  }
}

/** The Durable Object stand-in. `backend` outlives hibernation, like D1 would. */
class FakeRoom {
  readonly state = new FakeState();
  host: DurableObjectSocketHost<FakeServerSocket>;
  readonly Pair: new () => { 0: unknown; 1: FakeServerSocket };

  constructor(
    readonly adapter: TransportAdapter,
    private readonly options: DurableObjectSocketHostOptions = {}
  ) {
    this.Pair = class {
      0: Link;
      1: FakeServerSocket;
      constructor() {
        const link = new Link();
        link.server = new FakeServerSocket(link);
        this[0] = link;
        this[1] = link.server;
      }
    };
    this.host = this.build();
  }

  private build(): DurableObjectSocketHost<FakeServerSocket> {
    return new DurableObjectSocketHost(this.state, this.adapter, { ...this.options, WebSocketPair: this.Pair });
  }

  hibernate(): void {
    this.host.dispose(); // the evicted instance's in-memory subscriptions die with it
    this.state.rehydrate();
    this.host = this.build();
  }

  /** A `WebSocket` constructor for `WebSocketTransport` that dials this room through `upgrade()`. */
  dialer(): new (url: string) => FakeClient {
    const room = this;
    return function (url: string) {
      return new FakeClient(room, url);
    } as unknown as new (url: string) => FakeClient;
  }
}

class FakeClient {
  readyState = 0;
  private readonly listeners = new Map<string, Listener[]>();
  private link: Link | null = null;

  constructor(
    private readonly room: FakeRoom,
    url: string
  ) {
    const request = new Request(url, { headers: { Upgrade: "websocket" } });
    void room.host.upgrade(request).then((response) => {
      if (response.status !== 101) {
        this.emit("error", {});
        return;
      }
      this.link = (response as unknown as { webSocket: Link }).webSocket;
      this.link.client = this;
      this.readyState = 1;
      this.emit("open", {});
      for (const data of this.link.early.splice(0)) this.receive(data);
    });
  }

  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(data: string): void {
    void this.room.host.webSocketMessage(this.link!.server, data);
  }
  close(): void {
    const link = this.link!;
    void this.room.host.webSocketClose(link.server, 1000, "bye");
    link.closed = true;
    this.readyState = 3;
    this.emit("close", {});
  }
  receive(data: string): void {
    this.emit("message", { data });
  }
  private emit(type: string, event: { data?: unknown }): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

/** Node's `Response` refuses status 101 and has no `webSocket`; workerd's has both. */
class WorkersResponse {
  readonly status: number;
  readonly webSocket: unknown;
  constructor(_body: unknown, init: { status?: number; webSocket?: unknown } = {}) {
    this.status = init.status ?? 200;
    this.webSocket = init.webSocket;
  }
}

const identityFromUrl = (request: Request): Context => {
  const user = new URL(request.url).searchParams.get("user");
  if (!user) throw new Error("no user");
  return { identity: { id: user } };
};

const commands = {
  whoami: command({ handler: (_input: undefined, ctx: Context) => ctx.identity?.id ?? null })
};

function roomOver(backend: Backend, options: DurableObjectSocketHostOptions = {}): FakeRoom {
  return new FakeRoom(new BackendAdapter({ backend, models: null, commands }), { context: identityFromUrl, ...options });
}

function connect(room: FakeRoom, user: string): WebSocketTransport {
  return new WebSocketTransport(`http://room.test/?user=${user}`, { WebSocket: room.dialer() as never });
}

function listen(transport: WebSocketTransport): ChangeEvent[] {
  const events: ChangeEvent[] = [];
  transport.subscribe({ method: "changes", params: {} }, (event) => events.push(event as ChangeEvent), SYSTEM_CONTEXT);
  return events;
}

/** Wait until the transport's connection is open (the upgrade is async). */
async function opened(transport: WebSocketTransport): Promise<void> {
  await transport.request({ method: "handshake", params: { fingerprint: "x" } }, SYSTEM_CONTEXT);
}

async function write(backend: Backend, model: string, record: Record<string, unknown>): Promise<void> {
  backend.save(model, { uuid: generateUuid(), ...record } as never, SYSTEM_CONTEXT);
  await backend.persist(SYSTEM_CONTEXT);
}

beforeEach(() => {
  vi.stubGlobal("Response", WorkersResponse);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("DurableObjectSocketHost", () => {
  it("runs the full typed ORM over a hibernatable socket", async () => {
    const inner = new InMemoryBackend();
    const room = roomOver(inner);
    const transport = connect(room, "alice");
    const orm = new RepositoryManager({ backend: new RemoteBackend(transport, inner.capabilities) });
    const users = orm.define({ name: "User", properties: { name: text(), age: integer() } });

    users.save(users.createInstance({ name: "Peter", age: 35 }));
    users.save(users.createInstance({ name: "John", age: 40 }));
    await users.persist();

    expect(await users.all().list()).toHaveLength(2);
    expect((await users.all().filter(gt("age", 38)).list()).map((u) => u.name)).toEqual(["John"]);
    expect(room.state.sockets).toHaveLength(1);
  });

  it("runs each socket's requests under the context resolved at upgrade", async () => {
    const room = roomOver(new InMemoryBackend());
    const alice = commandClient<typeof commands>(connect(room, "alice"));
    const bob = commandClient<typeof commands>(connect(room, "bob"));
    expect(await alice.whoami(undefined)).toBe("alice");
    expect(await bob.whoami(undefined)).toBe("bob");
  });

  it("rejects a non-upgrade request (426) and a failed authentication (401) without accepting", async () => {
    const room = roomOver(new InMemoryBackend());
    expect((await room.host.upgrade(new Request("http://room.test/?user=a"))).status).toBe(426);
    const anonymous = new Request("http://room.test/", { headers: { Upgrade: "websocket" } });
    expect((await room.host.upgrade(anonymous)).status).toBe(401);
    expect(room.state.sockets).toHaveLength(0);
  });

  it("fails loudly outside workerd when no WebSocketPair exists", async () => {
    const host = new DurableObjectSocketHost(new FakeState(), new BackendAdapter({ backend: new InMemoryBackend(), models: null }));
    const request = new Request("http://room.test/", { headers: { Upgrade: "websocket" } });
    await expect(host.upgrade(request)).rejects.toThrow(/WebSocketPair/);
  });

  it("feeds only subscribers whose schema advertisement the server admits, across hibernation", async () => {
    const inner = new InMemoryBackend();
    const adapter = new BackendAdapter({ backend: inner, models: null, commands, schema: { schemaVersion: 3, minSupportedSchemaVersion: 2 } });
    const room = new FakeRoom(adapter, { context: identityFromUrl });
    const current = connect(room, "alice");
    const stale = connect(room, "bob");
    const currentEvents: ChangeEvent[] = [];
    const staleEvents: ChangeEvent[] = [];
    current.subscribe({ method: "changes", params: {}, schema: { schemaVersion: 3, minSupportedSchemaVersion: 2 } }, (e) => currentEvents.push(e as ChangeEvent), SYSTEM_CONTEXT);
    stale.subscribe({ method: "changes", params: {}, schema: { schemaVersion: 1, minSupportedSchemaVersion: 0 } }, (e) => staleEvents.push(e as ChangeEvent), SYSTEM_CONTEXT);
    await vi.waitFor(() => {
      expect(room.state.sockets).toHaveLength(2);
      expect(room.state.sockets.every((s) => s.attachment?.includes('"schema"'))).toBe(true);
    });
    // The refused one is told why, on its socket.
    expect(room.state.sockets.some((s) => s.sent.some((frame) => frame.includes('"type":"error"')))).toBe(true);

    await write(inner, "Note", { text: "one" });
    expect(currentEvents).toHaveLength(1);
    expect(staleEvents).toHaveLength(0);

    room.hibernate(); // the verdict rides the attachment, so a wake judges the same advertisement
    await write(inner, "Note", { text: "two" });
    room.host.publish([{ model: "Note", type: "saved", record: { uuid: "p", text: "published" } } as never]);
    expect(currentEvents).toHaveLength(3);
    expect(staleEvents).toHaveLength(0);
  });

  it("fans the change feed out per socket through the policy below the adapter", async () => {
    const inner = new InMemoryBackend();
    const ownerOnly = new PolicyBackend(inner, { read: (_model, ctx) => eq("owner", ctx.identity?.id ?? "") });
    const room = roomOver(ownerOnly);
    const alice = connect(room, "alice");
    const bob = connect(room, "bob");
    const aliceEvents = listen(alice);
    const bobEvents = listen(bob);
    await Promise.all([opened(alice), opened(bob)]);

    await write(inner, "Note", { owner: "alice" });
    await write(inner, "Note", { owner: "bob" });
    await write(inner, "Note", { owner: "alice" });

    await vi.waitFor(() => expect(aliceEvents).toHaveLength(2));
    expect(aliceEvents.every((e) => e.record?.owner === "alice")).toBe(true);
    expect(bobEvents.map((e) => e.record?.owner)).toEqual(["bob"]);
  });

  it("survives hibernation: context and feed come back from the attachment, without duplicates", async () => {
    const inner = new InMemoryBackend();
    const room = roomOver(inner);
    const transport = connect(room, "alice");
    const events = listen(transport);
    await opened(transport);

    room.hibernate();
    room.hibernate(); // twice: a rebuilt host must not leave the earlier subscriptions behind

    await write(inner, "Note", { text: "after wake" });
    await vi.waitFor(() => expect(events).toHaveLength(1));
    expect(events[0]).toMatchObject({ model: "Note", kind: "saved", record: { text: "after wake" } });
    expect(await commandClient<typeof commands>(transport).whoami(undefined)).toBe("alice");
  });

  it("wakes for everybody though one socket's advertisement, or its feed, can't be opened", async () => {
    // Every wake builds the host anew, from what each socket keeps: what threw there would throw on each.
    const inner = new InMemoryBackend();
    const served = new BackendAdapter({ backend: inner, models: null, fingerprint: "f", schema: { schemaVersion: 7 } });
    const heard: string[] = [];
    const adapter: TransportAdapter = {
      handle: served.handle.bind(served),
      admitSubscriber: served.admitSubscriber.bind(served),
      subscribe: (onEvent, ctx, resume) => {
        if (ctx.identity!.id === "bob") throw new Error("no feed for bob");
        return served.subscribe(onEvent as never, ctx, resume);
      },
      report: (error) => heard.push(String(error))
    };
    const room = new FakeRoom(adapter, { context: identityFromUrl });
    const schema = { schemaVersion: 7, fingerprint: "f" };
    const request = { method: "handshake", params: schema } as const;
    const mallory = connect(room, "mallory");
    const bob = connect(room, "bob");
    const alice = connect(room, "alice");
    for (const transport of [mallory, bob, alice]) await transport.request(request, SYSTEM_CONTEXT);
    const events: ChangeEvent[] = [];
    const poison = { schemaVersion: 7, fingerprint: { toString: 1 } } as never;
    mallory.subscribe({ method: "changes", params: {}, schema: poison }, () => {}, SYSTEM_CONTEXT);
    bob.subscribe({ method: "changes", params: {}, schema }, () => {}, SYSTEM_CONTEXT);
    alice.subscribe({ method: "changes", params: {}, schema }, (event) => events.push(event as ChangeEvent), SYSTEM_CONTEXT);

    room.hibernate();
    await write(inner, "Note", { text: "after wake" });
    expect(events).toHaveLength(1);
    expect(new Set(heard)).toEqual(new Set(["Error: no feed for bob"]));
    expect(await bob.request(request, SYSTEM_CONTEXT)).toMatchObject({ ok: true });
  });

  it("publishes out-of-band events to every socket the visibility gate allows", async () => {
    const room = roomOver(new InMemoryBackend(), { visible: (event, ctx) => event.record?.owner === ctx.identity?.id });
    const alice = connect(room, "alice");
    const bob = connect(room, "bob");
    const aliceEvents = listen(alice);
    const bobEvents = listen(bob);
    await Promise.all([opened(alice), opened(bob)]);

    room.host.publish([
      { model: "Note", uuid: "1", kind: "saved", record: { owner: "alice" } },
      { model: "Note", uuid: "2", kind: "saved", record: { owner: "bob" } }
    ]);
    expect(aliceEvents.map((e) => e.uuid)).toEqual(["1"]);
    expect(bobEvents.map((e) => e.uuid)).toEqual(["2"]);
  });

  it("publishes to everyone without a gate, and skips sockets it did not accept", async () => {
    const room = roomOver(new InMemoryBackend());
    const transport = connect(room, "alice");
    const events = listen(transport);
    await opened(transport);
    const stranger = new FakeServerSocket(new Link());
    room.state.acceptWebSocket(stranger);

    room.host.publish([{ model: "Note", uuid: "1", kind: "removed" }]);
    expect(events.map((e) => e.uuid)).toEqual(["1"]);
    expect(stranger.sent).toEqual([]);
  });

  it("stops feeding a socket once it closes, and completes the close with a legal code", async () => {
    const inner = new InMemoryBackend();
    const room = roomOver(inner);
    const transport = connect(room, "alice");
    await opened(transport);
    const server = room.state.sockets[0]!;

    room.host.webSocketClose(server, 1006, "abnormal");
    expect(server.closedWith).toEqual({ code: 1000, reason: "abnormal" });
    const before = server.sent.length;
    await write(inner, "Note", {});
    expect(server.sent).toHaveLength(before);
  });

  it("echoes an application close code", async () => {
    const room = roomOver(new InMemoryBackend());
    await opened(connect(room, "alice"));
    const server = room.state.sockets[0]!;
    room.host.webSocketClose(server, 4001, "kicked");
    expect(server.closedWith).toEqual({ code: 4001, reason: "kicked" });
  });

  it("stops feeding a socket after an error or a failed send", async () => {
    const inner = new InMemoryBackend();
    const room = roomOver(inner);
    const a = connect(room, "alice");
    const b = connect(room, "bob");
    await Promise.all([opened(a), opened(b)]);
    const [first, second] = room.state.sockets as [FakeServerSocket, FakeServerSocket];

    room.host.webSocketError(first);
    second.failSends = true;
    await write(inner, "Note", {});
    second.failSends = false;
    await write(inner, "Note", {});

    expect(first.sent.filter((f) => f.includes('"event"'))).toEqual([]);
    expect(second.sent.filter((f) => f.includes('"event"'))).toEqual([]);
  });

  it("ignores garbage frames, decodes binary frames, and closes sockets it never accepted", async () => {
    const room = roomOver(new InMemoryBackend());
    await opened(connect(room, "alice"));
    const server = room.state.sockets[0]!;
    const before = server.sent.length;

    await room.host.webSocketMessage(server, "not json");
    await room.host.webSocketMessage(server, JSON.stringify({ type: "hello" }));
    await room.host.webSocketMessage(server, JSON.stringify({ type: "request", id: 7, op: null }));
    expect(server.sent).toHaveLength(before);

    const frame = JSON.stringify({ type: "request", id: 9, op: { method: "command", params: { name: "whoami" } } });
    await room.host.webSocketMessage(server, new TextEncoder().encode(frame).buffer as ArrayBuffer);
    expect(JSON.parse(server.sent.at(-1)!)).toMatchObject({ id: 9, response: { ok: true, result: { value: "alice" } } });

    const stranger = new FakeServerSocket(new Link());
    stranger.deserializeAttachment = () => {
      throw new Error("no attachment");
    };
    await room.host.webSocketMessage(stranger, frame);
    expect(stranger.closedWith?.code).toBe(1008);
  });

  it("contains a structurally invalid request instead of rejecting the handler", async () => {
    const room = roomOver(new InMemoryBackend());
    await opened(connect(room, "alice"));
    const server = room.state.sockets[0]!;
    const throwing = new DurableObjectSocketHost(room.state, {
      handle: () => Promise.reject(new Error("boom")),
      subscribe: () => () => {}
    } as unknown as BackendAdapter);
    const frame = JSON.stringify({ type: "request", id: 1, op: { method: "query", params: {} } });
    await expect(throwing.webSocketMessage(server, frame)).resolves.toBeUndefined();
  });

  it("accepts with the anonymous context by default", async () => {
    const backend = new InMemoryBackend();
    const room = new FakeRoom(new BackendAdapter({ backend, models: null, commands }));
    const transport = new WebSocketTransport("http://room.test/", { WebSocket: room.dialer() as never });
    expect(await commandClient<typeof commands>(transport).whoami(undefined)).toBeNull();
  });
});

describe("DurableObjectSocketHost serving a SyncTargetAdapter", () => {
  /** A replica syncing through the room over its own socket. */
  function replica(room: FakeRoom, user: string) {
    const transport = connect(room, user);
    const sync = new SyncBackend({ local: new InMemoryBackend(), remote: new RemoteSyncTarget(transport), nodeId: user });
    const orm = new RepositoryManager({ backend: sync });
    const notes = orm.define({ name: "Note", properties: { body: text() } });
    return { transport, sync, notes };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  async function holds(r: ReturnType<typeof replica>, uuid: string, body: string): Promise<boolean> {
    for (let i = 0; i < 100; i++) {
      if ((await r.notes.all().filter(eq("uuid", uuid)).list())[0]?.body === body) return true;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return false;
  }

  it("tells a watching replica about a push, and about a write another Worker reports with notify()", async () => {
    const shared = new InMemorySyncTarget();
    // The room's view of the changelog doesn't see other Workers' pushes: they reach it through notify().
    const blind: SyncTarget = { pull: (c, x, o) => shared.pull(c, x, o), push: (c, x) => shared.push(c, x) };
    const adapter = new SyncTargetAdapter({ target: blind, models: null });
    const room = new FakeRoom(adapter, { context: identityFromUrl });

    const alice = replica(room, "alice");
    const bob = replica(room, "bob");
    const stop = bob.sync.watch(SYSTEM_CONTEXT);
    await settle();

    alice.notes.save(alice.notes.createInstance({ uuid: "n1", body: "over the room" }));
    await alice.notes.persist();
    await alice.sync.reconcile(SYSTEM_CONTEXT);
    expect(await holds(bob, "n1", "over the room")).toBe(true);

    // The Durable Object hibernates; the change feed comes back with the sockets.
    room.hibernate();
    const worker = new SyncBackend({ local: new InMemoryBackend(), remote: shared, nodeId: "worker" });
    const workerNotes = new RepositoryManager({ backend: worker }).define({ name: "Note", properties: { body: text() } });
    workerNotes.save(workerNotes.createInstance({ uuid: "n2", body: "from a Worker" }));
    await workerNotes.persist();
    await worker.reconcile(SYSTEM_CONTEXT);
    adapter.notify();
    expect(await holds(bob, "n2", "from a Worker")).toBe(true);

    stop();
    alice.transport.close();
    bob.transport.close();
  });
});

