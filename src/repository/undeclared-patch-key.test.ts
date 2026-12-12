/**
 * L11 (verified, narrow): a computed patch whose key is not a declared property takes the native path
 * (`nativePatchable` only checks declared scalars). On SQLite/D1 a comparison result is written through
 * json_set as the integer 1; the reference writes `true`. A dotted key goes further apart: SQLite sets the
 * nested path, the reference writes a top-level property literally named "meta.on". Such keys are outside
 * `PatchSpecFor<T>` (reached here through an untyped repository handle). Asserts the reference's stored
 * row. Fails today: SQLite and D1. IndexedDB passes.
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
  // A plain set and an inc on a dotted key write the same literal key (SQLite's native patch included).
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
      expect(expected.plainRow).toMatchObject({ meta: { on: false }, "meta.on": false, "meta.n": 2 });
      expect(await scenario(open())).toEqual(expected);
    });
  }
});
