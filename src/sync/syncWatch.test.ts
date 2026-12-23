/**
 * Server-initiated sync: a `SyncTargetAdapter` tells subscribers when there are changes to pull, over
 * every transport, and `SyncBackend.watch` reconciles on each notice, so a replica stays current
 * without polling.
 */
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import net from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket as WsClient } from "ws";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { SyncBackend } from "./SyncBackend.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { BackendSyncTarget } from "./BackendSyncTarget.js";
import { RemoteSyncTarget } from "./RemoteSyncTarget.js";
import { SyncTargetAdapter, SYNC_NOTICE } from "../transport/SyncTargetAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { HttpTransport } from "../transport/http/HttpTransport.js";
import { createFetchHandler } from "../transport/http/createFetchHandler.js";
import { createRequestListener } from "../transport/http/createRequestListener.js";
import { WebSocketTransport } from "../transport/ws/WebSocketTransport.js";
import { attachWebSocketServer } from "../transport/ws/attachWebSocketServer.js";
import { StreamTransport } from "../transport/stream/StreamTransport.js";
import { attachStreamServer } from "../transport/stream/attachStreamServer.js";
import type { Transport } from "../core/Transport.js";
import type { SyncChange, SyncTarget } from "../core/SyncTarget.js";
import type { Context } from "../core/types.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const ctx = SYSTEM_CONTEXT;

