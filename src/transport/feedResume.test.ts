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
