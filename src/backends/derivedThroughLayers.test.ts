/**
 * What a portable index keeps of a field (`__words_…`, `__vec_…`) is what the stored field gives, whichever
 * layers a write came through: a hook that changes the record, a policy that hides fields from the
 * writer, a client with an outdated copy or none of the index, a copy into another store.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { derivedFields } from "../repository/derived.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { copyBackend } from "./util/copy.js";
import { HooksBackend } from "./decorators/HooksBackend.js";
import { PolicyBackend, type AccessPolicy } from "./decorators/PolicyBackend.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { integer, text, vector } from "../properties/factories.js";
import { eq, field, upper } from "../expressions/index.js";
import { set, unset } from "../repository/patch.js";
import { everything } from "../migrations/paging.js";
import { SYSTEM_CONTEXT, type Context, type JsonObject } from "../core/types.js";
import type { Backend, IndexSpec } from "../core/Backend.js";
import type { ExpressionNode, QueryPlan } from "../core/QueryPlan.js";
import type { Transport } from "../core/Transport.js";

const engines = useEngines("dl_");
const MODEL = "dl_docs";
const properties = { title: text(), notes: text(), slug: text(), year: integer(), embedding: vector({ dimensions: 3 }) };
const INDEXES: IndexDecl[] = [
  { name: "words", fields: ["title", "notes"], text: true, portable: true },
  { name: "near", fields: ["embedding"], vector: { metric: "cosine", portable: "compact" } }
];
const KEPT = derivedFields([
  { name: "words", fields: [{ path: "title" }, { path: "notes" }], text: true, portable: true },
  { name: "near", fields: [{ path: "embedding" }], vector: { metric: "cosine", dimensions: 3, portable: "compact" } }
] satisfies IndexSpec[]);

const define = (backend: Backend, context = SYSTEM_CONTEXT, indexes: IndexDecl[] | undefined = INDEXES) => {
  const orm = new RepositoryManager({ backend, context });
  return { orm, docs: orm.define({ name: MODEL, properties, indexes }) };
};
type Docs = ReturnType<typeof define>["docs"];

/** The stored records, each holding exactly what its fields give; without the copies. */
async function inStep(store: Backend): Promise<JsonObject[]> {
  const rows = await store.query({ model: MODEL, where: everything(), order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, SYSTEM_CONTEXT);
  for (const row of rows) {
    for (const kept of KEPT) expect([row.uuid, kept.name, row[kept.name] ?? null]).toEqual([row.uuid, kept.name, kept.compute(row)]);
  }
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name, value]) => !name.startsWith("__") && value !== null)) as JsonObject);
}

const found = async (docs: Docs, query: string, field: "title" | "notes" = "title") =>
  (await docs.all().search(query, { fields: [field], index: "words" })).map((hit) => hit.record.uuid).sort();

onEveryEngine(engines, "what a beforeSave hook changes is stored, and what an index keeps of it", async (store) => {
  const seen: string[] = [];
  const hooked = new HooksBackend(store, {
    beforeSave(_model, record) {
      seen.push(...Object.keys(record));
      record.title = String(record.title ?? "").replace(/<[^>]*>/g, "");
      record.slug = String(record.title).toLowerCase().replace(/ /g, "-");
      if (record.year === 1999) record.embedding = "[0,-1,0]";
      if (record.year === 2000) delete record.notes;
    },
    afterSave: (_model, record) => void seen.push(...Object.keys(record))
  });
  const { orm, docs } = define(hooked);
  await orm.ready();
  await docs.create({ uuid: "d1", title: "<b>First</b> page", notes: "kept", year: 1999, embedding: [1, 0, 0] });
  await docs.create({ uuid: "d2", title: "Second", notes: "dropped", year: 2001 });
  const out: unknown[] = [await inStep(store)];

  // A scoped save: only `title` is an edit, the slug is the hook's.
  const held = (await docs.get("d1"))!;
  held.title = "<i>Renamed</i>";
  docs.save(held);
  await docs.persist();
  const other = (await docs.get("d2"))!;
  other.year = 2000;
  docs.save(other);
  await docs.persist();
  out.push(await inStep(store));

  await docs.patch("d1", { title: "<u>Patched</u>" });
  await docs.patchWhere(eq("year", 2000), { title: set(upper(field("title"))) });
  await docs.upsert(eq("title", "Upserted"), { set: { notes: "new" } });
  out.push((await inStep(store)).map(({ uuid, ...row }) => [uuid === "d1" || uuid === "d2" ? uuid : "new", row]).sort());

  const reader = define(hooked).docs; // holds no instance as it was before the hook
  out.push(await found(reader, "patched"), await found(reader, "renamed"), await found(reader, "second"));
  expect(seen.filter((name) => name.startsWith("__"))).toEqual([]);
  return out;
});

