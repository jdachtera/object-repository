/**
 * What every host does alike with a request, a subscription and an answer that can't be served: the client
 * hears of it, `onError` hears of it, and the process, which serves everybody else too, goes on.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createServer } from "node:http";
import net, { type AddressInfo } from "node:net";
import { WebSocketServer, WebSocket } from "ws";
import { BackendAdapter, type BackendAdapterOptions } from "./BackendAdapter.js";
import { SyncTargetAdapter } from "./SyncTargetAdapter.js";
import { command } from "./command.js";
import { createRequestListener } from "./http/createRequestListener.js";
import { createFetchHandler } from "./http/createFetchHandler.js";
import { attachWebSocketServer } from "./ws/attachWebSocketServer.js";
import { attachStreamServer } from "./stream/attachStreamServer.js";
import { DurableObjectSocketHost, type HibernatableSocket } from "./ws/DurableObjectSocketHost.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/index.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { HybridLogicalClock } from "../sync/hlc.js";
import { SCHEMA_HEADER, type TransportAdapter } from "../core/Transport.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

type Frame = Record<string, any>;

/** One client of a served adapter. Both take raw JSON text, to send what no client of the library would. */
interface Client {
  /** The answer to a request (`WireResponse`), or null when none came. */
  request(op: string): Promise<Frame | null>;
  /** What a subscription with this schema advertisement is answered: an `error`, or `{ open: true }`. */
  subscribe(schema: string): Promise<Frame | null>;
  /** Everything the feed has delivered since `subscribe`. */
  events(): Frame[];
  close(): void;
}

const soon = <T>(answer: Promise<T>): Promise<T | null> =>
  Promise.race([answer, new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000))]);
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** A client over frames, however they travel: `send` one, `receive` those that come. */
function framed(send: (frame: string) => void, close: () => void): Client & { receive(frame: string): void } {
  const events: Frame[] = [];
  const waiting = new Map<number, (response: Frame) => void>();
  let id = 0;
  let refused: Frame | null = null;
  const request = async (op: string) => {
    const answer = new Promise<Frame>((resolve) => waiting.set(++id, resolve));
    send(`{"type":"request","id":${id},"op":${op}}`);
    return soon(answer);
  };
  return {
    receive(data) {
      const frame = JSON.parse(data) as Frame;
      if (frame.type === "event") events.push(frame.event);
      else if (frame.type === "response") waiting.get(frame.id)?.(frame.response);
      else if (frame.type === "error") refused = frame;
    },
    request,
    // Not every host answers a subscription it admits: the request after it is answered in any case.
    subscribe: async (schema) => {
      refused = null;
      send(`{"type":"subscribe","schema":${schema}}`);
      return (await request(`{"method":"handshake","params":{}}`)) && (refused ?? { open: true });
    },
    events: () => events,
    close
  };
}

/** A client over the HTTP protocol, given something that fetches. */
function fetching(send: (path: string, init: RequestInit) => Promise<Response>): Client {
  const events: Frame[] = [];
  const stop = new AbortController();
  return {
    request: (op) => {
      const answer = send("/rpc", { method: "POST", headers: { "content-type": "application/json" }, body: op });
      return soon(answer.then((res) => res.json() as Promise<Frame>, () => null));
    },
    subscribe: async (schema) => {
      const response = await soon(send("/changes", { headers: { [SCHEMA_HEADER]: schema }, signal: stop.signal }).catch(() => null));
      if (!response) return null;
      if (!response.headers.get("content-type")?.includes("event-stream")) return (await response.json()) as Frame;
      void (async () => {
        const decoder = new TextDecoder();
        for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
          const lines = decoder.decode(chunk).split("\n").filter((line) => line.startsWith("data: "));
          events.push(...lines.map((line) => JSON.parse(line.slice(6)) as Frame));
        }
      })().catch(() => {});
      return { open: true };
    },
    events: () => events,
    close: () => stop.abort()
  };
}

const port = (server: { address(): unknown }) => (server.address() as AddressInfo).port;

