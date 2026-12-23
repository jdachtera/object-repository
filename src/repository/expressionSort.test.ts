/**
 * Sorting by a computed value (`sort(lower(field("name")))`) and placing nulls (`sort("n", { nulls: "last" })`):
 * the reference's order on every engine, through `list()`, keyset `page()` and `windowed()` ranks.
 * Defaults are unchanged: records without a value come first ascending, last descending.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { field, lit, lower, toNumber, add } from "../expressions/values.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
import type { ScanEvent } from "../backends/sql/SqlBackend.js";
import type { QueryCollection } from "./QueryCollection.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("xsr_");

const ROWS = [
  { uuid: "a", name: "bob", n: 3, m: 1, raw: "10" },
  { uuid: "b", name: "Ann", n: null, m: 2, raw: "9" },
  { uuid: "c", name: "ANN", n: 1, m: 0, raw: "-1" },
  { uuid: "d", name: "carl", m: 5, raw: "x" },
  { uuid: "e", name: "Bea", n: 3, raw: "2.5" },
  { uuid: "f", n: 2, m: 1 }
];

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "xsr_rows", properties: { name: text(), n: integer(), m: integer(), raw: text() } });
  await orm.ready();
  for (const row of ROWS) rows.save(rows.createInstance(Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null)) as never));
  await rows.persist();
  return rows;
}

const uuids = (list: Array<{ uuid: string }>) => list.map((r) => r.uuid);

/** Every page of `query`, two rows at a time, as uuids. */
async function pages<T extends { uuid: string }>(query: QueryCollection<T>): Promise<string[]> {
  const seen: string[] = [];
  let page = await query.page({ limit: 2 });
  seen.push(...uuids(page.items));
  for (let guard = 0; page.hasMore; guard++) {
    if (guard > ROWS.length) throw new Error(`page() never ended: ${seen.join(",")}`); // a seek that doesn't advance
    page = await query.page({ limit: 2, after: page.nextCursor! });
    seen.push(...uuids(page.items));
  }
  return seen;
}

async function scenario(backend: Backend) {
  const rows = await seed(backend);
  const q = () => rows.all();
  const byLower = q().sort(lower(field("name"))).sort("uuid");
  const nullsLast = q().sort("n", { nulls: "last" }).sort("uuid");
  const descNullsFirst = q().sort("n", { descending: true, nulls: "first" }).sort("uuid");
  const descDefault = q().sort("n", true).sort("uuid");
  const byCast = q().sort(toNumber(field("raw")), { descending: true }).sort("uuid");
  const bySum = q().sort(add(field("n"), field("m"))).sort("uuid");
  const ranks = await q()
    .sort(lower(field("name")))
    .windowed({}, (w) => ({ r: w.rank() }));
  return {
    list: {
      byLower: uuids(await byLower.list()),
      nullsLast: uuids(await nullsLast.list()),
      descNullsFirst: uuids(await descNullsFirst.list()),
      descDefault: uuids(await descDefault.list()),
      byCast: uuids(await byCast.list()),
      bySum: uuids(await bySum.list()),
      sliced: uuids(await q().sort(lower(field("name"))).sort("uuid").slice(1, 3).list())
    },
    pages: {
      byLower: await pages(q().sort(lower(field("name")))),
      nullsLast: await pages(q().sort("n", { nulls: "last" })),
      descDefault: await pages(q().sort("n", true)),
      descNullsFirst: await pages(q().sort("n", { descending: true, nulls: "first" })),
      byCast: await pages(q().sort(toNumber(field("raw")), { descending: true }))
    },
    ranks: ranks.map((r) => [r.uuid, r.r]).sort()
  };
}

describe("sorting by an expression and placing nulls", () => {
  onEveryEngine(engines, "list, keyset pages and window ranks", scenario);

  it("the reference's order", async () => {
    const result = await scenario(engines.reference());
    expect(result.list).toEqual({
      byLower: ["f", "b", "c", "e", "a", "d"], // no name first; "ann" (b, c), "bea", "bob", "carl"
      nullsLast: ["c", "f", "a", "e", "b", "d"],
      descNullsFirst: ["b", "d", "a", "e", "f", "c"],
      descDefault: ["a", "e", "f", "c", "b", "d"],
      byCast: ["a", "b", "e", "c", "d", "f"], // 10, 9, 2.5, -1, then no number ("x", absent)
      bySum: ["c", "b", "e", "f", "a", "d"], // 1, 0+2, 3+0, 2+1, 4, 0+5 — a null counts as 0; e and f tie on 3
      sliced: ["b", "c"]
    });
    // A page walk visits every row once, in the order the list has (uuid breaks ties).
    expect(result.pages).toEqual({
      byLower: result.list.byLower,
      nullsLast: result.list.nullsLast,
      descDefault: result.list.descDefault,
      descNullsFirst: result.list.descNullsFirst,
      byCast: result.list.byCast
    });
    expect(result.ranks).toEqual([["a", 5], ["b", 2], ["c", 2], ["d", 6], ["e", 4], ["f", 1]]);
  });
});

// `ORDER BY 2` is the second column to a database.
onEveryEngine(engines, "a constant orders nothing, whatever its number", async (backend) => {
  const rows = await seed(backend);
  const orders = await Promise.all([1, 2, 3, 4, 5, 99].map((n) => rows.all().sort(lit(n), true).sort(toNumber(lit(n))).sort("uuid").list()));
  const ranks = await rows.all().sort("uuid").groupByMany([lit(2), field("m")], (a) => ({ n: a.count() }));
  expect(orders.map(uuids)).toEqual(orders.map(() => ["a", "b", "c", "d", "e", "f"]));
  return ranks.map(({ key, n }) => [key, n]).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
});

describe("push-down on SQLite", () => {
  it("orders by a text or numeric expression in SQL; a text cast sorts in memory", async () => {
    const scans: ScanEvent[] = [];
    const rows = await seed(new SQLiteBackend(new DatabaseSync(":memory:"), { onScan: (event) => scans.push(event) }));
    await rows.all().sort(lower(field("name"))).list();
    await rows.all().sort(add(field("n"), field("m")), { nulls: "last" }).list();
    await rows.all().sort("n", { descending: true, nulls: "first" }).list();
    expect(scans).toEqual([]);
    await rows.all().sort(toNumber(field("raw"))).list();
    expect(scans).toHaveLength(1);
  });
});
