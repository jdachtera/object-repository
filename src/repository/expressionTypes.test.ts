/**
 * Value expressions whose operands aren't of the type their operator computes with: a number in a concatenation, text or
 * a boolean in arithmetic, a comparison of a computed number with text. The reference reads each as JavaScript does.
 * Postgres and Mongo refused such a statement, SQLite and MySQL gave an answer of their own. And a few functions over
 * what isn't a plain column.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { array, boolean, date, float, integer, json, text } from "../properties/factories.js";
import {
  add, all, bitAnd, coalesce, cmp, concat, cond, dateToString, div, endsWith, eq, field, gt, gte, includesText, lit, lower, lt, lte, mul, neg, neq, not, or, replaceAll, startsWith, strLen,
  switchExpr, type Expression
} from "../expressions/index.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("et_");

async function open(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({
    name: "et_rows",
    properties: { n: integer(), f: float(), flag: boolean(), label: text(), at: date(), tags: array<string>(), blob: json() }
  });
  await orm.ready();
  rows.queueCreate({ uuid: "a", n: 1, f: 1.5, flag: true, label: "2", at: new Date(1), tags: ["x"], blob: { k: 1 } });
  rows.queueCreate({ uuid: "b", n: 2, f: 1e21, flag: false, label: "abc", at: new Date(1), tags: ["x"], blob: { k: 1 } });
  rows.queueCreate({ uuid: "c", label: "", tags: ["y"], blob: '{"k":1}' });
  rows.queueCreate({ uuid: "d", n: -3 });
  await rows.persist();
  return rows;
}

function finds(title: string, cases: ReadonlyArray<[filter: Expression, uuids: string]>): void {
  const scenario = async (backend: Backend) => {
    const rows = await open(backend);
    const found = [];
    for (const [filter] of cases) found.push((await rows.all().filter(filter).listUuids()).sort().join(""));
    return found;
  };
  it(title, async () => expect(await scenario(new InMemoryBackend())).toEqual(cases.map(([, uuids]) => uuids)));
  onEveryEngine(engines, title, scenario);
}

describe("operands of another type than an expression computes with", () => {
  finds(
    "a number and a boolean are their text in a concatenation",
    [
      [eq(concat("#", field("n")), "#1"), "a"],
      [eq(concat(field("n"), "/", field("label")), "2/abc"), "b"],
      [eq(concat(field("f"), "x"), "1.5x"), "a"],
      [eq(concat(field("f"), "x"), "1e+21x"), "b"],
      [eq(concat(field("flag"), ""), "true"), "a"],
      [eq(concat(field("at"), "ms"), "1ms"), "ab"],
      [eq(concat(field("n"), ""), ""), "c"],
      [eq(concat(coalesce(field("n"), field("label")), "|", lit(true), lit(null), 2), "2|true2"), "b"]
    ]
  );
  finds("text that writes out a number and a boolean are one in arithmetic", [
    [eq(add(field("label"), 1), 3), "a"],
    [eq(add(field("label"), 1), 1), "bcd"],
    [eq(mul(field("flag"), 5), 5), "a"],
    [lt(neg(field("label")), 0), "a"],
    [eq(add(field("label"), field("flag"), " 7 "), 10), "a"],
    [eq(div(field("n"), field("label")), 0.5), "a"]
  ]);
  finds("a computed number and text are never equal, and in no order", [
    [lt(add(field("n"), 1), "abc"), ""],
    [gte(add(field("n"), 1), "2"), ""],
    [neq(add(field("n"), 1), "2"), "abcd"],
    [not(lt(add(field("n"), 1), field("label"))), "abcd"],
    [gt(concat(field("label"), "x"), 5), ""],
    [eq(strLen(field("label")), "3"), ""],
    [lte(lower(field("label")), 7), ""],
    [lt(strLen(field("label")), field("flag")), ""],
    [neq(field("flag"), strLen(field("label"))), "abc"]
  ]);
  finds("a value may be of one type or another", [
    [eq(coalesce(field("n"), field("label")), 1), "a"],
    [eq(coalesce(field("n"), field("label")), ""), "c"],
    [eq(cond(cmp(field("n"), ">", 1), field("label"), 0), 0), "acd"],
    [eq(switchExpr([[cmp(field("n"), "=", 1), true]], field("label")), true), "a"],
    [eq(lower(switchExpr([[cmp(field("n"), "=", 1), "A"]], field("label"))), "a"), "a"]
  ]);
  finds("a function takes a text that is no column", [
    [eq(replaceAll(lit("a-a"), "a", "b"), "b-b"), "abcd"],
    [eq(replaceAll(concat(field("label"), "?"), "?", "!"), "abc!"), "b"],
    [eq(lower(concat("A?", field("label"))), "a?abc"), "b"]
  ]);
});

describe("a value out of the range an engine computes in", () => {
  const SIZES = [1e15, -2e16, 1.2345678901234567e19, 1e20, 1e21, 0.5, 0.0001, -0.0000123, 0.000001, 1.5e-7, -3e-9, 1e-10, 1e300, 0.1 + 0.2];
  const FAR = [new Date(8.64e15), new Date(-8.64e15), new Date(Date.UTC(9999, 11, 31, 23)), new Date(Date.UTC(10_000, 0, 1)), new Date(-62_167_219_200_001), new Date(-62_167_219_200_000)];

  const seed = async (backend: Backend) => {
    const rows = new RepositoryManager({ backend }).define({ name: "et_far", properties: { owner: text(), f: float(), at: date(), label: text() } });
    for (const [i, f] of SIZES.entries()) rows.queueCreate({ uuid: `f${i}`, owner: "me", f });
    for (const [i, at] of FAR.entries()) rows.queueCreate({ uuid: `d${i}`, owner: "me", at });
    await rows.persist();
    return rows;
  };

  onEveryEngine(engines, "a number of any size is written out as JavaScript writes it, and a date of any year", async (backend) => {
    const rows = await seed(backend);
    const found: string[][] = [];
    for (const f of SIZES) found.push(await rows.all().filter(eq(concat("n", field("f")), `n${f}`)).listUuids());
    expect(found).toEqual(SIZES.map((_, i) => [`f${i}`]));
    const groups = await rows.all().filter(gt(field("at"), -1e16)).groupByExpr(dateToString(field("at"), "%Y %m-%dT%H 100%%"), (a) => ({ n: a.count() }));
    const written = groups.map((group) => group.key).sort();
    expect(written).toEqual([
      "-271821 04-20T00 100%", "00-1 12-31T23 100%", "0000 01-01T00 100%", "10000 01-01T00 100%", "275760 09-13T00 100%", "9999 12-31T23 100%"
    ]);
    const nowhere = await rows.all().filter(eq(dateToString(mul(field("at"), 2), "%Y", "Europe/Berlin"), "x")).count(); // past any date
    expect(nowhere).toBe(0);
    return { found, written, nowhere };
  });

  onEveryEngine(
    engines,
    "a bitwise operator takes the last 64 bits of a number past them",
    async (backend) => {
      const rows = await seed(backend);
      const bits = (n: number) => Number(BigInt.asIntN(64, BigInt(Math.trunc(n))) & 0xffff_ffff_ffffn);
      const found: string[][] = [];
      for (const f of SIZES) found.push(await rows.all().filter(eq(bitAnd(field("f"), 0xffff_ffff_ffff), bits(f))).filter(eq("f", f)).listUuids());
      expect(found).toEqual(SIZES.map((_, i) => [`f${i}`]));
      return found;
    },
    undefined,
    { Postgres: "bigint out of range", MySQL: "BIGINT value is out of range", SQLite: "a CAST to INTEGER stops at the ends of the range" }
  );

  onEveryEngine(engines, "tells of no record an access policy hides", async (backend) => {
    const rows = await seed(backend);
    await rows.create({ uuid: "mine", owner: "you", f: 1, at: new Date(0), label: "a" });
    const seen = new RepositoryManager({ backend: new PolicyBackend(backend, { read: () => eq("owner", "you") }) }).define({
      name: "et_far",
      properties: { owner: text(), f: float(), at: date(), label: text() }
    });
    const asked = {
      bits: gte(bitAnd(field("f"), 1), 0),
      product: gte(mul(field("f"), field("f")), 0),
      year: gt(dateToString(field("at"), "%Y"), ""),
      computedYear: gt(dateToString(mul(field("f"), 1e14), "%Y"), ""),
      written: gt(concat(field("f"), field("at")), "")
    };
    const found: Record<string, unknown> = {};
    for (const [name, filter] of Object.entries(asked)) {
      found[name] = [await seen.all().filter(filter).listUuids(), await seen.all().filter(or(filter, eq("label", "b"))).listUuids(), await seen.all().filter(or(filter, eq("label", "b"))).count()];
    }
    expect(found).toEqual(Object.fromEntries(Object.keys(asked).map((name) => [name, [["mine"], ["mine"], 1]])));
    return found;
  });
});

describe("an empty text", () => {
  finds("starts, ends and is in every text", [
    [endsWith("label", ""), "abc"],
    [startsWith("label", ""), "abc"],
    [includesText("label", ""), "abc"],
    [endsWith("label", "", { caseInsensitive: true }), "abc"],
    [not(endsWith("label", "")), "d"]
  ]);
});

describe("distinct()", () => {
  onEveryEngine(engines, "tells dates, arrays and objects apart by what they hold", async (backend) => {
    const rows = (await open(backend)).all().filter(all()).sort("uuid");
    const result = { at: (await rows.distinct("at")).map((at) => at?.getTime() ?? null), tags: await rows.distinct("tags"), blob: await rows.distinct("blob") };
    expect(result).toEqual({ at: [1, null], tags: [["x"], ["y"], undefined], blob: [{ k: 1 }, '{"k":1}', undefined] });
    return result;
  });
});
