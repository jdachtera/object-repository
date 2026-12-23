/**
 * `decimal()` and `bigint()` fields where more than their own values meet them: comparands the field can't hold,
 * value expressions, computed patches. The stores keep such a value as a sortable key or a native number
 * (`core/decimal.ts`, `core/bigint.ts`); an application only ever sees the amount.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { bigint, decimal, float, integer, nullable, text, array, boolean } from "../properties/factories.js";
import {
  add, all, between, bitAnd, cmp, coalesce, compare, concat, cond, eq, field, gt, gte, hasFlags, inList, lit, lt, lte, mul, neg, neq, notInList, strLen, sub,
  switchExpr, toInt, toNumber, year, type Expression, type ValueExpr
} from "../expressions/index.js";
import { set } from "./patch.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("kf_");
const PG_MEM = { "Postgres (pg-mem)": "holds a bigint as a double, and rounds one past 2^53" };

async function open(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({
    name: "kf_items",
    properties: {
      price: decimal({ precision: 8, scale: 2 }),
      cost: decimal({ precision: 9, scale: 3 }),
      total: decimal({ precision: 8, scale: 2 }),
      big: bigint(),
      qty: integer(),
      rate: float()
    }
  });
  await orm.ready();
  items.queueCreate({ uuid: "a", price: "-1.00", cost: "0.500", big: -5n, qty: 1 });
  items.queueCreate({ uuid: "b", price: "0.00", cost: "0.000", big: 1n, qty: 2 });
  items.queueCreate({ uuid: "c", price: "9.99", cost: "9.990", big: 2n, qty: 3 });
  items.queueCreate({ uuid: "d", price: "10.00", cost: "20.000", big: 9007199254740993n, qty: 4 });
  items.queueCreate({ uuid: "e" });
  await items.persist();
  return items;
}
type Items = Awaited<ReturnType<typeof open>>;
const found = async (items: Items, filter: Expression) => (await items.all().filter(filter).listUuids()).sort().join("");

/** What a filter should find, said outright: the reference goes through the repository too. */
function finds(title: string, cases: ReadonlyArray<[filter: Expression, uuids: string]>): void {
  const scenario = async (backend: Backend) => {
    const items = await open(backend);
    return Promise.all(cases.map(([filter]) => found(items, filter)));
  };
  it(title, async () => expect(await scenario(new InMemoryBackend())).toEqual(cases.map(([, uuids]) => uuids)));
  onEveryEngine(engines, title, scenario, undefined, PG_MEM);
}

describe("a comparand the field can't hold", () => {
  finds("orders a decimal() by the number it is, with more digits than the scale or the precision", [
    ...([9.995, "9.995"] as const).flatMap((v): Array<[Expression, string]> => [
      [lt("price", v), "abc"],
      [lte("price", v), "abc"],
      [gt("price", v), "d"],
      [gte("price", v), "d"],
      [eq("price", v), ""],
      [neq("price", v), "abcde"]
    ]),
    [lt("price", 1_000_000), "abcd"],
    [gte("price", "1000000"), ""],
    [gt("price", -1e9), "abcd"],
    [lt("price", -1e9), ""],
    [lte("price", Infinity), "abcd"],
    [gte("price", -0.001), "bcd"],
    [between("price", "-0.001", "9.991"), "bc"],
    [between("price", 9.991, 9.999), ""],
    [between("price", -1e9, 1e9), "abcd"],
    [between("price", 1e9, 2e9), ""],
    [eq("price", "9.990"), "c"],
    [gte("price", 10n), "d"],
    [between("price", 0n, 9n), "b"],
    [inList("price", ["9.99", 9.995, "10"]), "cd"],
    [notInList("price", ["9.99", 9.995, "10"]), "abe"],
    [lte("price", "abc"), ""],
    [gt("price", "abc"), ""]
  ]);
  finds("orders a bigint() so too", [
    [gt("big", 1.5), "cd"],
    [lt("big", "1.5"), "ab"],
    [gt("big", -5.5), "abcd"],
    [lt("big", 1e30), "abcd"],
    [gte("big", "99999999999999999999"), ""],
    [between("big", -0.5, 1e30), "bcd"],
    [eq("big", "2"), "c"],
    [lt("big", "x"), ""],
    [neq("big", 1.5), "abcde"]
  ]);

  const scenario = async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const rows = orm.define({
      name: "kf_nullable",
      properties: {
        price: nullable(decimal({ precision: 8, scale: 2 })),
        big: nullable(bigint()),
        tags: nullable(array<string>()),
        n: nullable(integer()),
        flag: nullable(boolean())
      }
    });
    await orm.ready();
    rows.queueCreate({ uuid: "a", price: "9.99", big: 5n, tags: ["x"], n: 1, flag: true });
    rows.queueCreate({ uuid: "b", price: "1.00", big: 6n, tags: ["y"], n: 2, flag: false });
    rows.queueCreate({ uuid: "c" });
    await rows.persist();
    const uuids = async (filter: Expression) => (await rows.all().filter(filter).listUuids()).sort().join("");
    return {
      decimal: await uuids(inList("price", ["9.99", null])),
      notDecimal: await uuids(notInList("price", ["9.99", null])),
      bigint: await uuids(inList("big", [5, null])),
      array: await uuids(inList("tags", ["x", null])),
      notArray: await uuids(notInList("tags", ["x", null])),
      mistyped: await uuids(inList("n", ["1", null])),
      mistypedBoolean: await uuids(notInList("flag", ["x", null]))
    };
  };
  const title = "is read alike in a list that also asks for null, on a nullable field";
  it(title, async () =>
    expect(await scenario(new InMemoryBackend())).toEqual({
      decimal: "ac", notDecimal: "b", bigint: "ac", array: "ac", notArray: "b", mistyped: "c", mistypedBoolean: "ab"
    }));
  onEveryEngine(engines, title, scenario);
});

