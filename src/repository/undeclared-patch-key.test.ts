/**
 * A computed patch whose key is not a declared property must store what the reference stores: a
 * comparison result as `true`, not json_set's integer 1. A dotted key under a declared `embedded()` field
 * patches inside its value (`meta.on`), on every engine. Such keys are outside `PatchSpecFor<T>`
 * (reached here through an untyped repository handle).
 */
import { describe, it, expect } from "vitest";
import "fake-indexeddb/auto";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, embedded } from "../properties/factories.js";
import { field, cmp } from "../expressions/values.js";
import { set, inc } from "../repository/patch.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  orm.define({ name: "zlv11_cb", properties: { a: integer(), b: integer(), meta: embedded<{ on: boolean }>() } });
  await orm.ready();
  const repo = orm.repository("zlv11_cb")!; // untyped handle: any key type-checks
  repo.save(repo.createInstance({ uuid: "1", a: 2, b: 1, meta: { on: false } }));
  await repo.persist();
  await repo.patch("1", { extra: set(cmp(field("a"), ">", field("b"))) });
  const undeclared = (await backend.query({ model: "zlv11_cb", where: { type: "all" }, order: [], paging: { start: 0 } } as never, ctx))[0];
  await repo.patch("1", { "meta.on": set(cmp(field("a"), ">", field("b"))) });
  const dotted = (await backend.query({ model: "zlv11_cb", where: { type: "all" }, order: [], paging: { start: 0 } } as never, ctx))[0];
  // A plain set and an inc at a path inside the embedded value.
  await repo.patch("1", { "meta.on": set(false) });
  await repo.patch("1", { "meta.n": inc(2) });
  const plain = (await backend.query({ model: "zlv11_cb", where: { type: "all" }, order: [], paging: { start: 0 } } as never, ctx))[0];
  return { undeclaredExtra: (undeclared as { extra?: unknown }).extra, dottedRow: dotted, plainRow: plain };
}

describe("L11: computed patch on a key that is not a declared property", () => {
  let idbN = 0;
  for (const [name, open] of [
    ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))],
    ["IndexedDB", () => new IndexedDBBackend({ name: `zlv11_${idbN++}` })]
  ] as Array<[string, () => Backend]>) {
    it(`stores what the reference stores [${name}]`, async () => {
      const expected = await scenario(new InMemoryBackend());
      expect(expected.undeclaredExtra).toBe(true);
      expect(expected.dottedRow).toMatchObject({ meta: { on: true } });
      expect(expected.plainRow).toMatchObject({ meta: { on: false, n: 2 } });
      expect(Object.keys(expected.plainRow as object).filter((key) => key.includes("."))).toEqual([]);
      expect(await scenario(open())).toEqual(expected);
    });
  }
});
