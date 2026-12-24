/**
 * What a client can ask of a server in one persist that saves one record over and over, or names thousands of fields: it
 * comes to what the saves come to one after the other, in a time that goes by how large the request and the record are, not by
 * the one times the other.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { MongoBackend } from "../backends/mongo/MongoBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { PolicyBackend, type AccessPolicy } from "../backends/decorators/PolicyBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { integer, text } from "../properties/factories.js";
import type { Backend, InsertMode } from "../core/Backend.js";
import type { Context, JsonObject } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("rps_");
withD1(engines);
withReplicaSet(engines);

const model = "rps_note";
const ann: Context = { identity: { id: "ann" } };
const everything = { model, where: { type: "all" as const }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } };

async function serve(store: Backend) {
  let asked = 0;
  const policy: AccessPolicy = { write: (_model, record) => (asked++, record.owner === "ann") };
  const secured = new PolicyBackend(store, policy);
  const orm = new RepositoryManager({ backend: secured });
  const indexes = [{ name: "rps_slug", fields: ["slug"], unique: true }];
  orm.define({ name: model, properties: { owner: text(), slug: text(), n: integer() }, indexes });
  await orm.ready();
  const adapter = new BackendAdapter({ backend: secured, models: orm });
  const persist = async (saves: Array<{ record: JsonObject; dirty?: string[]; insert?: InsertMode }>) => {
    const params = { saves: saves.map((save) => ({ model, ...save })), removes: [] };
    const { ok, result, error } = await adapter.handle({ method: "persist", params } as never, ann);
    if (!ok) return error!.code;
    return [...new Set((result as unknown as { saved: Array<{ record: JsonObject }> }).saved.map(({ record }) => record.uuid))].sort();
  };
  return { persist, stored: () => secured.query(everything, ann), asked: () => asked };
}

const note = (uuid: string, fields: JsonObject = {}): JsonObject => ({ uuid, owner: "ann", slug: uuid, n: 0, ...fields });

onEveryEngine(engines, "many saves of one record in one persist come to what they come to one after the other", async (store) => {
  const { persist, stored } = await serve(store);
  /** As many saves of a record as it takes to have the ones after them taken together. */
  const often = (uuid: string) => Array.from({ length: 16 }, () => ({ record: note(uuid), dirty: [] }));
  const every = [...often("a"), ...often("b"), ...often("c")];
  const out: unknown[] = [await persist([{ record: note("a") }, { record: note("b") }, { record: note("c", { extra: "kept" }) }])];
  const step = async (...saves: Parameters<typeof persist>[0]) => void out.push(await persist(saves), await stored());
  await step(
    ...every,
    { record: note("a", { n: 1 }), dirty: ["n"] },
    { record: note("b", { n: 5 }) },
    { record: note("a", { n: 9, title: "t" }), dirty: ["title"] }, // the `n` it brings along isn't named
    { record: note("c", { n: 2 }), dirty: ["n", "extra"] },
    { record: note("b", { n: 6 }) }
  );
  // A unique value that is handed on: b's to a, and a's to c, in an order that has to be kept.
  await step(
    ...every,
    { record: note("a", { slug: "spare" }), dirty: ["slug"] },
    { record: note("c", { slug: "a" }), dirty: ["slug"] },
    { record: note("b", { slug: "free" }), dirty: ["slug"] },
    { record: note("a", { slug: "b" }), dirty: ["slug"] },
    { record: note("c", { n: 3 }), dirty: ["n"] }
  );
  // A new record, by an insert that is followed by saves of it, and one that gives way.
  await step(
    { record: note("d"), insert: "fail" },
    ...often("d"),
    { record: note("d", { n: 1 }), dirty: ["n"] },
    { record: note("a", { n: 100 }), insert: "ignore" },
    { record: note("d", { n: 2 }), dirty: ["n"] }
  );
  expect(out.slice(1)).toEqual([
    ["a", "b", "c"],
    [note("a", { n: 1, title: "t" }), note("b", { n: 6 }), note("c", { n: 2 })],
    ["a", "b", "c"],
    [note("a", { n: 1, title: "t", slug: "b" }), note("b", { n: 6, slug: "free" }), note("c", { n: 3, slug: "a" })],
    ["d"],
    expect.arrayContaining([note("d", { n: 2 })])
  ]);
  return out;
});

