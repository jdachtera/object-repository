/** The node:http listener's refusal paths: auth, size cap, missing change feed, schema admission, routing. */
import { describe, it, expect } from "vitest";
import { createServer, type Server } from "node:http";
import http2 from "node:http2";
import { connect, type AddressInfo } from "node:net";
import { createRequestListener, type HttpServerOptions } from "./http/createRequestListener.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SCHEMA_HEADER, type TransportAdapter } from "../core/Transport.js";

async function listen(adapter: TransportAdapter, options?: HttpServerOptions): Promise<{ server: Server; url: string }> {
  const server = createServer(createRequestListener(adapter, options));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const withServer = async (adapter: TransportAdapter, options: HttpServerOptions | undefined, run: (url: string) => Promise<void>) => {
  const { server, url } = await listen(adapter, options);
  try {
    await run(url);
  } finally {
    server.closeAllConnections();
    server.close();
  }
};

const JSON_TYPE = { "content-type": "application/json" };
const post = (url: string, body: string) => fetch(`${url}/rpc`, { method: "POST", headers: JSON_TYPE, body });

describe("createRequestListener", () => {
  it("answers 401 UNAUTHORIZED when the context hook throws or rejects", async () => {
    for (const context of [
      () => {
        throw new Error("no token");
      },
      () => Promise.reject(new Error("bad token"))
    ]) {
      await withServer(new BackendAdapter({ backend: new InMemoryBackend(), models: null }), { context }, async (url) => {
        const res = await post(url, "{}");
        expect(res.status).toBe(401);
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe("UNAUTHORIZED");
      });
    }
  });

  it("rejects an oversized body with 413 PAYLOAD_TOO_LARGE", async () => {
    await withServer(new BackendAdapter({ backend: new InMemoryBackend(), models: null }), { maxBodyBytes: 16 }, async (url) => {
      const res = await post(url, "x".repeat(4096));
      expect(res.status).toBe(413);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("PAYLOAD_TOO_LARGE");
    });
  });

  it("answers 501 when the adapter has no change feed, and 404 for unknown routes", async () => {
    const adapter = new BackendAdapter({ backend: new InMemoryBackend(), models: null });
    const noFeed = { handle: adapter.handle.bind(adapter) } as TransportAdapter;
    await withServer(noFeed, undefined, async (url) => {
      const res = await fetch(`${url}/changes`);
      expect(res.status).toBe(501);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("NO_CHANGE_FEED");
      expect((await fetch(`${url}/nowhere`)).status).toBe(404);
      expect((await fetch(`${url}/rpc`)).status).toBe(404); // GET on the RPC path is not a route
    });
  });

  it("refuses a subscriber the adapter will not admit, passing along its parsed schema header", async () => {
    const seen: unknown[] = [];
    const adapter = {
      handle: async () => ({ ok: true }),
      subscribe: () => () => {},
      admitSubscriber: (schema: unknown) => {
        seen.push(schema);
        return { code: "SCHEMA_MISMATCH", message: "no" };
      }
    } as unknown as TransportAdapter;
    await withServer(adapter, undefined, async (url) => {
      const res = await fetch(`${url}/changes`, { headers: { [SCHEMA_HEADER]: JSON.stringify({ fingerprint: "f" }) } });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe("SCHEMA_MISMATCH");
      // Absent, malformed and non-object headers all count as "no schema advertised".
      await fetch(`${url}/changes`);
      await fetch(`${url}/changes`, { headers: { [SCHEMA_HEADER]: "{not json" } });
      await fetch(`${url}/changes`, { headers: { [SCHEMA_HEADER]: "7" } });
    });
    expect(seen).toEqual([{ fingerprint: "f" }, undefined, undefined, undefined]);
  });

  it("answers an adapter that throws with 500, without its error's text", async () => {
    const adapter = {
      handle: async () => {
        throw new Error("secret: connection string postgres://admin:pw@db");
      }
    } as unknown as TransportAdapter;
    await withServer(adapter, undefined, async (url) => {
      const res = await post(url, "{}");
      expect(res.status).toBe(500);
      expect(await res.text()).not.toContain("secret");
    });
  });

  it("serves RPC and the change feed on custom paths", async () => {
    const adapter = new BackendAdapter({ backend: new InMemoryBackend(), models: null });
    await withServer(adapter, { rpcPath: "/api/call", changesPath: "/api/stream" }, async (url) => {
      expect((await fetch(`${url}/rpc`, { method: "POST", headers: JSON_TYPE, body: "{}" })).status).toBe(404);
      expect((await fetch(`${url}/api/call`, { method: "POST", headers: JSON_TYPE, body: "nope" })).status).toBe(400);
      const stream = await fetch(`${url}/api/stream`);
      expect(stream.status).toBe(200);
      expect(stream.headers.get("content-type")).toBe("text/event-stream");
      await stream.body!.cancel();
    });
  });
});

describe("createRequestListener, sent requests ahead of their answers", () => {
  const rpc = (id: number) => {
    const body = JSON.stringify({ method: "query", params: { id } });
    return `POST /rpc HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
  };
  /** One connection to `url`, and what came back on it. */
  const open = async (url: string) => {
    const socket = connect(Number(new URL(url).port), "127.0.0.1");
    const seen = { text: "", gone: false };
    socket.on("data", (chunk) => (seen.text += String(chunk)));
    socket.on("close", () => (seen.gone = true));
    socket.on("error", () => {});
    await new Promise<void>((resolve) => socket.on("connect", resolve));
    return { socket, seen };
  };
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 1_000 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
  };

  it("starts none while the answer before it lies unread, and answers all once they are read", async () => {
    let started = 0;
    const result = "x".repeat(512 * 1024);
    const adapter: TransportAdapter = { handle: async () => (started++, { ok: true, result }) };
    await withServer(adapter, undefined, async (url) => {
      const { socket, seen } = await open(url);
      socket.pause();
      socket.write(Array.from({ length: 100 }, (_, i) => rpc(i)).join(""));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(started).toBeLessThan(50); // what the system's buffers take
      let bytes = 0;
      socket.removeAllListeners("data").on("data", (chunk) => (bytes += chunk.length));
      socket.resume();
      await until(() => bytes >= 100 * result.length);
      expect(started).toBe(100);
      expect(bytes).toBeGreaterThan(100 * result.length);
      expect(seen.gone).toBe(false);
      socket.destroy();
    });
  });

  it("leaves most of them unread while one takes its time", async () => {
    let answer = () => {};
    let started = 0;
    const slow = new Promise<void>((resolve) => (answer = resolve));
    const adapter: TransportAdapter = { handle: () => slow.then(() => (started++, { ok: true })) };
    const { server, url } = await listen(adapter);
    let received = 0;
    server.on("request", () => received++);
    try {
      const { socket, seen } = await open(url);
      const sent = 20_000; // each comes with a body, after which Node reads on by itself
      socket.write(Array.from({ length: sent }, (_, i) => rpc(i)).join(""));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(received).toBeLessThan(5_000);
      answer();
      await until(() => started === sent);
      expect(started).toBe(sent);
      expect(seen.gone).toBe(false);
      socket.destroy();
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("answers any number of them, in order", async () => {
    let running = 0;
    let peak = 0;
    const adapter: TransportAdapter = {
      handle: async (request) => {
        peak = Math.max(peak, ++running);
        await Promise.resolve();
        running--;
        return { ok: true, result: (request.params as { id: number }).id };
      }
    };
    await withServer(adapter, undefined, async (url) => {
      const { socket, seen } = await open(url);
      socket.write(Array.from({ length: 3_000 }, (_, i) => rpc(i)).join(""));
      const answers = () => [...seen.text.matchAll(/"result":(\d+)/g)].map((match) => Number(match[1]));
      await until(() => answers().length === 3_000);
      expect(answers()).toEqual(Array.from({ length: 3_000 }, (_, i) => i));
      expect(peak).toBe(1);
      socket.destroy();
    });
  });

  it("opens one change feed on a connection, cuts one that asks for more behind it, and hears of one that leaves", async () => {
    let opened = 0;
    let feeds = 0;
    const adapter: TransportAdapter = {
      handle: async () => ({ ok: true }),
      subscribe: () => {
        opened++;
        feeds++;
        return () => void feeds--;
      }
    };
    await withServer(adapter, undefined, async (url) => {
      const get = "GET /changes HTTP/1.1\r\nHost: x\r\n\r\n";
      for (const [asked, more] of [[1, true], [50, true], [50, false], [500, true], [500, false]] as const) {
        const { socket, seen } = await open(url);
        opened = 0;
        socket.write(get.repeat(asked));
        await until(() => seen.text.includes(":ok"));
        expect(opened).toBe(1);
        expect(seen.gone).toBe(false);
        if (more) socket.write(get);
        else socket.destroy();
        await until(() => seen.gone && feeds === 0);
        expect([seen.gone, feeds, opened]).toEqual([true, 0, 1]);
      }
    });
  });

  it.each([1, 2])("opens no change feed for a client that left while it was being authenticated, over HTTP/%i", async (version) => {
    let opened = 0;
    let known = 0;
    const adapter: TransportAdapter = { handle: async () => ({ ok: true }), subscribe: () => (opened++, () => {}) };
    const context = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      known++;
      return { identity: null };
    };
    const listener = createRequestListener(adapter, { context });
    const server = version === 1 ? createServer(listener) : http2.createServer(listener as never);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const session = version === 2 ? http2.connect(url) : null;
    try {
      if (session) {
        const stream = session.request({ ":path": "/changes" });
        stream.on("error", () => {});
        await new Promise((resolve) => setTimeout(resolve, 20));
        stream.close();
      } else await fetch(`${url}/changes`, { signal: AbortSignal.timeout(20) }).catch(() => {});
      await until(() => known === 1);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect([known, opened]).toEqual([1, 0]);
    } finally {
      session?.destroy();
      server.close();
    }
  });

  it("hears of a change feed's client leaving, though its request came with a body, which nobody reads", async () => {
    let feeds = 0;
    const adapter: TransportAdapter = { handle: async () => ({ ok: true }), subscribe: () => (feeds++, () => void feeds--) };
    const { server, url } = await listen(adapter);
    const connections = () => new Promise<number>((resolve) => server.getConnections((_error, count) => resolve(count)));
    try {
      for (const [length, sent] of [[3, 3], [150_000, 150_000], [150_000, 149_000]]) {
        const { socket, seen } = await open(url);
        socket.write(`GET /changes HTTP/1.1\r\nHost: x\r\nContent-Length: ${length}\r\n\r\n${"x".repeat(sent!)}`);
        await until(() => seen.text.includes(":ok"));
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(feeds).toBe(1); // that the body is over doesn't end it
        socket.destroy();
        for (let i = 0; i < 100 && (feeds || (await connections())); i++) await new Promise((resolve) => setTimeout(resolve, 10));
        expect([length, sent, feeds, await connections()]).toEqual([length, sent, 0, 0]);
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
