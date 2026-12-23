/**
 * Transport/sync hardening: the network seam must survive malformed input from an untrusted client
 * rather than crash, hang, leak, or poison shared state. Each test drives a real server/socket.
 */
import { describe, it, expect } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket as WsClient } from "ws";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { createRequestListener } from "./http/createRequestListener.js";
import { attachWebSocketServer } from "./ws/attachWebSocketServer.js";
import { SCHEMA_HEADER } from "../core/Transport.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { HttpTransport } from "./http/HttpTransport.js";
import { WebSocketTransport } from "./ws/WebSocketTransport.js";
import { HybridLogicalClock } from "../sync/hlc.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

describe("the change feed judges a subscriber's schema as a request would be judged", () => {
  const versioned = () =>
    new BackendAdapter({ backend: new InMemoryBackend(), models: null, schema: { schemaVersion: 7, minSupportedSchemaVersion: 7 } });

  it("refuses an SSE subscriber below the floor, and streams to a current one", async () => {
    const server: Server = createServer(createRequestListener(versioned()));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    try {
      const stale = await fetch(`http://127.0.0.1:${port}/changes`, { headers: { [SCHEMA_HEADER]: JSON.stringify({ schemaVersion: 5 }) } });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ error: { code: "SCHEMA_TOO_OLD" } });
      const none = await fetch(`http://127.0.0.1:${port}/changes`);
      expect(none.status).toBe(409); // no advertisement counts as the oldest
      const controller = new AbortController();
      const current = await fetch(`http://127.0.0.1:${port}/changes`, {
        headers: { [SCHEMA_HEADER]: JSON.stringify({ schemaVersion: 7 }) },
        signal: controller.signal
      });
      expect(current.status).toBe(200);
      controller.abort();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("sends a WebSocket subscriber events only once it advertises an accepted schema", async () => {
    const store = new InMemoryBackend();
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    attachWebSocketServer(
      wss,
      new BackendAdapter({ backend: store, models: null, schema: { schemaVersion: 7, minSupportedSchemaVersion: 7 } })
    );
    await new Promise<void>((r) => wss.on("listening", r));
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    const connect = async () => {
      const client = new WsClient(url);
      const frames: Array<Record<string, unknown>> = [];
      client.on("message", (d) => frames.push(JSON.parse(String(d)) as Record<string, unknown>));
      await new Promise<void>((r) => client.on("open", () => r()));
      return { client, frames };
    };
    const settle = () => new Promise((r) => setTimeout(r, 50));
    try {
      const stale = await connect();
      const current = await connect();
      stale.client.send(JSON.stringify({ type: "subscribe", schema: { schemaVersion: 5 } }));
      current.client.send(JSON.stringify({ type: "subscribe", schema: { schemaVersion: 7 } }));
      await settle();
      store.save("Note", { uuid: "n1" }, SYSTEM_CONTEXT);
      await store.persist(SYSTEM_CONTEXT);
      await settle();
      expect(stale.frames).toEqual([{ type: "error", error: expect.objectContaining({ code: "SCHEMA_TOO_OLD" }) }]);
      // The `subscribe` is answered (`resumed`: whether it took up a dropped feed), and each event carries its id.
      expect(current.frames).toEqual([
        { type: "subscribed", resumed: false },
        { type: "event", event: expect.objectContaining({ model: "Note", uuid: "n1" }), id: expect.any(String) }
      ]);
      stale.client.close();
      current.client.close();
    } finally {
      wss.close();
    }
  });
});

describe("a WebSocket subscriber admitted as version 0", () => {
  it("loses the feed when it goes on to advertise a version the server refuses", async () => {
    const store = new InMemoryBackend();
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    attachWebSocketServer(
      wss,
      new BackendAdapter({ backend: store, models: null, schema: { schemaVersion: 1, minSupportedSchemaVersion: 0 } })
    );
    await new Promise<void>((r) => wss.on("listening", r));
    const client = new WsClient(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`);
    const frames: Array<Record<string, unknown>> = [];
    client.on("message", (d) => frames.push(JSON.parse(String(d)) as Record<string, unknown>));
    await new Promise<void>((r) => client.on("open", () => r()));
    const settle = () => new Promise((r) => setTimeout(r, 50));
    try {
      await settle(); // admitted on connect: no advertisement reads as version 0, within the floor
      client.send(JSON.stringify({ type: "subscribe", schema: { schemaVersion: 5 } })); // ahead of the server
      await settle();
      store.save("Note", { uuid: "n1" }, SYSTEM_CONTEXT);
      await store.persist(SYSTEM_CONTEXT);
      await settle();
      expect(frames).toEqual([{ type: "error", error: expect.objectContaining({ code: "SCHEMA_TOO_NEW" }) }]);
      client.close();
    } finally {
      wss.close();
    }
  });
});

describe("a current client's change feed, end to end", () => {
  const schema = { schemaVersion: 7, minSupportedSchemaVersion: 7 };
  const serve = () => new BackendAdapter({ backend: new InMemoryBackend(), models: null, schema });
  const receive = async (remote: RemoteBackend, store: InMemoryBackend) => {
    // The documented order: a repository subscribes when it is defined, before the handshake that needs
    // every model defined for its fingerprint.
    const seen: string[] = [];
    const stop = remote.changes((event) => seen.push(event.uuid), SYSTEM_CONTEXT);
    await new Promise((r) => setTimeout(r, 50));
    await remote.handshake("fp", SYSTEM_CONTEXT, schema);
    await new Promise((r) => setTimeout(r, 50));
    store.save("Note", { uuid: "n1" }, SYSTEM_CONTEXT);
    await store.persist(SYSTEM_CONTEXT);
    await new Promise((r) => setTimeout(r, 50));
    stop();
    return seen;
  };

  it("over WebSocket", async () => {
    const adapter = serve();
    const store = (adapter as unknown as { backend: InMemoryBackend }).backend;
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    attachWebSocketServer(wss, adapter);
    await new Promise<void>((r) => wss.on("listening", r));
    const transport = new WebSocketTransport(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, { WebSocket: WsClient as never });
    try {
      expect(await receive(new RemoteBackend(transport, store.capabilities), store)).toEqual(["n1"]);
    } finally {
      transport.close();
      wss.close();
    }
  });

  it("over WebSocket, after the connection drops and reconnects", async () => {
    const adapter = serve();
    const store = (adapter as unknown as { backend: InMemoryBackend }).backend;
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    attachWebSocketServer(wss, adapter);
    await new Promise<void>((r) => wss.on("listening", r));
    const transport = new WebSocketTransport(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, { WebSocket: WsClient as never });
    const remote = new RemoteBackend(transport, store.capabilities);
    try {
      const seen: string[] = [];
      remote.changes((event) => seen.push(event.uuid), SYSTEM_CONTEXT);
      await remote.handshake("fp", SYSTEM_CONTEXT, schema);
      for (const socket of wss.clients) socket.terminate();
      await new Promise((r) => setTimeout(r, 50));
      await remote.query({ model: "Note", where: { type: "all" }, order: [], paging: { start: 0 } }, SYSTEM_CONTEXT); // reconnects
      await new Promise((r) => setTimeout(r, 50));
      store.save("Note", { uuid: "n2" }, SYSTEM_CONTEXT);
      await store.persist(SYSTEM_CONTEXT);
      await new Promise((r) => setTimeout(r, 50));
      expect(seen).toEqual(["n2"]);
    } finally {
      transport.close();
      wss.close();
    }
  });

  it("over HTTP", async () => {
    const adapter = serve();
    const store = (adapter as unknown as { backend: InMemoryBackend }).backend;
    const server: Server = createServer(createRequestListener(adapter));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const transport = new HttpTransport(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      expect(await receive(new RemoteBackend(transport, store.capabilities), store)).toEqual(["n1"]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("WebSocket server survives malformed frames (no process crash)", () => {
  it("ignores a garbage frame and still answers the next valid request", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    attachWebSocketServer(wss, new BackendAdapter({ backend: new InMemoryBackend(), models: null }));
    await new Promise<void>((r) => wss.on("listening", r));
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;

    let unhandled: unknown;
    const onUnhandled = (e: unknown) => (unhandled = e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const client = new WsClient(url);
      await new Promise<void>((r) => client.on("open", () => r()));
      const reply = new Promise<Record<string, unknown>>((r) => client.on("message", (d) => r(JSON.parse(String(d)))));

      client.send("this is not json{{{"); // the crash frame
      client.send("null");
      client.send(JSON.stringify({ type: "nonsense" }));
      // server must still be alive to answer this
      client.send(JSON.stringify({ type: "request", id: 7, op: { method: "query", params: { plan: { model: "X", where: { type: "all" }, order: [], paging: { start: 0 } } } } }));

      const response = await reply;
      expect(response.id).toBe(7);
      await new Promise((r) => setTimeout(r, 10));
      expect(unhandled).toBeUndefined(); // no unhandled rejection escaped
      client.close();
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});

describe("HTTP body size cap", () => {
  const start = (maxBodyBytes?: number): Promise<{ server: Server; url: string }> =>
    new Promise((resolve) => {
      const server = createServer(createRequestListener(new BackendAdapter({ backend: new InMemoryBackend(), models: null }), { maxBodyBytes }));
      server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/rpc` }));
    });

  it("rejects an oversized body with 413 instead of buffering it", async () => {
    const { server, url } = await start(1000);
    try {
      const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(5000) });
      expect(res.status).toBe(413);
      const json = (await res.json()) as { error: { code: string } };
      expect(json.error.code).toBe("PAYLOAD_TOO_LARGE");
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it("still serves a normal body", async () => {
    const { server, url } = await start();
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method: "query", params: { plan: { model: "X", where: { type: "all" }, order: [], paging: { start: 0 } } } })
      });
      expect(res.status).toBe(200);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe("HLC ignores a malformed remote version (no clock poisoning)", () => {
  it("keeps producing well-formed, monotonic stamps after a NaN version", () => {
    const hlc = new HybridLogicalClock("node");
    const before = hlc.now();
    hlc.update("not-a-timestamp"); // hostile/buggy peer
    hlc.update(":::");
    const after = hlc.now();
    expect(after).not.toContain("NaN");
    expect(after > before).toBe(true); // ordering still works
  });
});