const guest: Context = { identity: { id: "guest" } };
const hiding: AccessPolicy = { read: () => null, write: () => true, hide: (_model, ctx) => (ctx.identity?.id === "guest" ? ["notes"] : null) };
/** What of `sent` holds a word of a hidden field, or what is kept of it (which a refusal may name, as the caller did). */
const leaks = (sent: string[]) => sent.filter((json) => /secretword/.test(json) || (/__words_notes/.test(json) && !json.startsWith('{"ok":false')));

/**
 * A server whose policy hides `notes` from guests, and its clients: `everything` they are sent is kept. Its
 * manager is defined over the policy, or over the store beneath it (`beneath`), as a server may do.
 */
async function serve(store: Backend, options: { beneath?: boolean; handshake?: boolean; policy?: AccessPolicy } = {}) {
  const system = define(store);
  await system.orm.ready();
  const secured = new PolicyBackend(store, options.policy ?? hiding);
  const server = options.beneath ? system : define(secured);
  await server.orm.ready();
  const inner = new InProcessTransport(new BackendAdapter({ backend: secured, models: server.orm }));
  const everything: string[] = [];
  const transport: Transport = {
    request: async (request, ctx) => {
      const response = await inner.request(request, ctx);
      everything.push(JSON.stringify(response));
      return response;
    },
    subscribe: (request, onEvent, ctx) => inner.subscribe!(request, (event) => (everything.push(JSON.stringify(event)), onEvent(event)), ctx)
  };
  const client = async (context: Context = guest, indexes: IndexDecl[] = INDEXES, feed = true) => {
    const remote = new RemoteBackend(feed ? transport : { request: transport.request }, store.capabilities);
    const { orm, docs } = define(remote, context, indexes);
    if (options.handshake !== false) await remote.handshake(orm.fingerprint(), context);
    return { docs, remote };
  };
  return { system: system.docs, secured, client, everything };
}

const seed = async (docs: Docs) => {
  for (const [uuid, year] of [["d1", 1], ["d2", 2], ["d3", 3], ["d4", 4]] as const) {
    docs.save(docs.createInstance({ uuid, title: `title ${uuid}`, notes: `secretword ${uuid}`, slug: uuid, year, embedding: [1, -1, 1] }));
  }
  await docs.persist();
};

for (const [caller, indexes] of [["that declares the index", INDEXES], ["that doesn't", []]] as const) {
  for (const handshake of [true, false]) {
    onEveryEngine(engines, `a client with a hidden field ${caller} leaves every copy as its field${handshake ? "" : ", also without the handshake"}`, async (store) => {
      const { system, client, everything } = await serve(store, { handshake });
      await seed(system);
      const { docs } = await client(guest, [...indexes]);
      const out: unknown[] = [];
      const step = async (run: () => Promise<unknown>) => {
        await run();
        out.push((await inStep(store)).map(({ uuid, ...row }) => [String(uuid).length === 2 ? uuid : "new", row]).sort());
      };
      await step(() => docs.patch("d1", { title: "patched", embedding: [-1, -1, -1] }));
      await step(() => docs.patch("d1", { title: set(upper(field("title"))) }));
      await step(() => docs.patch("d2", { title: unset(), embedding: unset() }));
      await step(() => docs.patchWhere(eq("year", 3), { title: "all of them", embedding: [1, 1, 1] }));
      await step(() => docs.upsert(eq("slug", "d3"), { set: { title: "upserted" } }));
      await step(() => docs.upsert(eq("slug", "new"), { set: { title: "inserted", embedding: [1, 2, 3] } }));
      await step(async () => {
        const record = (await docs.get("d4"))!;
        Object.assign(record, { title: "saved", embedding: [-1, 1, -1] });
        docs.save(record);
        docs.save(docs.createInstance({ uuid: "d5", title: "created" }));
        await docs.persist();
      });
      await step(async () => {
        const record = (await docs.get("d4"))! as { title?: string; embedding?: number[] };
        delete record.title;
        delete record.embedding;
        docs.save(record as never);
        await docs.persist();
      });
      // By someone who sees the whole record: the new words of what the guest wrote, and the old of what it can't see.
      const reader = define(store).docs;
      out.push(await found(reader, "upserted"), await found(reader, "title"), await found(reader, "secretword", "notes"));
      expect(leaks(everything)).toEqual([]);
      return out;
    });
  }
}

