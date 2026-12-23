/**
 * Long texts that begin alike, which a request makes of small records (`concat(<56 KB>, uuid)`): told apart, counted
 * and ordered in a time that grows with their number and length, not with the square of either. V8 hashes a text of more
 * than 16,383 characters by its length alone, so in a Map keyed by such texts each is compared with every other.
 */
import { describe, expect, it } from "vitest";
import { reduceAggregatePlan } from "./aggregateReduce.js";
import { compareText } from "./nodes.js";
import { orderComparator } from "./order.js";
import { TextKeys } from "./textKeys.js";
import { computeWindow } from "./windowReduce.js";
import type { ValueNode } from "../core/QueryPlan.js";
import type { JsonObject } from "../core/types.js";
import { addToSet, applyPatch, pull } from "../repository/patch.js";
import { seededRandom } from "../testing/random.testutil.js";

const records: JsonObject[] = Array.from({ length: 1_500 }, (_, i) => ({ uuid: `u${String(i).padStart(5, "0")}`, half: i >> 1 }));
const beginning: ValueNode = { type: "lit", value: "x".repeat(56 * 1024) };
const long: ValueNode = { type: "concat", operands: [beginning, { type: "field", path: "uuid" }] };
const all = { model: "m", where: { type: "all" as const } };

const within = <T>(limit: number, run: () => T): T => {
  const start = performance.now();
  const result = run();
  expect(performance.now() - start).toBeLessThan(limit);
  return result;
};

describe("long texts that begin alike", () => {
  it("are grouped by, as one of several keys too", () => {
    const groups = (groupBy: ValueNode[]) => within(
      3_000,
      () => reduceAggregatePlan({ ...all, groupBy, aggregates: [{ name: "n", op: "count" }] }, records)
    );
    expect(groups([long])).toHaveLength(1_500);
    const pairs = groups([beginning, { type: "field", path: "half" }]);
    expect(pairs).toHaveLength(750);
    expect(new Set(pairs.map((row) => row.values.n))).toEqual(new Set([2]));
  });

  it("are counted, collected in order, partitioned by and sorted by", () => {
    const [row] = within(3_000, () => reduceAggregatePlan(
      { ...all, groupBy: [], aggregates: [{ name: "n", op: "countDistinct", value: long }, { name: "all", op: "collect", value: long }] },
      records
    ));
    expect(row!.values.n).toBe(1_500);
    expect((row!.values.all as string[]).map((text) => text.slice(-6))).toEqual(records.map((record) => record.uuid));
    const numbered = { ...all, partitionBy: [long], order: [], functions: [{ name: "r", kind: "rowNumber" as const }] };
    const windows = within(3_000, () => computeWindow(numbered, records));
    expect(windows.every((record) => record.r === 1)).toBe(true);
    const sorted = within(3_000, () => [...records].reverse().sort(
      orderComparator([{ property: "", descending: false, expr: long }], (a, b) => compareText(a as string, b as string))
    ));
    expect(sorted).toEqual(records);
  });

  it("compare as short ones do, by code point from the first difference", () => {
    const random = seededRandom(3);
    const pick = (of: string[]) => of[Math.floor(random() * of.length)]!;
    const characters = ["a", "b", "\ud83d\ude00", "\uffee", "\ue000", "\ud800\udc00", "z"];
    const byCharacter = (a: string, b: string) => {
      const [x, y] = [a, b].map((text) => [...text].map((char) => char.codePointAt(0)!)) as [number[], number[]];
      const at = x.findIndex((code, i) => code !== y[i]);
      return at < 0 ? (x.length === y.length ? 0 : -1) : y[at] === undefined ? 1 : Math.sign(x[at]! - y[at]!);
    };
    for (let i = 0; i < 20_000; i++) {
      const same = pick(["", "a", "ab\ud83d\ude00".repeat(16), "c".repeat(63), "c".repeat(64), "c".repeat(65), "de".repeat(300)]);
      const tail = () => Array.from({ length: Math.floor(random() * 5) }, () => pick(characters)).join("").repeat(random() < 0.5 ? 1 : 40);
      const [a, b] = [same + tail(), same + tail()];
      if (compareText(a, b) !== byCharacter(a, b)) expect([a, b, compareText(a, b)]).toEqual([a, b, byCharacter(a, b)]);
    }
  });

  it("have a key of their own each, and one for equal ones", () => {
    const keys = new TextKeys();
    const x = (count: number) => "x".repeat(count);
    const texts = ["a", x(10_000), x(10_001), x(20_000), `${x(20_000)}y`, "text:0:0", "#", `"a"`, "null"];
    const values = [...texts, null, 1, ["x".repeat(20_000)], { a: "x".repeat(20_000) }, JSON.stringify(["x".repeat(20_000)])];
    expect(new Set(values.map((value) => keys.of(value))).size).toBe(values.length);
    expect(values.map((value) => keys.of(value))).toEqual(values.map((value) => keys.of(structuredClone(value))));
  });
});

it("a patch adds to a long array, and takes from it, without comparing each value with each", () => {
  const values = Array.from({ length: 20_000 }, (_, i) => `v${i}`);
  const record: JsonObject = { list: values.slice(0, 10_000), other: values };
  within(1_500, () => applyPatch(
    record,
    { list: addToSet(...values.slice(5_000), "v1", { a: 1 }, { a: 1 }, null), other: pull(...values.slice(1), { a: 1 }) }
  ));
  expect(record).toEqual({ list: [...values, { a: 1 }, null], other: ["v0"] });
});