/** Serves `adapter` and returns a client of it, and how to stop. */
const hosts: Record<string, (adapter: TransportAdapter) => Promise<{ client: Client; stop(): void }>> = {
  "the HTTP listener": async (adapter) => {
    const server = createServer(createRequestListener(adapter));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const client = fetching((path, init) => fetch(`http://127.0.0.1:${port(server)}${path}`, init));
    return { client, stop: () => (client.close(), server.closeAllConnections(), void server.close()) };
  },
  "the fetch handler": async (adapter) => {
    const handle = createFetchHandler(adapter);
    const client = fetching((path, init) => handle(new Request(`http://worker.example${path}`, init)));
    return { client, stop: client.close };
  },
  "the WebSocket server": async (adapter) => {
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    attachWebSocketServer(server, adapter);
    await new Promise<void>((resolve) => server.on("listening", resolve));
    const socket = new WebSocket(`ws://127.0.0.1:${port(server)}`);
    const client = framed((frame) => socket.send(frame), () => socket.terminate());
    socket.on("message", (data) => client.receive(String(data)));
    await new Promise<void>((resolve) => socket.on("open", () => resolve()));
    await settle(); // the connection is authenticated
    return { client, stop: () => (client.close(), void server.close()) };
  },
  "the stream server": async (adapter) => {
    const server = net.createServer();
    attachStreamServer(server, adapter);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const socket = net.connect(port(server), "127.0.0.1");
    const client = framed((frame) => socket.write(`${frame}\n`), () => socket.destroy());
    let text = "";
    socket.on("data", (data) => {
      const lines = (text += String(data)).split("\n");
      text = lines.pop()!;
      for (const line of lines) client.receive(line);
    });
    await new Promise<void>((resolve) => socket.on("connect", () => resolve()));
    await settle();
    return { client, stop: () => (client.close(), void server.close()) };
  },
  "the Durable Object host": async (adapter) => {
    const sockets: HibernatableSocket[] = [];
    const state = { acceptWebSocket: (socket: HibernatableSocket) => void sockets.push(socket), getWebSockets: () => sockets };
    const host = new DurableObjectSocketHost(state, adapter);
    let attachment: string | undefined;
    const socket: HibernatableSocket = {
      send: (data) => client.receive(data),
      close: () => {},
      serializeAttachment: (value) => void (attachment = JSON.stringify(value)),
      deserializeAttachment: () => (attachment === undefined ? null : JSON.parse(attachment))
    };
    const client = framed(
      (frame) => void host.webSocketMessage(socket, frame).catch((error: unknown) => failures.push(error)), // "never rejects"
      () => host.webSocketClose(socket, 1000, "")
    );
    host.accept(socket, SYSTEM_CONTEXT);
    return { client, stop: () => host.dispose() };
  }
};

/** What would have ended the process: an exception or a rejection nobody handled. */
const failures: unknown[] = [];
const ended = (error: unknown) => failures.push(error);
/** What `onError` heard. */
const heard: string[] = [];
const onError = (error: unknown) => heard.push(String(error));

beforeEach(() => {
  failures.length = heard.length = 0;
  process.on("uncaughtException", ended);
  process.on("unhandledRejection", ended);
});
afterEach(() => {
  process.off("uncaughtException", ended);
  process.off("unhandledRejection", ended);
});

const nested = (levels: number, innermost = "1") => "[".repeat(levels) + innermost + "]".repeat(levels);

const commands = {
  echo: command({ handler: (input: unknown) => ({ echo: input }) }),
  big: command({ handler: () => ({ total: 12n }) })
};
const serving = (options: Partial<BackendAdapterOptions> = {}) =>
  new BackendAdapter({ backend: new InMemoryBackend(), models: null, commands, onError, ...options });
const INTERNAL = { ok: false, error: { code: "INTERNAL", message: "The request could not be handled." } };