describe("value expressions over decimal() and bigint() fields", () => {
  finds("compute with the number the field holds", [
    [gt(mul(field("price"), 2), 19), "cd"],
    [lt(sub(field("price"), field("cost")), 0), "ad"],
    [eq(add(field("big"), 1), 3), "c"],
    [eq(neg(field("price")), 1), "a"],
    [gt(toNumber(field("price")), 9.5), "cd"],
    [eq(toInt(field("price")), 9), "c"],
    [eq(year(field("big")), 1970), "bc"],
    [hasFlags("big", 1), "abd"],
    [eq(bitAnd(field("big"), 2), 2), "ac"],
    [eq(concat(field("price"), " EUR"), "9.99 EUR"), "c"],
    [eq(concat("#", field("big")), "#9007199254740993"), "d"],
    [eq(strLen(field("price")), 5), "ad"]
  ]);
  finds("compare it with a literal, another field and a computed number", [
    [gt(field("price"), lit("9.995")), "d"],
    [lt(lit(9), field("price")), "cd"],
    [eq(field("big"), 9007199254740993n), "d"],
    [eq(field("price"), field("cost")), "bce"],
    [lt(field("price"), field("cost")), "ad"],
    [gt(field("price"), field("qty")), "cd"],
    [lt(field("price"), 5n), "ab"],
    [gt(field("cost"), mul(field("price"), 1.5)), "ad"],
    [gt(add(field("qty"), 1), 4n), "d"],
    [compare(field("price"), "!=", "abc"), "abcde"]
  ]);

  onEveryEngine(engines, "are reduced, sorted and grouped by as numbers, and given back as the application writes them", async (backend) => {
    const items = await open(backend);
    const result = {
      sums: await items.all().aggregate((a) => ({
        revenue: a.sum(mul(field("price"), field("qty"))),
        dear: a.sum(cond(cmp(field("price"), ">", 5), 1, 0)),
        prices: a.collect("price"),
        least: a.minText("price")
      })),
      sorted: (await items.all().sort(mul(field("price"), -1)).sort("uuid").list()).map(({ uuid }) => uuid),
      groups: (await items.all().groupByExpr(coalesce(field("price"), "none"), (a) => ({ n: a.count() }))).map(({ key }) => key).sort()
    };
    expect(result).toEqual({
      sums: { revenue: 68.97, dear: 2, prices: ["-1.00", "0.00", "9.99", "10.00"], least: "-1.00" },
      sorted: ["d", "c", "b", "e", "a"],
      groups: ["-1.00", "0.00", "10.00", "9.99", "none"]
    });
    return result;
  }, undefined, PG_MEM);
});