async function waitFor(check: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A replica: an in-memory store syncing with `remote`, with a `Note` model on top. */
function replica(remote: SyncTarget, nodeId: string) {
  const sync = new SyncBackend({ local: new InMemoryBackend(), remote, nodeId });
  const orm = new RepositoryManager({ backend: sync });
  const notes = orm.define({ name: "Note", properties: { body: text(), owner: text() } });
  return { sync, notes };
}

async function write(r: ReturnType<typeof replica>, uuid: string, body: string, owner = "alice"): Promise<void> {
  r.notes.save(r.notes.createInstance({ uuid, body, owner }));
  await r.notes.persist();
  await r.sync.reconcile(ctx);
}

/** Whether `r` holds note `uuid` with `body` (read from its local store). */
async function holds(r: ReturnType<typeof replica>, uuid: string, body: string): Promise<boolean> {
  const local = (await r.notes.all().filter(eq("uuid", uuid)).list())[0];
  return local?.body === body;
}

const stops: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

describe("in-process sync targets report accepted pushes", () => {
  it("InMemorySyncTarget and BackendSyncTarget tell subscribers what they accepted, not conflicts", async () => {
    for (const target of [new InMemorySyncTarget(), new BackendSyncTarget(new InMemoryBackend())]) {
      const heard: SyncChange[][] = [];
      const stop = target.subscribe((changes) => heard.push([...changes]), ctx);
      const change: SyncChange = { model: "Note", uuid: "n1", kind: "saved", record: { uuid: "n1", body: "a" }, version: "000000000000002:000000:x" };
      await target.push([change], ctx);
      await target.push([{ ...change, version: "000000000000001:000000:x" }], ctx); // older: a conflict
      stop();
      await target.push([{ ...change, version: "000000000000003:000000:x" }], ctx); // after unsubscribing
      expect(heard.map((changes) => changes.map((c) => c.version))).toEqual([["000000000000002:000000:x"]]);
    }
  });

  it("SyncBackend.watch keeps a replica current over a directly-wired target", async () => {
    const target = new InMemorySyncTarget();
    const a = replica(target, "a");
    const b = replica(target, "b");
    stops.push(b.sync.watch(ctx));
    await write(a, "n1", "hello");
    await waitFor(() => holds(b, "n1", "hello"));
  });
});

describe("SyncTargetAdapter's change feed", () => {
  it("sends a notice on subscribe and after an accepted push, and none after unsubscribing", async () => {
    const adapter = new SyncTargetAdapter({ target: new InMemorySyncTarget(), models: null, maxClockSkewMs: null });
    const events: unknown[] = [];
    const stop = adapter.subscribe((event) => events.push(event), ctx);
    await waitFor(() => events.length === 1); // the catch-up notice
    const change: SyncChange = { model: "Note", uuid: "n1", kind: "saved", record: { uuid: "n1", body: "a" }, version: "1" };
    await adapter.handle({ method: "push", params: { changes: [change] } }, ctx);
    await waitFor(() => events.length === 2);
    stop();
    await adapter.handle({ method: "push", params: { changes: [{ ...change, version: "2" }] } }, ctx);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events).toEqual([SYNC_NOTICE, SYNC_NOTICE]);
  });

  it("tells a subscriber only about changes its read policy lets it see", async () => {
    const owned = (ctx: Context) => eq("owner", String(ctx.identity?.id ?? ""));
    const adapter = new SyncTargetAdapter({
      target: new InMemorySyncTarget(),
      models: null,
      maxClockSkewMs: null,
      policy: { read: (_model, ctx) => owned(ctx), write: () => true }
    });
    const alice: Context = { identity: { id: "alice" } };
    const bob: Context = { identity: { id: "bob" } };
    const heard = { alice: 0, bob: 0 };
    stops.push(adapter.subscribe(() => heard.alice++, alice));
    stops.push(adapter.subscribe(() => heard.bob++, bob));
    await waitFor(() => heard.alice === 1 && heard.bob === 1);
    const change: SyncChange = { model: "Note", uuid: "n1", kind: "saved", record: { uuid: "n1", owner: "alice" }, version: "1" };
    const pushed = await adapter.handle({ method: "push", params: { changes: [change] } }, alice);
    expect(pushed.ok).toBe(true);
    await waitFor(() => heard.alice === 2);
    expect(heard.bob).toBe(1);
  });

  it.each([["whole records", {}], ["field by field", { fieldVersions: { owner: "1" } }]])(
    "goes on for the others where the read rule throws for one of them, %s",
    async (_what, extra) => {
      const adapter = new SyncTargetAdapter({
        target: new InMemorySyncTarget(),
        models: null,
        maxClockSkewMs: null,
        policy: { read: (_model, ctx) => eq("owner", ctx.identity!.id), write: () => true } // (nobody signed in: a TypeError)
      });
      const alice: Context = { identity: { id: "alice" } };
      const heard = { nobody: 0, alice: 0 };
      stops.push(adapter.subscribe(() => heard.nobody++, { identity: null }));
      stops.push(adapter.subscribe(() => heard.alice++, alice));
      await waitFor(() => heard.nobody === 1 && heard.alice === 1);
      const change: SyncChange = { model: "Note", uuid: "n1", kind: "saved", record: { uuid: "n1", owner: "alice" }, version: "1", ...extra };
      expect((await adapter.handle({ method: "push", params: { changes: [change] } }, alice)).ok).toBe(true);
      await waitFor(() => heard.alice === 2);
      expect(heard.nobody).toBe(1);
    }
  );

  it("notify() reaches subscribers when the changelog grew elsewhere", async () => {
    const shared = new InMemorySyncTarget();
    // The adapter's view of the store can't see pushes made by another process.
    const blind: SyncTarget = { pull: (c, x, o) => shared.pull(c, x, o), push: (c, x) => shared.push(c, x) };
    const adapter = new SyncTargetAdapter({ target: blind, models: null, maxClockSkewMs: null });
    const b = replica(new RemoteSyncTarget(new InProcessTransport(adapter)), "b");
    stops.push(b.sync.watch(ctx));
    await new Promise((resolve) => setTimeout(resolve, 50)); // its start-up reconciles are done
    const elsewhere = replica(shared, "other");
    await write(elsewhere, "n1", "from another worker");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await holds(b, "n1", "from another worker")).toBe(false);
    adapter.notify();
    await waitFor(() => holds(b, "n1", "from another worker"));
  });

  it("refuses a feed subscriber whose schema the server no longer serves", () => {
    const adapter = new SyncTargetAdapter({
      target: new InMemorySyncTarget(),
      models: null,
      schema: { schemaVersion: 5, minSupportedSchemaVersion: 4 }
    });
    expect(adapter.admitSubscriber({ schemaVersion: 3 })?.code).toBe("SCHEMA_TOO_OLD");
    expect(adapter.admitSubscriber({ schemaVersion: 5 })).toBeNull();
  });
});

