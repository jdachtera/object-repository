/**
 * The transports survive a real network: `HttpTransport` sends headers, times out, retries what only
 * reads, turns a gateway's error page into an error, and reopens a dropped change feed;
 * `WebSocketTransport` reconnects its feed after a drop and pings to find a dead connection.
 */
import { describe, it, expect, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { connect, createServer as createStreamServer } from "node:net";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket as WsClient } from "ws";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { HttpTransport } from "./http/HttpTransport.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { StreamTransport } from "./stream/StreamTransport.js";
import { WebSocketTransport } from "./ws/WebSocketTransport.js";
import { attachWebSocketServer } from "./ws/attachWebSocketServer.js";
import { RemoteError } from "../core/errors.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { all } from "../expressions/builders.js";
import type { ChangeEvent } from "../core/Backend.js";
import type { Transport, WireRequest } from "../core/Transport.js";

const ctx = SYSTEM_CONTEXT;
const query: WireRequest = { method: "query", params: { plan: { model: "U", where: all().serialize(), order: [], paging: { start: 0 } } } as never };
const persist: WireRequest = { method: "persist", params: { saves: [], removes: [] } as never };

/** A fake fetch: answers each call with what `respond` returns, and records what it was called with. */
function fakeFetch(respond: (url: string, init: RequestInit, call: number) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond(url, init, calls.length);
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const ok = () => new Response(JSON.stringify({ ok: true, result: [] }), { status: 200 });

describe("HttpTransport", () => {
  it("sends the configured headers, from a function each time", async () => {
    let token = 1;
    const { impl, calls } = fakeFetch(ok);
    const transport = new HttpTransport("http://x", { fetch: impl, headers: async () => ({ authorization: `Bearer ${token++}` }) });
    await transport.request(query, ctx);
    await transport.request(query, ctx);
    expect(calls.map((c) => (c.init.headers as Record<string, string>).authorization)).toEqual(["Bearer 1", "Bearer 2"]);
  });

  it("times out with code TIMEOUT", async () => {
    const { impl } = fakeFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => init.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))
    );
    const transport = new HttpTransport("http://x", { fetch: impl, timeoutMs: 20, retries: 0 });
    await expect(transport.request(query, ctx)).rejects.toMatchObject({ code: "TIMEOUT" });
    await expect(transport.request(query, ctx)).rejects.toBeInstanceOf(RemoteError);
  });

  it("retries a read on 503 or a network failure, never a write", async () => {
    const read = fakeFetch((_u, _i, call) => (call === 1 ? new Response("busy", { status: 503 }) : call === 2 ? Promise.reject(new TypeError("fetch failed")) : ok()));
    expect(await new HttpTransport("http://x", { fetch: read.impl }).request(query, ctx)).toEqual({ ok: true, result: [] });
    expect(read.calls).toHaveLength(3);

    const write = fakeFetch(() => Promise.reject(new TypeError("fetch failed")));
    await expect(new HttpTransport("http://x", { fetch: write.impl }).request(persist, ctx)).rejects.toThrow(/fetch failed/);
    expect(write.calls).toHaveLength(1);
  });

  it("turns an error page into an HTTP_<status> error instead of a parse failure", async () => {
    const { impl } = fakeFetch(() => new Response("<html>Unauthorized</html>", { status: 401, statusText: "Unauthorized" }));
    expect(await new HttpTransport("http://x", { fetch: impl }).request(persist, ctx)).toEqual({
      ok: false,
      error: { code: "HTTP_401", message: "Unauthorized" }
    });
  });

  it("never makes an HTML error page the message: without a status text the status names it", async () => {
    const page = '<!DOCTYPE html> <!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->';
    const html = fakeFetch(() => new Response(page, { status: 522, headers: { "content-type": "text/html; charset=UTF-8" } }));
    expect(await new HttpTransport("http://x", { fetch: html.impl }).request(persist, ctx)).toEqual({
      ok: false,
      error: { code: "HTTP_522", message: "HTTP 522" }
    });
    const text = fakeFetch(() => new Response("upstream went away", { status: 520 }));
    expect(await new HttpTransport("http://x", { fetch: text.impl }).request(persist, ctx)).toEqual({
      ok: false,
      error: { code: "HTTP_520", message: "upstream went away" }
    });
  });

  it("reopens a change feed that ends, and says so", async () => {
    let opened = 0;
    const server: Server = createServer((request, response) => {
      opened++;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(`data: ${JSON.stringify({ n: opened })}\n\n`);
      if (opened === 1) response.end(); // the first connection drops at once
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const events: unknown[] = [];
    let reconnected = 0;
    const transport = new HttpTransport(url, { reconnect: { initialDelayMs: 10 }, onReconnect: () => reconnected++ });
    const stop = transport.subscribe({ method: "changes", params: {} }, (event) => events.push(event), ctx);
    try {
      for (let i = 0; i < 100 && events.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
      expect(events).toEqual([{ n: 1 }, { n: 2 }]);
      expect(reconnected).toBe(1);
    } finally {
      stop();
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("WebSocketTransport", () => {
  async function start() {
    const backend = new InMemoryBackend();
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    attachWebSocketServer(wss, new BackendAdapter({ backend, models: null }));
    await new Promise<void>((resolve) => wss.on("listening", resolve));
    return { backend, wss, url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}` };
  }

  it("reconnects its change feed after the connection drops, and delivers again", async () => {
    const { backend, wss, url } = await start();
    let reconnected = 0;
    const transport = new WebSocketTransport(url, {
      WebSocket: WsClient as unknown as never,
      reconnect: { initialDelayMs: 10 },
      onReconnect: () => reconnected++
    });
    const events: unknown[] = [];
    transport.subscribe({ method: "changes", params: {} }, (event) => events.push(event), ctx);
    try {
      await transport.request(query, ctx); // connected
      for (const client of wss.clients) client.terminate(); // the server drops it
      for (let i = 0; i < 100 && reconnected === 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(reconnected).toBe(1);
      backend.save("U", { uuid: "a" }, ctx);
      await backend.persist(ctx);
      for (let i = 0; i < 50 && events.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(events).toEqual([expect.objectContaining({ uuid: "a", kind: "saved" })]);
    } finally {
      transport.close();
      wss.close();
    }
  });

  it("backs off from a server that closes each connection at once, until one has stayed up a while", async () => {
    vi.useFakeTimers();
    const opened: number[] = [];
    let last!: { emit(type: string): void };
    let stays = false;
    class Socket {
      readyState = 0;
      private readonly on = new Map<string, Array<(event: object) => void>>();
      constructor() {
        last = this;
        setTimeout(() => {
          opened.push(Date.now());
          this.readyState = 1;
          this.emit("open");
          if (!stays) this.close();
        }, 1);
      }
      addEventListener(type: string, listener: (event: object) => void) {
        this.on.set(type, [...(this.on.get(type) ?? []), listener]);
      }
      emit(type: string) {
        for (const listener of this.on.get(type) ?? []) listener({});
      }
      send() {}
      close() {
        this.readyState = 3;
        this.emit("close");
      }
    }
    const reconnect = { initialDelayMs: 100, maxDelayMs: 1_000 };
    const transport = new WebSocketTransport("ws://x", { WebSocket: Socket as unknown as never, reconnect });
    try {
      transport.subscribe({ method: "changes", params: {} }, () => {}, ctx);
      await vi.advanceTimersByTimeAsync(4_000);
      const gaps = () => opened.slice(1).map((at, index) => at - opened[index]!);
      expect(gaps()).toEqual([101, 201, 401, 801, 1_001, 1_001]);
      // One that stays up for a while, and is dropped then, comes back after the first delay again …
      stays = true;
      await vi.advanceTimersByTimeAsync(20_000);
      const before = opened.length;
      last.emit("close");
      await vi.advanceTimersByTimeAsync(102);
      expect(opened).toHaveLength(before + 1);
      // … and one dropped right after that later.
      last.emit("close");
      await vi.advanceTimersByTimeAsync(200);
      expect(opened).toHaveLength(before + 1);
      await vi.advanceTimersByTimeAsync(2);
      expect(opened).toHaveLength(before + 2);
    } finally {
      transport.close();
      vi.useRealTimers();
    }
  });

  it("the server answers its heartbeat", async () => {
    const { wss, url } = await start();
    const socket = new WsClient(url);
    try {
      await new Promise((resolve) => socket.on("open", resolve));
      const reply = new Promise<string>((resolve) => socket.on("message", (data) => resolve(String(data))));
      socket.send(JSON.stringify({ type: "ping" }));
      expect(JSON.parse(await reply)).toEqual({ type: "pong" });
    } finally {
      socket.close();
      wss.close();
    }
  });

  it("drops a connection that stops answering, and reconnects", async () => {
    const { wss, url } = await start();
    let reconnected = 0;
    const transport = new WebSocketTransport(url, {
      WebSocket: WsClient as unknown as never,
      heartbeatMs: 30,
      reconnect: { initialDelayMs: 10 },
      onReconnect: () => reconnected++
    });
    transport.subscribe({ method: "changes", params: {} }, () => {}, ctx);
    try {
      await transport.request(query, ctx);
      await new Promise((r) => setTimeout(r, 100)); // a ping or two answered: the server speaks heartbeat
      // The server stops reading: pings go unanswered, as on a half-open connection.
      for (const client of wss.clients) (client as unknown as { _socket: { pause(): void } })._socket.pause();
      for (let i = 0; i < 100 && reconnected === 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(reconnected).toBe(1);
    } finally {
      transport.close();
      wss.close();
    }
  });
});

describe("transport review regressions", () => {
  it("HttpTransport's timeout covers a response body that stalls", async () => {
    const server: Server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write("{"); // and never more
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await expect(new HttpTransport(url, { timeoutMs: 100, retries: 0 }).request(query, ctx)).rejects.toMatchObject({ code: "TIMEOUT" });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("a feed answered 401 is tried again (a token may refresh); 409 ends it", async () => {
    for (const [status, expectEnd] of [[401, false], [409, true]] as const) {
      let calls = 0;
      const { impl } = fakeFetch(() => {
        calls++;
        return new Response("no", { status });
      });
      let ended = false;
      const stop = new HttpTransport("http://x", { fetch: impl, reconnect: { initialDelayMs: 5 } }).subscribe({ method: "changes", params: {} }, () => {}, ctx, () => {
        ended = true;
      });
      await new Promise((r) => setTimeout(r, 80));
      stop();
      expect(ended).toBe(expectEnd);
      expect(calls > 1).toBe(!expectEnd);
    }
  });

  it("a feed that drops at once backs off instead of reopening at the first delay forever", async () => {
    const at: number[] = [];
    const { impl } = fakeFetch(() => {
      at.push(Date.now());
      return new Response("data: {}\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
    });
    const stop = new HttpTransport("http://x", { fetch: impl, reconnect: { initialDelayMs: 10, maxDelayMs: 10_000 } }).subscribe({ method: "changes", params: {} }, () => {}, ctx);
    await new Promise((r) => setTimeout(r, 400));
    stop();
    const gaps = at.slice(1).map((t, i) => t - at[i]!);
    expect(gaps.length).toBeGreaterThan(2);
    expect(gaps[gaps.length - 1]!).toBeGreaterThan(gaps[0]! * 2);
  });

  it("a feed passes over an event that isn't JSON, and doesn't ask for it again", async () => {
    const last = `caf\u00e9/${"3".repeat(900)}`; // an application's own adapter may name its events as it likes
    const good = { model: "U", uuid: "good", kind: "saved" };
    const asked: Array<string | undefined> = [];
    const { impl } = fakeFetch((_url, init) => {
      asked.push((init.headers as Record<string, string>)["last-event-id"]);
      const events = [`id: s.1\ndata: {"model":"U","uuid":`, `id: s.2\ndata: ${JSON.stringify(good)}`, `id: ${last}\ndata: <html>`];
      return new Response(events.map((event) => `${event}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
    });
    const seen: unknown[] = [];
    const transport = new HttpTransport("http://x", { fetch: impl, reconnect: { initialDelayMs: 5 } });
    const stop = transport.subscribe({ method: "changes", params: {} }, (event) => seen.push(event), ctx);
    await vi.waitFor(() => expect(asked.length).toBeGreaterThan(1));
    stop();
    expect(seen[0]).toEqual(good);
    expect(asked.slice(0, 2)).toEqual([undefined, last]);
  });

  it("a feed reads a large event that comes in many pieces, without going over what it has again for each", async () => {
    const note = `${"\u00e9".repeat(20_001)}${"x".repeat(12_000_000)}`; // of the first, two bytes each, some piece ends within one
    const events = [{ model: "U", uuid: "big", kind: "saved", record: { note } }, { model: "U", uuid: "next", kind: "removed" }];
    const bytes = new TextEncoder().encode(`:ok\n\n${events.map((event, n) => `id: s.${n}\ndata: ${JSON.stringify(event)}\n\n`).join("")}`);
    let at = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at >= bytes.length) controller.close();
        else controller.enqueue(bytes.subarray(at, (at += 8_000)));
      }
    });
    const { impl } = fakeFetch(() => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const seen: unknown[] = [];
    const start = performance.now();
    await new Promise<void>((resolve) => {
      const transport = new HttpTransport("http://x", { fetch: impl, reconnect: false });
      transport.subscribe({ method: "changes", params: {} }, (event) => seen.push(event), ctx, resolve);
    });
    expect(performance.now() - start).toBeLessThan(2_500); // some 0.1 s; over 5 s where each piece has all of it searched
    expect(JSON.stringify(seen) === JSON.stringify(events)).toBe(true);
  });

  it.each(["\u015f.1", "s.\u0000", "x".repeat(20_000)])("an event id no request can carry (%#) doesn't end the feed", async (id) => {
    let asked = 0;
    const server: Server = createServer((_request, response) => {
      asked++;
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`id: ${id}\ndata: {}\n\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const transport = new HttpTransport(url, { reconnect: { initialDelayMs: 5, maxDelayMs: 5 } });
    const stop = transport.subscribe({ method: "changes", params: {} }, () => {}, ctx);
    try {
      await vi.waitFor(() => expect(asked).toBeGreaterThan(2));
    } finally {
      stop();
      server.closeAllConnections();
      server.close();
    }
  });

  it("the heartbeat doesn't drop a connection to a server that never answered a ping (an older one)", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.on("listening", resolve));
    // An older server: answers requests, ignores pings.
    wss.on("connection", (socket) =>
      socket.on("message", (data) => {
        const message = JSON.parse(String(data)) as { type: string; id?: number };
        if (message.type === "request") setTimeout(() => socket.send(JSON.stringify({ type: "response", id: message.id, response: { ok: true, result: [] } })), 200);
      })
    );
    const transport = new WebSocketTransport(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, { WebSocket: WsClient as unknown as never, heartbeatMs: 30 });
    try {
      expect(await transport.request(query, ctx)).toEqual({ ok: true, result: [] });
    } finally {
      transport.close();
      wss.close();
    }
  });
});

describe("a client survives whatever JSON its server sends", () => {
  const NONSENSE = [
    null, 7, "text", true, [], [null], {}, { type: null }, { type: "event" }, { type: "event", event: null, id: 5 }, { type: "event", event: "text" },
    { type: "event", event: {} }, { type: "event", event: { model: 1, uuid: null, kind: "saved", record: null } }, { type: "event", event: { model: "U", uuid: "x", kind: "saved", record: 5 } },
    { type: "response" }, { type: "response", id: null }, { type: "error" }, { type: "error", error: null }, { type: "error", error: { message: { toString: 1, valueOf: 1 } } }, { type: "subscribed" }, { type: "hello" }
  ];
  const good = { model: "U", uuid: "good", kind: "saved", record: { uuid: "good" } };

  /** A server that sends `frames` to whoever connects, and a transport connected to it. */
  const servers: Record<string, (frames: unknown[]) => Promise<{ transport: Transport; close(): void }>> = {
    WebSocketTransport: async (frames) => {
      const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
      wss.on("connection", (socket) => {
        for (const frame of frames) socket.send(JSON.stringify(frame));
      });
      await new Promise<void>((resolve) => wss.on("listening", resolve));
      const transport = new WebSocketTransport(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, { WebSocket: WsClient as unknown as never });
      return { transport, close: () => (transport.close(), wss.close()) };
    },
    StreamTransport: async (frames) => {
      const server = createStreamServer((socket) => socket.write(frames.map((frame) => `${JSON.stringify(frame)}\n`).join("")));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const transport = new StreamTransport(() => connect((server.address() as AddressInfo).port, "127.0.0.1"));
      return { transport, close: () => (transport.close(), server.close()) };
    },
    HttpTransport: async (frames) => {
      // Over SSE a frame is the event alone.
      const events = (frames as Array<{ event?: unknown } | null>).map((frame, index) => `id: ${index}\ndata: ${JSON.stringify(frame?.event ?? null)}\n\n`);
      const { impl } = fakeFetch((_url, _init, call) => (call > 1 ? new Promise<Response>(() => {}) : new Response(events.join(""), { headers: { "content-type": "text/event-stream" } })));
      return { transport: new HttpTransport("http://x", { fetch: impl }), close: () => {} };
    }
  };

  it.each(Object.keys(servers))("%s: it goes on to deliver the events that are ones", async (name) => {
    const uncaught: unknown[] = [];
    const caught = (error: unknown) => uncaught.push(error);
    process.on("uncaughtException", caught);
    const { transport, close } = await servers[name]!([...NONSENSE, { type: "event", event: good }]);
    const seen: ChangeEvent[] = [];
    const stop = new RemoteBackend(transport, new InMemoryBackend().capabilities).changes((event) => seen.push(event), ctx);
    try {
      for (let i = 0; i < 100 && seen.at(-1)?.uuid !== "good"; i++) await new Promise((r) => setTimeout(r, 10));
      expect(seen.map((event) => event.uuid)).toEqual(["x", "good"]);
      expect(uncaught).toEqual([]);
    } finally {
      stop();
      close();
      process.off("uncaughtException", caught);
    }
  });

  it.each(Object.keys(servers))("%s: a listener that throws is reported, and the feed goes on", async (name) => {
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    const { transport, close } = await servers[name]!([{ type: "event", event: good }, { type: "event", event: { ...good, uuid: "next" } }]);
    const seen: string[] = [];
    const stop = transport.subscribe!({ method: "changes", params: {} }, (event) => {
      seen.push((event as ChangeEvent).uuid);
      throw new Error("the application's own");
    }, ctx);
    try {
      for (let i = 0; i < 100 && seen.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
      expect(seen).toEqual(["good", "next"]);
      expect(reported).toHaveBeenCalledTimes(2);
    } finally {
      stop();
      close();
      reported.mockRestore();
    }
  });
});
