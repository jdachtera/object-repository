/**
 * What one connection can make a server hold. A client decides how much it asks for, how fast it reads the
 * answers, and what it sends before it is let in: none of it may pile up in the server's memory. A client
 * that only is slow, or asks for much at once, gets every answer all the same.
 */
import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import net, { type AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { WebSocketServer, WebSocket as WsClient } from "ws";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { createFetchHandler } from "./http/createFetchHandler.js";
import { createRequestListener } from "./http/createRequestListener.js";
import { attachStreamServer, type StreamServerOptions } from "./stream/attachStreamServer.js";
import { WebSocketTransport } from "./ws/WebSocketTransport.js";
import { attachWebSocketServer, type WebSocketServerOptions } from "./ws/attachWebSocketServer.js";
import { SYSTEM_CONTEXT, type Context } from "../core/types.js";
import type { ChangeEvent } from "../core/Backend.js";
import type { TransportAdapter, WireRequest, WireResponse } from "../core/Transport.js";

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (done: () => boolean, ms = 10_000) => {
  for (const end = Date.now() + ms; !done() && Date.now() < end; ) await pause(5);
};

/** What is on the heap once the garbage is gone, in MB. */
async function heap(): Promise<number> {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  await pause(10);
  gc();
  gc();
  const { heapUsed, external } = process.memoryUsage();
  return (heapUsed + external) / 1e6;
}

interface Frame {
  type: string;
  id?: number;
  event?: ChangeEvent;
}
/** A client of a socket host that holds the bare socket, so it can leave what it is sent unread. */
interface Client {
  frames: Frame[];
  send(frame: unknown): void;
  read(on: boolean): void;
  gone(): boolean;
  leave(): void;
}
interface Host {
  connect(): Promise<Client>;
  /** Whether the server has stopped reading what its (only) client sends. */
  paused(): boolean;
  close(): void;
}

async function webSocketHost(adapter: TransportAdapter, options?: WebSocketServerOptions): Promise<Host> {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  attachWebSocketServer(wss, adapter, options);
  await new Promise<void>((resolve) => wss.on("listening", resolve));
  return {
    connect: async () => {
      const client = new WsClient(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`);
      const frames: Frame[] = [];
      let gone = false;
      client.on("message", (data) => frames.push(JSON.parse(String(data)) as Frame));
      client.on("close", () => (gone = true));
      client.on("error", () => {});
      await new Promise<void>((resolve) => client.on("open", () => resolve()));
      return {
        frames,
        send: (frame) => client.send(JSON.stringify(frame)),
        read: (on) => (on ? client.resume() : client.pause()),
        gone: () => gone,
        leave: () => client.terminate()
      };
    },
    paused: () => [...wss.clients].some((client) => client.isPaused),
    close: () => {
      for (const client of wss.clients) client.terminate();
      wss.close();
    }
  };
}

async function streamHost(adapter: TransportAdapter, options?: StreamServerOptions): Promise<Host> {
  const server = net.createServer();
  const sockets = new Set<net.Socket>();
  server.on("connection", (socket) => sockets.add(socket));
  attachStreamServer(server, adapter, options);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    connect: async () => {
      const socket = net.connect((server.address() as AddressInfo).port, "127.0.0.1");
      const frames: Frame[] = [];
      let gone = false;
      let text = "";
      socket.on("data", (chunk) => {
        const lines = (text + String(chunk)).split("\n");
        text = lines.pop()!;
        for (const line of lines) frames.push(JSON.parse(line) as Frame);
      });
      socket.on("close", () => (gone = true));
      socket.on("error", () => {});
      await new Promise<void>((resolve) => socket.on("connect", resolve));
      return {
        frames,
        send: (frame) => socket.write(`${JSON.stringify(frame)}\n`),
        read: (on) => (on ? socket.resume() : socket.pause()),
        gone: () => gone,
        leave: () => socket.destroy()
      };
    },
    paused: () => [...sockets].some((socket) => socket.isPaused()),
    close: () => {
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  };
}

const hosts = [
  ["the WebSocket server", webSocketHost],
  ["the stream server", streamHost]
] as const;

const request = (id: number, params: unknown = {}) => ({ type: "request", id, op: { method: "query", params } });

/** An adapter without a store: `answer` says what a request gets. */
const answering = (answer: (request: WireRequest) => WireResponse | Promise<WireResponse>): TransportAdapter => ({ handle: async (request) => answer(request) });

describe.each(hosts)("%s, asked for more than its client reads", (_name, serve) => {
  it("starts no further request while the answers lie unread, and goes on when they are read", async () => {
    let started = 0;
    const result = "x".repeat(512 * 1024);
    const host = await serve(
      answering(() => {
        started++;
        return { ok: true, result };
      })
    );
    try {
      const client = await host.connect();
      client.read(false);
      for (let i = 0; i < 200; i++) client.send(request(i));
      await pause(400);
      // What the system's own buffers take, what is under way, and what was started before they filled.
      expect(started).toBeLessThan(100);
      client.read(true);
      await until(() => client.frames.length === 200);
      expect(client.frames.map((frame) => frame.id).sort((a, b) => a! - b!)).toEqual(Array.from({ length: 200 }, (_, i) => i));
    } finally {
      host.close();
    }
  });

  it("runs a bounded number of a client's requests at a time, and answers all of a thousand sent at once", async () => {
    for (const [options, most] of [[undefined, 32], [{ maxConcurrentRequests: 3 }, 3]] as const) {
      let running = 0;
      let peak = 0;
      const host = await serve(
        answering(async () => {
          peak = Math.max(peak, ++running);
          await pause(1);
          running--;
          return { ok: true };
        }),
        options
      );
      try {
        const client = await host.connect();
        for (let i = 0; i < 1_000; i++) client.send(request(i));
        await until(() => client.frames.length === 1_000);
        expect(new Set(client.frames.map((frame) => frame.id)).size).toBe(1_000);
        expect(peak).toBe(most);
      } finally {
        host.close();
      }
    }
  });

  it("leaves what waits for its turn in the socket, and reads on when it is its turn", async () => {
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const host = await serve(answering(() => released.then(() => ({ ok: true }))));
    try {
      const client = await host.connect();
      for (let i = 0; i < 100; i++) client.send(request(i, "y".repeat(100_000)));
      await until(host.paused);
      expect(host.paused()).toBe(true);
      release();
      await until(() => client.frames.length === 100);
      expect(client.frames).toHaveLength(100);
      expect(host.paused()).toBe(false);
    } finally {
      host.close();
    }
  });

  it("still does what a client asked for before it left", async () => {
    let done = 0;
    const host = await serve(
      answering(async () => {
        await pause(1);
        done++;
        return { ok: true };
      })
    );
    try {
      const client = await host.connect();
      for (let i = 0; i < 100; i++) client.send(request(i));
      await until(() => done > 0);
      client.leave();
      await until(() => done === 100);
      expect(done).toBe(100);
    } finally {
      host.close();
    }
  });
});

it.each(hosts)("%s opens no feed for a subscription that waited for its turn until the client was gone", async (_name, serve) => {
  const store = new InMemoryBackend();
  const { listeners } = store as unknown as { listeners: Set<unknown> };
  const adapter = new BackendAdapter({ backend: store, models: null, feedResume: { windowMs: 0 } });
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let served = 0;
  const host = await serve({ handle: () => released.then(() => (served++, { ok: true })), subscribe: adapter.subscribe.bind(adapter) });
  try {
    const client = await host.connect();
    for (let i = 0; i < 40; i++) client.send(request(i));
    client.send({ type: "subscribe", resume: "x.0" });
    client.send(request(40));
    await until(() => listeners.size === 1);
    await pause(20);
    client.leave();
    await until(() => listeners.size === 0);
    release();
    await until(() => served === 41);
    expect(served).toBe(41);
    expect(listeners.size).toBe(0);
  } finally {
    host.close();
  }
});

it("the WebSocket server answers a heartbeat while every place for a request is taken", async () => {
  const host = await webSocketHost(answering(() => new Promise(() => {})));
  try {
    const client = await host.connect();
    for (let i = 0; i < 40; i++) client.send(request(i));
    client.send({ type: "ping" });
    await until(() => client.frames.length > 0, 1_000);
    expect(client.frames).toEqual([{ type: "pong" }]);
  } finally {
    host.close();
  }
});

it("the WebSocket server holds back what it answers a client that doesn't read, whatever it is asked", async () => {
  // Small frames each, of which a client can send any number: heartbeats, subscriptions.
  for (const frame of [{ type: "ping" }, { type: "subscribe", resume: "x.0" }]) {
    const wss = new EventEmitter();
    attachWebSocketServer(wss as never, new BackendAdapter({ backend: new InMemoryBackend(), models: null }));
    const socket = new FakeWebSocket();
    wss.emit("connection", socket, { headers: {} });
    await pause(5);
    socket.bufferedAmount = 2_000_000; // unread
    for (let i = 0; i < 20_000; i++) socket.emit("message", JSON.stringify(frame));
    await pause(5);
    expect(socket.sent).toEqual([]);
    expect(socket.isPaused).toBe(true);
    socket.emit("close");
  }
});

it("very many small frames that arrive at once take their turns without moving all of the others up each time", async () => {
  const wss = new EventEmitter();
  attachWebSocketServer(wss as never, answering(({ method }) => ({ ok: true, result: method })));
  const socket = new FakeWebSocket();
  wss.emit("connection", socket, { headers: {} });
  await pause(5);
  const started = performance.now();
  for (let i = 0; i < 150_000; i++) socket.emit("message", "{}");
  for (let i = 0; i < 100; i++) socket.receive(request(i));
  await until(() => socket.sent.length === 100, 60_000);
  expect(socket.sent.map((frame) => (JSON.parse(frame) as Frame).id)).toEqual(Array.from({ length: 100 }, (_, i) => i));
  expect(performance.now() - started).toBeLessThan(4_000); // a quarter of a second; it was twelve
  socket.emit("close");
});

class FakeWebSocket extends EventEmitter {
  sent: string[] = [];
  closed = 0;
  isPaused = false;
  bufferedAmount = 0;
  send(data: string, done?: () => void): void {
    this.sent.push(data);
    done?.();
  }
  close(): void {
    this.closed++;
  }
  pause(): void {
    this.isPaused = true;
  }
  resume(): void {
    this.isPaused = false;
  }
  /** What the client sends: a frame of its own each time. */
  receive(frame: unknown): void {
    this.emit("message", Buffer.from(JSON.stringify(frame)));
  }
  leave(): void {
    this.emit("close");
  }
}

class FakeStream extends EventEmitter {
  sent: string[] = [];
  closed = 0;
  isPaused = false;
  writableLength = 0;
  write(data: string, done?: () => void): boolean {
    this.sent.push(data);
    done?.();
    return true;
  }
  end(): void {
    this.closed++;
  }
  pause(): void {
    this.isPaused = true;
  }
  resume(): void {
    this.isPaused = false;
  }
  receive(frame: unknown): void {
    this.emit("data", Buffer.from(`${JSON.stringify(frame)}\n`));
  }
  leave(): void {
    this.emit("close");
  }
}

describe.each([
  ["the WebSocket server", attachWebSocketServer, FakeWebSocket],
  ["the stream server", attachStreamServer, FakeStream]
] as const)("%s, before a client is let in", (_name, attach, Socket) => {
  const MB = "z".repeat(1_000_000);
  /** A socket whose `context` is `context`, that has had the time to be judged if it is at once. */
  async function connected(context: () => Promise<Context>) {
    const server = new EventEmitter();
    (attach as (server: unknown, adapter: TransportAdapter, options: { context: () => Promise<Context> }) => void)(server, answering(() => ({ ok: true })), { context });
    const socket = new Socket();
    server.emit("connection", socket, { headers: {} });
    socket.receive(request(0));
    await pause(5);
    return socket;
  }

  it("keeps nothing of what a refused one goes on sending", async () => {
    const socket = await connected(() => Promise.reject(new Error("no")));
    expect(socket.closed).toBe(1);
    const before = await heap();
    for (let i = 1; i <= 20; i++) socket.receive(request(i, MB));
    expect((await heap()) - before).toBeLessThan(5);
    expect(socket.isPaused).toBe(false); // it hears of the client closing its end
  });

  it("keeps little of what one sends while it is looked up, and leaves the rest in the socket", async () => {
    let admit: (ctx: Context) => void = () => {};
    const socket = await connected(() => new Promise((resolve) => (admit = resolve)));
    let sent = 1;
    for (; sent <= 20 && !socket.isPaused; sent++) socket.receive(request(sent, MB));
    expect(sent).toBeLessThan(5);
    admit(SYSTEM_CONTEXT);
    await until(() => socket.sent.length === sent);
    expect(socket.sent).toHaveLength(sent);
    expect(socket.isPaused).toBe(false);
  });

  it("lets go of it when the client leaves, though the look-up goes on", async () => {
    const before = await heap();
    const sockets = await Promise.all(Array.from({ length: 20 }, () => connected(() => new Promise(() => {}))));
    for (const socket of sockets) {
      socket.receive(request(1, MB));
      socket.leave();
    }
    expect((await heap()) - before).toBeLessThan(5);
    expect(sockets).toHaveLength(20);
  });
});

describe("a refused connection that isn't closed by its client", () => {
  it("is cut by the WebSocket server", async () => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    attachWebSocketServer(wss, answering(() => ({ ok: true })), { context: () => Promise.reject(new Error("no")) });
    await new Promise<void>((resolve) => wss.on("listening", resolve));
    const socket = net.connect((wss.address() as AddressInfo).port, "127.0.0.1");
    let text = Buffer.alloc(0);
    let gone = false;
    socket.on("data", (chunk) => (text = Buffer.concat([text, chunk])));
    socket.on("close", () => (gone = true));
    socket.on("error", () => {});
    try {
      socket.write("GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==\r\n\r\n");
      await until(() => gone, 3_000);
      expect(gone).toBe(true);
      expect(text.subarray(text.indexOf("\r\n\r\n") + 4)[0]).toBe(0x88); // it was told first, with a close frame
    } finally {
      socket.destroy();
      wss.close();
    }
  });

  it("is cut by the stream server, a refused hello and a frame too large alike", async () => {
    for (const [options, frame, code] of [
      [{ context: () => Promise.reject(new Error("no")) }, "hello", "UNAUTHORIZED"],
      [{ maxFrameBytes: 100 }, "x".repeat(200), "FRAME_TOO_LARGE"]
    ] as const) {
      const server = net.createServer({ allowHalfOpen: true });
      attachStreamServer(server, answering(() => ({ ok: true })), options as StreamServerOptions);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const socket = net.connect({ port: (server.address() as AddressInfo).port, host: "127.0.0.1", allowHalfOpen: true });
      let text = "";
      let gone = false;
      socket.on("data", (chunk) => (text += String(chunk)));
      socket.on("close", () => (gone = true));
      socket.on("error", () => {});
      try {
        socket.write(`${JSON.stringify({ type: frame })}\n`);
        const sending = setInterval(() => socket.write(`${JSON.stringify(request(1))}\n`), 50); // and it goes on
        await until(() => gone, 3_000);
        clearInterval(sending);
        expect(gone).toBe(true);
        expect(text).toContain(code);
      } finally {
        socket.destroy();
        server.close();
      }
    }
  });
});

describe("a change feed its client doesn't read", () => {
  /** A store served by a host, the number of feeds listening to it, and a writer of `size` bytes a record. */
  function served() {
    const store = new InMemoryBackend();
    const adapter = new BackendAdapter({ backend: store, models: null, feedResume: { windowMs: 0 } });
    const listeners = (store as unknown as { listeners: Set<unknown> }).listeners;
    const write = async (count: number, size: number) => {
      for (let i = 0; i < count; i++) store.save("Post", { uuid: `p${i}`, body: "x".repeat(size) }, SYSTEM_CONTEXT);
      await store.persist(SYSTEM_CONTEXT);
      await pause(5);
    };
    return { adapter, write, feeds: () => listeners.size };
  }
  const maxFeedBacklogBytes = 1024 * 1024;

  it.each(hosts)("is ended by %s, which goes on for a client that reads", async (_name, serve) => {
    const { adapter, write, feeds } = served();
    const host = await serve(adapter, { maxFeedBacklogBytes });
    try {
      const [idle, reader] = [await host.connect(), await host.connect()];
      await until(() => feeds() === 2);
      idle.read(false);
      for (let i = 1; i <= 60; i++) {
        await write(1, 500_000);
        await until(() => reader.frames.length === i);
      }
      expect(feeds()).toBe(1);
      idle.read(true);
      await until(idle.gone);
      expect(idle.gone()).toBe(true);
      expect(reader.frames).toHaveLength(60);
    } finally {
      host.close();
    }
  });

  it("is ended by the HTTP listener, which goes on for a client that reads", async () => {
    const { adapter, write, feeds } = served();
    const server: Server = createServer(createRequestListener(adapter, { maxFeedBacklogBytes }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const open = () => {
      const socket = net.connect(port, "127.0.0.1");
      const seen = { bytes: 0, gone: false };
      socket.on("data", (chunk) => (seen.bytes += chunk.length));
      socket.on("close", () => (seen.gone = true));
      socket.on("error", () => {});
      socket.write("GET /changes HTTP/1.1\r\nHost: x\r\n\r\n");
      return { socket, seen };
    };
    try {
      const idle = open();
      const reader = open();
      await until(() => feeds() === 2);
      idle.socket.pause();
      for (let i = 1; i <= 60; i++) {
        await write(1, 500_000);
        await until(() => reader.seen.bytes > i * 500_000);
      }
      expect(feeds()).toBe(1);
      idle.socket.resume();
      await until(() => idle.seen.gone);
      expect(idle.seen.gone).toBe(true);
      expect(reader.seen.gone).toBe(false);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("is ended by the fetch handler, which goes on for a client that reads", async () => {
    const { adapter, write, feeds } = served();
    const handler = createFetchHandler(adapter, { maxFeedBacklogBytes });
    const idle = await handler(new Request("http://x/changes"));
    const reader = (await handler(new Request("http://x/changes"))).body!.getReader();
    let bytes = 0;
    void (async () => {
      for (let next = await reader.read(); !next.done; next = await reader.read()) bytes += next.value.length;
    })();
    expect(feeds()).toBe(2);
    for (let i = 1; i <= 20; i++) {
      await write(1, 500_000);
      await until(() => bytes > i * 500_000);
    }
    expect(feeds()).toBe(1);
    await expect(idle.text()).rejects.toThrow();
    expect(bytes).toBeGreaterThan(10_000_000);
    await reader.cancel();
  });

  it.each(hosts)("is not ended by %s for a burst of ten thousand records, nor for a large answer it is still reading", async (_name, serve) => {
    const { adapter, write, feeds } = served();
    const result = "x".repeat(20 * 1024 * 1024);
    const both: TransportAdapter = { ...answering(() => ({ ok: true, result })), subscribe: adapter.subscribe.bind(adapter) };
    const host = await serve(both);
    try {
      const client = await host.connect();
      await until(() => feeds() === 1);
      client.send(request(1));
      await write(10_000, 1_000);
      await write(3, 10);
      await until(() => client.frames.length === 10_004);
      expect(client.frames).toHaveLength(10_004);
      expect(feeds()).toBe(1);
    } finally {
      host.close();
    }
  });

  it("starts again when the client reconnects, and it is told to read again", async () => {
    const store = new InMemoryBackend();
    const adapter = new BackendAdapter({ backend: store, models: null, feedResume: { maxBytes: 1024 * 1024 } });
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    attachWebSocketServer(wss, adapter, { maxFeedBacklogBytes });
    await new Promise<void>((resolve) => wss.on("listening", resolve));
    const sockets: WsClient[] = [];
    let reconnects = 0;
    const transport = new WebSocketTransport(`ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, {
      connect: (url) => (sockets.push(new WsClient(url)), sockets.at(-1) as never),
      reconnect: { initialDelayMs: 10 },
      onReconnect: () => reconnects++
    });
    const seen: string[] = [];
    transport.subscribe({ method: "changes", params: {} }, (event) => seen.push((event as ChangeEvent).uuid), SYSTEM_CONTEXT);
    const write = async (uuid: string, size = 0) => {
      store.save("Post", { uuid, body: "x".repeat(size) }, SYSTEM_CONTEXT);
      await store.persist(SYSTEM_CONTEXT);
      await pause(5);
    };
    try {
      await until(() => wss.clients.size === 1);
      await pause(50);
      await write("first");
      await until(() => seen.length === 1);
      sockets[0]!.pause(); // a laptop falls asleep
      for (let i = 0; i < 60; i++) await write(`big${i}`, 500_000);
      expect(wss.clients.size).toBe(0);
      sockets[0]!.resume();
      await until(() => reconnects === 1);
      expect(reconnects).toBe(1);
      await write("last");
      await until(() => seen.includes("last"));
      expect(seen.at(-1)).toBe("last");
    } finally {
      transport.close();
      adapter.close();
      wss.close();
    }
  });
});
