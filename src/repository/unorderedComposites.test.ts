/**
 * Arrays and objects have no order (L9). The reference used to order them by their toString — [9] after
 * [10], every object "greater" than every other, so gt(x, x) held — while SQLite compared JSON text and
 * IndexedDB compared element-wise. Now an ordering comparison with an array or object on either side
 * matches nothing, on every engine.
 */
import { describe, it, expect } from "vitest";
import "fake-indexeddb/auto";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { array, embedded } from "../properties/factories.js";
import { gt, gte } from "../expressions/builders.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const repo = orm.define({ name: "zlv9_rng", properties: { nums: array<number>({ index: true }), meta: embedded<{ a: number }>() } });
  await orm.ready();
  for (const [uuid, nums, a] of [["n9", [9], 9], ["n10", [10], 1], ["n2", [2, 1], 2]] as Array<[string, number[], number]>)
    repo.save(repo.createInstance({ uuid, nums, meta: { a } }));
  await repo.persist();
  const ids = async (e: ReturnType<typeof gt>) => (await repo.all().filter(e).list()).map((r) => r.uuid).sort();
  return {
    gtArr: await ids(gt("nums", [10] as never)),
    gtArrCount: await repo.all().filter(gt("nums", [10] as never)).count(),
    gtObj: await ids(gt("meta", { a: 1 } as never)),
    gteObj: await ids(gte("meta", { a: 5 } as never))
  };
}

describe("ordering arrays and objects", () => {
  it("gt(x, x) does not hold on the reference", async () => {
    const reference = await scenario(new InMemoryBackend());
    expect(reference.gtArr).not.toContain("n10");
    expect(reference.gtObj).not.toContain("n10");
  });
  let idbN = 0;
  for (const [name, open] of [
    ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))],
    ["IndexedDB", () => new IndexedDBBackend({ name: `zlv9_${idbN++}` })]
  ] as Array<[string, () => Backend]>) {
    it(`agrees with the reference [${name}]`, async () => {
      expect(await scenario(open())).toEqual(await scenario(new InMemoryBackend()));
    });
  }
});
