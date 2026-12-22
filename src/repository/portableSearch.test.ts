/**
 * What a `portable` index keeps beside the record (docs/VECTOR_SEARCH.md): it is written with every write
 * of the fields it covers, from any client; filled by a migration; and `search` through a portable text
 * index finds the same records on every engine without a text search of its own.
 */
import { describe, expect, it, vi } from "vitest";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager, type IndexDecl } from "./RepositoryManager.js";
import { derivedFieldNames, derivedFields, wordListName } from "./derived.js";
import { embedded, integer, text, vector } from "../properties/factories.js";
import { concat, eq, field, gte } from "../expressions/index.js";
import { PolicyBackend, PolicyError } from "../backends/decorators/PolicyBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { SYSTEM_CONTEXT, type Context, type JsonObject } from "../core/types.js";
import type { Backend, IndexSpec } from "../core/Backend.js";
import type { Migration } from "../migrations/types.js";
import { everything } from "../migrations/paging.js";
import { runMigrations } from "../migrations/run.js";
import { inc, set } from "./patch.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { BackendSyncTarget } from "../sync/BackendSyncTarget.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("ps_");
const MODEL = "ps_docs";
const WORDS: IndexDecl = { name: "words", fields: ["title", "body"], text: true, portable: true };
const COMPACT: IndexDecl = { name: "near", fields: ["embedding"], vector: { portable: "compact" } };
const properties = { title: text(), body: text(), year: integer(), embedding: vector({ dimensions: 3 }) };
const KEPT: IndexSpec[] = [
  { name: "words", fields: [{ path: "title" }, { path: "body" }], text: true, portable: true },
  { name: "near", fields: [{ path: "embedding" }], vector: { metric: "cosine", dimensions: 3, portable: "compact" } }
];
const DOCS = [
  { uuid: "p1", title: "Crème soup", body: "a soup with cream and cream", year: 2020, embedding: [1, 0, 0] },
  { uuid: "p2", title: "bread", body: "fresh bread with cream cheese", year: 2021, embedding: [0, 1, 0] },
  { uuid: "p3", title: "tomato soup", body: "no dairy here", year: 2022, embedding: [0, 0, -1] },
  { uuid: "p4", title: "creamery notes", year: 2023 }
];

async function open(backend: Backend, indexes: IndexDecl[] = [WORDS, COMPACT], seed = true) {
  const orm = new RepositoryManager({ backend });
  const docs = orm.define({ name: MODEL, properties, indexes });
  await orm.ready();
  if (seed) {
    for (const doc of DOCS) docs.save(docs.createInstance(doc));
    await docs.persist();
  }
  return { orm, docs };
}

