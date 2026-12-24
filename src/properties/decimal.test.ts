/**
 * `decimal({ precision, scale })`: exact amounts on every engine — stored natively where the store has a
 * decimal type, compared, sorted, kept unique, paged, incremented and reduced exactly everywhere.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { decimal, text } from "./factories.js";
import { eq, gt, lte, inList, between } from "../expressions/builders.js";
import { inc, mul } from "../repository/patch.js";
import { decimalKey, decimalKeyOf, decimalKeyText, decimalOfKey, isDecimalKey, ownDecimalKey } from "../core/decimal.js";
import { bigintKeyOf } from "../core/bigint.js";
import { bigintComparand, decimalComparand } from "../repository/storedForm.js";
import { field } from "../expressions/values.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
import { MongoBackend } from "../backends/mongo/MongoBackend.js";

const engines = useEngines("dec_");

// precision 20, scale 2: up to 18 digits before the point — past what a double holds exactly.
const ROWS: Array<[string, string | undefined]> = [
  ["a", "0.10"],
  ["b", "0.20"],
  ["c", "-12.05"],
  ["d", "999999999999999999.99"], // the largest
  ["e", "-999999999999999999.99"],
  ["f", undefined],
  ["g", "1200"]
];

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({
    name: "dec_rows",
    properties: { amount: decimal({ precision: 20, scale: 2 }), label: text() },
    indexes: [{ name: "amount", fields: ["amount"], unique: true }]
  });
  await orm.ready();
  for (const [uuid, amount] of ROWS) rows.save(rows.createInstance({ uuid, label: uuid, ...(amount !== undefined ? { amount } : {}) }));
  await rows.persist();
  return rows;
}

const refused = (write: () => Promise<unknown>) => write().then(() => false, () => true);

async function scenario(backend: Backend) {
  const rows = await seed(backend);
  const uuids = (list: Array<{ uuid: string }>) => list.map((r) => r.uuid);
  const read = {
    values: (await rows.all().sort("uuid").list()).map((r) => [r.uuid, r.amount ?? null]),
    eq: uuids(await rows.all().filter(eq("amount", "0.1")).list()),
    eqNumber: uuids(await rows.all().filter(eq("amount", 1200)).list()),
    tooFine: uuids(await rows.all().filter(eq("amount", "0.101")).list()), // no amount at scale 2 equals it
    gt: uuids(await rows.all().filter(gt("amount", "0.15")).sort("uuid").list()),
    lte: uuids(await rows.all().filter(lte("amount", 0.1)).sort("uuid").list()),
    in: uuids(await rows.all().filter(inList("amount", ["0.20", "-12.05", "7"])).sort("uuid").list()),
    between: uuids(await rows.all().filter(between("amount", "-12.05", "0.20")).sort("uuid").list()),
    sorted: uuids(await rows.all().sort("amount").list()),
    sortedDesc: uuids(await rows.all().sort("amount", true).list()),
    // A value expression reads the field as its stored key, which orders as the amounts do.
    sortedExpr: uuids(await rows.all().sort(field("amount"), { descending: true, nulls: "last" }).list()),
    nullsFirst: uuids(await rows.all().sort("amount", { nulls: "first" }).list())
  };
  const page1 = await rows.all().sort("amount").page({ limit: 3 });
  const page2 = await rows.all().sort("amount").page({ limit: 3, after: page1.nextCursor });
  const page3 = await rows.all().sort("amount").page({ limit: 3, after: page2.nextCursor });
  const { total, low, high, mean } = await rows.all().filter(inList("uuid", ["a", "b", "c", "g"])).aggregate((a) => ({
    total: a.sum("amount"),
    low: a.min("amount"),
    high: a.max("amount"),
    mean: a.avg("amount")
  }));
  const { big } = await rows.all().filter(inList("uuid", ["d", "g"])).aggregate((a) => ({ big: a.sum("amount") }));
  const { empty } = await rows.all().filter(eq("uuid", "f")).aggregate((a) => ({ empty: a.sum("amount") }));
  // Writes: a duplicate (as another spelling) is refused, inc/mul are exact, past the precision is refused.
  const duplicate = await refused(async () => {
    rows.save(rows.createInstance({ uuid: "dup", amount: "0.1" }));
    await rows.persist();
  });
  const tooManyPlaces = await refused(async () => {
    rows.save(rows.createInstance({ uuid: "x", amount: "1.005" }));
    await rows.persist();
  });
  await rows.patch("a", { amount: inc("0.2") }); // 0.10 + 0.20: exactly 0.30, not 0.30000000000000004
  await rows.patch("f", { amount: inc(5) }); // no value yet: 0 + 5
  await rows.patch("g", { amount: mul(3) });
  const overflow = await refused(() => rows.patch("d", { amount: inc("0.01") }));
  const after = (await rows.all().filter(inList("uuid", ["a", "d", "f", "g"])).sort("uuid").list()).map((r) => [r.uuid, r.amount]);
  return {
    read,
    pages: [uuids(page1.items), uuids(page2.items), uuids(page3.items)],
    aggregates: { total, low, high, mean, big, empty },
    writes: { duplicate, tooManyPlaces, overflow, after }
  };
}

describe("decimal()", () => {
  it("keys sort in numeric order and round-trip", () => {
    const units = [-99999n, -1n, 0n, 1n, 1230n, 99999n];
    const keys = units.map((u) => decimalKey(u, 5, 2));
    expect([...keys].sort()).toEqual(keys);
    expect(keys.map((k) => decimalOfKey(k).units)).toEqual(units);
    expect(keys.map(decimalKeyText)).toEqual(["-999.99", "-0.01", "0.00", "0.01", "12.30", "999.99"]);
    expect(() => decimalKey(100000n, 5, 2)).toThrow(RangeError);
  });

  onEveryEngine(engines, "reads, filters, sorts, pages, reduces and writes exactly", scenario, undefined, {
    "Postgres (pg-mem)": "pg-mem returns a NUMERIC as a JS number, rounding past 15 digits (real Postgres returns its text)"
  });

  it("Mongo needs the driver's Decimal128 class for a decimal() field", async () => {
    const backend = new MongoBackend({} as never);
    await expect(backend.registerModel("dec_rows", [], [{ name: "amount", type: "decimal(20,2)" }])).rejects.toThrow(/decimal128: Decimal128/);
  });

  it("the reference's answers", async () => {
    const result = await scenario(engines.reference());
    expect(result.read).toEqual({
      values: [
        ["a", "0.10"],
        ["b", "0.20"],
        ["c", "-12.05"],
        ["d", "999999999999999999.99"],
        ["e", "-999999999999999999.99"],
        ["f", null],
        ["g", "1200.00"]
      ],
      eq: ["a"],
      eqNumber: ["g"],
      tooFine: [],
      gt: ["b", "d", "g"],
      lte: ["a", "c", "e"],
      in: ["b", "c"],
      between: ["a", "b", "c"],
      sorted: ["f", "e", "c", "a", "b", "g", "d"],
      sortedDesc: ["d", "g", "b", "a", "c", "e", "f"],
      sortedExpr: ["d", "g", "b", "a", "c", "e", "f"],
      nullsFirst: ["f", "e", "c", "a", "b", "g", "d"]
    });
    expect(result.pages).toEqual([["f", "e", "c"], ["a", "b", "g"], ["d"]]);
    expect(result.aggregates).toEqual({
      total: "1188.25", // 0.10 + 0.20 - 12.05 + 1200.00
      low: "-12.05",
      high: "1200.00",
      mean: 1188.25 / 4,
      big: "1000000000000001199.99", // past precision 20: a sum isn't bound by the column
      empty: "0.00"
    });
    expect(result.writes).toEqual({
      duplicate: true,
      tooManyPlaces: true,
      overflow: true,
      after: [["a", "0.30"], ["d", "999999999999999999.99"], ["f", "5.00"], ["g", "3600.00"]]
    });
  });
});

describe("a value no decimal can hold", () => {
  const zeros = "0".repeat(60_000);
  const hostile = [
    "1e-20000",
    "1e4000000",
    `1.${zeros}1E+0`,
    `1.${zeros}1`,
    `${"0".repeat(60_000)}1e-1x`,
    "9".repeat(400_000),
    `${"9".repeat(400_000)}e0`,
    `\u0000d02${"1".repeat(400_000)}`
  ];

  // The first takes two seconds where the zeros are looked for by a regular expression, and 1e-80000 half a minute.
  it("is refused at once, however long it is", () => {
    const from = performance.now();
    for (const value of hostile) {
      expect(() => decimalKeyOf(value, 20, 2)).toThrow(TypeError);
      expect(() => bigintKeyOf(value)).toThrow(TypeError);
      expect(ownDecimalKey(value)).toBeNull();
      expect(isDecimalKey(value)).toBe(false);
      decimalComparand({ type: "compare", property: "amount", comparator: "<", value }, 20, 2);
      bigintComparand({ type: "compare", property: "amount", comparator: "<", value });
    }
    expect(performance.now() - from).toBeLessThan(1_000);
  });

  it("isn't one that zeros alone make long", () => {
    const of = (value: string) => decimalKeyText(decimalKeyOf(value, 20, 2)!);
    expect(
      [`1.5${zeros}`, `${zeros}1.5`, `-${zeros}.00`, "15e-1", "1.500E+2", "0e6000", "-12.050"].map(of)
    ).toEqual(["1.50", "1.50", "0.00", "1.50", "150.00", "0.00", "-12.05"]);
    expect(() => of("913.")).toThrow(TypeError);
  });
});
