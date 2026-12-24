/**
 * A change feed that drops resumes without a gap: the server keeps a dropped subscriber's session for a
 * while, and a reconnect that names the last event it got (`Last-Event-ID` over SSE, `resume` over a
 * WebSocket) receives what it missed, filtered by its own read policy, without `onReconnect` asking
 * the app to refetch. Too late, too far back, or as someone else, it starts over as before.
 */
import { describe, it, expect } from "vitest";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket as WsClient } from "ws";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { HttpTransport } from "./http/HttpTransport.js";
import { createRequestListener } from "./http/createRequestListener.js";
import { WebSocketTransport } from "./ws/WebSocketTransport.js";
import { attachWebSocketServer } from "./ws/attachWebSocketServer.js";
import { FeedSessions } from "./feedSessions.js";
import { eq } from "../expressions/builders.js";
import { SYSTEM_CONTEXT, type Context } from "../core/types.js";
import type { ChangeEvent } from "../core/Backend.js";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const ann: Context = { identity: { id: "ann" } };

/** A store whose read policy shows a context only its own notes. */
function setup(feedResume?: { windowMs?: number; maxEvents?: number }) {
  const store = new InMemoryBackend();
  const secured = new PolicyBackend(store, { read: (_model, ctx) => eq("owner", ctx.identity?.id ?? "-") });
  const adapter = new BackendAdapter({ backend: secured, models: null, ...(feedResume ? { feedResume } : {}) });
  const write = async (uuid: string, owner: string) => {
    store.save("Note", { uuid, owner }, SYSTEM_CONTEXT);
    await store.persist(SYSTEM_CONTEXT);
  };
  return { adapter, write };
}

describe("FeedSessions", () => {
  function sessions(windowMs = 1_000, maxEvents = 3) {
    const listeners = new Set<(event: ChangeEvent) => void>();
    const feeds = new FeedSessions((listener) => (listeners.add(listener), () => listeners.delete(listener)), { windowMs, maxEvents });
    const emit = (uuid: string) => listeners.forEach((listener) => listener({ model: "M", uuid, kind: "removed" }));
    return { feeds, emit, listeners };
  }

  it("replays what a dropped subscriber missed, for the same identity only, and only while kept", async () => {
    const { feeds, emit, listeners } = sessions();
    const got: Array<[string, string]> = [];
    const first = feeds.subscribe((event, id) => got.push([event.uuid, id]), ann);
    emit("a");
    first();
    emit("b");
    emit("c");
    const last = got[0]![1];
    expect(feeds.subscribe(() => {}, { identity: { id: "eve" } }, last).resumed).toBe(false); // someone else
    const again: string[] = [];
    const second = feeds.subscribe((event) => again.push(event.uuid), ann, last);
    expect(second.resumed).toBe(true);
    expect(again).toEqual(["b", "c"]);
    expect(feeds.subscribe(() => {}, ann, last).resumed).toBe(false); // held by a live transport
    second();
    for (const uuid of ["d", "e", "f", "g"]) emit(uuid); // past the 3 it keeps
    expect(feeds.subscribe(() => {}, ann, `${last.split(".")[0]}.3`).resumed).toBe(false);
    expect(feeds.subscribe(() => {}, ann, "nope.1").resumed).toBe(false);
    feeds.close();
    expect(listeners.size).toBe(0);
  });

  it("forgets a parked session after the window", async () => {
    const { feeds, emit, listeners } = sessions(20);
    let id = "";
    const sub = feeds.subscribe((_event, eventId) => (id = eventId), ann);
    emit("a");
    sub();
    await pause(60);
    expect(listeners.size).toBe(0);
    expect(feeds.subscribe(() => {}, ann, id).resumed).toBe(false);
    feeds.close();
  });
});