const rows = (backend: Backend): Promise<JsonObject[]> =>
  backend.query({ model: MODEL, where: everything(), order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, SYSTEM_CONTEXT);

/** Every stored record holds exactly what its index would keep of it. */
async function expectInStep(backend: Backend): Promise<void> {
  for (const row of await rows(backend)) {
    for (const kept of derivedFields(KEPT)) {
      expect([row.uuid, kept.name, row[kept.name] ?? null]).toEqual([row.uuid, kept.name, kept.compute(row)]);
    }
  }
}

type Docs = Awaited<ReturnType<typeof open>>["docs"];
const found = async (docs: Docs, query: string) => (await docs.all().search(query, { fields: ["title", "body"], index: "words" })).map((hit) => hit.record.uuid).sort();

onEveryEngine(engines, "search through a portable text index matches whole words, on every engine", async (backend) => {
  const { docs } = await open(backend);
  const out: Record<string, unknown> = {};
  for (const query of ["cream", "soup cream", "tomato -cream", '"cream cheese"', "nothing"]) out[query] = await found(docs, query);
  out.filtered = (await docs.all().filter(gte("year", 2021)).search("cream", { fields: ["title", "body"], index: "words" })).map((hit) => hit.record.uuid);
  return out;
});

onEveryEngine(engines, "what a portable index keeps follows every kind of write", async (backend) => {
  const { docs, orm } = await open(backend);
  await docs.patch("p1", { title: "stew" });
  await docs.patch("p2", { title: set(concat(field("title"), " rolls")) });
  await docs.patchWhere(eq("year", 2022), { body: "ripe tomatoes", embedding: [0, 5, 0] });
  await docs.upsert(eq("title", "new"), { set: { body: "first" } });
  await docs.upsert(eq("title", "new"), { set: { body: "second", embedding: [-1, -1, 1] } });
  const record = (await docs.get("p4"))!;
  record.body = "saved again";
  docs.save(record);
  await docs.persist();
  await orm.transaction(async (tx) => {
    const scoped = tx.repository<typeof docs>(MODEL);
    scoped.save(scoped.createInstance({ uuid: "p5", title: "in a transaction", embedding: [1, 2, 3] }));
  });
  await expectInStep(backend);
  return (await rows(backend)).filter((row) => String(row.uuid).startsWith("p"));
});

describe("a portable text index", () => {
  it("asks the store for the records holding the words, not for all of them", async () => {
    const backend = new InMemoryBackend();
    const { docs } = await open(backend);
    const query = vi.spyOn(backend, "query");
    expect(await found(docs, "cream soup")).toEqual(["p1"]);
    expect((await query.mock.results[0]!.value as JsonObject[]).map((row) => row.uuid)).toEqual(["p1"]);
  });

  it("refuses a field the index doesn't cover", async () => {
    const { docs } = await open(new InMemoryBackend());
    await expect(docs.all().search("x", { fields: ["title", "year"] as never, index: "words" })).rejects.toThrow(/not covered/);
  });

  it("reads only the matching records on IndexedDB, once every record has its words", async () => {
    const backend = new IndexedDBBackend({ name: "ps_words" });
    const { docs } = await open(backend);
    const getAll = vi.spyOn(IDBIndex.prototype, "getAll");
    expect(await found(docs, "cream soup")).toEqual(["p1"]);
    expect(getAll).toHaveBeenCalledTimes(2); // once per list
    // A record written without its words (an older build): found all the same, by reading them all.
    backend.save(MODEL, { uuid: "old", title: "cream soup" }, SYSTEM_CONTEXT);
    await backend.persist(SYSTEM_CONTEXT);
    expect(await found(docs, "cream soup")).toEqual(["old", "p1"]);
    expect(getAll).toHaveBeenCalledTimes(2);
    getAll.mockRestore();
    backend.close();
  });

  it("adds the word index to an IndexedDB store that exists without it", async () => {
    const before = new IndexedDBBackend({ name: "ps_upgrade" });
    await open(before, []);
    before.close();
    const backend = new IndexedDBBackend({ name: "ps_upgrade" });
    const { docs } = await open(backend, [WORDS], false);
    expect(await found(docs, "soup")).toEqual(["p1", "p3"]);
    backend.close();
  });
});

describe("under an access policy", () => {
  const hiding = (ctx: Context) => ((ctx as { principal?: unknown }).principal === "guest" ? ["body"] : null);

  async function guest(store: Backend) {
    const orm = new RepositoryManager({ backend: new PolicyBackend(store, { hide: (_model, ctx) => hiding(ctx) }), context: { principal: "guest" } as never });
    const docs = orm.define({ name: MODEL, properties, indexes: [WORDS, COMPACT] });
    await orm.ready();
    return docs;
  }

  it("applies the read rule to the store's own search, and to its scores", async () => {
    const store = new SQLiteBackend(new DatabaseSync(":memory:"));
    await open(store);
    const orm = new RepositoryManager({ backend: new PolicyBackend(store, { read: () => gte("year", 2021) }) });
    const docs = orm.define({ name: MODEL, properties, indexes: [WORDS, COMPACT] });
    await orm.ready();
    const native = vi.spyOn(store, "textSearch");
    expect(await found(docs as Docs, "cream")).toEqual(["p2"]);
    expect(native).not.toHaveBeenCalled(); // bm25 would tell how common "cream" is among the others
  });

  it("refuses a search by a hidden field, and keeps the words of a record a guest saves", async () => {
    const store = new InMemoryBackend();
    await open(store);
    const docs = await guest(store);
    await expect(found(docs as Docs, "dairy")).rejects.toBeInstanceOf(PolicyError);
    const record = (await docs.get("p3"))!;
    expect(record.body ?? null).toBeNull();
    record.title = "gazpacho";
    docs.save(record);
    await docs.persist();
    await expectInStep(store);
    const { docs: full } = await open(store, [WORDS, COMPACT], false);
    expect(await found(full, "gazpacho dairy")).toEqual(["p3"]);
    // A patch in the store can't see the hidden field either: the words are cleared, and it is still found.
    await docs.patch("p3", { title: "borscht" });
    expect(await found(full, "borscht dairy")).toEqual(["p3"]);
  });
});

describe("a remote client", () => {
  async function serve(indexes: IndexDecl[] | undefined) {
    const store = new InMemoryBackend();
    const { orm } = await open(store);
    const adapter = new BackendAdapter({ backend: store, models: orm });
    const remote = new RemoteBackend(new InProcessTransport(adapter), store.capabilities);
    const client = new RepositoryManager({ backend: remote });
    const docs = client.define({ name: MODEL, properties, indexes });
    await remote.handshake(orm.fingerprint(), SYSTEM_CONTEXT);
    return { store, docs: docs as Docs, remote };
  }

  for (const [title, indexes] of [["that declares the index", [WORDS, COMPACT]], ["that doesn't know it", undefined]] as const) {
    it(`writes what the server's index keeps [${title}]`, async () => {
      const { store, docs } = await serve(indexes as IndexDecl[] | undefined);
      const record = (await docs.get("p1"))!;
      record.title = "stew";
      record.embedding = [0, 0, 1];
      docs.save(record);
      docs.save(docs.createInstance({ uuid: "p9", title: "brand new", embedding: [1, 1, 1] }));
      await docs.persist();
      await docs.patch("p2", { title: "loaf" });
      await docs.patchWhere(eq("year", 2022), { embedding: [1, -1, 1] });
      await docs.upsert(eq("title", "up"), { set: { body: "serted" } });
      await docs.upsert(eq("title", "up"), { set: { body: "dated" } });
      await expectInStep(store);
      expect(await rows(store)).toHaveLength(6);
    });
  }

  it("can't store words of its own making", async () => {
    const { store, remote } = await serve([WORDS]);
    remote.save(MODEL, { uuid: "x", title: "plain", __words_title: ["forged"], __vec_embedding: "////" }, SYSTEM_CONTEXT);
    await remote.persist(SYSTEM_CONTEXT);
    await remote.patchMany?.(MODEL, eq("uuid", "p1").serialize(), { title: { kind: "set", value: "t" }, __words_title: { kind: "set", value: ["forged"] } }, SYSTEM_CONTEXT);
    await expectInStep(store);
  });

  it("searches through it", async () => {
    const { docs } = await serve([WORDS, COMPACT]);
    expect(await found(docs, "cream")).toEqual(["p1", "p2"]);
    expect((await docs.all().nearest("embedding", [0, 0.9, 0.1], { limit: 1 }))[0]!.record.uuid).toBe("p2");
  });
});

describe("replicas", () => {
  it("each keep their own words and copies, also of records merged field by field", async () => {
    const server = new InMemorySyncTarget();
    const replica = async (nodeId: string) => {
      const local = new IndexedDBBackend({ name: `ps_sync_${nodeId}` });
      const backend = new SyncBackend({ local, remote: server, nodeId, fieldLevel: true });
      const { docs } = await open(backend, [WORDS, COMPACT], false);
      return { local, backend, docs };
    };
    const [a, b] = [await replica("a"), await replica("b")];
    const sync = async () => {
      for (const { backend } of [a, b, a, b]) await backend.reconcile(SYSTEM_CONTEXT);
    };
    await a.docs.create({ uuid: "m", title: "old", body: "old", embedding: [1, 0, 0] });
    await a.docs.create({ uuid: "gone", title: "soon" });
    await sync();
    for (const [{ docs }, change] of [[a, { title: "granite" }], [b, { body: "marble", embedding: [0, 1, 0] }]] as const) {
      docs.save(Object.assign((await docs.get("m"))!, change) as never);
      await docs.persist();
    }
    await b.docs.remove((await b.docs.get("gone"))!);
    await b.docs.persist();
    await sync();
    const getAll = vi.spyOn(IDBIndex.prototype, "getAll");
    for (const { docs, local } of [a, b]) {
      await expectInStep(local);
      expect(await found(docs, "granite marble")).toEqual(["m"]);
      expect((await docs.all().nearest("embedding", [0, 1, 0], { limit: 1 }))[0]!.score).toBe(1);
      local.close();
    }
    expect(getAll).toHaveBeenCalledTimes(4); // tombstones have word lists too, so the index still answers
    getAll.mockRestore();
    const pushed = await server.pull(null, SYSTEM_CONTEXT);
    expect(JSON.stringify(pushed)).not.toMatch(/__words_|__vec_/);
  });
});

describe("based replicas", () => {
  it("recompute them for what the server merged, and leave them out of a conflict", async () => {
    const hub = new BackendSyncTarget(new InMemoryBackend(), {
      compareAndSet: true,
      // Titles merge; an edit of the same title is a conflict.
      merge: ({ base, ours, theirs }) => {
        const [mine, other] = [ours.record, theirs.record];
        if (!base || !mine || !other || (mine.title !== base.title && other.title !== base.title)) return null;
        return { ...other, title: (mine.title === base.title ? other : mine).title!, body: (mine.body === base.body ? other : mine).body! };
      }
    });
    const conflicts: JsonObject[] = [];
    const replica = async (nodeId: string) => {
      const local = new InMemoryBackend();
      const backend = new SyncBackend({ local, remote: hub, nodeId, based: true, onConflict: ({ local }) => void (local && conflicts.push(local)) });
      return { local, backend, docs: (await open(backend, [WORDS, COMPACT], false)).docs };
    };
    const [a, b] = [await replica("a"), await replica("b")];
    const edit = async ({ docs }: { docs: Docs }, change: object) => {
      docs.save(Object.assign((await docs.get("m"))!, change) as never);
      await docs.persist();
    };
    await a.docs.create({ uuid: "m", title: "old", body: "old" });
    await a.backend.reconcile(SYSTEM_CONTEXT);
    await b.backend.reconcile(SYSTEM_CONTEXT);
    await edit(a, { title: "granite" });
    await edit(b, { body: "marble" });
    for (const { backend } of [a, b, a]) await backend.reconcile(SYSTEM_CONTEXT);
    for (const { docs, local } of [a, b]) {
      await expectInStep(local);
      expect(await found(docs, "granite marble")).toEqual(["m"]);
    }
    await edit(a, { title: "slate" });
    await edit(b, { title: "basalt" });
    for (const { backend } of [a, b]) await backend.reconcile(SYSTEM_CONTEXT);
    expect(conflicts.map((record) => record.title)).toEqual(["basalt"]);
    expect(Object.keys(conflicts[0]!).filter((key) => key.startsWith("__"))).toEqual([]);
  });
});

describe("a migration adding a portable index", () => {
  const add = (schemaVersion?: number): Migration => ({
    name: "0001_portable",
    ...(schemaVersion === undefined ? {} : { schemaVersion }),
    up: (m) => {
      for (const spec of KEPT) m.addIndex(MODEL, spec);
    }
  });

  onEveryEngine(engines, "fills it for the records already stored", async (backend) => {
    await open(backend, []);
    const { orm, docs } = await open(backend, [WORDS, COMPACT], false);
    await orm.migrate([add()]);
    await expectInStep(backend);
    return [await found(docs, "cream"), (await docs.all().nearest("embedding", [0, 1, 0], { limit: 1 }))[0]!.record.uuid];
  });

  it("fills it again in the contract, for what older builds wrote meanwhile", async () => {
    const backend = new InMemoryBackend();
    const { orm } = await open(backend, []);
    const { models } = { models: { [MODEL]: { fields: [{ name: "title", type: "text" }, { name: "body", type: "text" }, { name: "embedding", type: "text" }], indexes: [] } } };
    void orm;
    const run = (minSupportedSchemaVersion: number, applyContracts = false) => runMigrations(backend, [add(2)], { models, schemaVersion: 2, minSupportedSchemaVersion, applyContracts } as never);
    await run(1);
    await expectInStep(backend);
    const old = (await rows(backend)).find((row) => row.uuid === "p1")!;
    backend.save(MODEL, { ...old, title: "written by an older build" }, SYSTEM_CONTEXT);
    await backend.persist(SYSTEM_CONTEXT);
    await run(2, true);
    await expectInStep(backend);
  });

  it("resumes, writing only the records that need it", async () => {
    const backend = new InMemoryBackend();
    await open(backend);
    const { orm } = await open(backend, [WORDS, COMPACT], false);
    const written: string[] = [];
    backend.changes((event) => void (event.model === MODEL && written.push(event.uuid)), SYSTEM_CONTEXT);
    await orm.migrate([add()]);
    expect(written).toEqual([]);
  });

  it("creates a new model with it, and drops it", async () => {
    const backend = new SQLiteBackend(new DatabaseSync(":memory:"));
    const fields = [{ name: "title", type: "text" }, { name: "body", type: "text" }, { name: "embedding", type: "text" }];
    await new RepositoryManager({ backend }).migrate([{ name: "0001_create", up: (m) => m.createModel(MODEL, fields, KEPT) }]);
    await open(backend);
    await expectInStep(backend);
    const orm = new RepositoryManager({ backend });
    await orm.migrate([
      { name: "0001_create", up: (m) => m.createModel(MODEL, fields, KEPT) },
      { name: "0002_drop", up: (m) => { m.dropIndex(MODEL, "words"); for (const name of derivedFieldNames(KEPT[0]!)) m.dropField(MODEL, name); } }
    ]);
    expect(Object.keys((await rows(backend))[0]!)).toEqual(expect.not.arrayContaining(["__words_title", "__words_body"]));
  });
});

onEveryEngine(engines, "two writers of different fields leave every copy as its field, whoever read what before", async (backend) => {
  const { docs } = await open(backend);
  const other = (await open(backend, undefined, false)).docs;
  // Both hold p1 as it is; each then writes one of the index's fields, the second from an outdated record.
  const [mine, theirs] = [(await docs.get("p1"))!, (await other.get("p1"))!];
  Object.assign(theirs, { title: "omega", embedding: [-1, -1, 0] });
  other.save(theirs);
  await other.persist();
  await docs.patch("p1", { year: 2030 });
  Object.assign(mine, { body: "alpha" });
  docs.save(mine);
  await docs.persist();
  await docs.patchWhere(eq("uuid", "p2"), { title: set("sourdough"), year: inc(1) });
  await expectInStep(backend);
  return [await found(other, "alpha"), await found(other, "sourdough"), await found(other, "bread")];
});

onEveryEngine(engines, "an index name no store takes as a column, and long or nested fields, keep a portable index working", async (backend) => {
  const long = "a_very_long_property_name_that_leaves_no_room_for_a_prefix";
  const notes = new RepositoryManager({ backend }).define({
    name: "ps_names",
    properties: { [long]: text(), [`${long}_too`]: text(), meta: embedded<{ note: string }>(), embedding: vector({ dimensions: 2 }) },
    indexes: [
      { name: "all-of-them", fields: [long, `${long}_too`, "meta.note"], text: true, portable: true },
      { fields: ["embedding"], vector: { metric: "cosine", portable: "compact" } },
      { fields: ["embedding"], vector: { metric: "dot", portable: "compact" } }
    ]
  } as never) as unknown as Docs;
  notes.save(notes.createInstance({ uuid: "n1", [long]: "one", [`${long}_too`]: "two", meta: { note: "three" }, embedding: [1, 0] } as never));
  await notes.persist();
  const hits = async (word: string, field: string) => (await notes.all().search(word, { fields: [field], index: "all-of-them" })).length;
  expect(new Set([long, `${long}_too`, "meta.note"].map(wordListName)).size).toBe(3);
  return [await hits("one", long), await hits("two", `${long}_too`), await hits("three", "meta.note"), await hits("one", `${long}_too`), (await notes.all().nearest("embedding" as never, [1, 0], { metric: "dot" })).length];
});

describe("an upsert with a portable index over several fields", () => {
  const define = (backend: Backend) =>
    new RepositoryManager({ backend }).define({
      name: "ps_keyed",
      properties: { key: text({ unique: true }), title: text(), body: text(), meta: embedded<{ note?: string; n?: number }>() },
      indexes: [{ name: "words", fields: ["title", "body", "meta.note"], text: true, portable: true }]
    });

  it("stays one operation of the store, whichever of them it sets [Mongo]", async (context) => {
    await engines.exclusive("Mongo", async () => {
      const backend = await engines.list.find((engine) => engine.name === "Mongo")!.open();
      if (!backend) return context.skip();
      const upsert = vi.spyOn(backend as unknown as { upsert(...args: unknown[]): Promise<void> }, "upsert");
      const callers = [define(backend), define(backend), define(backend)];
      for (const [key, set] of [["a", { title: "granite" }], ["b", { meta: { note: "granite", n: 1 } }]] as const) {
        for (let round = 0; round < 3; round++) await Promise.all(callers.map((docs) => docs.upsert(eq("key", key), { set, setOnInsert: { body: "marble" } })));
      }
      expect(upsert).toHaveBeenCalledTimes(18);
      expect(await callers[0]!.all().count()).toBe(2);
      const found = await callers[0]!.all().search("granite marble", { fields: ["title", "body", "meta.note"], index: "words" });
      expect(found.map((hit) => hit.record.key).sort()).toEqual(["a", "b"]);
      const row = (await backend.query({ model: "ps_keyed", where: eq("key", "b").serialize(), order: [], paging: { start: 0 } }, SYSTEM_CONTEXT))[0]!;
      expect(row[wordListName("meta.note")]).toEqual(["", "granite"]);
    });
  });
});
