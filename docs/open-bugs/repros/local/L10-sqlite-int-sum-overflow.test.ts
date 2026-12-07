/**
 * L10 (verified): SQLite pushes an integer() sum down as COALESCE(SUM(x), 0), which yields an int64.
 * node:sqlite refuses to read one above Number.MAX_SAFE_INTEGER (ERR_OUT_OF_RANGE), so a group total
 * past 2^53 fails the whole aggregate even though every value is a safe integer (as C19 requires).
 * Asserts the reference's answer. Fails today: SQLite. IndexedDB passes.
 */
import { describe, it, expect } from "vitest";
import "fake-indexeddb/auto";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const repo = orm.define({ name: "zlv10_bytes", properties: { host: text(), bytes: integer() } });
  await orm.ready();
  for (let i = 0; i < 4; i++) repo.save(repo.createInstance({ uuid: `r${i}`, host: "h", bytes: 3e15 }));
  await repo.persist();
  return { grouped: await repo.all().groupBy(["host"], (a) => ({ total: a.sum("bytes") })) };
}

describe("L10: integer sums past 2^53", () => {
  let idbN = 0;
  for (const [name, open] of [
    ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))],
    ["IndexedDB", () => new IndexedDBBackend({ name: `zlv10_${idbN++}` })]
  ] as Array<[string, () => Backend]>) {
    it(`groupBy(['host'], sum('bytes')) over four rows of 3e15 [${name}]`, async () => {
      const expected = (await scenario(new InMemoryBackend())).grouped;
      expect(expected).toEqual([{ key: "h", total: 12e15 }]);
      expect((await scenario(open())).grouped).toEqual(expected);
    });
  }
});
