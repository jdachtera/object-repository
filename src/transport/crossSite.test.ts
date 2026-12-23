/**
 * A page of another origin in the browser of a signed-in user: the browser sends the user's cookie with what the
 * page sends, so a host has to tell by other means whether the page may use it. A bearer token is no such thing:
 * only a page that knows it can send it.
 */
import { describe, it, expect } from "vitest";
import { createServer } from "node:http";
import net, { type AddressInfo } from "node:net";
import { WebSocketServer, WebSocket } from "ws";
import { createRequestListener } from "./http/createRequestListener.js";
import { createFetchHandler } from "./http/createFetchHandler.js";
import { HttpTransport } from "./http/HttpTransport.js";
import { attachWebSocketServer, type UpgradeRequest } from "./ws/attachWebSocketServer.js";
import { WebSocketTransport } from "./ws/WebSocketTransport.js";
import { attachStreamServer } from "./stream/attachStreamServer.js";
import { DurableObjectSocketHost, type HibernatableSocket } from "./ws/DurableObjectSocketHost.js";
import type { AllowedOrigins } from "./crossSite.js";
import type { TransportAdapter } from "../core/Transport.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const port = (server: { address(): unknown }) => (server.address() as AddressInfo).port;
const body = `{"method":"command","params":{"name":"transfer"}}`;

/** An adapter that notes what reached it. */
function noting() {
  const reached: string[] = [];
  const adapter: TransportAdapter = { handle: async ({ method }) => (reached.push(method), { ok: true }) };
  const context = () => (reached.push("context"), SYSTEM_CONTEXT);
  return { reached, adapter, context };
}

describe("POST /rpc takes JSON alone, which a page of another origin can't send unasked", () => {
  type Post = (init: RequestInit) => Promise<Response>;
  const hosts: Record<string, (run: (post: Post, reached: string[]) => Promise<void>) => Promise<void>> = {
    "the HTTP listener": async (run) => {
      const { reached, adapter, context } = noting();
      const server = createServer(createRequestListener(adapter, { context }));
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        await run((init) => fetch(`http://127.0.0.1:${port(server)}/rpc`, { method: "POST", ...init }), reached);
      } finally {
        server.closeAllConnections();
        server.close();
      }
    },
    "the fetch handler": async (run) => {
      const { reached, adapter, context } = noting();
      const handle = createFetchHandler(adapter, { context });
      await run((init) => handle(new Request("http://worker.example/rpc", { method: "POST", ...init })), reached);
    }
  };

  describe.each(Object.entries(hosts))("%s", (_name, withHost) => {
    it("refuses every other content type with 415, before it asks who sent it", async () => {
      await withHost(async (post, reached) => {
        for (const type of [
          "text/plain",
          "text/plain;charset=UTF-8",
          "text/plain; x=application/json",
          "text/plain, application/json",
          "application/x-www-form-urlencoded",
          "multipart/form-data; boundary=application/json",
          "application/jsonp",
          "application/x+jsonx",
          "json",
          "+json"
        ]) {
          const res = await post({ body, headers: { "content-type": type } });
          expect([type, res.status]).toEqual([type, 415]);
          expect(await res.json()).toEqual({
            ok: false,
            error: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Send the request with the header content-type: application/json." }
          });
        }
        // A Blob without a type is sent without the header, and without asking first.
        expect((await post({ body: new Blob([body]) })).status).toBe(415);
        expect((await post({ body: new TextEncoder().encode(body) })).status).toBe(415);
        expect(reached).toEqual([]);
      });
    });

    it("takes JSON however it is written, and what every HttpTransport sends", async () => {
      await withHost(async (post, reached) => {
        for (const type of [
          "application/json",
          "application/json; charset=utf-8",
          "Application/JSON ;charset=utf-8",
          "application/vnd.api+json",
          "application/problem+json; v=1"
        ]) {
          expect([type, (await post({ body, headers: { "content-type": type } })).status]).toEqual([type, 200]);
        }
        // A client that names the header itself, in another spelling, sends both.
        const transport = new HttpTransport("", { fetch: (_url, init) => post(init!), headers: { "Content-Type": "application/json" } });
        expect(await transport.request({ method: "count", params: {} }, SYSTEM_CONTEXT)).toEqual({ ok: true });
        expect(reached.filter((what) => what !== "context")).toEqual([...Array<string>(5).fill("command"), "count"]);
      });
    });
  });
});