describe("BackendAdapter model guard", () => {
  it("refuses reserved (_-prefixed) models over the wire", async () => {
    const adapter = new BackendAdapter({ backend: new InMemoryBackend(), models: null });
    const res = await adapter.handle({ method: "query", params: { plan: { model: "_outbox", where: eq("uuid", "x").serialize(), order: [], paging: { start: 0 } } } }, SYSTEM_CONTEXT);
    expect(res.ok).toBe(false);
    expect(res.ok ? undefined : res.error?.code).toBe("FORBIDDEN_MODEL");
  });

  it("enforces an allow-list when provided (and permits listed models)", async () => {
    const backend = new InMemoryBackend();
    const orm = new RepositoryManager({ backend });
    const pub = orm.define({ name: "Public", properties: { name: text() } });
    pub.save(pub.createInstance({ name: "ok" }));
    await pub.persist();

    const adapter = new BackendAdapter({ backend, models: null, expose: ["Public"] });
    const allowed = await adapter.handle({ method: "query", params: { plan: { model: "Public", where: { type: "all" }, order: [], paging: { start: 0 } } } }, SYSTEM_CONTEXT);
    expect(allowed.ok).toBe(true);

    const denied = await adapter.handle({ method: "query", params: { plan: { model: "Secret", where: { type: "all" }, order: [], paging: { start: 0 } } } }, SYSTEM_CONTEXT);
    expect(denied.ok ? undefined : denied.error?.code).toBe("FORBIDDEN_MODEL");

    // a persist to a non-listed model is refused before any write lands
    const persist = await adapter.handle({ method: "persist", params: { saves: [{ model: "Secret", record: { uuid: "z", name: "x" } }], removes: [] } }, SYSTEM_CONTEXT);
    expect(persist.ok ? undefined : persist.error?.code).toBe("FORBIDDEN_MODEL");
  });

  it("looks at each change of a large persist once, not at all of them for each", async () => {
    // 4 MB, as one frame of a socket: seconds in which nobody else would be answered, and four times as many for twice the frame.
    const saves: object[] = Array.from({ length: 160_000 }, () => ({ model: "N", record: {} }));
    const adapter = new BackendAdapter({ backend: new InMemoryBackend(), models: null });
    const started = performance.now();
    saves.push({ model: "_outbox", record: {} });
    const answer = await adapter.handle({ method: "persist", params: { saves, removes: [] } }, SYSTEM_CONTEXT);
    expect(answer).toMatchObject({ ok: false, error: { code: "FORBIDDEN_MODEL" } });
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("maps an internal backend error to an opaque message (no schema/driver leak)", async () => {
    // a backend whose query throws a detailed internal error
    const backend = new InMemoryBackend();
    backend.query = () => Promise.reject(new Error("relation \"secret_users\" does not exist at line 3"));
    const adapter = new BackendAdapter({ backend, models: null });
    const res = await adapter.handle(
      { method: "query", params: { plan: { model: "X", where: { type: "all" }, order: [], paging: { start: 0 } } } },
      SYSTEM_CONTEXT
    );
    expect(res.ok).toBe(false);
    expect(res.ok ? "" : res.error!.message).not.toContain("secret_users");
    expect(res.ok ? "" : res.error!.code).toBe("BACKEND_ERROR");
  });
});

describe("WebSocket auth seam receives the upgrade request", () => {
  it("passes the connection request to the context factory (so per-connection auth is possible)", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    let seenHeaders: unknown;
    attachWebSocketServer(wss, new BackendAdapter({ backend: new InMemoryBackend(), models: null }), {
      context: (req) => {
        seenHeaders = req.headers;
        return SYSTEM_CONTEXT;
      }
    });
    await new Promise<void>((r) => wss.on("listening", r));
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    try {
      const client = new WsClient(url, { headers: { "x-token": "abc" } });
      await new Promise<void>((r) => client.on("open", () => r()));
      await new Promise((r) => setTimeout(r, 20));
      expect(seenHeaders).toBeDefined();
      expect((seenHeaders as Record<string, unknown>)["x-token"]).toBe("abc");
      client.close();
    } finally {
      await new Promise<void>((r) => wss.close(() => r()));
    }
  });
});

describe("network-seam security", () => {
  it("streams change events only for models the adapter exposes (never reserved ones)", async () => {
    const store = new InMemoryBackend();
    const adapter = new BackendAdapter({ backend: store, models: null, expose: ["Note"] });
    const seen: string[] = [];
    adapter.subscribe((event) => seen.push(event.model), SYSTEM_CONTEXT);
    store.save("Note", { uuid: "n1" }, SYSTEM_CONTEXT);
    store.save("Secret", { uuid: "s1" }, SYSTEM_CONTEXT);
    store.save("_object_repository_migration_log", { uuid: "j1" }, SYSTEM_CONTEXT);
    await store.persist(SYSTEM_CONTEXT);
    expect(seen).toEqual(["Note"]);
  });

  it("answers 401 when authentication throws, instead of crashing the process", async () => {
    const server: Server = createServer(
      createRequestListener(new BackendAdapter({ backend: new InMemoryBackend(), models: null }), {
        context: () => {
          throw new Error("bad token");
        }
      })
    );
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    let uncaught: unknown;
    const onUncaught = (e: unknown) => (uncaught = e);
    process.on("uncaughtException", onUncaught);
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ method: "query", params: { plan: { model: "X", where: { type: "all" }, order: [], paging: { start: 0 } } } })
      });
      expect(response.status).toBe(401);
      expect(uncaught).toBeUndefined();
    } finally {
      process.off("uncaughtException", onUncaught);
      server.close();
    }
  });

  it("survives a socket error, and answers a frame sent while authentication was still running", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    let sockets = 0;
    wss.on("connection", () => sockets++);
    attachWebSocketServer(wss, new BackendAdapter({ backend: new InMemoryBackend(), models: null }), {
      context: () => new Promise((resolve) => setTimeout(() => resolve(SYSTEM_CONTEXT), 30))
    });
    await new Promise<void>((r) => wss.on("listening", r));
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    try {
      const client = new WsClient(url);
      const reply = new Promise<Record<string, unknown>>((r) => client.on("message", (d) => r(JSON.parse(String(d)))));
      await new Promise<void>((r) => client.on("open", () => r()));
      // Sent immediately — before the 30 ms authentication has resolved.
      client.send(JSON.stringify({ type: "request", id: 1, op: { method: "query", params: { plan: { model: "X", where: { type: "all" }, order: [], paging: { start: 0 } } } } }));
      expect(await reply).toMatchObject({ type: "response", id: 1 });

      // An `error` on a server-side socket must not throw out of the event emitter.
      for (const socket of wss.clients) expect(() => socket.emit("error", new Error("bad frame"))).not.toThrow();
      client.close();
    } finally {
      wss.close();
    }
    expect(sockets).toBe(1);
  });
});