describe("a decimal() or bigint() field or else another number", () => {
  finds("is compared as one", [
    [gt(coalesce(field("price"), 0), 5), "cd"],
    [gte(coalesce(field("price"), "0.00"), 0), "bcde"],
    [eq(coalesce(field("big"), 0), 0), "e"],
    [gt(coalesce(field("big"), 0n), field("qty")), "d"],
    [gte(coalesce(field("price"), field("cost")), 9.99), "cd"],
    [gte(cond(cmp(field("qty"), ">", 2), field("qty"), field("price")), 3), "cd"],
    [gt(switchExpr([[cmp(field("qty"), "=", 1), 9.999]], field("price")), 9.995), "ad"], // no amount of the field
    [eq(coalesce(field("price"), "none"), "none"), "e"]
  ]);

  onEveryEngine(engines, "is sorted, paged, reduced, grouped by and stored as one", async (backend) => {
    const items = await open(backend);
    const sorted = async (value: ValueExpr) => {
      const query = items.all().sort(value).sort("uuid");
      const listed = await query.listUuids();
      const paged: string[] = [];
      for (let after: string | null | undefined; after !== null; ) {
        const page = await query.page({ limit: 1, after });
        paged.push(...page.items.map((item) => item.uuid));
        after = page.nextCursor;
      }
      expect(paged).toEqual(listed);
      return listed.join("");
    };
    const result = {
      price: await sorted(coalesce(field("price"), 0)),
      big: await sorted(coalesce(field("big"), 0)),
      either: await sorted(cond(cmp(field("qty"), ">", 3), 1, field("price"))),
      dear: await sorted(cond(cmp(field("price"), ">", 5), 0, 1)), // what a sort compares is compared as in a filter
      text: await sorted(cond(cmp(field("qty"), "=", "3"), 0, 1)),
      totals: Object.values(
        await items.all().aggregate((a) => ({ sum: a.sum(coalesce(field("price"), 0)), big: a.sum(coalesce(field("big"), 0)), most: a.max(coalesce(field("price"), field("qty"))) }))
      ).map(String),
      groups: (await items.all().groupByExpr(coalesce(field("price"), 0), (a) => ({ n: a.count() }))).map((group) => `${group.key}: ${group.n}`).sort(),
      stored: await items.patchWhere(all(), { total: set(coalesce(field("price"), 0)) }).then(async () => (await items.all().sort("uuid").list()).map((item) => item.total))
    };
    expect(result).toEqual({
      price: "abecd",
      big: "aebcd",
      either: "eabdc",
      dear: "cdabe",
      text: "abcde",
      totals: ["18.99", "9007199254740991", "10"],
      groups: ["-1.00: 1", "0.00: 2", "10.00: 1", "9.99: 1"],
      stored: ["-1.00", "0.00", "9.99", "10.00", "0.00"]
    });
    return result;
  }, undefined, PG_MEM);
});

describe("a patch computed from a decimal() or bigint() field", () => {
  onEveryEngine(engines, "stores the amount, and refuses one the field can't hold", async (backend) => {
    const items = await open(backend);
    await items.patchWhere(gt("price", 0), { price: set(add(field("price"), 1)) });
    await items.patch("c", { total: set(mul(field("price"), field("qty"))), rate: set(toNumber(field("price"))), big: set(add(field("big"), 1)) });
    const c = (await items.get("c"))!;
    const refused = (write: Promise<unknown>) => write.then(() => null, (error: Error) => error.name);
    const result = {
      c: [c.price, c.total, c.rate, c.big],
      d: (await items.get("d"))!.price,
      // 0.1 + 0.2 in binary is 0.30000000000000004.
      cents: await items.patch("b", { price: set(add(field("price"), 0.1, 0.2)) }).then(async () => (await items.get("b"))!.price),
      fraction: await refused(items.patch("c", { price: set(mul(field("price"), 1.111)) })),
      pastExact: await refused(items.patch("d", { big: set(add(field("big"), 1)) })),
      after: [(await items.get("c"))!.price, (await items.get("d"))!.big]
    };
    expect(result).toEqual({
      c: ["10.99", "32.97", 10.99, 3n],
      d: "11.00",
      cents: "0.30",
      fraction: "ValidationError",
      pastExact: "ValidationError",
      after: ["10.99", 9007199254740993n]
    });
    return result;
  }, undefined, PG_MEM);

  it("fits text() and a filter of all records too", async () => {
    const orm = new RepositoryManager({ backend: new InMemoryBackend() });
    const rows = orm.define({ name: "kf_text", properties: { price: decimal({ precision: 8, scale: 2 }), label: text() } });
    await rows.create({ uuid: "a", price: "9.99" });
    await rows.patchWhere(all(), { label: set(concat(field("price"), " EUR")) });
    expect((await rows.get("a"))!.label).toBe("9.99 EUR");
  });
});
