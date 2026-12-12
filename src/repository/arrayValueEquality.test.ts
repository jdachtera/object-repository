/**
 * Whole-array equality — `eq(arrayField, [...])` — is exact, ordered and type-exact on every engine, and
 * `in`/`nin` over an array field mean the `or` of the `eq`s their members stand for.
 *
 * The reference compared with `===`, object identity for an array, so the reference, IndexedDB, pg-mem,
 * Postgres and MySQL (which evaluate such a filter with it) never matched and `neq` matched every row,
 * while SQLite (JSON text equality) and Mongo (`$eq` on an array) found the row. Now every engine finds
 * it: [3] equals [3], not [3, 5], not [5, 3], not ["3"]. A subdocument compares the same way, key by key
 * in order (SQLite's JSON text and Mongo's BSON both keep the order). `inList("tags", ["c"])` was Mongo's
 * membership on Mongo only; a scalar member now means membership everywhere, as `eq(field, scalar)` does,
 * and an array member the whole array.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, array, embedded } from "../properties/factories.js";
import { eq, neq, inList, notInList } from "../expressions/builders.js";
import { field } from "../expressions/values.js";
import { mongoCollection } from "../compat/mongo.js";
import type { Expression } from "../expressions/Expression.js";
import type { JsonValue } from "../core/types.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("ave_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({
    name: "ave_rows",
    properties: { n: integer(), tags: array<string>(), vals: array<JsonValue>(), profile: embedded<Record<string, number>>() }
  });
  await orm.ready();
  const data: Array<[string, Partial<{ tags: string[]; vals: JsonValue[]; profile: Record<string, number> }>]> = [
    ["1", { tags: ["a", "b"], vals: [1], profile: { a: 1, b: 2 } }],
    ["2", { tags: ["a"], vals: ["1"], profile: { b: 2, a: 1 } }],
    ["3", { tags: ["b", "a"], vals: [true] }],
    ["4", { tags: [], vals: [1, "1"] }],
    ["5", { tags: ["a", "b", "c"], vals: [2, 1] }],
    ["6", {}]
  ];
  data.forEach(([uuid, fields], i) => rows.save(rows.createInstance({ uuid, n: i, ...fields })));
  await rows.persist();
  const q = async (filter: Expression) => (await rows.all().filter(filter).listUuids()).sort();
  return {
    exact: await q(eq("tags", ["a", "b"])),
    ordered: await q(eq("tags", ["b", "a"])),
    empty: await q(eq("tags", [])),
    neq: await q(neq("tags", ["a", "b"])),
    count: await rows.all().filter(eq("tags", ["a", "b"])).count(),
    expr: await q(eq(field("tags"), ["a", "b"])),
    typed: [await q(eq("vals", [1])), await q(eq("vals", ["1"])), await q(eq("vals", [true])), await q(eq("vals", [1, 2]))],
    inArrays: await q(inList("tags", [["a"], ["b", "a"]])),
    inScalar: await q(inList("tags", ["c"])),
    inMixed: await q(inList("tags", ["c", ["a"]])),
    nin: await q(notInList("tags", [["a", "b"], "c"])),
    object: await q(eq("profile", { a: 1, b: 2 })),
    facade: (await mongoCollection(rows).find({ tags: ["a", "b"] } as never).toArray()).map((r) => r.uuid)
  };
}

describe("whole-array equality", () => {
  for (const engine of every) {
    it(`is exact, ordered and type-exact, and in/nin follow it [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      try {
        const result = await scenario(backend);
        expect(result).toEqual(await scenario(engines.reference()));
        expect(result).toEqual({
          exact: ["1"],
          ordered: ["3"],
          empty: ["4"],
          neq: ["2", "3", "4", "5", "6"],
          count: 1,
          expr: ["1"],
          typed: [["1"], ["2"], ["3"], []],
          inArrays: ["2", "3"],
          inScalar: ["5"],
          inMixed: ["2", "5"],
          nin: ["2", "3", "4", "6"],
          object: ["1"],
          facade: ["1"]
        });
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    });
  }
});