it("many saves of one record stay behind an insert of it that comes in between", async () => {
  const store = new InMemoryBackend();
  const adapter = new BackendAdapter({ backend: store, models: null });
  const often = Array.from({ length: 20 }, () => ({ model, record: note("a"), dirty: ["n"] }));
  const insert = { model, record: note("a", { n: 100 }), insert: "ignore" };
  const saves = [...often, insert, { model, record: note("a", { n: 3 }), dirty: ["n"] }];
  expect((await adapter.handle({ method: "persist", params: { saves, removes: [] } } as never, ann)).ok).toBe(true);
  expect(await store.query(everything, ann)).toEqual([note("a", { n: 3 })]);
});

describe("one request that asks for much", () => {
  /** Far from what it takes, and far from what it took. */
  const SOON = 6_000;
  const names = (count: number, from = 0) => Array.from({ length: count }, (_, i) => `f${from + i}`);
  const wide = Object.fromEntries(names(5_000).map((name) => [name, 1]));

  it("doesn't judge a record a thousand times that it saves a thousand times", async () => {
    const { persist, stored, asked } = await serve(new SQLiteBackend(new DatabaseSync(":memory:")));
    await persist([{ record: note("a", wide) }, { record: note("b", wide) }]);
    const before = asked();
    const saves = Array.from({ length: 2_000 }, (_, i) => ({ record: note(i % 2 ? "a" : "b", { n: i }), dirty: ["n"] }));
    expect(await persist(saves)).toEqual(["a", "b"]);
    expect(asked() - before).toBeLessThan(200);
    expect((await stored()).map(({ n }) => n)).toEqual([1_999, 1_998]);
    // Each whole, as a client sends a record it has just made and gone on editing.
    const whole = Array.from({ length: 400 }, (_, i) => ({ record: note(i % 2 ? "c" : "d", { n: i }) }));
    expect(await persist(whole)).toEqual(["c", "d"]);
    expect((await stored()).map(({ n }) => n)).toEqual([1_999, 1_998, 399, 398]);
    // Where they can't be taken as one, since a unique value may be handed on in between, there is an end to it.
    const passed = Array.from({ length: 200 }, (_, i) => ({ record: note(i % 2 ? "a" : "b", { slug: `s${i}` }), dirty: ["slug"] }));
    expect(await persist(passed)).toBe("INVALID_REQUEST");
    expect(await persist(passed.slice(0, 100))).toEqual(["a", "b"]);
    const between = passed.flatMap((save) => [save, { record: note("a"), insert: "ignore" as const }]);
    expect(await persist(between)).toBe("INVALID_REQUEST");
  });

  it("doesn't look through all of its changes for each of them", async () => {
    const { persist } = await serve(new InMemoryBackend());
    const adapter = new BackendAdapter({ backend: new InMemoryBackend(), models: null });
    const change = () => ({ model, record: { uuid: "a" } });
    const params = { saves: Array.from({ length: 80_000 }, change), removes: [...Array.from({ length: 80_000 }, change), null] };
    const start = performance.now();
    const answer = await adapter.handle({ method: "persist", params } as never, ann);
    expect(answer).toMatchObject({ ok: false, error: { code: "INVALID_RECORD" } });
    expect(performance.now() - start).toBeLessThan(SOON / 3);
    expect(await persist([])).toEqual([]);
  });

  it("doesn't compare the fields it names each with each", async () => {
    const { persist } = await serve(new SQLiteBackend(new DatabaseSync(":memory:")));
    await persist([{ record: note("a") }]);
    const save = (from: number) => ({ record: note("a"), dirty: names(80_000, from) });
    const start = performance.now();
    expect(await persist([save(0), save(80_000)])).toEqual(["a"]);
    expect(performance.now() - start).toBeLessThan(SOON);
  });

  it("doesn't compare the fields of a record with those that are written, each with each (Mongo)", async () => {
    let sent: unknown[] = [];
    const cursor = { toArray: async () => [], [Symbol.asyncIterator]: async function* () {} };
    const bulkWrite = async (ops: unknown[]) => void (sent = ops);
    const collection = { find: () => cursor, bulkWrite, createIndex: async () => "i", listIndexes: () => cursor };
    const store = new MongoBackend({ collection: () => collection } as never);
    const fields = Object.fromEntries(names(40_000).map((name) => [name, 1]));
    store.save(model, { uuid: "a", ...fields, kept: 1 }, ann, Object.keys(fields));
    const start = performance.now();
    await store.persist(ann);
    expect(performance.now() - start).toBeLessThan(SOON);
    expect(sent).toEqual([{ updateOne: expect.objectContaining({ update: { $set: fields, $setOnInsert: { uuid: "a", kept: 1 } } }) }]);
  });
});