describe("a WebSocket upgrade from a page of another origin", () => {
  /** Whether an upgrade with these headers is let in, and what the host said otherwise. */
  type Dial = (headers: Record<string, string>) => Promise<{ admitted: boolean; code: number; says: string }>;
  const HOST = "app.example.com";

  type WithHost = (options: { allowedOrigins?: AllowedOrigins }, run: (dial: Dial, reached: string[]) => Promise<void>) => Promise<void>;
  const hosts: Record<string, WithHost> = {
    "the WebSocket server": async (options, run) => {
      const { reached, adapter, context } = noting();
      const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
      attachWebSocketServer(server, adapter, { ...options, context });
      await new Promise<void>((resolve) => server.on("listening", resolve));
      const dial: Dial = (headers) =>
        new Promise((resolve) => {
          const socket = new WebSocket(`ws://127.0.0.1:${port(server)}`, { headers: { host: HOST, ...headers } });
          socket.on("error", () => {});
          socket.on("open", () => socket.send(`{"type":"request","id":1,"op":{"method":"query"}}`));
          socket.on("message", () => (resolve({ admitted: true, code: 0, says: "" }), socket.close()));
          socket.on("close", (code, reason) => resolve({ admitted: false, code, says: String(reason) }));
        });
      try {
        await run(dial, reached);
      } finally {
        server.close();
      }
    },
    "the Durable Object host": async (options, run) => {
      const { reached, adapter, context } = noting();
      const Pair = class {
        0 = {};
        1: HibernatableSocket = { send: () => {}, close: () => {}, serializeAttachment: () => {}, deserializeAttachment: () => null };
      };
      const state = { acceptWebSocket: () => void reached.push("accepted"), getWebSockets: () => [] };
      const host = new DurableObjectSocketHost(state, adapter, { ...options, context, WebSocketPair: Pair });
      await run(async (headers) => {
        reached.length = 0;
        // Node's Response has no status 101: past the pair is let in.
        const request = new Request("https://room.internal/", { headers: { upgrade: "websocket", host: HOST, ...headers } });
        const response = await host.upgrade(request).catch(() => null);
        return { admitted: reached.includes("accepted"), code: response?.status ?? 101, says: response ? await response.text() : "" };
      }, reached);
    }
  };

  const cookie = "session=alice";

  describe.each(Object.entries(hosts))("%s", (name, withHost) => {
    it("is refused where it brings the user's cookie, before `context` runs, and told what to set", async () => {
      await withHost({}, async (dial, reached) => {
        for (const headers of [
          { cookie, origin: "https://evil.example" },
          { cookie, origin: "https://blog.example.com" }, // a sibling, to which SameSite=Strict makes no difference
          { cookie, origin: `https://${HOST}.evil.example` },
          { cookie, origin: `https://evil.example/${HOST}` },
          { cookie, origin: `https://${HOST}@evil.example` },
          { cookie, origin: `https://${HOST}:8443` }, // another port is another origin
          { cookie, origin: "null" }, // a sandboxed frame
          { cookie, origin: "file://" },
          { cookie, origin: "not an origin" },
          { cookie, origin: "https://evil.example", "sec-fetch-site": "same-site" },
          { cookie, origin: "https://evil.example", "sec-fetch-site": "cross-site", authorization: "Bearer t" },
          { cookie, origin: "https://evil.example", "x-forwarded-host": "app.internal" },
          // A browser adds the user's password for the server as it adds the cookie.
          { authorization: "Basic dTpw", origin: "https://evil.example" },
          { authorization: "Negotiate abc", origin: "https://evil.example" }
        ] as Record<string, string>[]) {
          const answer = await dial(headers);
          expect([headers, answer.admitted]).toEqual([headers, false]);
          expect(answer.code).toBe(name.includes("Durable") ? 403 : 1008);
          expect(answer.says).toContain("allowedOrigins");
        }
        expect(reached).toEqual([]);
      });
    });

    it("is let in from the server's own origin, whatever a proxy in front of it calls the server", async () => {
      await withHost({}, async (dial) => {
        for (const headers of [
          { cookie, origin: `https://${HOST}` },
          { cookie, origin: `http://${HOST.toUpperCase()}` },
          { cookie, origin: `https://${HOST}`, host: `${HOST}:443` },
          { cookie, origin: "http://localhost:5173", host: "localhost:5173" },
          { cookie, origin: `https://${HOST}`, host: "127.0.0.1:8080", "x-forwarded-host": HOST },
          { cookie, origin: `https://${HOST}`, host: "127.0.0.1:8080", "x-forwarded-host": `${HOST}, inner.proxy` },
          { cookie, origin: `https://${HOST}`, host: "127.0.0.1:8080", "sec-fetch-site": "same-origin" }
        ] as Record<string, string>[]) {
          expect([headers, (await dial(headers)).admitted]).toEqual([headers, true]);
        }
      });
    });

    it("is let in where it brings nothing of the user's: a token of the page's own, or no page at all", async () => {
      await withHost({}, async (dial) => {
        for (const headers of [
          { origin: "https://front.example" }, // a ticket in the URL
          { origin: "https://front.example", authorization: "Bearer t" },
          { cookie }, // a Node client
          { authorization: "Basic dTpw" },
          {}
        ] as Record<string, string>[]) {
          expect([headers, (await dial(headers)).admitted]).toEqual([headers, true]);
        }
      });
    });

    it("is let in from the origins the server names, and no others", async () => {
      const allowedOrigins = ["https://front.example/", "http://localhost:5173", "capacitor://localhost", "HTTPS://Shop.Example:443"];
      const front = "https://front.example";
      const allowed = [front, "http://localhost:5173", "capacitor://localhost", "https://shop.example", `https://${HOST}`];
      const others = ["http://front.example", `${front}:8443`, "http://localhost:5174", "https://a.front.example", "ionic://localhost"];
      await withHost({ allowedOrigins }, async (dial) => {
        for (const origin of allowed) {
          expect([origin, (await dial({ cookie, origin })).admitted]).toEqual([origin, true]);
        }
        for (const origin of [...others, "null"]) {
          expect([origin, (await dial({ cookie, origin })).admitted]).toEqual([origin, false]);
        }
      });
      await withHost({ allowedOrigins: (origin) => origin.endsWith(".preview.example") || origin === "null" }, async (dial) => {
        expect((await dial({ cookie, origin: "https://pr-7.preview.example" })).admitted).toBe(true);
        expect((await dial({ cookie, origin: "null" })).admitted).toBe(true);
        expect((await dial({ cookie, origin: "https://evil.example" })).admitted).toBe(false);
      });
    });

    it("is refused, and ends nobody's process, where the server's function can't judge what the client calls its origin", async () => {
      const allowedOrigins = (origin: string) => new URL(origin).hostname.endsWith(".preview.example"); // `null` is no URL
      await withHost({ allowedOrigins }, async (dial, reached) => {
        for (const origin of ["null", "not an origin", "https://", "https://evil.example"]) {
          const answer = await dial({ cookie, origin });
          expect([origin, answer.admitted, answer.code]).toEqual([origin, false, name.includes("Durable") ? 403 : 1008]);
        }
        expect(reached).toEqual([]);
        expect((await dial({ cookie, origin: "https://pr-7.preview.example" })).admitted).toBe(true);
      });
      // Its own origin is a matter of the headers, not of the function.
      const broken = () => { throw new Error("no list yet"); };
      await withHost({ allowedOrigins: broken }, async (dial) => {
        expect((await dial({ cookie, origin: `https://${HOST}` })).admitted).toBe(true);
        expect((await dial({ cookie, origin: "https://evil.example" })).admitted).toBe(false);
      });
    });

    it("is refused where the function answers a promise, which would pass for a yes", async () => {
      const allowedOrigins = (async () => false) as unknown as (origin: string) => boolean;
      await withHost({ allowedOrigins }, async (dial, reached) => {
        expect((await dial({ cookie, origin: "https://evil.example" })).admitted).toBe(false);
        expect(reached).toEqual([]);
      });
    });

    it("needs the origins written as origins", async () => {
      for (const no of ["front.example", "*", "null", ""]) {
        const told = `allowedOrigins: ${JSON.stringify(no)} is no origin`;
        await expect(withHost({ allowedOrigins: [no] }, async () => {})).rejects.toThrow(told);
      }
    });
  });

  // Such a server takes everybody who reaches it for itself. One on somebody's own machine, or in their office, is
  // reached by none but them, and by every page they have open: a POST of such a page is refused for its content type.
  describe("to a server without a `context`", () => {
    const reach = async (headers: Record<string, string>, allowedOrigins?: AllowedOrigins) => {
      const { reached, adapter } = noting();
      const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
      attachWebSocketServer(server, adapter, { allowedOrigins });
      await new Promise<void>((resolve) => server.on("listening", resolve));
      const socket = new WebSocket(`ws://127.0.0.1:${port(server)}`, { headers });
      const says = await new Promise<string>((resolve) => {
        socket.on("error", () => {});
        socket.on("open", () => socket.send(`{"type":"request","id":1,"op":{"method":"query"}}`));
        socket.on("message", () => resolve(""));
        socket.on("close", (code, reason) => resolve(`${code} ${String(reason)}`));
      });
      socket.terminate();
      server.close();
      expect(reached).toEqual(says ? [] : ["query"]);
      return says;
    };

    it("is refused from a page of another host, though it brings nothing of the user's", async () => {
      const pages = ["https://evil.example", "http://localhost.evil.example", "http://127.0.0.1.evil.example", "http://10.0.0.7:3000"];
      for (const origin of [...pages, "null"]) {
        for (const host of ["localhost:3000", "127.0.0.1:3000", "intranet"]) {
          expect([origin, host, await reach({ origin, host })]).toEqual([origin, host, expect.stringMatching(/^1008 .*allowedOrigins/)]);
        }
      }
      expect(await reach({ origin: "http://localhost:5173", host: "db.evil.example" })).toMatch(/^1008/);
    });

    it("is let in from one of its own host on any port, as in development, from no page at all, and where it is named", async () => {
      for (const [origin, host] of [
        ["http://localhost:5173", "localhost:3000"],
        ["http://localhost:5173", "127.0.0.1:3000"],
        ["http://127.0.0.1:5173", "[::1]:3000"],
        ["http://0.0.0.0:8000", "localhost:3000"], // as a development server names itself
        ["http://app.localhost:5173", "localhost:3000"],
        ["http://192.168.1.7:5173", "192.168.1.7:3000"],
        ["https://demo.example", "demo.example"],
        ["", "localhost:3000"]
      ] as const) {
        expect([origin, host, await reach({ ...(origin && { origin }), host })]).toEqual([origin, host, ""]);
      }
      expect(await reach({ origin: "https://demo.example", host: "127.0.0.1:80", "x-forwarded-host": "demo.example" })).toBe("");
      expect(await reach({ origin: "https://front.example", host: "localhost:3000" }, ["https://front.example"])).toBe("");
      expect(await reach({ origin: "https://front.example", host: "localhost:3000" }, () => true)).toBe("");
      // A cookie may be what a check of the application's own goes by: there the port counts, as ever.
      expect(await reach({ origin: "http://localhost:5173", host: "localhost:3000", cookie })).toMatch(/^1008/);
    });

    it("fails the requests of a page that is sent away with what the server says, which names the option", async () => {
      const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
      attachWebSocketServer(server, noting().adapter);
      await new Promise<void>((resolve) => server.on("listening", resolve));
      const connect = (url: string) => new WebSocket(url, { headers: { origin: "https://front.example" } }) as never;
      const transport = new WebSocketTransport(`ws://127.0.0.1:${port(server)}`, { connect });
      try {
        await expect(transport.request({ method: "query", params: {} }, SYSTEM_CONTEXT)).rejects.toThrow(/^WebSocket connection closed: .*allowedOrigins/);
      } finally {
        transport.close();
        server.close();
      }
    });
  });

  it("compares with the URL where a Worker hands on a request without its Host", async () => {
    const host = new DurableObjectSocketHost({ acceptWebSocket: () => {}, getWebSockets: () => [] }, noting().adapter);
    const upgrade = (origin: string) =>
      host.upgrade(new Request(`https://${HOST}/room`, { headers: { upgrade: "websocket", cookie, origin } }));
    await expect(upgrade(`https://${HOST}`)).rejects.toThrow("WebSocketPair"); // let in, as far as Node goes
    expect((await upgrade("https://evil.example")).status).toBe(403);
  });

  it("asks nothing of a server that hands on no upgrade request", () => {
    let connected!: (socket: never, request: UpgradeRequest) => void;
    attachWebSocketServer({ on: (_event, listener) => void (connected = listener as never) }, noting().adapter);
    expect(() => connected({ on: () => {}, send: () => {}, close: () => {} } as never, undefined as never)).not.toThrow();
  });
});

describe("the stream server on a TCP port", () => {
  it("closes on a browser's request, whose body would be read as frames", async () => {
    const { reached, adapter } = noting();
    const server = net.createServer();
    attachStreamServer(server, adapter);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      // What `fetch(url, { method: "POST", mode: "no-cors", body })` puts on the wire.
      const frames = `\n{"type":"request","id":1,"op":{"method":"persist"}}\n`;
      const answer = fetch(`http://127.0.0.1:${port(server)}/`, { method: "POST", body: frames });
      await answer.then((res) => res.text()).catch(() => {});
      expect(reached).toEqual([]);
    } finally {
      server.close();
    }
  });
});
