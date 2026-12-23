/**
 * What a client has sent so far of a body or a frame costs the server its size, however small the pieces it
 * comes in: each kept as an object of its own would cost some hundred bytes more than it holds, and anyone may
 * send them, since the body is read before the request says who it is from.
 */
import { describe, it, expect } from "vitest";
import { EventEmitter } from "node:events";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createRequestListener } from "./http/createRequestListener.js";
import { createFetchHandler } from "./http/createFetchHandler.js";
import { attachLineReader } from "./stream/ndjson.js";
import type { TransportAdapter } from "../core/Transport.js";

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;

/** The megabytes `run` leaves held, once nothing else is. */
async function held(run: () => Promise<unknown>): Promise<number> {
  const used = async () => {
    for (let i = 0; i < 3; i++) {
      gc();
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const { heapUsed, arrayBuffers } = process.memoryUsage();
    return heapUsed + arrayBuffers;
  };
  const before = await used();
  const kept = await run();
  const after = await used();
  expect(kept).toBeDefined(); // still referenced here
  return (after - before) / 2 ** 20;
}

const PIECES = 200_000;
const seen: unknown[] = [];
const adapter: TransportAdapter = { handle: async (request) => (seen.push(request), { ok: true }) };

const hosts: Record<string, (pieces: number) => { send(piece: Uint8Array): Promise<void>; end(): Promise<unknown> }> = {
  "the HTTP listener": () => {
    const head = { method: "POST", url: "/rpc", headers: { "content-type": "application/json" } };
    const req = Object.assign(new EventEmitter(), head, { destroy: () => {} });
    const answered = new Promise((resolve) => {
      const res = { headersSent: false, writeHead: () => {}, end: resolve };
      createRequestListener(adapter)(req as never, res as never);
    });
    return { send: async (piece) => void req.emit("data", piece), end: () => (req.emit("end"), answered) };
  },
  "the fetch handler": () => {
    let feed!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (controller) => void (feed = controller) }, { highWaterMark: 1 });
    const init = { method: "POST", headers: { "content-type": "application/json" }, body, duplex: "half" };
    const answered = createFetchHandler(adapter)(new Request("http://worker.example/rpc", init as RequestInit));
    return {
      send: async (piece) => {
        feed.enqueue(piece);
        if (feed.desiredSize! <= 0) await new Promise((resolve) => setImmediate(resolve)); // read before the next one
      },
      end: () => (feed.close(), answered)
    };
  },
  "the stream server's line reader": () => {
    const stream = new EventEmitter();
    const line = new Promise((resolve) => {
      const onLine = (text: string) => resolve(seen.push(JSON.parse(text)));
      attachLineReader(stream as never, { onLine, onOversize: () => resolve("too large"), onClose: () => {} });
    });
    return { send: async (piece) => void stream.emit("data", piece), end: () => (stream.emit("data", new Uint8Array([10])), line) };
  }
};

describe.each(Object.entries(hosts))("%s", (_name, open) => {
  it("holds an unfinished body of one-byte pieces at its size", async () => {
    const text = new TextEncoder().encode(`{"method":"count","params":"${"é".repeat(PIECES / 2)}"}`);
    seen.length = 0;
    const client = open(PIECES);
    const megabytes = await held(async () => {
      for (const byte of text) await client.send(new Uint8Array([byte]));
      return client;
    });
    expect(megabytes).toBeLessThan(4); // some 40 when every piece is kept
    await client.end();
    expect(seen).toEqual([{ method: "count", params: "é".repeat(PIECES / 2) }]); // a character's bytes may come in two pieces
  }, 30_000);
});

describe("a body whose declared length is over the limit", () => {
  it("is refused by the HTTP listener without reading it", async () => {
    const server = createServer(createRequestListener(adapter, { maxBodyBytes: 1_000 }));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const headers = { "content-type": "application/json", "content-length": 1_001 };
      const req = httpRequest({ port: (server.address() as AddressInfo).port, method: "POST", path: "/rpc", headers });
      req.on("error", () => {});
      const status = new Promise((resolve) => {
        req.on("response", (res) => resolve(res.statusCode));
        setTimeout(() => resolve("still reading"), 1_000).unref();
      });
      req.write("{"); // and nothing more
      expect(await status).toBe(413);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
