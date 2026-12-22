/**
 * A client of this version and a server of 3.0.0-rc.9: a browser bundle that ships first, half a rolling
 * deployment behind a load balancer, a server that was rolled back. That server refuses what a portable index
 * keeps (`__words_title`) and knows no search. It stands here as a transport that answers so, in its words.
 */
import { describe, expect, it } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { inc, set } from "../repository/patch.js";
import { BackendAdapter, type BackendAdapterOptions } from "./BackendAdapter.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { integer, text, vector } from "../properties/factories.js";
import { eq, lte } from "../expressions/index.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import type { Backend, PersistedChange } from "../core/Backend.js";
import type { Transport, WireResponse } from "../core/Transport.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const STORES: Array<[string, () => Backend]> = [["in memory", () => new InMemoryBackend()], ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))]];

const define = (backend: Backend, portable: boolean) =>
  new RepositoryManager({ backend }).define({
    name: "Item",
    properties: { title: text({ required: true }), sku: text({ unique: true }), n: integer(), at: vector({ dimensions: 2 }) },
    indexes: portable ? [{ name: "words", fields: ["title"], text: true, portable: true }, { name: "near", fields: ["at"], vector: { portable: "compact" } }] : [{ name: "words", fields: ["title"], text: true }]
  });

const refusal = (code: string, message: string): WireResponse => ({ ok: false, error: { code, message } });

/** What 3.0.0-rc.9 refuses, before it stores anything. */
function refusedByOlder(method: string, params: Record<string, unknown>): WireResponse | null {
  const own = (fields: unknown) => Object.keys((fields ?? {}) as JsonObject).find((name) => name.startsWith("_"));
  if (method === "textSearch" || method === "vectorSearch") return refusal("UNSUPPORTED_METHOD", `Adapter cannot handle "${method}"`);
  const saved = ((params.saves ?? []) as PersistedChange[]).map((change) => own(change.record)).find(Boolean) ?? own(params.setOnInsert);
  if (saved && !own(params.set)) return refusal("VALIDATION_FAILED", `Item.${saved}: this field name is reserved or can't be written.`);
  const patched = own(params.ops) ?? own(params.set);
  return patched ? refusal("INVALID_REQUEST", `"${patched}" can't be patched.`) : null;
}

/** A client whose requests go to an older server while `older` says so, with its handshake answered by `greeted`. */
async function connect(store: Backend, { portable = true, greeted = "older" as "older" | "newer" } = {}, options: Partial<BackendAdapterOptions> = {}) {
  const server = new RepositoryManager({ backend: store });
  void server.define({ name: "Item", properties: define(store, false).properties });
  const inner = new InProcessTransport(new BackendAdapter({ backend: store, models: server, ...options }));
  const sent: string[] = [];
  const at = { older: greeted === "older" };
  const transport: Transport = {
    request: async (request, ctx) => {
      sent.push(request.method);
      return (at.older && request.method !== "handshake" && refusedByOlder(request.method, request.params as Record<string, unknown>)) || inner.request(request, ctx);
    }
  };
  const remote = new RemoteBackend(transport, store.capabilities);
  const items = define(remote, portable);
  await remote.handshake("", SYSTEM_CONTEXT);
  at.older = true;
  sent.length = 0;
  return { items, remote, sent, at };
}

