/**
 * Value expressions whose operands aren't of the type their operator computes with: a number in a concatenation, text or
 * a boolean in arithmetic, a comparison of a computed number with text. The reference reads each as JavaScript does.
 * Postgres and Mongo refused such a statement, SQLite and MySQL gave an answer of their own. And a few functions over
 * what isn't a plain column.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { array, boolean, date, float, integer, json, text } from "../properties/factories.js";
import {
  add, all, coalesce, cmp, concat, cond, div, endsWith, eq, field, gt, gte, includesText, lit, lower, lt, lte, mul, neg, neq, not, replaceAll, startsWith, strLen,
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

function finds(title: string, cases: ReadonlyArray<[filter: Expression, uuids: string]>, skip?: Record<string, string>): void {
  const scenario = async (backend: Backend) => {
    const rows = await open(backend);
    const found = [];
    for (const [filter] of cases) found.push((await rows.all().filter(filter).listUuids()).sort().join(""));
    return found;
  };
  it(title, async () => expect(await scenario(new InMemoryBackend())).toEqual(cases.map(([, uuids]) => uuids)));
  onEveryEngine(engines, title, scenario, undefined, skip);
}

const MONGO_CONCAT = { Mongo: "$concat takes text alone; docs/OPEN_BUGS.md" };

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
      [eq(concat(field("n"), ""), ""), "c"]
    ],
    MONGO_CONCAT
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