describe("a dropped feed goes on only in the context it was opened in", () => {
  /** Whether a feed opened as `first` is taken up again as `second`, and the contexts it listened with. */
  function reopened(first: unknown, second: unknown) {
    const asked: Array<{ ctx: unknown; listener: (event: ChangeEvent) => void }> = [];
    const feeds = new FeedSessions((listener, ctx) => (asked.push({ ctx, listener }), () => {}));
    let id = "";
    const drop = feeds.subscribe((_event, eventId) => (id = eventId), first as Context);
    asked[0]!.listener({ model: "M", uuid: "a", kind: "removed" });
    drop();
    const { resumed } = feeds.subscribe(() => {}, second as Context, id);
    feeds.close();
    return { resumed, asked };
  }
  const bob = { identity: { id: "bob", roles: ["editor", "admin"] }, scope: { tenant: "a", plan: { seats: 3, tags: ["x", null] } } };

  it("takes it up where identity and scope say the same, in whatever order, and listens as the new context from then on", () => {
    const same = { requestId: "2", scope: { plan: { tags: ["x", null], seats: 3 }, tenant: "a" }, identity: { roles: ["editor", "admin"], id: "bob" } };
    const { resumed, asked } = reopened({ requestId: "1", ...bob }, same);
    expect(resumed).toBe(true);
    expect(asked.at(-1)!.ctx).toBe(same);
    expect(reopened({ identity: null }, { identity: null }).resumed).toBe(true);
  });

  it.each<[string, unknown, unknown]>([
    ["another tenant", bob, { ...bob, scope: { ...bob.scope, tenant: "b" } }],
    ["no scope any more", bob, { identity: bob.identity }],
    ["a role less", bob, { ...bob, identity: { id: "bob", roles: ["editor"] } }],
    ["another field of the application's own", { ...bob, tenant: "a" }, { ...bob, tenant: "b" }],
    ["a value JSON has no word for", { ...bob, scope: { limit: null } }, { ...bob, scope: { limit: Infinity } }],
    ["a field that is there, but undefined", { ...bob, scope: {} }, { ...bob, scope: { tenant: undefined } }]
  ])("starts over with %s", (_name, first, second) => {
    expect(reopened(first, second).resumed).toBe(false);
  });

  it.each<[string, (tenant: string) => unknown]>([
    ["a Set", (tenant) => ({ tenants: new Set([tenant]) })],
    ["a Map", (tenant) => ({ tenants: new Map([[tenant, 1]]) })],
    ["a function", (tenant) => ({ sees: () => tenant })],
    ["a class's instance", (tenant) => ({ member: new (class { #tenant = tenant; get tenant() { return this.#tenant; } })() })],
    ["what a prototype holds", (tenant) => Object.create({ tenant }) as unknown],
    ["a symbol's field", (tenant) => ({ [Symbol.for("tenant")]: tenant })],
    ["a field that isn't enumerable", (tenant) => Object.defineProperty({}, "tenant", { value: tenant })]
  ])("starts over where the scope holds %s, which can't be compared", (_name, scope) => {
    expect(reopened({ ...bob, scope: scope("a") }, { ...bob, scope: scope("b") }).resumed).toBe(false);
  });

  it("does not follow a scope that holds itself", () => {
    const scope: Record<string, unknown> = {};
    scope.self = scope;
    expect(reopened({ ...bob, scope }, { ...bob, scope }).resumed).toBe(false);
  });

  /** A server whose user `u1` belongs to `tenant.of`, and what is written to it. */
  function moving() {
    const store = new InMemoryBackend();
    const secured = new PolicyBackend(store, { read: (_model, ctx) => eq("tenant", String(ctx.scope?.tenant)) });
    const adapter = new BackendAdapter({ backend: secured, models: null });
    const tenant = { of: "a" };
    const context = (): Context => ({ identity: { id: "u1" }, scope: { tenant: tenant.of } });
    const write = async (uuid: string, owner: string) => {
      store.save("Post", { uuid, tenant: owner }, SYSTEM_CONTEXT);
      await store.persist(SYSTEM_CONTEXT);
    };
    return { adapter, tenant, context, write };
  }

  it("over a WebSocket: a user moved to another tenant hears of the new one's records only, and is told to read again", async () => {
    const { adapter, tenant, context, write } = moving();
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    attachWebSocketServer(wss, adapter, { context });
    await new Promise<void>((resolve) => wss.on("listening", resolve));
    let reconnects = 0;
    const transport = new WebSocketTransport(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, {
      WebSocket: WsClient as never,
      reconnect: { initialDelayMs: 10 },
      onReconnect: () => reconnects++
    });
    const seen: string[] = [];
    transport.subscribe({ method: "changes", params: {} }, (event) => seen.push((event as ChangeEvent).uuid), SYSTEM_CONTEXT);
    try {
      await pause(80);
      await write("a1", "a");
      await pause(30);
      tenant.of = "b";
      for (const client of wss.clients) client.terminate(); // the application drops the user's connections
      await write("a2", "a");
      await pause(150);
      await write("a3", "a");
      await write("b1", "b");
      await pause(50);
      expect(seen).toEqual(["a1", "b1"]);
      expect(reconnects).toBe(1);
    } finally {
      transport.close();
      adapter.close();
      wss.close();
    }
  });

  it("over SSE, from the listener and from the fetch handler", async () => {
    const { createFetchHandler } = await import("./http/createFetchHandler.js");
    const { adapter, tenant, context, write } = moving();
    const server: Server = createServer(createRequestListener(adapter, { context }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const handler = createFetchHandler(adapter, { context });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/changes`;
    const open = async (get: (request: Request) => Promise<Response>, id = "") => {
      const gone = new AbortController();
      const response = await get(new Request(url, { headers: id ? { "last-event-id": id } : {}, signal: gone.signal }));
      const reader = response.body!.getReader();
      const read = async (until: string) => {
        let text = "";
        while (!text.includes(until)) text += new TextDecoder().decode((await reader.read()).value);
        return text;
      };
      return { read, close: () => gone.abort() };
    };
    try {
      for (const get of [fetch, handler]) {
        tenant.of = "a";
        const first = await open(get);
        await first.read(":ok");
        await write("first", "a");
        const id = /id: (\S+)/.exec(await first.read("first"))![1]!;
        first.close();
        tenant.of = "b";
        await pause(20);
        const again = await open(get, id);
        await write("theirs", "a");
        await write("ours", "b");
        const text = await again.read("ours");
        expect(text).toContain(":ok");
        expect(text).not.toContain("theirs");
        again.close();
      }
    } finally {
      adapter.close();
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("what a feed leaves behind", () => {
  /** Sessions over a store that reports how many listen to it, and hands every listener the event it is given. */
  function counted(options: ConstructorParameters<typeof FeedSessions>[1] = {}) {
    const listeners = new Map<object, { ctx: Context; listener: (event: ChangeEvent) => void }>();
    const feeds = new FeedSessions((listener, ctx) => {
      const key = {};
      listeners.set(key, { ctx, listener });
      return () => listeners.delete(key);
    }, options);
    const emit = (uuid: string, size = 0, to?: string) => {
      const event: ChangeEvent = { model: "M", uuid, kind: "saved", record: { uuid, body: "x".repeat(size) } };
      for (const { ctx, listener } of [...listeners.values()]) if (to === undefined || ctx.identity?.id === to) listener(event);
    };
    /** A feed of `ctx` that has seen one event: drops it, and can be asked for again. */
    const feed = (ctx: Context) => {
      let last = "";
      const drop = feeds.subscribe((_event, id) => (last = id), ctx);
      return { drop, again: (seen: string[] = []) => feeds.subscribe((event) => seen.push(event.uuid), ctx, last).resumed };
    };
    return { feeds, listeners, emit, feed };
  }
  const user = (id: string): Context => ({ identity: { id } });

  /** An adapter served over a WebSocket host, one raw client on it, and how many feeds the store has. */
  async function socket(options: Partial<ConstructorParameters<typeof BackendAdapter>[0]> = {}) {
    const store = new InMemoryBackend();
    let feeds = 0;
    const changes = store.changes.bind(store);
    store.changes = (listener, ctx) => {
      feeds++;
      const stop = changes(listener, ctx);
      return () => {
        feeds--;
        stop();
      };
    };
    const adapter = new BackendAdapter({ backend: store, models: null, ...options });
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    attachWebSocketServer(wss, adapter, { context: () => ann });
    await new Promise<void>((resolve) => wss.on("listening", resolve));
    const client = new WsClient(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`);
    const frames: Array<{ type: string; resumed?: boolean; id?: string; event?: ChangeEvent }> = [];
    client.on("message", (data) => frames.push(JSON.parse(String(data)) as never));
    await new Promise<void>((resolve) => client.on("open", () => resolve()));
    const write = async (uuid: string) => {
      store.save("Note", { uuid, owner: "ann" }, SYSTEM_CONTEXT);
      await store.persist(SYSTEM_CONTEXT);
      await pause(20);
    };
    const close = () => {
      client.terminate();
      adapter.close();
      wss.close();
    };
    return { client, frames, write, close, feeds: () => feeds };
  }

  it("a connection has one feed, however often it asks to resume one nobody knows", async () => {
    const { client, frames, write, close, feeds } = await socket();
    try {
      for (let i = 0; i < 50; i++) client.send(JSON.stringify({ type: "subscribe", resume: `x.${i}` }));
      await pause(50);
      expect(frames).toEqual(Array.from({ length: 50 }, () => ({ type: "subscribed", resumed: false })));
      expect(feeds()).toBe(1);
      await write("n1");
      expect(frames.filter((frame) => frame.type === "event").map((frame) => frame.event!.uuid)).toEqual(["n1"]);
    } finally {
      close();
    }
  });

  it("a connection that names its own feed keeps it", async () => {
    const { client, frames, write, close, feeds } = await socket();
    try {
      await pause(20);
      await write("n1");
      await write("n2");
      // Nothing is sent again, however often it asks: it has had it all on this very connection.
      for (let i = 0; i < 5; i++) client.send(JSON.stringify({ type: "subscribe", resume: frames[0]!.id }));
      await pause(30);
      expect(frames.slice(2)).toEqual(Array.from({ length: 5 }, () => ({ type: "subscribed", resumed: true })));
      expect(feeds()).toBe(1);
      await write("n3");
      expect(frames.filter((frame) => frame.type === "event").map((frame) => frame.event!.uuid)).toEqual(["n1", "n2", "n3"]);
    } finally {
      close();
    }
  });

  it("a subscriber the server refuses keeps none", async () => {
    const { client, close, feeds } = await socket({ schema: { schemaVersion: 2, minSupportedSchemaVersion: 2 } });
    try {
      for (let i = 0; i < 20; i++) for (const schemaVersion of [2, 1]) client.send(JSON.stringify({ type: "subscribe", schema: { schemaVersion } }));
      await pause(50);
      expect(feeds()).toBe(0);
    } finally {
      close();
    }
  });

  it("keeps a bounded number of dropped feeds for one caller, the last ones", () => {
    const { feeds, listeners, emit, feed } = counted();
    const eve = Array.from({ length: 200 }, () => feed(user("eve")));
    const other = feed(user("ann"));
    emit("a");
    other.drop();
    for (const each of eve) each.drop();
    expect(listeners.size).toBe(21);
    expect(eve[0]!.again()).toBe(false);
    expect(eve.at(-1)!.again()).toBe(true);
    expect(other.again()).toBe(true); // somebody else's is not touched
    feeds.close();
    expect(listeners.size).toBe(0);
  });

  it("keeps a bounded number in all, where nobody says who they are", () => {
    const { feeds, listeners, emit, feed } = counted({ maxDropped: 50 });
    const visitors = Array.from({ length: 200 }, () => feed(SYSTEM_CONTEXT));
    emit("a");
    for (const each of visitors) each.drop();
    expect(listeners.size).toBe(50);
    expect(visitors[149]!.again()).toBe(false);
    expect(visitors[150]!.again()).toBe(true);
    feeds.close();
  });

  it("makes room by giving up an anonymous one first: opening and dropping feeds costs a user nothing", () => {
    const { feeds, emit, feed } = counted({ maxDropped: 50 });
    const users = Array.from({ length: 10 }, (_, i) => feed(user(`u${i}`)));
    const visitors = Array.from({ length: 200 }, () => feed(SYSTEM_CONTEXT));
    emit("a");
    for (const { drop } of [...users, ...visitors]) drop();
    const late = feed(user("late"));
    emit("b");
    late.drop();
    expect(users.map(({ again }) => again())).not.toContain(false);
    expect(late.again()).toBe(true);
    feeds.close();
  });

  it("keeps nothing of a feed that can't be resumed: windowMs 0, or a context that can't be compared", () => {
    for (const [options, ctx] of [
      [{ windowMs: 0 }, ann],
      [{}, { identity: { id: "ann" }, scope: { tenants: new Set(["a"]) } }]
    ] as unknown as Array<[{ windowMs?: number }, Context]>) {
      const { feeds, listeners, emit } = counted(options);
      const drop = feeds.subscribe(() => {}, ctx);
      emit("a");
      drop();
      expect(listeners.size).toBe(0);
      feeds.close();
    }
  });

  it("keeps no more of a feed's history than maxBytes, and replays what it kept", () => {
    const { feeds, emit, listeners } = counted({ maxBytes: 10_000 });
    const got: string[] = [];
    const drop = feeds.subscribe((_event, id) => got.push(id), ann);
    for (let i = 0; i < 100; i++) emit(`e${i}`, 1_000);
    drop();
    expect(feeds.subscribe(() => {}, ann, got[80]).resumed).toBe(false); // 19 KB ago
    const replayed: string[] = [];
    const again = feeds.subscribe((event) => replayed.push(event.uuid), ann, got[93]);
    expect(again.resumed).toBe(true);
    expect(replayed).toEqual(["e94", "e95", "e96", "e97", "e98", "e99"]);
    // An event larger than all of it isn't kept: whoever got it goes on, whoever didn't starts over.
    emit("big", 50_000);
    emit("after", 10);
    again();
    expect(feeds.subscribe(() => {}, ann, `${got[0]!.split(".")[0]}.100`).resumed).toBe(false);
    expect(feeds.subscribe(() => {}, ann, `${got[0]!.split(".")[0]}.101`).resumed).toBe(true);
    feeds.close();
    expect(listeners.size).toBe(0);
  });

  it("looks once at what a record holds, though each of many readers has a copy of it without the fields hidden from them", () => {
    const { feeds, listeners, feed } = counted({ maxBytes: 10_000 });
    let written = 0;
    const list = { toJSON: () => (written++, "x".repeat(5_500)) };
    const saved = () => ({ model: "M", uuid: "a", kind: "saved", record: { uuid: "a", list } }) as unknown as ChangeEvent;
    const tell = () => {
      for (const { listener } of [...listeners.values()]) listener(saved());
    };
    const all = Array.from({ length: 100 }, (_, i) => feed(user(`u${i}`)));
    tell();
    expect(written).toBe(1);
    // It counts for each copy all the same: two are more than a feed keeps.
    for (const { drop } of all.slice(1)) drop();
    for (const { again } of all.slice(1)) again();
    all[0]!.drop();
    tell();
    tell();
    expect(all[0]!.again()).toBe(false);
    expect(written).toBe(1);
    feeds.close();
  });

  it("lets a write go through that a dropped feed can't keep", () => {
    const { feeds, listeners, feed } = counted();
    const dropped = feed(ann);
    for (const { listener } of listeners.values()) listener({ model: "M", uuid: "a", kind: "removed" });
    dropped.drop();
    const record: Record<string, unknown> = { uuid: "b" };
    record.self = record;
    for (const { listener } of [...listeners.values()]) expect(() => listener({ model: "M", uuid: "b", kind: "saved", record: record as never })).not.toThrow();
    expect(dropped.again()).toBe(false);
    feeds.close();
  });

  it("gives up a dropped feed that has outgrown what is kept, and stops listening for it", () => {
    const { feeds, emit, listeners, feed } = counted({ maxBytes: 10_000 });
    const dropped = feed(ann);
    emit("a");
    dropped.drop();
    emit("b", 6_000);
    expect(listeners.size).toBe(1);
    emit("c", 6_000);
    expect(listeners.size).toBe(0);
    expect(dropped.again()).toBe(false);
    feeds.close();
  });

  it("bounds what all feeds keep together, the oldest giving up theirs first", () => {
    const { feeds, emit, feed } = counted({ maxBytes: 10_000 });
    const all = Array.from({ length: 30 }, (_, i) => ({ id: `u${i}`, ...feed(user(`u${i}`)) }));
    emit("a");
    for (const { drop } of all) drop();
    for (const { id } of all) emit(`for ${id}`, 9_000, id); // 270 KB, of which 80 may be kept
    const resumed = all.map(({ again }) => again());
    expect(resumed.filter(Boolean)).toHaveLength(8);
    expect(resumed.slice(-8)).not.toContain(false);
    feeds.close();
  });

  it("counts an event that many feeds share once", () => {
    const { feeds, emit, feed } = counted({ maxBytes: 10_000 });
    const all = Array.from({ length: 100 }, (_, i) => feed(user(`u${i}`)));
    emit("a");
    for (const { drop } of all) drop();
    emit("b", 9_000);
    const seen: string[] = [];
    expect(all.map(({ again }) => again(seen))).not.toContain(false);
    expect(seen).toEqual(Array.from({ length: 100 }, () => "b"));
    feeds.close();
  });
});

describe("resuming over SSE", () => {
  it("delivers what it missed while the connection was down, policy-filtered, without onReconnect", async () => {
    const { adapter, write } = setup();
    const streams: ServerResponse[] = [];
    const listener = createRequestListener(adapter, { context: () => ann });
    const server: Server = createServer((req, res) => {
      if (req.url?.startsWith("/changes")) streams.push(res);
      listener(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let reconnects = 0;
    const transport = new HttpTransport(url, { reconnect: { initialDelayMs: 20 }, onReconnect: () => reconnects++ });
    const seen: string[] = [];
    const stop = transport.subscribe({ method: "changes", params: {} }, (event) => seen.push((event as ChangeEvent).uuid), SYSTEM_CONTEXT);
    try {
      await pause(100);
      await write("n1", "ann");
      await pause(50);
      streams[0]!.destroy(); // the connection drops
      await write("n2", "ann");
      await write("n3", "bob"); // not ann's: never delivered, not on replay either
      await write("n4", "ann");
      await pause(300);
      await write("n5", "ann");
      await pause(100);
      expect(seen).toEqual(["n1", "n2", "n4", "n5"]);
      expect(reconnects).toBe(0);
    } finally {
      stop();
      adapter.close();
      server.closeAllConnections();
      server.close();
    }
  });

  it("starts over, and asks the app to refetch, once the session is gone", async () => {
    const { adapter, write } = setup({ windowMs: 10 });
    const streams: ServerResponse[] = [];
    const listener = createRequestListener(adapter, { context: () => ann });
    const server: Server = createServer((req, res) => {
      if (req.url?.startsWith("/changes")) streams.push(res);
      listener(req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    let reconnects = 0;
    const transport = new HttpTransport(url, { reconnect: { initialDelayMs: 100 }, onReconnect: () => reconnects++ });
    const stop = transport.subscribe({ method: "changes", params: {} }, () => {}, SYSTEM_CONTEXT);
    try {
      await pause(100);
      await write("n1", "ann");
      await pause(50);
      streams[0]!.destroy();
      await pause(400);
      expect(reconnects).toBe(1);
    } finally {
      stop();
      adapter.close();
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("resuming over a WebSocket", () => {
  it("delivers what it missed while the socket was down, without onReconnect", async () => {
    const { adapter, write } = setup();
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    attachWebSocketServer(wss, adapter, { context: () => ann });
    await new Promise<void>((resolve) => wss.on("listening", resolve));
    let reconnects = 0;
    const transport = new WebSocketTransport(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, {
      WebSocket: WsClient as never,
      reconnect: { initialDelayMs: 20 },
      onReconnect: () => reconnects++
    });
    const seen: string[] = [];
    const stop = transport.subscribe({ method: "changes", params: {} }, (event) => seen.push((event as ChangeEvent).uuid), SYSTEM_CONTEXT);
    try {
      await pause(100);
      await write("n1", "ann");
      await pause(50);
      for (const client of wss.clients) client.terminate();
      await write("n2", "ann");
      await write("n3", "bob");
      await pause(300);
      await write("n4", "ann");
      await pause(100);
      // n1 may come twice: the new socket's own feed delivers events until the resume replaces it.
      expect([...new Set(seen)]).toEqual(["n1", "n2", "n4"]);
      expect(reconnects).toBe(0);
    } finally {
      stop();
      transport.close();
      adapter.close();
      wss.close();
    }
  });
});

describe("resuming through the fetch handler", () => {
  it("answers Last-Event-ID with :resumed and the missed events", async () => {
    const { createFetchHandler } = await import("./http/createFetchHandler.js");
    const { adapter, write } = setup();
    const handler = createFetchHandler(adapter, { context: () => ann });
    const read = async (response: Response, until: (text: string) => boolean) => {
      const reader = response.body!.getReader();
      let text = "";
      while (!until(text)) text += new TextDecoder().decode((await reader.read()).value);
      await reader.cancel();
      return text;
    };
    const first = new AbortController();
    const opened = await handler(new Request("http://x/changes", { signal: first.signal }));
    await write("n1", "ann");
    const text = await read(opened, (t) => t.includes("n1"));
    first.abort();
    const id = /id: (\S+)/.exec(text)![1]!;
    await write("n2", "ann");
    const again = await handler(new Request("http://x/changes", { headers: { "last-event-id": id } }));
    const replay = await read(again, (t) => t.includes("n2"));
    expect(replay.startsWith(":resumed")).toBe(true);
    expect(replay).not.toContain('"n1"');
    adapter.close();
  });
});
