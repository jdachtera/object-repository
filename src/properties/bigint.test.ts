/**
 * `bigint()`: signed 64-bit integers, exact on every engine — stored natively where the store has a 64-bit
 * integer type, compared, sorted, kept unique, paged, incremented and reduced exactly everywhere.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { bigint, text } from "./factories.js";
import { eq, gt, lte, inList, between } from "../expressions/builders.js";
import { inc } from "../repository/patch.js";
import { bigintKey, bigintOfKey, BIGINT_MAX, BIGINT_MIN } from "../core/bigint.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("bgi_");

const BIG = 9007199254740993n; // 2^53 + 1: a number would read it as 2^53
const ROWS: Array<[string, bigint | undefined]> = [
  ["a", BIG],
  ["b", -BIG],
  ["c", 5n],
  ["d", BIGINT_MAX],
  ["e", BIGINT_MIN],
  ["f", undefined],
  ["g", BIG + 1n]
];

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "bgi_rows", properties: { n: bigint(), label: text() }, indexes: [{ name: "n", fields: ["n"], unique: true }] });
  await orm.ready();
  for (const [uuid, n] of ROWS) rows.save(rows.createInstance({ uuid, label: uuid, ...(n !== undefined ? { n } : {}) }));
  await rows.persist();
  return rows;
}

const refused = (write: () => Promise<unknown>) => write().then(() => false, () => true);

async function scenario(backend: Backend) {
  const rows = await seed(backend);
  const uuids = (list: Array<{ uuid: string }>) => list.map((r) => r.uuid);
  const read = {
    values: (await rows.all().sort("uuid").list()).map((r) => [r.uuid, r.n === undefined ? null : String(r.n), typeof r.n]),
    eq: uuids(await rows.all().filter(eq("n", BIG)).list()),
    eqNumber: uuids(await rows.all().filter(eq("n", 5)).list()),
    eqDigits: uuids(await rows.all().filter(eq("n", "9007199254740994")).list()),
    gt: uuids(await rows.all().filter(gt("n", BIG)).sort("uuid").list()),
    lte: uuids(await rows.all().filter(lte("n", 5n)).sort("uuid").list()),
    in: uuids(await rows.all().filter(inList("n", [BIG, -BIG, 7n])).sort("uuid").list()),
    between: uuids(await rows.all().filter(between("n", -BIG, BIG)).sort("uuid").list()),
    sorted: uuids(await rows.all().sort("n").list()),
    sortedDesc: uuids(await rows.all().sort("n", true).list())
  };
  const page1 = await rows.all().sort("n").page({ limit: 3 });
  const page2 = await rows.all().sort("n").page({ limit: 3, after: page1.nextCursor });
  const page3 = await rows.all().sort("n").page({ limit: 3, after: page2.nextCursor });
  const { total, low, high, mean, count } = await rows.all().filter(inList("uuid", ["a", "c", "g"])).aggregate((a) => ({
    total: a.sum("n"),
    low: a.min("n"),
    high: a.max("n"),
    mean: a.avg("n"),
    count: a.countDistinct("n")
  }));
  const { empty } = await rows.all().filter(eq("uuid", "f")).aggregate((a) => ({ empty: a.sum("n") }));
  // Writes: a duplicate is refused, inc is exact, and past the range is refused.
  const duplicate = await refused(async () => {
    rows.save(rows.createInstance({ uuid: "dup", n: BIG }));
    await rows.persist();
  });
  await rows.patch("a", { n: inc(2) });
  await rows.patch("f", { n: inc(3n) }); // no value yet: 0 + 3
  const overflow = await refused(() => rows.patch("d", { n: inc(1) }));
  const after = (await rows.all().filter(inList("uuid", ["a", "d", "f"])).sort("uuid").list()).map((r) => [r.uuid, String(r.n)]);
  return {
    read,
    pages: [uuids(page1.items), uuids(page2.items), uuids(page3.items)],
    aggregates: { total: String(total), low: String(low), high: String(high), mean, count, types: [typeof total, typeof low, typeof empty], empty: String(empty) },
    writes: { duplicate, overflow, after }
  };
}

describe("bigint()", () => {
  it("keys sort in numeric order and round-trip", () => {
    const values = [BIGINT_MIN, -BIG, -1n, 0n, 1n, BIG, BIGINT_MAX];
    const keys = values.map(bigintKey);
    expect([...keys].sort()).toEqual(keys);
    expect(keys.map(bigintOfKey)).toEqual(values);
    expect(() => bigintKey(BIGINT_MAX + 1n)).toThrow(RangeError);
  });

  onEveryEngine(engines, "reads, filters, sorts, pages, reduces and writes exactly", scenario, undefined, {
    "Postgres (pg-mem)": "pg-mem returns a BIGINT as a JS number, rounding values past 2^53 (real Postgres returns its digits)"
  });

  it("the reference's answers", async () => {
    const result = await scenario(engines.reference());
    expect(result.read).toEqual({
      values: [
        ["a", "9007199254740993", "bigint"],
        ["b", "-9007199254740993", "bigint"],
        ["c", "5", "bigint"],
        ["d", "9223372036854775807", "bigint"],
        ["e", "-9223372036854775808", "bigint"],
        ["f", null, "undefined"],
        ["g", "9007199254740994", "bigint"]
      ],
      eq: ["a"],
      eqNumber: ["c"],
      eqDigits: ["g"],
      gt: ["d", "g"],
      lte: ["b", "c", "e"],
      in: ["a", "b"],
      between: ["a", "b", "c"],
      sorted: ["f", "e", "b", "c", "a", "g", "d"],
      sortedDesc: ["d", "g", "a", "c", "b", "e", "f"]
    });
    expect(result.pages).toEqual([["f", "e", "b"], ["c", "a", "g"], ["d"]]);
    expect(result.aggregates).toEqual({
      total: "18014398509481992", // past 2^53, exact
      low: "5",
      high: "9007199254740994",
      mean: Number(18014398509481992n) / 3,
      count: 3,
      types: ["bigint", "bigint", "bigint"],
      empty: "0"
    });
    expect(result.writes).toEqual({ duplicate: true, overflow: true, after: [["a", "9007199254740995"], ["d", "9223372036854775807"], ["f", "3"]] });
  });
});