onEveryEngine(engines, "a client with an outdated copy writes what it changed, and no copy of the rest", async (store) => {
  const { system, client } = await serve(store);
  await seed(system);
  // Without a change feed, as over plain request and response, nothing tells the first client of the second's writes.
  const [mine, theirs] = [(await client({ identity: { id: "a" } }, INDEXES, false)).docs, (await client({ identity: { id: "b" } })).docs];
  const held = [(await mine.get("d1"))!, (await mine.get("d2"))!, (await mine.get("d3"))!];
  for (const uuid of ["d1", "d2", "d3"]) {
    const record = (await theirs.get(uuid))!;
    Object.assign(record, { title: "newer title", notes: "newer notes", embedding: [-1, 1, -1] });
    theirs.save(record);
  }
  await theirs.persist();
  // Nothing an index covers; one of its two fields; and one taken away.
  held[0]!.year = 10;
  held[1]!.title = "mine";
  delete (held[2] as { notes?: string }).notes;
  for (const record of held) mine.save(record);
  await mine.persist();
  // A store that writes only the fields named keeps the second client's title, and one that writes whole
  // records doesn't: either way each record is found by the words it now has.
  const rows = await inStep(store);
  const reader = define(store).docs;
  for (const { uuid, title } of rows) expect(await found(reader, String(title))).toContain(uuid);
  return rows.map(({ uuid, year, notes }) => [uuid, year, notes === undefined]);
});

for (const beneath of [false, true]) {
  onEveryEngine(engines, `what is kept of a hidden field is hidden with it${beneath ? ", where the manager is defined beneath the policy" : ""}`, async (store) => {
    const { system, secured, client, everything } = await serve(store, { beneath });
    await seed(system);
    const plan = (where: ExpressionNode): QueryPlan => ({ model: MODEL, where, order: [], paging: { start: 0 } });
    const { docs, remote } = await client();
    expect(await docs.all().list()).toHaveLength(4);
    const outcome = (run: Promise<unknown>) => run.then((value) => (value === null ? null : "answered"), (error: Error) => error.constructor.name);
    const out = [
      await outcome(remote.query(plan({ type: "contains", property: "__words_notes", value: "secretword" }), guest)),
      await outcome(remote.query({ ...plan({ type: "all" }), order: [{ property: "__words_notes", descending: false }] }, guest)),
      await outcome(secured.patchMany!(MODEL, { type: "all" }, { __words_notes: { kind: "set", value: ["mine"] } }, guest)),
      await outcome(docs.all().search("secretword", { fields: ["title", "notes"], index: "words" }))
    ];
    if (remote.textSearch) expect(await outcome(remote.textSearch(plan({ type: "all" }), "words", "secretword", guest))).toBe("PolicyError");
    await remote.patchMany!(MODEL, { type: "all" }, { year: { kind: "set", value: 9 }, __words_notes: { kind: "set", value: ["mine"] } }, guest);
    await docs.patch("d1", { title: "seen" });
    await inStep(store);
    expect(leaks(everything)).toEqual([]);
    return out;
  });
}

onEveryEngine(engines, "a copy keeps what the target's indexes keep, of the records as they were changed on the way", async (target) => {
  const source = new InMemoryBackend();
  const from = define(source);
  await seed(from.docs);
  await define(target).orm.ready();
  const seen = new Set<string>();
  await copyBackend(source, target, {
    models: [MODEL],
    transform: (record) => {
      for (const name of Object.keys(record)) seen.add(name);
      if (record.uuid === "d2") return null;
      const { notes: _notes, ...rest } = record;
      return Object.freeze({ ...rest, title: `moved ${String(record.uuid)}`, ...(record.uuid === "d3" ? {} : { embedding: "[-1,1,-1]" }) }) as JsonObject;
    }
  });
  expect([...seen].filter((name) => name.startsWith("__"))).toEqual([]);
  const moved = await inStep(target);
  const { docs } = define(target);
  // Unchanged, but from a source whose model has no such index.
  const bare = new InMemoryBackend();
  await seed(define(bare, SYSTEM_CONTEXT, []).docs);
  await copyBackend(bare, target, { models: [MODEL] });
  return [moved, await found(docs, "moved"), await inStep(target), await found(define(target).docs, "title")];
});

describe("a copy into a store that doesn't tell its indexes", () => {
  it("takes along none of the old values of a record it changed", async () => {
    const source = new InMemoryBackend();
    await seed(define(source).docs);
    const target = new InMemoryBackend();
    Object.defineProperty(target, "registeredIndexes", { value: undefined });
    const { orm } = define(target);
    await orm.ready();
    await copyBackend(source, target, { models: [MODEL], transform: (record) => ({ ...record, title: "moved" }) });
    const rows = await target.query({ model: MODEL, where: everything(), order: [], paging: { start: 0 } }, SYSTEM_CONTEXT);
    expect(rows.flatMap((row) => Object.keys(row)).filter((name) => name.startsWith("__"))).toEqual([]);
    expect(await found(define(target).docs, "moved")).toHaveLength(4); // read in full until they are filled
  });
});
