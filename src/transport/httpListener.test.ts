/** The node:http listener's refusal paths: auth, size cap, missing change feed, schema admission, routing. */
import { describe, it, expect } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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
