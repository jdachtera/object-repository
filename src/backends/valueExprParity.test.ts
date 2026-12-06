import { describe, it, expect } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { SQLiteBackend } from "./sqlite/SQLiteBackend.js";
import { IndexedDBBackend } from "./indexeddb/IndexedDBBackend.js";
import { eq, field, cond, cmp, allOf, anyOf, negate, neg, switchExpr, month, dayOfWeek, hour, dayOfMonth, dateToString } from "../expressions/index.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { Expression } from "../expressions/index.js";

const ctx = SYSTEM_CONTEXT;
const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
let seq = 0;

const rows = [
  { uuid: "a", n: 5, m: 1, ts: Date.UTC(2024, 0, 7, 13, 5, 9) }, // Sunday 2024-01-07 13:05
  { uuid: "b", n: -3, m: 2, ts: Date.UTC(2024, 5, 12, 2, 0, 0) }, // Wednesday 2024-06-12 02:00
  { uuid: "c", n: 0, m: 0, ts: Date.UTC(2023, 11, 25, 23, 59, 0) } // Monday 2023-12-25 23:59
];

const backends: Array<[string, () => Backend]> = [
  ["in-memory", () => new InMemoryBackend()],
  ["sqlite", () => new SQLiteBackend(new DatabaseSync(":memory:"))],
  ["indexeddb", () => new IndexedDBBackend({ factory: new IDBFactory(), keyRange: IDBKeyRange, name: `vx-${seq++}` })]
];

async function ids(make: () => Backend, where: Expression): Promise<string[]> {
  const backend = make();
  for (const row of rows) backend.save("T", row, ctx);
  await backend.persist(ctx);
  const found = await backend.query({ model: "T", where: where.serialize(), order: [], paging: { start: 0 } }, ctx);
  return found.map((r) => String(r.uuid)).sort();
}

const cases: Array<[string, Expression, string[]]> = [
  ["cmp inside cond", eq(cond(cmp(field("n"), ">", 0), 1, 0), 1), ["a"]],
  ["allOf requires every condition", eq(cond(allOf(cmp(field("n"), "<", 10), cmp(field("m"), ">=", 1)), 1, 0), 1), ["a", "b"]],
  ["anyOf requires some condition", eq(cond(anyOf(cmp(field("n"), "<", 0), cmp(field("m"), "=", 0)), 1, 0), 1), ["b", "c"]],
  ["negate flips a condition", eq(cond(negate(cmp(field("n"), ">", 0)), 1, 0), 1), ["b", "c"]],
  ["unary minus", eq(neg(field("n")), 3), ["b"]],
  ["switch picks the first matching branch", eq(switchExpr([[cmp(field("n"), ">", 0), "pos"], [cmp(field("n"), "<", 0), "neg"]], "zero"), "zero"), ["c"]],
  ["month part", eq(month(field("ts")), 6), ["b"]],
  ["day of week is 1-7 starting Sunday", eq(dayOfWeek(field("ts")), 1), ["a"]],
  ["day of month part", eq(dayOfMonth(field("ts")), 25), ["c"]],
  ["hour part", eq(hour(field("ts")), 13), ["a"]],
  ["date formatting", eq(dateToString(field("ts"), "%Y-%m-%d"), "2023-12-25"), ["c"]]
];

describe.each(backends)("value expressions on %s", (_name, make) => {
  it.each(cases)("%s", async (_label, where, expected) => {
    expect(await ids(make, where)).toEqual(expected);
  });
});

describe("empty boolean combinators (identity elements)", () => {
  it.each(backends)("allOf() is true and anyOf() is false on %s", async (_n, make) => {
    expect(await ids(make, eq(cond(allOf(), 1, 0), 1))).toEqual(["a", "b", "c"]);
    expect(await ids(make, eq(cond(anyOf(), 1, 0), 1))).toEqual([]);
  });
});

describe("SQLite rejects IANA timezones it cannot express", () => {
  it("throws for date parts and date formatting", async () => {
    const make = backends[1]![1];
    await expect(ids(make, eq(month(field("ts"), "Europe/Berlin"), 1))).rejects.toThrow(/timezone "Europe\/Berlin"/);
    await expect(ids(make, eq(dateToString(field("ts"), "%Y", "Europe/Berlin"), "2024"))).rejects.toThrow(/strftime has no IANA/);
  });
});
