/**
 * `any(field, predicate)`: some element of an array meets a condition — a bare value as `value`, an object by its
 * fields. Mongo's `$elemMatch` knows either, takes no `$or` or `$and` for a bare value, and compares an array inside an
 * element with each of its own elements; every engine finds what the reference finds.
 */
import { describe, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { array, embedded, integer, bigint } from "../properties/factories.js";
import {
  add, and, any, between, contains, eq, exists, field, gt, gte, inList, isNotNull, isNull, lt, neq, not, notInList, or, size, startsWith, type Expression
} from "../expressions/index.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("el_");

const ROWS: Array<[uuid: string, xs: unknown[] | undefined]> = [
  ["a", [1, 5]],
  ["b", [3]],
  ["c", []],
  ["d", undefined],
  ["e", [null, "x"]],
  ["f", [{ key: "color", value: "red" }, { key: "size", value: 3 }]],
  ["g", [{ key: "size", value: null }]],
  ["h", [{ key: "color" }]],
  ["i", [{ key: "color", value: ["red"] }]]
];

async function open(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "el_rows", properties: { xs: array(), n: integer(), doc: embedded(), big: bigint() } });
  await orm.ready();
  for (const [uuid, xs] of ROWS) rows.queueCreate({ uuid, ...(xs ? { xs: xs as never } : {}) });
  await rows.persist();
  return rows;
}

const v = "value";
const CASES: Record<string, Array<[predicate: Expression, uuids: string]>> = {
  "conditions on a bare element join": [
    [and(gt(v, 1), lt(v, 5)), "bf"],
    [or(eq(v, 1), eq(v, "x")), "ae"],
    [not(eq(v, 1)), "abefghi"],
    [and(neq(v, 1), neq(v, 5)), "befghi"],
    [and(or(eq(v, 1), eq(v, 3)), not(gt(v, 2))), "a"],
    [not(between(v, 2, 4)), "aefghi"],
    [inList(v, [5, null]), "aeg"],
    [notInList(v, [1, null, 5]), "befhi"],
    [eq(v, null), "eg"],
    [not(startsWith(v, "")), "abefghi"]
  ],
  "an object's own field named `value` is one": [
    [eq(v, "red"), "f"],
    [and(eq("key", "color"), eq(v, "red")), "f"],
    [or(eq("key", "size"), eq(v, 1)), "afg"],
    [gte(v, 3), "abf"],
    [isNotNull(v), "abefi"]
  ],
  "an array inside an element is one value": [
    [eq(v, ["red"]), "i"],
    [contains(v, "red"), "i"],
    [and(eq("key", "color"), neq(v, "red")), "hi"],
    [size(v, 1), "i"]
  ],
  "a bare element has no other field": [
    [neq("key", "color"), "abefg"],
    [isNull("key"), "abe"],
    [exists("key", false), "abe"],
    [eq("key", "color"), "fhi"]
  ],
  "fields of one element are computed with": [
    [eq(add(field("value"), 1), 4), "bf"],
    [lt(field("key"), field("value")), "f"]
  ]
};

describe("any()", () => {
  for (const [title, cases] of Object.entries(CASES)) {
    onEveryEngine(engines, title, async (backend) => {
      const rows = await open(backend);
      const found = [];
      for (const [predicate] of cases) found.push((await rows.all().filter(any("xs", predicate)).listUuids()).sort().join(""));
      expect(found).toEqual(cases.map(([, uuids]) => uuids));
      return found;
    });
  }
});

describe("a missing value and a null one, and no record at all", () => {
  onEveryEngine(engines, "are one key of several, and a total of none is a bigint()'s zero", async (backend) => {
    const rows = await open(backend);
    rows.queueCreate({ uuid: "j", n: 1, doc: { city: null } });
    rows.queueCreate({ uuid: "k", n: 1, doc: {} });
    rows.queueCreate({ uuid: "l", n: 1 });
    await rows.persist();
    const groups = await rows.all().filter(eq("n", 1)).groupByMany([field("n"), field("doc.city")], (a) => ({ count: a.count() }));
    const none = await rows.all().filter(eq("n", 2)).aggregate((a) => ({ total: a.sum("big"), count: a.count(), first: a.minText("uuid" as never) }));
    const result = { groups, none };
    expect(result).toEqual({ groups: [{ key: [1, null], count: 3 }], none: { total: 0n, count: 0, first: null } });
    return result;
  });
});
