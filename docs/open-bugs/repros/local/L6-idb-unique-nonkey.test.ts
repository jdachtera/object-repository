/**
 * L6 (verified): IndexedDB leaves a record out of an index when its key-path value isn't a valid
 * IndexedDB key (a boolean; an array holding a boolean, null or object). A full unique index is left to
 * IndexedDB (`nativeUnique`), so two records sharing such a value are both accepted. The reference and
 * SQLite refuse the second. Asserts the refusal. Fails today: IndexedDB (boolean, array-with-boolean).
 */
import { describe, it, expect } from "vitest";
import "fake-indexeddb/auto";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { boolean, array } from "../properties/factories.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

let idbN = 0;
const engines: Array<[string, () => Backend]> = [
  ["reference", () => new InMemoryBackend()],
  ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))],
  ["IndexedDB", () => new IndexedDBBackend({ name: `zlv6_${idbN++}` })]
];

const cases = [
  ["boolean", () => ({ flag: boolean({ unique: true }) }), true],
  ["arrayWithBool", () => ({ flag: array({ unique: true }) }), [1, true]]
] as const;

describe("L6: a unique index over values IndexedDB can't key", () => {
  for (const [name, open] of engines) {
    for (const [label, props, value] of cases) {
      it(`a second record with the same ${label} is refused [${name}]`, async () => {
        const orm = new RepositoryManager({ backend: open() });
        const repo = orm.define({ name: `zlv6_${label}`, properties: props() as never });
        await orm.ready();
        repo.save(repo.createInstance({ uuid: "1", flag: value } as never));
        await repo.persist();
        repo.save(repo.createInstance({ uuid: "2", flag: value } as never));
        await expect(repo.persist()).rejects.toThrow();
        expect(await repo.all().count()).toBe(1);
      });
    }
  }
});