describe.each(STORES)("a client whose model has a portable index, on an older server [%s]", (_name, make) => {
  it("creates, saves, patches and upserts", async () => {
    const store = make();
    const { items, sent } = await connect(store);
    const { instance: apple } = await items.create({ uuid: "a", title: "red apple", n: 1, at: [1, 0] });
    items.save(items.createInstance({ uuid: "b", title: "pear", n: 1 }));
    apple.title = "green apple";
    items.save(apple);
    await items.persist();
    await items.patch("b", { title: set("blue pear"), n: inc(1) });
    expect(await items.patchWhere(lte("n", 1), { title: "old apple" })).toBe(1);
    await items.upsert(eq("sku", "s1"), { set: { title: "plum" }, setOnInsert: { n: 5 } });
    await items.upsert(eq("sku", "s1"), { set: { title: "a plum" } });
    const rows = await store.query({ model: "Item", where: { type: "all" }, order: [{ property: "n", descending: false }], paging: { start: 0 } }, SYSTEM_CONTEXT);
    expect(rows.map(({ uuid: _uuid, ...row }) => row)).toEqual([
      { title: "old apple", n: 1, at: "[1,0]" },
      { title: "blue pear", n: 2 },
      { title: "a plum", n: 5, sku: "s1" }
    ]);
    expect((await items.all().search("apple", { fields: ["title"], index: "words" })).map(({ record }) => record.uuid)).toEqual(["a"]);
    expect(sent.filter((method) => method === "persist")).toHaveLength(4); // the create and the save, each sent again without
  });

  it("is told of every other refusal, once", async () => {
    const { remote, sent } = await connect(make());
    remote.save("Item", { uuid: "b", n: 1 }, SYSTEM_CONTEXT);
    await expect(remote.persist(SYSTEM_CONTEXT)).rejects.toMatchObject({ code: "VALIDATION_FAILED", message: expect.stringContaining("title") });
    expect(sent).toEqual(["persist"]);
    remote.save("Item", { uuid: "b", n: 1, __words_title: [""] }, SYSTEM_CONTEXT, ["n", "__words_title"]);
    await expect(remote.persist(SYSTEM_CONTEXT)).rejects.toMatchObject({ code: "VALIDATION_FAILED", message: expect.stringContaining("required") });
    expect(sent).toEqual(["persist", "persist", "persist"]);
  });
});

describe("a client that shook hands with a server of its own version", () => {
  it("searches by reads where an older one answers", async () => {
    const store = new SQLiteBackend(new DatabaseSync(":memory:"));
    const { items, remote, sent, at } = await connect(store, { portable: false, greeted: "newer" });
    expect([typeof remote.textSearch, typeof remote.vectorSearch]).toEqual(["function", "function"]);
    await items.create({ uuid: "a", title: "red apple", at: [1, 0] });
    await items.create({ uuid: "b", title: "blue pear", at: [0, 1] });
    const search = async () => (await items.all().search("apple", { fields: ["title"], index: "words" })).map(({ record }) => record.uuid);
    const nearest = async () => (await items.all().nearest("at", [0.1, 1], { limit: 1 })).map(({ record }) => record.uuid);
    sent.length = 0;
    expect([await search(), await nearest()]).toEqual([["a"], ["b"]]);
    expect(sent).toEqual(["textSearch", "query", "vectorSearch", "query", "query"]);
    at.older = false; // and in one request again where the next answers
    sent.length = 0;
    expect([await search(), await nearest()]).toEqual([["a"], ["b"]]);
    expect(sent).toEqual(["textSearch", "vectorSearch"]);
  });
});

describe("a server without models", () => {
  it("leaves nearest() to the client where comparing the vectors is too much for it", async () => {
    const store = new InMemoryBackend();
    const sent: string[] = [];
    const connected = async (options: Partial<BackendAdapterOptions>) => {
      const inner = new InProcessTransport(new BackendAdapter({ backend: store, models: null, ...options }));
      const remote = new RemoteBackend({ request: (request, ctx) => (sent.push(request.method), inner.request(request, ctx)) }, { ...store.capabilities, sortPushdown: true });
      const items = define(remote, true);
      await remote.handshake("", SYSTEM_CONTEXT);
      sent.length = 0;
      return items;
    };
    // The copies are there, but nothing tells the server: the client's own writes made them.
    const copy = await connected({});
    copy.save(copy.createInstance({ uuid: "a", title: "one", at: [1, 0] }));
    await copy.persist();
    const row = (await store.query({ model: "Item", where: { type: "all" }, order: [], paging: { start: 0 } }, SYSTEM_CONTEXT))[0]!;
    for (let n = 0; n < 20_001; n++) store.save("Item", { ...row, uuid: `x${n}` }, SYSTEM_CONTEXT);
    await store.persist(SYSTEM_CONTEXT);
    sent.length = 0;

    expect(await copy.all().nearest("at", [1, 0], { limit: 2 })).toHaveLength(2);
    expect(sent.slice(0, 2)).toEqual(["vectorSearch", "query"]);
    // A limit that was set holds.
    const bounded = await connected({ maxScan: 20_000 });
    await expect(bounded.all().nearest("at", [1, 0], { limit: 2 })).rejects.toMatchObject({ code: "SCAN_LIMIT" });
    // A store that knows the index has the copies read there.
    await define(store, true);
    sent.length = 0;
    expect(await copy.all().nearest("at", [1, 0], { limit: 2 })).toHaveLength(2);
    expect(sent).toEqual(["vectorSearch"]);
  });
});
