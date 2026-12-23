/**
 * `sum`/`avg`/`min`/`max` with `{ ifEmpty: null }`: `null`, not 0, over no rows or over rows with no
 * numeric value — globally and per group, for numbers, bigints and decimals, on every engine.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { bigint, decimal, integer, nullable, text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { add, field } from "../expressions/values.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("ife_");

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({
    name: "ife_rows",
    properties: { team: text(), n: nullable(integer()), big: bigint({ required: false }), amount: decimal({ precision: 10, scale: 2 }) }
  });
  await orm.ready();
  rows.save(rows.createInstance({ uuid: "a", team: "x", n: 3, big: 5n, amount: "1.50" }));
  rows.save(rows.createInstance({ uuid: "b", team: "x", n: -1 }));
  rows.save(rows.createInstance({ uuid: "c", team: "y", n: null }));
  await rows.persist();

  const none = await rows.all().filter(eq("team", "nobody")).aggregate((a) => ({
    sum: a.sum("n", { ifEmpty: null }),
    min: a.min("n", { ifEmpty: null }),
    avg: a.avg("n", { ifEmpty: null }),
    zero: a.sum("n"),
    count: a.count(),
    expr: a.sum(add(field("n"), 1), { ifEmpty: null })
  }));
  const nulls = await rows.all().filter(eq("team", "y")).aggregate((a) => ({
    max: a.max("n", { ifEmpty: null }),
    big: a.sum("big", { ifEmpty: null }),
    amount: a.sum("amount", { ifEmpty: null }),
    zeroAmount: a.sum("amount"),
    expr: a.sum(add(field("n"), 1), { ifEmpty: null }) // null + 1 is 1, as arithmetic reads null as 0
  }));
  const all = await rows.all().aggregate((a) => ({ sum: a.sum("n", { ifEmpty: null }), max: a.max("big", { ifEmpty: null }), amount: a.max("amount", { ifEmpty: null }) }));
  const groups = (await rows.all().groupBy("team", (a) => ({ max: a.max("n", { ifEmpty: null }), sum: a.sum("n") }))).sort((l, r) => String(l.key).localeCompare(String(r.key)));
  return { none, nulls, all, groups };
}

// A report whose columns its user picks, before any is picked: there is nothing to select, which is no SQL.
describe("no reduction asked for", () => {
  onEveryEngine(engines, "is an empty answer, for all records, for groups and beside each record", async (backend) => {
    const rows = new RepositoryManager({ backend }).define({ name: "ife_plain", properties: { team: text(), n: integer() } });
    const answers = async () => [
      await rows.all().aggregate(() => ({})),
      await rows.all().groupByMany([], () => ({})),
      (await rows.all().groupBy("team", () => ({}))).map(({ key }) => key).sort(),
      (await rows.all().windowed({ partitionBy: "team" }, () => ({}))).map(({ uuid }) => uuid).sort()
    ];
    const before = await answers();
    for (const [uuid, team] of [["a", "x"], ["b", "x"], ["c", "y"]]) rows.save(rows.createInstance({ uuid, team, n: 1 }));
    await rows.persist();
    return [before, await answers()];
  });
});

describe("aggregates with { ifEmpty: null }", () => {
  onEveryEngine(engines, "reduce nothing to null", scenario);

  it("the reference's answers", async () => {
    expect(await scenario(engines.reference())).toEqual({
      none: { sum: null, min: null, avg: null, zero: 0, count: 0, expr: null },
      nulls: { max: null, big: null, amount: null, zeroAmount: "0.00", expr: 1 },
      all: { sum: 2, max: 5n, amount: "1.50" },
      groups: [
        { key: "x", max: 3, sum: 2 },
        { key: "y", max: null, sum: 0 }
      ]
    });
  });

  it("types the result as R | null only when asked", () => {
    type Check<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
    const typed = async (r: Awaited<ReturnType<typeof scenario>>) => {
      const a: Check<typeof r.none.sum, number | null> = true;
      const b: Check<typeof r.none.zero, number> = true;
      const c: Check<typeof r.all.max, bigint | null> = true;
      return [a, b, c];
    };
    expect(typed).toBeTypeOf("function");
  });
});