describe.each(Object.entries(hosts))("%s", (_name, serve) => {
  const withClient = async (adapter: TransportAdapter, run: (client: Client) => Promise<void>) => {
    const { client, stop } = await serve(adapter);
    try {
      await run(client);
      await settle();
      expect(failures).toEqual([]);
      // Whatever came before, the next request is served.
      expect(await client.request(`{"method":"handshake","params":{}}`)).toMatchObject({ ok: true });
    } finally {
      stop();
    }
  };

  it.each([
    ["a version nested 5,000 levels deep", `{"schemaVersion":${nested(5_000)}}`],
    ["a version that is text", `{"schemaVersion":"7"}`],
    ["a floor that is an object", `{"schemaVersion":7,"minSupportedSchemaVersion":{}}`],
    ["a fingerprint nested 5,000 levels deep", `{"schemaVersion":7,"fingerprint":${nested(5_000)}}`],
    ["a fingerprint with no text of its own", `{"schemaVersion":7,"fingerprint":{"toString":1}}`],
    ["a list", `[7]`]
  ])("refuses a subscriber that advertises %s as SCHEMA_INVALID", async (_what, schema) => {
    const adapter = serving({ schema: { schemaVersion: 7 }, fingerprint: "f" });
    const { client, stop } = await serve(adapter);
    try {
      expect(await client.subscribe(schema)).toMatchObject({ error: { code: "SCHEMA_INVALID" } });
      for (const op of [`{"method":"count","params":{},"schema":${schema}}`, `{"method":"handshake","params":${schema}}`]) {
        expect(await client.request(op)).toMatchObject({ error: { code: schema.length > 5_000 ? "INVALID_REQUEST" : "SCHEMA_INVALID" } });
      }
      expect(await client.subscribe(`{"schemaVersion":7,"fingerprint":"f"}`)).toEqual({ open: true });
      expect(failures).toEqual([]);
      expect(heard).toEqual([]);
    } finally {
      stop();
    }
  });

  it("answers INTERNAL where the answer can't be written as JSON, and tells onError", async () => {
    await withClient(serving(), async (client) => {
      expect(await client.request(`{"method":"command","params":{"name":"big"}}`)).toEqual(INTERNAL);
      expect(heard).toEqual([expect.stringContaining("BigInt")]);
    });
  });

  // A log that is down, say, or one that refuses what the client sent.
  it("answers all the same where what is told of an error fails itself, at once or later", async () => {
    const failing: Array<(error: unknown) => void> = [
      () => {
        throw new Error("no log");
      },
      async () => {
        await null;
        throw new Error("no log");
      }
    ];
    for (const report of failing) {
      const adapters: TransportAdapter[] = [
        serving({ onError: report }),
        new SyncTargetAdapter({ target: new InMemorySyncTarget(), models: null, onError: report }),
        { handle: async ({ method }) => (method === "handshake" ? { ok: true } : Promise.reject(new Error("down"))), report }
      ];
      for (const adapter of adapters) {
        await withClient(adapter, async (client) => {
          expect(await client.request(`{"method":{"toString":1}}`)).toMatchObject({ ok: false }); // an error to all of them
          expect(await client.request(`{"method":"command","params":{"name":"big"}}`)).toMatchObject({ ok: false });
        });
      }
    }
  });

  it("answers INTERNAL where the adapter throws, without its error's text, and tells the adapter", async () => {
    const adapter: TransportAdapter = {
      handle: async ({ method }) => {
        if (method === "handshake") return { ok: true };
        throw new Error("secret: postgres://admin:pw@db");
      },
      report: onError
    };
    await withClient(adapter, async (client) => {
      expect(await client.request(`{"method":"count","params":{}}`)).toEqual(INTERNAL);
      expect(heard).toEqual(["Error: secret: postgres://admin:pw@db"]);
    });
  });

  it("refuses a request nested deeper than 1,000 levels, whatever it would do, before the adapter sees it", async () => {
    await withClient(serving(), async (client) => {
      const error = { code: "INVALID_REQUEST", message: "A request can't be nested deeper than 1000 levels." };
      const all = `"model":"T","where":{"type":"all"}`;
      for (const levels of [1_001, 4_102, 100_000]) {
        for (const op of [
          `{"method":"command","params":{"name":"echo","input":${nested(levels)}}}`,
          `{"method":"persist","params":{"saves":[{"model":"T","record":{"uuid":"u","v":${nested(levels)}}}],"removes":[]}}`,
          `{"method":"aggregate","params":{"plan":{${all},"groupBy":[{"type":"lit","value":${nested(levels)}}],"aggregates":[]}}}`,
          `{"method":"command","params":{"name":"echo","input":${'{"a":'.repeat(levels)}1${"}".repeat(levels)}}}`
        ]) {
          expect(await client.request(op)).toEqual({ ok: false, error });
        }
      }
      expect(heard).toEqual([]);
    });
  });

  it("answers what a request within the bound stores, computes or echoes", async () => {
    const deep = nested(980);
    const all = `"model":"T","where":{"type":"all"}`;
    for (const backend of [new InMemoryBackend(), new SQLiteBackend(new DatabaseSync(":memory:"))]) {
      await withClient(serving({ backend }), async (client) => {
        expect(await client.subscribe(`{}`)).toEqual({ open: true });
        const ok = async (op: string) => {
          const answer = await client.request(op);
          expect(answer).toMatchObject({ ok: true });
          return JSON.stringify(answer);
        };
        const save = `{"model":"T","record":{"uuid":"u","v":${deep}}}`;
        const stages = `"groupBy":[{"type":"lit","value":${deep}}],"aggregates":[{"name":"n","op":"count"}]`;
        expect(await ok(`{"method":"persist","params":{"saves":[${save}],"removes":[]}}`)).toContain(deep);
        expect(await ok(`{"method":"query","params":{"plan":{${all},"order":[],"paging":{"start":0}}}}`)).toContain(deep);
        expect(await ok(`{"method":"patchMany","params":{${all},"ops":{"v":{"kind":"push","values":[${deep}]}}}}`)).toContain(deep);
        expect(await ok(`{"method":"aggregate","params":{"plan":{${all},${stages}}}}`)).toContain(deep);
        expect(await ok(`{"method":"command","params":{"name":"echo","input":${deep}}}`)).toContain(deep);
        await settle();
        expect(client.events().length).toBeGreaterThanOrEqual(2);
      });
    }
    expect(heard).toEqual([]);
  });

  it("answers a pull of what a push within the bound stored", async () => {
    const adapter = new SyncTargetAdapter({ target: new InMemorySyncTarget(), models: null, onError });
    await withClient(adapter, async (client) => {
      const version = JSON.stringify(new HybridLogicalClock("n").now());
      const change = `{"model":"T","kind":"saved","uuid":"u","version":${version},"record":{"uuid":"u","v":${nested(980)}}}`;
      const pushed = await client.request(`{"method":"push","params":{"changes":[${change}]}}`);
      expect(pushed).toMatchObject({ ok: true, result: { acknowledged: ["u"] } });
      expect(JSON.stringify(await client.request(`{"method":"pull","params":{"cursor":null}}`))).toContain(nested(980));
    });
  });

  it("leaves out an event that can't be written as JSON and tells onError; the write it tells of goes through", async () => {
    const backend = new InMemoryBackend();
    await withClient(serving({ backend }), async (client) => {
      expect(await client.subscribe(`{}`)).toEqual({ open: true });
      for (const record of [{ uuid: "a", n: 12n }, { uuid: "b", n: 1 }]) backend.save("T", record as never, SYSTEM_CONTEXT);
      await backend.persist(SYSTEM_CONTEXT); // would reject with what its listener throws
      await settle();
      expect(client.events()).toEqual([expect.objectContaining({ uuid: "b" })]);
      expect(heard).toEqual([expect.stringContaining("BigInt")]);
    });
  });

  it("answers a subscription that fails with an error, and serves on", async () => {
    let fails = true;
    const adapter = serving();
    const failing: TransportAdapter = {
      handle: adapter.handle.bind(adapter),
      admitSubscriber: (schema) => (schema ? null : { code: "SCHEMA_TOO_OLD", message: "" }),
      subscribe: () => {
        if (fails) throw new Error("secret");
        return () => {};
      },
      report: onError
    };
    await withClient(failing, async (client) => {
      const answer = await client.subscribe(`{"schemaVersion":1}`);
      expect(answer).toMatchObject({ error: { code: "INTERNAL" } });
      expect(JSON.stringify(answer)).not.toContain("secret");
      expect(new Set(heard)).toEqual(new Set(["Error: secret"])); // (a Durable Object tries again with each request)
      fails = false;
      expect(await client.subscribe(`{"schemaVersion":1}`)).toEqual({ open: true });
    });
  });
});
