/**
 * A read that names its records by uuid, one or many, alone or beside other conditions: the same answer on every
 * engine, and on the stores that hold their records by uuid (IndexedDB, in memory) without going through the table.
 */
import "fake-indexeddb/auto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IndexedDBBackend } from "./indexeddb/IndexedDBBackend.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import type { Backend } from "../core/Backend.js";
import type { QueryPlan } from "../core/QueryPlan.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import { and, eq, gt, inList, not, or } from "../expressions/index.js";
import { integer, text } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";

const engines = useEngines("rbu_");
const SIZE = 400;
const name = (i: number) => `n${String(i).padStart(3, "0")}`;
/** Stored from the last uuid to the first. */
async function filled(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const notes = orm.define({ name: "rbu_notes", properties: { n: integer({ index: true }), kind: text({ index: true }) } });
  await orm.ready();
  for (let i = SIZE - 1; i >= 0; i--) notes.save(notes.createInstance({ uuid: name(i), n: i, kind: i % 2 ? "odd" : "even" }));
  await notes.persist();
  return notes;
}
const some = [7, 3, 120, 399].map(name);
const NAMED = {
  "one": eq("uuid", name(7)),
  "one under an and": and(eq("kind", "odd"), eq("uuid", name(7))),
  "one that doesn't match the rest": and(eq("kind", "even"), eq("uuid", name(7))),
  "none there": eq("uuid", "nobody"),
  "many": inList("uuid", some),
  "many under an and": and(gt("n", 3), and(inList("uuid", some), eq("kind", "odd"))),
  "many, some repeated or not there": inList("uuid", [...some, name(7), "nobody"]),
  "two lists": and(inList("uuid", some), inList("uuid", [name(3), name(4)])),
  "an empty list": inList("uuid", [])
};

onEveryEngine(engines, "records named by uuid", async (backend) => {
  const notes = await filled(backend);
  const answers: Record<string, unknown> = {};
  // The last two name records, but others match as well.
  const filters = { ...NAMED, "one or others": or(eq("uuid", name(7)), eq("n", 9)), "not one": and(not(eq("uuid", name(7))), gt("n", 396)) };
  for (const [what, filter] of Object.entries(filters)) {
    const matching = notes.all().filter(filter);
    const sorted = matching.sort("n", true);
    answers[what] = [(await sorted.list()).map((note) => note.uuid), await matching.count(), (await sorted.page({ limit: 2 })).items.map((note) => note.uuid)];
  }
  expect(await notes.patchWhere(and(inList("uuid", some), eq("kind", "odd")), { kind: "patched" })).toBe(3);
  answers["patched"] = (await notes.all().filter(eq("kind", "patched")).sort("n").list()).map((note) => note.uuid);
  return answers;
});

describe("records named by uuid are read by their keys", () => {
  afterEach(() => void vi.restoreAllMocks());
  const plan = (where: { serialize(): QueryPlan["where"] }): QueryPlan => ({ model: "rbu_notes", where: where.serialize(), order: [], paging: { start: 0 } });

  it("on IndexedDB", async () => {
    const backend = new IndexedDBBackend({ name: "read-by-uuid" });
    await filled(backend);
    const all = [vi.spyOn(IDBObjectStore.prototype, "getAll"), vi.spyOn(IDBIndex.prototype, "getAll")];
    for (const [what, filter] of Object.entries(NAMED)) {
      await backend.query(plan(filter), ctx);
      await backend.patchMany("rbu_notes", filter.serialize(), { kind: { kind: "set", value: "x" } }, ctx);
      expect([what, ...all.map((spy) => spy.mock.calls.length)]).toEqual([what, 0, 0]);
    }
    // In the order of the keys, as a read of the store has them; a list about as long as that is read from it at once.
    expect(await backend.queryUuids(plan(inList("uuid", some)), ctx)).toEqual([...some].sort());
    const most = Array.from({ length: SIZE - 1 }, (_, i) => name(i));
    expect(await backend.queryUuids(plan(inList("uuid", [...most].reverse())), ctx)).toEqual(most);
    expect(all[0]!.mock.calls.length).toBe(1);
  });

  it("in memory, in the order they were stored in", async () => {
    const backend = new InMemoryBackend();
    const notes = await filled(backend);
    // Made again it comes last; a changed one keeps its place.
    notes.remove((await notes.get(name(120)))!);
    await notes.persist();
    await notes.create({ uuid: name(120), n: 120 });
    await notes.patch(name(399), { kind: "changed" });
    const read: number[] = [];
    const values = Map.prototype.values;
    vi.spyOn(Map.prototype, "values").mockImplementation(function (this: Map<unknown, unknown>) {
      read.push(this.size);
      return values.call(this);
    });
    for (const filter of Object.values(NAMED)) await backend.query(plan(filter), ctx);
    await backend.patchMany("rbu_notes", eq("uuid", name(7)).serialize(), {}, ctx);
    expect(read.filter((size) => size >= SIZE)).toEqual([]);
    expect(await backend.queryUuids(plan(inList("uuid", some)), ctx)).toEqual([399, 7, 3, 120].map(name));
  });
});
