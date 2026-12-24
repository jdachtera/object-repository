/**
 * A server built with the options form of `BackendAdapter` checks every write a client sends against
 * its own model definitions, exposes only the models it defines, and refuses a result larger than
 * `maxRows` rather than cutting it short.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, date, computed, relationToOne, relationToMany, embedded } from "../properties/factories.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import { all } from "../expressions/builders.js";
import type { QueryPlan } from "../core/QueryPlan.js";
import type { WireResponse } from "../core/Transport.js";

const ctx = SYSTEM_CONTEXT;

function server(options: { maxRows?: number; expose?: string[] } = {}) {
  const store = new InMemoryBackend();
  const orm = new RepositoryManager({ backend: store });
  orm.define({
    name: "Author",
    properties: { name: text({ required: true }) }
  });
  orm.define({
    name: "Post",
    properties: {
      title: text({ required: true }),
      views: integer({ default: 0 }),
      publishedAt: date(),
      shout: computed<string>((row) => String(row.title).toUpperCase()),
      author: relationToOne({ model: "Author" }),
      editors: relationToMany({ model: "Author" }),
      meta: embedded()
    }
  });
  const adapter = new BackendAdapter({ backend: store, models: orm, ...options });
  return { store, orm, adapter };
}

function persist(adapter: BackendAdapter, saves: { model: string; record: unknown; dirty?: unknown }[], removes: unknown[] = []): Promise<WireResponse> {
  return adapter.handle({ method: "persist", params: { saves, removes } as never }, ctx);
}

function plan(model: string, end?: number): QueryPlan {
  return { model, where: all().serialize(), order: [], paging: end === undefined ? { start: 0 } : { start: 0, end } };
}

async function stored(store: InMemoryBackend, model: string): Promise<JsonObject[]> {
  return store.query(plan(model), ctx);
}

describe("BackendAdapter options form: writes are validated against the server's models", () => {
  it("takes a valid record, filling defaults", async () => {
    const { store, adapter } = server();
    const response = await persist(adapter, [{ model: "Post", record: { uuid: "p1", title: "Hi", author: "a1", editors: ["a2"] } }]);
    expect(response.ok).toBe(true);
    expect(await stored(store, "Post")).toEqual([{ uuid: "p1", title: "Hi", views: 0, author: "a1", editors: ["a2"] }]);
  });

  it.each([
    ["a mistyped scalar", { uuid: "p1", title: 5 }],
    ["an unsafe integer", { uuid: "p1", title: "x", views: 2 ** 60 }],
    ["a text with NUL", { uuid: "p1", title: "a\u0000b" }],
    ["a missing required field", { uuid: "p1" }],
    ["a required field set to null", { uuid: "p1", title: null }],
    ["a computed field", { uuid: "p1", title: "x", shout: "X" }],
    ["a reference that isn't a uuid", { uuid: "p1", title: "x", author: { uuid: "a1" } }],
    ["a to-many relation that isn't an array", { uuid: "p1", title: "x", editors: "a1" }],
    ["the SQL overflow column", { uuid: "p1", title: "x", _extra: "{}" }],
    ["Mongo's document key", { uuid: "p1", title: "x", _id: "zzz" }],
    ["a dotted field name", { uuid: "p1", title: "x", "meta.secret": 1 }],
    ["an operator-like field name", { uuid: "p1", title: "x", $where: "1" }],
    ["the sync layer's bookkeeping", { uuid: "p1", title: "x", _version: "9" }],
    ["a field named after an Object.prototype method", { uuid: "p1", title: "x", hasOwnProperty: 1 }],
    ["a constructor field", { uuid: "p1", title: "x", constructor: "x" }],
    // (JSON's own reader makes infinity of `1e999`, which nothing can write again)
    ["a number past what a double holds", { uuid: "p1", title: "x", views: JSON.parse("1e999") }],
    ["one in an embedded() field", { uuid: "p1", title: "x", meta: JSON.parse('{"list":[1,{"n":-1e999}]}') }],
    ["one in a field nobody declared", { uuid: "p1", title: "x", rank: JSON.parse("1e999") }],
    ["a uuid that isn't a string", { uuid: ["p1"], title: "x" }],
    ["a record that isn't an object", ["p1"]]
  ])("refuses %s with VALIDATION_FAILED and writes nothing", async (_label, record) => {
    const { store, adapter } = server();
    const response = await persist(adapter, [
      { model: "Post", record: { uuid: "ok", title: "fine" } },
      { model: "Post", record }
    ]);
    expect(response.ok).toBe(false);
    if (!response.ok) expect(["VALIDATION_FAILED", "INVALID_RECORD"]).toContain(response.error!.code);
    expect(await stored(store, "Post")).toEqual([]);
  });

  it("keeps a plain field the model doesn't declare, as a local save does", async () => {
    const { store, adapter } = server();
    expect((await persist(adapter, [{ model: "Post", record: { uuid: "p1", title: "x", fromNewerBuild: 1 } }])).ok).toBe(true);
    expect((await stored(store, "Post"))[0]).toMatchObject({ fromNewerBuild: 1 });
  });

  it("refuses in a field the model doesn't declare what no declared one may hold either", async () => {
    const { store, adapter } = server();
    const nested = (levels: number): unknown => (levels ? [nested(levels - 1)] : 1);
    for (const note of ["a\u0000b", { deep: ["a\u0000b"] }, { "a\u0000b": 1 }, nested(501)]) {
      for (const record of [{ title: "Hi", note }, { title: "Hi", meta: { note } }]) {
        expect([record, await persist(adapter, [{ model: "Post", record: { uuid: "p1", ...record } }])]).toMatchObject([record, { ok: false, error: { code: "VALIDATION_FAILED" } }]);
      }
    }
    expect(await stored(store, "Post")).toEqual([]);
    expect(await persist(adapter, [{ model: "Post", record: { uuid: "p1", title: "Hi", note: nested(400), meta: { note: nested(400) } } }])).toMatchObject({ ok: true });
  });

  it("checks embedded relations against their own model", async () => {
    const store = new InMemoryBackend();
    const orm = new RepositoryManager({ backend: store });
    orm.define({ name: "Line", properties: { sku: text({ required: true }) } });
    orm.define({ name: "Order", properties: { lines: relationToMany({ model: "Line", storage: "embed" }) } });
    const adapter = new BackendAdapter({ backend: store, models: orm });
    expect((await persist(adapter, [{ model: "Order", record: { uuid: "o1", lines: [{ uuid: "l1" }] } }])).ok).toBe(false);
    expect((await persist(adapter, [{ model: "Order", record: { uuid: "o1", lines: [{ uuid: "l1", sku: "a" }] } }])).ok).toBe(true);
  });

  it("adds a field it filled in to the dirty hint, and refuses a dirty hint that isn't a list of names", async () => {
    const { store, adapter } = server();
    await persist(adapter, [{ model: "Post", record: { uuid: "p1", title: "x", views: 3 } }]);
    const saves: { dirty?: readonly string[] }[] = [];
    const spy = store.save.bind(store);
    store.save = (model, record, c, dirty, insert) => (saves.push({ dirty }), spy(model, record, c, dirty, insert));
    expect((await persist(adapter, [{ model: "Post", record: { uuid: "p1", title: "y" }, dirty: ["title"] }])).ok).toBe(true);
    expect(saves[0]!.dirty).toEqual(["title", "views"]);
    expect((await persist(adapter, [{ model: "Post", record: { uuid: "p1", title: "y" }, dirty: [{}] }])).ok).toBe(false);
  });

  it("refuses a model the server doesn't define, even if the store holds it", async () => {
    const { store, adapter } = server();
    store.save("Secret", { uuid: "s1", key: "k" }, ctx);
    await store.persist(ctx);
    const read = await adapter.handle({ method: "query", params: { plan: plan("Secret") } as never }, ctx);
    expect(read).toMatchObject({ ok: false, error: { code: "FORBIDDEN_MODEL" } });
    const write = await persist(adapter, [{ model: "Secret", record: { uuid: "s2" } }]);
    expect(write).toMatchObject({ ok: false, error: { code: "FORBIDDEN_MODEL" } });
  });

  it("`expose` narrows the defined models", async () => {
    const { adapter } = server({ expose: ["Post"] });
    expect(await adapter.handle({ method: "query", params: { plan: plan("Author") } as never }, ctx)).toMatchObject({ ok: false, error: { code: "FORBIDDEN_MODEL" } });
    expect((await adapter.handle({ method: "query", params: { plan: plan("Post") } as never }, ctx)).ok).toBe(true);
  });

  it("asks for `models` explicitly", () => {
    expect(() => new BackendAdapter({ backend: new InMemoryBackend() } as never)).toThrow(/models/);
    expect(() => new BackendAdapter({ backend: new InMemoryBackend(), models: null })).not.toThrow();
  });
});

describe("BackendAdapter options form: maxRows", () => {
  async function seeded(maxRows?: number) {
    const { store, adapter } = server(maxRows === undefined ? {} : { maxRows });
    for (let i = 0; i < 5; i++) store.save("Author", { uuid: `a${i}`, name: `n${i}` }, ctx);
    await store.persist(ctx);
    return adapter;
  }

  it("refuses a result over the cap instead of cutting it short", async () => {
    const adapter = await seeded(4);
    expect(await adapter.handle({ method: "query", params: { plan: plan("Author") } as never }, ctx)).toMatchObject({ ok: false, error: { code: "TOO_MANY_ROWS" } });
    // uuids alone aren't held to the cap: set-based writes and relation loads read them in bulk
    const uuids = await adapter.handle({ method: "queryUuids", params: { plan: plan("Author") } as never }, ctx);
    expect(uuids.ok && (uuids.result as unknown[]).length).toBe(5);
    // nor is a count, which the client asks the server for
    expect(await adapter.handle({ method: "count", params: { plan: plan("Author") } as never }, ctx)).toEqual({ ok: true, result: 5 });
    // a grouped aggregate with more groups than the cap is refused like a query
    const grouped = await adapter.handle(
      { method: "aggregate", params: { plan: { model: "Author", where: all().serialize(), groupBy: [{ type: "field", path: "name" }], aggregates: [] } } as never },
      ctx
    );
    expect(grouped).toMatchObject({ ok: false, error: { code: "TOO_MANY_ROWS" } });
  });

  it("serves a result at the cap, and a page of a larger one", async () => {
    const atCap = await seeded(5);
    const whole = await atCap.handle({ method: "query", params: { plan: plan("Author") } as never }, ctx);
    expect(whole.ok && (whole.result as unknown[]).length).toBe(5);
    const paged = await (await seeded(2)).handle({ method: "query", params: { plan: plan("Author", 2) } as never }, ctx);
    expect(paged.ok && (paged.result as unknown[]).length).toBe(2);
  });

  it("defaults to 10,000 and Infinity lifts it", async () => {
    expect(() => new BackendAdapter({ backend: new InMemoryBackend(), models: null, maxRows: 0 })).toThrow();
    const adapter = await seeded(Infinity);
    const whole = await adapter.handle({ method: "query", params: { plan: plan("Author") } as never }, ctx);
    expect(whole.ok && (whole.result as unknown[]).length).toBe(5);
  });
});

describe("BackendAdapter options form: end to end with a client", () => {
  it("a client repository writes and reads through a validating server", async () => {
    const { adapter } = server();
    const remote = new RemoteBackend(new InProcessTransport(adapter), new InMemoryBackend().capabilities);
    const client = new RepositoryManager({ backend: remote });
    client.define({ name: "Author", properties: { name: text({ required: true }) } });
    const posts = client.define({
      name: "Post",
      properties: {
        title: text({ required: true }),
        views: integer({ default: 0 }),
        publishedAt: date(),
        shout: computed<string>((row) => String(row.title).toUpperCase()),
        author: relationToOne({ model: "Author" }),
        editors: relationToMany({ model: "Author" }),
        meta: embedded()
      }
    });
    const post = posts.createInstance({ title: "Hello", publishedAt: new Date(1_000), meta: { tags: ["a"] } });
    posts.save(post);
    await posts.persist();
    const [read] = await posts.all().list();
    expect(read).toMatchObject({ title: "Hello", views: 0, shout: "HELLO", meta: { tags: ["a"] } });
    expect(read!.publishedAt.getTime()).toBe(1_000);
  });
});

describe("BackendAdapter options form: what legitimate clients send", () => {
  it("writes back a stored null in an optional field, and keeps a null date null", async () => {
    const { store, adapter } = server();
    expect((await persist(adapter, [{ model: "Post", record: { uuid: "p1", title: "x", views: null, publishedAt: null, author: null } }])).ok).toBe(true);
    expect((await stored(store, "Post"))[0]).toMatchObject({ views: null, publishedAt: null, author: null });
  });

  it("counts on the server through a client, past the row cap", async () => {
    const { store, adapter } = server({ maxRows: 2 });
    for (let i = 0; i < 4; i++) store.save("Author", { uuid: `a${i}`, name: `n${i}` }, ctx);
    await store.persist(ctx);
    const client = new RepositoryManager({ backend: new RemoteBackend(new InProcessTransport(adapter), store.capabilities) });
    const authors = client.define({ name: "Author", properties: { name: text({ required: true }) } });
    expect(await authors.all().count()).toBe(4);
    await expect(authors.all().list()).rejects.toThrow(/TOO_MANY_ROWS/);
  });

  it("takes an older build's write through the legacy field of a rename window", async () => {
    const store = new InMemoryBackend();
    const orm = new RepositoryManager({ backend: store, schema: { schemaVersion: 2 } });
    orm.define({ name: "N", properties: { fullName: text({ required: true }), name: text({ mirrors: "fullName", deprecatedSince: 2 }) } });
    const adapter = new BackendAdapter({ backend: store, models: orm });
    expect((await persist(adapter, [{ model: "N", record: { uuid: "n1", name: "x" } }])).ok).toBe(true);
    expect((await persist(adapter, [{ model: "N", record: { uuid: "n2" } }])).ok).toBe(false);
  });

  it("takes a fresh insert whose uuid is empty", async () => {
    const { store, adapter } = server();
    expect((await persist(adapter, [{ model: "Author", record: { uuid: "", name: "x" } }])).ok).toBe(true);
    expect(await stored(store, "Author")).toHaveLength(1);
  });
});

describe("BackendAdapter options form: malformed requests", () => {
  it("drops dirty names that aren't the record's own fields", async () => {
    const { store, adapter } = server();
    await persist(adapter, [{ model: "Post", record: { uuid: "p1", title: "x" } }]);
    const seen: (readonly string[] | undefined)[] = [];
    const save = store.save.bind(store);
    store.save = (model, record, c, dirty, insert) => (seen.push(dirty), save(model, record, c, dirty, insert));
    await persist(adapter, [{ model: "Post", record: { uuid: "p1", title: "y" }, dirty: ["title", "constructor", "__proto__", "toString"] }]);
    expect(seen[0]).toEqual(["title", "views"]); // views: absent, so its default was filled in
  });

  it("hands on a removal by its uuid alone, whatever else the client says of the record", async () => {
    const { store, orm } = server();
    const heard: JsonObject[] = [];
    const beforeRemove = (_model: string, record: JsonObject) => void heard.push(record);
    const adapter = new BackendAdapter({ backend: new HooksBackend(store, { beforeRemove, afterRemove: beforeRemove }), models: orm });
    await persist(adapter, [{ model: "Author", record: { uuid: "a", name: "ann" } }]);
    await persist(adapter, [], [{ model: "Author", record: { uuid: "a", name: "somebody else", isLocked: false } }]);
    expect([heard, await stored(store, "Author")]).toEqual([[{ uuid: "a" }, { uuid: "a" }], []]);
  });

  it("refuses an unknown insert mode and malformed paging", async () => {
    const { adapter } = server();
    const bogus = await adapter.handle({ method: "persist", params: { saves: [{ model: "Author", record: { uuid: "a", name: "x" }, insert: "bogus" }], removes: [] } as never }, ctx);
    expect(bogus).toMatchObject({ ok: false, error: { code: "INVALID_RECORD" } });
    const paging = await adapter.handle({ method: "query", params: { plan: { ...plan("Author"), paging: { start: "1" } } } as never }, ctx);
    expect(paging).toMatchObject({ ok: false, error: { code: "INVALID_REQUEST" } });
    expect(() => new BackendAdapter({ backend: new InMemoryBackend(), models: null, maxRows: 0.5 })).toThrow();
  });
});
