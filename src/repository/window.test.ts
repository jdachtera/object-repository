/**
 * Ranking window functions (`rowNumber`/`rank`/`denseRank`) over a partition — the portable
 * `$setWindowFields` / SQL `OVER (PARTITION BY … ORDER BY …)`. Verified identical on the in-memory
 * reference and pushed down to SQLite/columnar SQL (leaderboard rank, is-this-the-first-payment,
 * top-N-per-group), and on every engine for the values that a store keeps in another form than an instance.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { bigint, date, decimal, integer, relationToOne, text } from "../properties/factories.js";
import { field, neq, replaceAll } from "../expressions/index.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

// payments: two users, ordered by amount within each user
const DATA = [
  { user: "u1", amount: 100, uuid: "a" },
  { user: "u1", amount: 300, uuid: "b" },
  { user: "u1", amount: 300, uuid: "c" }, // tie with b at 300
  { user: "u2", amount: 50, uuid: "d" },
  { user: "u2", amount: 80, uuid: "e" }
];

const seed = (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const pay = orm.define({ name: "pay", properties: { user: text(), amount: integer() } });
  for (const d of DATA) pay.save(pay.createInstance(d as never));
  return pay;
};

describe("windowed() ranking", () => {
  it("rowNumber / rank / denseRank per user, ordered by amount — identical InMemory vs SQLite", async () => {
    const run = async (backend: Backend) => {
      const pay = seed(backend);
      await pay.persist();
      const ranked = await pay
        .all()
        .sort("amount")
        .windowed({ partitionBy: "user" }, (w) => ({ n: w.rowNumber(), r: w.rank(), dr: w.denseRank() }));
      return Object.fromEntries(ranked.map((row) => [(row as { uuid: string }).uuid, [row.n, row.r, row.dr]]));
    };
    const mem = await run(new InMemoryBackend());
    const sql = await run(new SQLiteBackend(new DatabaseSync(":memory:")));
    expect(sql).toEqual(mem);
    // u1 by amount asc: a(100) b(300) c(300); ties b & c share rank 2, denseRank 2, rowNumber distinct
    expect(mem.a).toEqual([1, 1, 1]);
    expect(mem.b).toEqual([2, 2, 2]);
    expect(mem.c).toEqual([3, 2, 2]); // rowNumber 3, rank 2 (tie), denseRank 2
    // u2: d(50) e(80)
    expect(mem.d).toEqual([1, 1, 1]);
    expect(mem.e).toEqual([2, 2, 2]);
  });

  it("descending order + the 'is this the user's top payment?' use (rank === 1)", async () => {
    const pay = seed(new SQLiteBackend(new DatabaseSync(":memory:")));
    await pay.persist();
    const ranked = await pay.all().sort("amount", true).windowed({ partitionBy: "user" }, (w) => ({ r: w.rank() }));
    const top = ranked.filter((row) => row.r === 1).map((row) => (row as { uuid: string }).uuid).sort();
    // top per user by amount desc: u1 → b & c (both 300, tie), u2 → e (80)
    expect(top).toEqual(["b", "c", "e"]);
  });

  it("no partition = rank over the whole set", async () => {
    const pay = seed(new InMemoryBackend());
    await pay.persist();
    const ranked = await pay.all().sort("amount").windowed({}, (w) => ({ n: w.rowNumber() }));
    expect(ranked.map((r) => r.n).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5]);
    expect(ranked.find((r) => (r as { uuid: string }).uuid === "d")!.n).toBe(1); // 50 is the global min
  });
});

const engines = useEngines("wd_");

async function invoices(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const customers = orm.define({ name: "wd_customers", properties: { name: text(), first: relationToOne({ model: "wd_invoices" }) } });
  const rows = orm.define({
    name: "wd_invoices",
    properties: { amount: decimal({ precision: 8, scale: 2 }), account: bigint(), day: date(), label: text(), customer: relationToOne({ model: "wd_customers" }) }
  });
  await orm.ready();
  const [ann, bo] = ["c1", "c2"].map((uuid) => customers.createInstance({ uuid, name: uuid }));
  customers.save(ann!).save(bo!);
  const add = (uuid: string, amount: string | undefined, account: bigint, label: string, customer: unknown) =>
    rows.save(rows.createInstance({ uuid, ...(amount ? { amount } : {}), account, day: new Date(86_400_000), label, customer } as never));
  add("a", "9.99", 1n, "b", ann);
  add("b", "10.00", 1n, "a", ann);
  add("c", "-2.00", 7n, "c", bo);
  add("d", "-1.00", 7n, "a", bo);
  add("e", undefined, 7n, "d", bo);
  await customers.persist();
  (ann as { first: unknown }).first = await rows.get("a"); // and back: each holds the other
  customers.save(ann!);
  await customers.persist();
  return rows;
}

describe("the order and the partitions of a ranking are those of the stored values, on every engine", () => {
  onEveryEngine(engines, "a decimal() ranks by its amount", async (backend) => {
    const rows = await invoices(backend);
    const ranked = await rows.all().sort("amount").windowed({}, (w) => ({ rank: w.rank() }));
    const result = {
      ranks: ranked.map((row) => `${row.uuid}${row.rank}`).sort(),
      dearest: (await rows.all().sort("amount", true).topPerGroup(1, { partitionBy: "day" })).map(({ uuid }) => uuid)
    };
    expect(result).toEqual({ ranks: ["a4", "b5", "c2", "d3", "e1"], dearest: ["b"] });
    return result;
  });

  onEveryEngine(engines, "a bigint(), a decimal(), a date() and a relation tell the groups apart", async (backend) => {
    const rows = await invoices(backend);
    const first = async (partitionBy: "account" | "amount" | "day" | "customer") =>
      (await rows.all().sort("label").topPerGroup(1, { partitionBy })).map(({ uuid }) => uuid).sort().join("");
    const result = { account: await first("account"), amount: await first("amount"), day: await first("day"), customer: await first("customer") };
    expect(result).toEqual({ account: "bd", amount: "abcde", day: "b", customer: "bd" });
    return result;
  });

  onEveryEngine(engines, "several functions over an order that binds a value", async (backend) => {
    const rows = await invoices(backend);
    const ranked = await rows
      .all()
      .filter(neq("label", "d"))
      .sort(replaceAll(field("label"), "a", "z"))
      .windowed({ partitionBy: "day" }, (w) => ({ n: w.rowNumber(), rank: w.rank(), dense: w.denseRank() }));
    const result = Object.fromEntries(ranked.map((row) => [row.uuid, [row.rank, row.dense]]));
    expect(result).toEqual({ a: [1, 1], c: [2, 2], b: [3, 3], d: [3, 3] });
    return result;
  });
});
