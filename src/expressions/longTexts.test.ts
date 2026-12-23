/**
 * Long texts that begin alike, which a request makes of small records (`concat(<56 KB>, uuid)`): told apart, counted
 * and ordered in a time that grows with their number and length, not with the square of either. V8 hashes a text of more
 * than 16,383 characters by its length alone, so in a Map keyed by such texts each is compared with every other.
 */
import { describe, expect, it } from "vitest";
import { reduceAggregatePlan } from "./aggregateReduce.js";
import { compareText, In } from "./nodes.js";
import { orderComparator } from "./order.js";
import { TextKeys, TextMap } from "./textKeys.js";
import { computeWindow } from "./windowReduce.js";
import type { ValueNode } from "../core/QueryPlan.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { sameBatchConflict, UniqueConstraintError } from "../backends/util/unique.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { addToSet, applyPatch, pull } from "../repository/patch.js";
import { text } from "../properties/factories.js";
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

describe("long texts of records, which begin alike", () => {
  const titled = records.slice(0, 1_000).map(({ uuid }) => ({ uuid: uuid as string, title: `${"x".repeat(56 * 1024)}${String(uuid)}` }));

  it("are looked for in a list of them", () => {
    const listed = new In("title", ["a", ...titled.slice(100).map(({ title }) => title)]);
    expect(within(1_500, () => titled.filter((record) => listed.match(record)))).toEqual(titled.slice(100));
    const short: JsonObject[] = [{ title: "a" }, { title: "b" }, {}];
    expect(short.filter((record) => listed.match(record))).toEqual([{ title: "a" }]);
  });

  it("are held apart by a unique index, a write at a time and within a batch", async () => {
    const backend = new InMemoryBackend();
    backend.registerModel("doc", [{ name: "title", fields: [{ path: "title" }], unique: true }]);
    const save = async (record: JsonObject) => {
      backend.save("doc", record, SYSTEM_CONTEXT);
      await backend.persist(SYSTEM_CONTEXT);
    };
    const start = performance.now();
    for (const record of titled) await save(record);
    expect(performance.now() - start).toBeLessThan(2_500);
    await expect(save({ uuid: "other", title: titled[7]!.title })).rejects.toThrow(UniqueConstraintError);
    await save({ uuid: titled[7]!.uuid, title: "short" }); // gives its title up
    await save({ uuid: "other", title: titled[7]!.title });
    await expect(save(titled[7]!)).rejects.toThrow(UniqueConstraintError);

    const changes = titled.map((record) => ({ model: "doc", record }) as never);
    expect(within(1_500, () => sameBatchConflict(changes, [["title"]]))).toBeNull();
    const twice = [...changes, { model: "doc", record: { uuid: "other", title: titled[7]!.title } } as never];
    expect(sameBatchConflict(twice, [["title"]])).toEqual(["title"]);
  });

  it("are joined on", async () => {
    const orm = new RepositoryManager({ backend: new InMemoryBackend() });
    const [docs, notes] = ["Doc", "Note"].map((name) => orm.define({ name, properties: { title: text() } }));
    await orm.ready();
    for (const { uuid, title } of titled.slice(0, 600)) for (const model of [docs!, notes!]) model.queueCreate({ uuid, title } as never);
    await docs!.persist();
    const start = performance.now();
    const joined = await docs!.all().join(notes!.all(), { title: "title" });
    expect(joined).toHaveLength(600);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

it("a map by text finds what a Map finds, and keeps nothing of a key given up", () => {
  const random = seededRandom(5);
  const one = () => ["a", "b"][Math.floor(random() * 2)]!.repeat([1, 9_999, 10_000, 10_001][Math.floor(random() * 4)]!);
  const [map, plain] = [new TextMap<string, number>(), new Map<string, number>()];
  for (let i = 0; i < 3_000; i++) {
    const key = one() + (random() < 0.7 ? one() : "") + (random() < 0.3 ? one() : "");
    if (random() < 0.5) expect(map.delete(key)).toBe(plain.delete(key));
    else map.set(key, i) && plain.set(key, i);
    expect([map.has(key), map.get(key)]).toEqual([plain.has(key), plain.get(key)]);
  }
  for (const [key, value] of [...plain]) expect([map.get(key), map.delete(key), map.has(key)]).toEqual([value, true, false]);
  const { values, longer } = map as unknown as { values: Map<string, number>; longer: Map<string, unknown> };
  expect([values.size, longer.size]).toEqual([0, 0]);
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
