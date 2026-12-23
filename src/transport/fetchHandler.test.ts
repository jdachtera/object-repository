/** createFetchHandler: the RPC and SSE protocol of createRequestListener, as `(Request) => Promise<Response>`. */
import { describe, it, expect, vi } from "vitest";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createFetchHandler, type FetchHandlerOptions } from "./http/createFetchHandler.js";
import { HttpTransport } from "./http/HttpTransport.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { gt } from "../expressions/builders.js";
import { SCHEMA_HEADER, type TransportAdapter } from "../core/Transport.js";
import { SYSTEM_CONTEXT, type Context } from "../core/types.js";
import { generateUuid } from "../core/uuid.js";

const ctx = SYSTEM_CONTEXT;

async function collectGarbage(): Promise<void> {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  for (let i = 0; i < 3; i++) {
    gc();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
const BASE = "https://worker.example";

/** A transport whose `fetch` calls the handler directly, as a Worker's runtime would. */
function transportFor(handler: (request: Request) => Promise<Response>, options: ConstructorParameters<typeof HttpTransport>[1] = {}) {
  return new HttpTransport(BASE, { ...options, fetch: (input, init) => handler(new Request(input, init)) });
}

const JSON_TYPE = { "content-type": "application/json" };
const call = (handler: (request: Request) => Promise<Response>, path: string, init: RequestInit = {}) => {
  const headers = { ...(init.method === "POST" ? JSON_TYPE : {}), ...(init.headers as object) };
  return handler(new Request(`${BASE}${path}`, { ...init, headers }));
};
const code = async (res: Response) => ((await res.json()) as { error: { code: string } }).error.code;

describe("createFetchHandler", () => {
  it("runs the full typed ORM through HttpTransport", async () => {
    const inner = new InMemoryBackend();
    const handler = createFetchHandler(new BackendAdapter({ backend: inner, models: null }));
    const orm = new RepositoryManager({ backend: new RemoteBackend(transportFor(handler), inner.capabilities) });
    const users = orm.define({ name: "User", properties: { name: text(), age: integer() } });

    users.save(users.createInstance({ name: "Peter", age: 35 }));
    users.save(users.createInstance({ name: "John", age: 40 }));
    await users.persist();

    expect(await users.all().list()).toHaveLength(2);
    expect((await users.all().filter(gt("age", 38)).list()).map((u) => u.name)).toEqual(["John"]);
  });

  it("delivers the change feed over SSE, and unsubscribes when the client goes", async () => {
    const inner = new InMemoryBackend();
    const adapter = new BackendAdapter({ backend: inner, models: null });
    let live = 0;
    const counting: TransportAdapter = {
      handle: adapter.handle.bind(adapter),
      subscribe: (onEvent, context) => {
        live += 1;
        const stop = adapter.subscribe(onEvent, context);
        return () => {
          live -= 1;
          stop();
        };
      }
    };
    const transport = transportFor(createFetchHandler(counting));
    const events: Array<{ model: string; kind: string }> = [];
    const unsubscribe = transport.subscribe({ method: "changes", params: {} }, (event) => events.push(event as (typeof events)[number]), ctx);
    await vi.waitFor(
      async () => {
        inner.save("User", { uuid: generateUuid(), name: "x" }, ctx);
        await inner.persist(ctx);
        expect(events.length).toBeGreaterThan(0);
      },
      { timeout: 2000, interval: 50 }
    );
    expect(events[0]).toMatchObject({ model: "User", kind: "saved" });
    expect(live).toBe(1);
    // In undici a Request's signal follows the caller's through a weak reference: collect garbage
    // first, so a handler that kept only the signal (not the Request) would miss the abort every time.
    await collectGarbage();
    unsubscribe();
    await vi.waitFor(() => expect(live).toBe(0), { timeout: 2000 });
  });

  it("builds the context from the Request, and answers 401 when that throws or rejects", async () => {
    const seen: Context[] = [];
    const adapter: TransportAdapter = {
      handle: async (_request, context) => {
        seen.push(context);
        return { ok: true, result: null };
      }
    };
    const options: FetchHandlerOptions = {
      context: (request) => {
        const token = request.headers.get("authorization");
        if (!token) throw new Error("no token");
        if (token === "bad") return Promise.reject(new Error("bad token"));
        return { ...ctx, user: token } as Context;
      }
    };
    const handler = createFetchHandler(adapter, options);
    const rpc = (authorization?: string) =>
      call(handler, "/rpc", { method: "POST", body: "{}", headers: authorization ? { authorization } : {} });

    expect((await rpc("alice")).status).toBe(200);
    expect(seen).toEqual([expect.objectContaining({ user: "alice" })]);
    for (const res of [await rpc(), await rpc("bad")]) {
      expect(res.status).toBe(401);
      expect(await code(res)).toBe("UNAUTHORIZED");
    }
    const feed = await call(createFetchHandler({ ...adapter, subscribe: () => () => {} }, options), "/changes");
    expect(feed.status).toBe(401);
  });

  it("rejects an oversized body with 413, whether or not it declares its length", async () => {
    const handler = createFetchHandler(new BackendAdapter({ backend: new InMemoryBackend(), models: null }), { maxBodyBytes: 16 });
    const declared = await call(handler, "/rpc", { method: "POST", body: "x".repeat(4096) });
    expect(declared.status).toBe(413);
    expect(await code(declared)).toBe("PAYLOAD_TOO_LARGE");

    // A streamed body carries no content-length: the handler stops reading once it passes the limit.
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        if (pulled > 1000) return controller.close();
        controller.enqueue(new Uint8Array(8));
      }
    });
    const streamed = await handler(new Request(`${BASE}/rpc`, { method: "POST", headers: JSON_TYPE, body, duplex: "half" } as RequestInit));
    expect(streamed.status).toBe(413);
    expect(pulled).toBeLessThan(10);
  });

  it("answers 400 for a body that breaks off, which is the client's doing and nothing for onError", async () => {
    const heard: unknown[] = [];
    const adapter = new BackendAdapter({ backend: new InMemoryBackend(), models: null, onError: (error) => heard.push(error) });
    const handler = createFetchHandler(adapter);
    const body = new ReadableStream<Uint8Array>({ pull: (controller) => controller.error(new Error("connection lost")) });
    const res = await handler(new Request(`${BASE}/rpc`, { method: "POST", headers: JSON_TYPE, body, duplex: "half" } as RequestInit));
    expect([res.status, await code(res), heard]).toEqual([400, "BAD_REQUEST", []]);
  });

  it("answers 400 for a malformed body, 501 without a change feed, 404 off its routes", async () => {
    const adapter = new BackendAdapter({ backend: new InMemoryBackend(), models: null });
    const handler = createFetchHandler({ handle: adapter.handle.bind(adapter) });
    const bad = await call(handler, "/rpc", { method: "POST", body: "not json" });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toEqual({ ok: false, error: { code: "BAD_REQUEST", message: "The request body is not valid JSON." } });
    // An adapter that throws answers 500 without its error's text.
    const throwing = createFetchHandler({
      handle: async () => {
        throw new Error("secret: connection string postgres://admin:pw@db");
      }
    });
    const failed = await call(throwing, "/rpc", { method: "POST", body: "{}" });
    expect(failed.status).toBe(500);
    expect(await failed.text()).not.toContain("secret");
    const feed = await call(handler, "/changes");
    expect(feed.status).toBe(501);
    expect(await code(feed)).toBe("NO_CHANGE_FEED");
    expect((await call(handler, "/nowhere")).status).toBe(404);
    expect((await call(handler, "/rpc")).status).toBe(404); // GET on the RPC path is not a route
    // The pathname is what's matched: a query string doesn't hide the route.
    expect((await call(handler, "/rpc?x=1", { method: "POST", body: "{}" })).status).not.toBe(404);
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
    const handler = createFetchHandler(adapter);
    const res = await call(handler, "/changes", { headers: { [SCHEMA_HEADER]: JSON.stringify({ fingerprint: "f" }) } });
    expect(res.status).toBe(409);
    expect(await code(res)).toBe("SCHEMA_MISMATCH");
    await call(handler, "/changes");
    await call(handler, "/changes", { headers: { [SCHEMA_HEADER]: "{not json" } });
    await call(handler, "/changes", { headers: { [SCHEMA_HEADER]: "7" } });
    expect(seen).toEqual([{ fingerprint: "f" }, undefined, undefined, undefined]);
  });

  it("serves RPC and the change feed on custom paths", async () => {
    const handler = createFetchHandler(new BackendAdapter({ backend: new InMemoryBackend(), models: null }), {
      rpcPath: "/api/call",
      changesPath: "/api/stream"
    });
    expect((await call(handler, "/rpc", { method: "POST", body: "{}" })).status).toBe(404);
    expect((await call(handler, "/api/call", { method: "POST", body: "nope" })).status).toBe(400);
    const stream = await call(handler, "/api/stream");
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toBe("text/event-stream");
    await stream.body!.cancel();
  });
});
