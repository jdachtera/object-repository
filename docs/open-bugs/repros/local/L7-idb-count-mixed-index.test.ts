/**
 * L7 (verified): IndexedDB `count()` trusts a covering index range as the exact answer, while `query()`
 * re-filters what the range returns. IndexedDB orders keys Number < Date < String < Array, so on an
 * indexed field holding several types `count(gt(v, 5))` also counts every string and array, and
 * `count(lt(v, "b"))` every number. Asserts count() equals the reference (and list().length).
 * Fails today: IndexedDB. (SQLite also fails both count and list, which is L5.)
 */
import { describe, it, expect } from "vitest";
import "fake-indexeddb/auto";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { scalar } from "../properties/factories.js";
import { gt, lt } from "../expressions/builders.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import type { Backend } from "../core/Backend.js";
import type { StandardSchemaV1 } from "../core/standardSchema.js";
import type { JsonValue } from "../core/types.js";

const anything: StandardSchemaV1<unknown, JsonValue> = { "~standard": { version: 1, vendor: "t", validate: (v) => ({ value: v as JsonValue }) } };
const mixed = () => scalar<JsonValue, JsonValue>(anything, { encode: (v) => v, decode: (v) => v }, { index: true });

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const repo = orm.define({ name: "zlv7_mixed", properties: { v: mixed() } });
  await orm.ready();
  for (const [uuid, v] of [["n", 7], ["s", "x"], ["a", [1]], ["s2", "abc"], ["n2", 2]] as Array<[string, JsonValue]>) repo.save(repo.createInstance({ uuid, v }));
  await repo.persist();
  return {
    gtCount: await repo.all().filter(gt("v", 5)).count(),
    gtList: (await repo.all().filter(gt("v", 5)).list()).length,
    ltCount: await repo.all().filter(lt("v", "b")).count(),
    ltList: (await repo.all().filter(lt("v", "b")).list()).length
  };
}

describe("L7: IndexedDB count() over an index whose values mix types", () => {
  it("count(gt(v, 5)) and count(lt(v, 'b')) agree with the reference and with list() [IndexedDB]", async () => {
    const expected = await scenario(new InMemoryBackend());
    expect(expected).toEqual({ gtCount: 1, gtList: 1, ltCount: 1, ltList: 1 });
    expect(await scenario(new IndexedDBBackend({ name: "zlv7_0" }))).toEqual(expected);
  });
});