describe("SyncBackend.watch", () => {
  it("needs a remote that can subscribe", () => {
    const sync = new SyncBackend({
      local: new InMemoryBackend(),
      remote: { pull: async () => ({ changes: [], cursor: "0" }), push: async () => ({ acknowledged: [], conflicts: [] }) }
    });
    expect(() => sync.watch(ctx)).toThrow(/subscribe/);
  });

  it("folds notices that arrive during a reconcile into one more run", async () => {
    let notice: (() => void) | undefined;
    let pulls = 0;
    let release: (() => void) | undefined;
    const remote: SyncTarget = {
      pull: async () => {
        pulls++;
        if (pulls === 1) await new Promise<void>((resolve) => (release = resolve));
        return { changes: [], cursor: String(pulls) };
      },
      push: async () => ({ acknowledged: [], conflicts: [] }),
      subscribe: (listener) => {
        notice = () => listener([]);
        return () => (notice = undefined);
      }
    };
    const sync = new SyncBackend({ local: new InMemoryBackend(), remote });
    const stop = sync.watch(ctx);
    await waitFor(() => release !== undefined); // the first reconcile is running
    for (let i = 0; i < 5; i++) notice!();
    release!();
    await waitFor(() => pulls === 2);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pulls).toBe(2);
    stop();
    expect(notice).toBeUndefined();
  });

  it("reports a failed reconcile to onError and keeps watching", async () => {
    let notice: (() => void) | undefined;
    let fail = true;
    const errors: unknown[] = [];
    const remote: SyncTarget = {
      pull: async () => {
        if (fail) throw new Error("offline");
        return { changes: [], cursor: "1" };
      },
      push: async () => ({ acknowledged: [], conflicts: [] }),
      subscribe: (listener) => {
        notice = () => listener([]);
        return () => {};
      }
    };
    const sync = new SyncBackend({ local: new InMemoryBackend(), remote });
    stops.push(sync.watch(ctx, { onError: (error) => errors.push(error) }));
    await waitFor(() => errors.length === 1);
    fail = false;
    notice!();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(errors).toHaveLength(1);
  });
});

/** A server adapter over a durable changelog, and a way to reach it over a transport. */
type Serve = (adapter: SyncTargetAdapter) => Promise<{ connect: () => Transport; close: () => Promise<void> }>;

const TRANSPORTS: Record<string, Serve> = {
  "in-process": async (adapter) => ({ connect: () => new InProcessTransport(adapter), close: async () => {} }),
  "HTTP + SSE": async (adapter) => {
    const server: Server = createServer(createRequestListener(adapter));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const transports: HttpTransport[] = [];
    return {
      connect: () => {
        const transport = new HttpTransport(url);
        transports.push(transport);
        return transport;
      },
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        })
    };
  },
  "fetch handler (HTTP + SSE)": async (adapter) => {
    const handler = createFetchHandler(adapter);
    return {
      connect: () => new HttpTransport("https://worker.example", { fetch: (input, init) => handler(new Request(input, init)) }),
      close: async () => {}
    };
  },
  WebSocket: async (adapter) => {
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    attachWebSocketServer(wss, adapter);
    await new Promise<void>((resolve) => wss.on("listening", () => resolve()));
    const url = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`;
    const transports: WebSocketTransport[] = [];
    return {
      connect: () => {
        const transport = new WebSocketTransport(url, { WebSocket: WsClient as never });
        transports.push(transport);
        return transport;
      },
      close: async () => {
        for (const transport of transports) transport.close();
        for (const client of wss.clients) client.terminate();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
      }
    };
  },
  "stream (Unix socket)": async (adapter) => {
    const dir = mkdtempSync(join(tmpdir(), "sync-watch-"));
    const path = join(dir, "sync.sock");
    const server = net.createServer();
    attachStreamServer(server, adapter);
    await new Promise<void>((resolve) => server.listen(path, resolve));
    const transports: StreamTransport[] = [];
    return {
      connect: () => {
        const transport = new StreamTransport(() => net.connect(path));
        transports.push(transport);
        return transport;
      },
      close: async () => {
        for (const transport of transports) transport.close();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        rmSync(dir, { recursive: true, force: true });
      }
    };
  }
};

describe.each(Object.entries(TRANSPORTS))("watch over %s", (_name, serve) => {
  it("a write pushed by one replica reaches a watching replica without polling", async () => {
    const adapter = new SyncTargetAdapter({ target: new BackendSyncTarget(new InMemoryBackend()), models: null });
    const server = await serve(adapter);
    stops.push(server.close);
    const a = replica(new RemoteSyncTarget(server.connect()), "a");
    const b = replica(new RemoteSyncTarget(server.connect()), "b");
    stops.push(b.sync.watch(ctx));

    await write(a, "n1", "first");
    await waitFor(() => holds(b, "n1", "first"));
    await write(a, "n1", "second");
    await waitFor(() => holds(b, "n1", "second"));
  });
});
