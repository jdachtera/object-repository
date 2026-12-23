import { describe, it, expect, vi } from "vitest";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { StreamTransport } from "./stream/StreamTransport.js";
import { attachStreamServer } from "./stream/attachStreamServer.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { command, commandClient, requireRole } from "./command.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { gt } from "../expressions/builders.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { generateUuid } from "../core/uuid.js";

const ctx = SYSTEM_CONTEXT;

async function withUnixServer<T>(
  adapter: BackendAdapter,
  fn: (sockPath: string, server: net.Server) => Promise<T>,
  opts: Parameters<typeof attachStreamServer>[2] = {}
): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "orm-stream-"));
  const sockPath = join(dir, "test.sock");
  const server = net.createServer();
  attachStreamServer(server, adapter, opts);
  await new Promise<void>((resolve) => server.listen(sockPath, resolve));
  try {
    return await fn(sockPath, server);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Stream transport over Unix socket", () => {
  it("runs the full typed ORM (request/response) over a net Unix socket", async () => {
    const inner = new InMemoryBackend();
    await withUnixServer(new BackendAdapter({ backend: inner, models: null }), async (sockPath) => {
      const sock = net.connect(sockPath);
      const transport = new StreamTransport(sock);
      try {
        const orm = new RepositoryManager({
          backend: new RemoteBackend(transport, inner.capabilities),
        });
        const users = orm.define({ name: "User", properties: { name: text(), age: integer() } });
        users.save(users.createInstance({ name: "Ali", age: 31 }));
        users.save(users.createInstance({ name: "Ece", age: 27 }));
        await users.persist();

        expect(await users.all().list()).toHaveLength(2);
        const over30 = await users.all().filter(gt("age", 30)).list();
        expect(over30.map((u) => u.name)).toEqual(["Ali"]);
      } finally {
        transport.close();
      }
    });
  });

  it("runs commands with hello context and delivers change events", async () => {
    const inner = new InMemoryBackend();
    const orm = new RepositoryManager({ backend: inner });
    const notes = orm.define({ name: "Note", properties: { body: text() } });

    const commands = {
      addNote: command({
        input: z.object({ body: z.string().min(1) }),
        use: [requireRole("agent")],
        handler: async ({ body }, commandCtx) => {
          const item = notes.createInstance({ body: `${commandCtx.identity?.id}:${body}` });
          notes.save(item);
          await notes.persist();
          return { uuid: item.uuid };
        },
      }),
    };

    await withUnixServer(
      new BackendAdapter({ backend: inner, models: null, commands }),
      async (sockPath) => {
        const sock = net.connect(sockPath);
        let gotHello: Record<string, unknown> | null = null;
        const transport = new StreamTransport(sock, {
          hello: { v: 1, agent: "codex", name: "lena" },
          onHello: (h) => {
            gotHello = h;
          },
        });
        const delivered: unknown[] = [];
        try {
          const client = commandClient<typeof commands>(transport, {
            onChanges: (changes) => delivered.push(...changes),
          });
          const res = await client.addNote({ body: "hello" });
          expect(typeof res.uuid).toBe("string");
          expect(gotHello).toMatchObject({ type: "hello", v: 1, daemon: "test" });
          expect(delivered).toHaveLength(1);
          expect(delivered[0]).toMatchObject({ model: "Note", uuid: res.uuid, kind: "saved" });
        } finally {
          transport.close();
        }
      },
      {
        context: (hello) => ({
          identity: { id: String(hello.name ?? "anon"), roles: ["agent"] },
        }),
        hello: (_clientHello, resolvedCtx) => ({ v: 1, daemon: "test", who: resolvedCtx.identity?.id }),
      }
    );
  });

  it("delivers the live change event feed over the stream", async () => {
    const inner = new InMemoryBackend();
    await withUnixServer(new BackendAdapter({ backend: inner, models: null }), async (sockPath) => {
      const transport = new StreamTransport(() => net.connect(sockPath));
      const events: Array<{ uuid: string; model: string; kind: string }> = [];
      const unsub = transport.subscribe({ method: "changes", params: {} }, (e) => events.push(e as (typeof events)[number]), ctx);
      try {
        await vi.waitFor(
          async () => {
            inner.save("User", { uuid: generateUuid(), name: "x" }, ctx);
            await inner.persist(ctx);
            expect(events.length).toBeGreaterThan(0);
          },
          { timeout: 2000, interval: 50 }
        );
        expect(events[0]).toMatchObject({ model: "User", kind: "saved" });
      } finally {
        unsub();
        transport.close();
      }
    });
  });

  it("interleaves concurrent requests out of order and correlates replies by id", async () => {
    const inner = new InMemoryBackend();
    const commands = {
      echoDelay: command({
        input: z.object({ tag: z.string(), delayMs: z.number() }),
        handler: async ({ tag, delayMs }) => {
          await new Promise((r) => setTimeout(r, delayMs));
          return { tag };
        },
      }),
    };

    await withUnixServer(new BackendAdapter({ backend: inner, models: null, commands }), async (sockPath) => {
      const transport = new StreamTransport(net.connect(sockPath));
      try {
        const order: string[] = [];
        const client = commandClient<typeof commands>(transport);
        const pSlow = client.echoDelay({ tag: "slow", delayMs: 80 }).then((r) => {
          order.push(r.tag);
          return r;
        });
        const pFast = client.echoDelay({ tag: "fast", delayMs: 5 }).then((r) => {
          order.push(r.tag);
          return r;
        });
        const [slow, fast] = await Promise.all([pSlow, pFast]);
        expect(slow).toEqual({ tag: "slow" });
        expect(fast).toEqual({ tag: "fast" });
        expect(order).toEqual(["fast", "slow"]);
      } finally {
        transport.close();
      }
    });
  });

  it("rejects an oversized frame (> 8 MiB) with an error frame and closes the socket", async () => {
    const inner = new InMemoryBackend();
    await withUnixServer(new BackendAdapter({ backend: inner, models: null }), async (sockPath) => {
      const raw = net.connect(sockPath);
      await new Promise<void>((resolve) => raw.on("connect", resolve));

      const received: string[] = [];
      let closed = false;
      raw.on("data", (chunk) => received.push(chunk.toString("utf8")));
      await new Promise<void>((resolve) => {
        raw.on("close", () => {
          closed = true;
          resolve();
        });
        const big = "x".repeat(8 * 1024 * 1024 + 64);
        raw.write(JSON.stringify({ type: "request", id: 1, op: { method: "query", params: big } }) + "\n");
      });

      expect(closed).toBe(true);
      const frames = received.join("").trim().split("\n").map((l) => JSON.parse(l) as { type: string; error?: { code: string } });
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatchObject({ type: "error", error: { code: "FRAME_TOO_LARGE" } });
    });
  });

  it("rejects a malformed bad frame with an error frame and keeps serving valid requests", async () => {
    const inner = new InMemoryBackend();
    await withUnixServer(new BackendAdapter({ backend: inner, models: null }), async (sockPath) => {
      const raw = net.connect(sockPath);
      await new Promise<void>((resolve) => raw.on("connect", resolve));

      const lines: Array<{ type: string; id?: number; error?: { code: string }; response?: { ok: boolean } }> = [];
      let buf = "";
      raw.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let idx: number;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) lines.push(JSON.parse(line) as (typeof lines)[number]);
        }
      });

      raw.write("not valid json{{{\n");
      raw.write('{"type":"unknown"}\n');
      raw.write(JSON.stringify({ type: "request", id: 7, op: { method: "handshake", params: { fingerprint: "" } } }) + "\n");

      await vi.waitFor(() => expect(lines).toHaveLength(3), { timeout: 2000 });
      expect(lines[0]).toMatchObject({ type: "error", error: { code: "BAD_FRAME" } });
      expect(lines[1]).toMatchObject({ type: "error", error: { code: "BAD_FRAME" } });
      expect(lines[2]).toMatchObject({ type: "response", id: 7, response: { ok: true } });
      raw.end();
    });
  });

  it("connects to a versioned server though the feed of a repository defined before the handshake is refused first", async () => {
    const inner = new InMemoryBackend();
    const adapter = new BackendAdapter({ backend: inner, models: null, schema: { schemaVersion: 2, minSupportedSchemaVersion: 1 } });
    await withUnixServer(adapter, async (sockPath) => {
      const told: Array<{ code?: string }> = [];
      const transport = new StreamTransport(() => net.connect(sockPath), { onError: (error) => told.push(error as { code?: string }) });
      try {
        const remote = new RemoteBackend(transport, inner.capabilities);
        const orm = new RepositoryManager({ backend: remote, schema: { schemaVersion: 1 } });
        const users = orm.define({ name: "User", properties: { name: text() } });
        const events: string[] = [];
        remote.changes((event) => events.push(event.uuid), ctx);
        await remote.handshake(orm.fingerprint(), ctx, { schemaVersion: 1 });
        expect(told).toEqual([expect.objectContaining({ code: "SCHEMA_TOO_OLD" })]);
        expect(await users.all().list()).toEqual([]);
        // The feed opened again with the handshake delivers.
        await vi.waitFor(async () => {
          inner.save("User", { uuid: "a", name: "x" }, ctx);
          await inner.persist(ctx);
          expect(events).toContain("a");
        });
      } finally {
        transport.close();
      }
    });
  });

  it("an error frame fails no request the server goes on to answer", async () => {
    const inner = new InMemoryBackend();
    // A `hello` this server doesn't wait for is answered with BAD_FRAME, and what follows it is served all the same.
    await withUnixServer(new BackendAdapter({ backend: inner, models: null }), async (sockPath) => {
      const told: unknown[] = [];
      const transport = new StreamTransport(net.connect(sockPath), { hello: { v: 1 }, onError: (error) => told.push(error) });
      try {
        expect(await transport.request({ method: "handshake", params: { fingerprint: "" } }, ctx)).toMatchObject({ ok: true });
        expect(told).toEqual([expect.objectContaining({ code: "BAD_FRAME" })]);
      } finally {
        transport.close();
      }
    });
  });

  it("onError hears of an error, whatever the server sends for one", async () => {
    const unreadable = { code: 1, message: { toString: 1 } };
    const errors = [undefined, null, 7, {}, { code: "X" }, { message: "no code" }, unreadable, { code: "X", message: "Y" }];
    const frames = errors.map((error) => JSON.stringify({ type: "error", error }) + "\n");
    const server = net.createServer((sock) => void sock.write(frames.join("")));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const told: Array<{ code?: unknown; message: unknown }> = [];
    const socket = net.connect((server.address() as net.AddressInfo).port, "127.0.0.1");
    const transport = new StreamTransport(socket, { onError: (error) => told.push(error) });
    try {
      await vi.waitFor(() => expect(told).toHaveLength(frames.length));
      for (const { code, message } of told) expect([typeof message, typeof (code ?? "")]).toEqual(["string", "string"]);
      expect(told.slice(5).map(({ message }) => message)).toEqual(["no code", "Stream protocol error", "Y"]);
      expect(told.at(-1)).toEqual({ code: "X", message: "Y" });
    } finally {
      transport.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("a request fails with what the server said last before it closed the connection", async () => {
    const adapter = new BackendAdapter({ backend: new InMemoryBackend(), models: null });
    const refuses = { context: () => Promise.reject(new Error("no such user")) };
    await withUnixServer(adapter, async (sockPath) => {
      const transport = new StreamTransport(net.connect(sockPath));
      const request = transport.request({ method: "handshake", params: { fingerprint: "" } }, ctx);
      await expect(request).rejects.toThrow("Connection could not be authenticated.");
    }, refuses);
  });

  it("a refused feed is no reason for a connection that closes later", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orm-stream-"));
    const server = net.createServer((sock) => {
      let asked = 0;
      sock.write(JSON.stringify({ type: "error", error: { code: "SCHEMA_TOO_OLD", message: "Upgrade." } }) + "\n");
      sock.on("data", () => {
        if (asked++) sock.end();
        else sock.write(JSON.stringify({ type: "response", id: 0, response: { ok: true } }) + "\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(join(dir, "s.sock"), resolve));
    const transport = new StreamTransport(net.connect(join(dir, "s.sock")));
    try {
      const request = () => transport.request({ method: "handshake", params: { fingerprint: "" } }, ctx);
      expect(await request()).toEqual({ ok: true });
      await expect(request()).rejects.toThrow("Stream connection closed");
    } finally {
      transport.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("discards a partial trailing line at EOF cleanly on both server and client", async () => {
    const inner = new InMemoryBackend();
    let serverSawError = false;
    await withUnixServer(new BackendAdapter({ backend: inner, models: null }), async (sockPath) => {
      const raw = net.connect(sockPath);
      await new Promise<void>((resolve) => raw.on("connect", resolve));
      raw.on("error", () => {
        serverSawError = true;
      });
      // Send a half-line and close without newline
      raw.write('{"type":"request","id":1,"op":{"method":"handshake"');
      await new Promise<void>((resolve) => raw.end(resolve));
      expect(serverSawError).toBe(false);

      // Next connection still works cleanly
      const transport = new StreamTransport(net.connect(sockPath));
      try {
        const res = await transport.request({ method: "handshake", params: { fingerprint: "" } }, ctx);
        expect(res.ok).toBe(true);
      } finally {
        transport.close();
      }
    });

    // Also test client side receiving a partial line followed by EOF while a request is in flight
    const dir = mkdtempSync(join(tmpdir(), "orm-stream-eof-"));
    const sockPath = join(dir, "eof.sock");
    const server = net.createServer((sock) => {
      sock.once("data", () => {
        sock.write('{"type":"response","id":0,"response":{"ok":tr');
        sock.end();
      });
    });
    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    try {
      const transport = new StreamTransport(net.connect(sockPath));
      await expect(transport.request({ method: "handshake", params: { fingerprint: "" } }, ctx)).rejects.toThrow(/closed/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
