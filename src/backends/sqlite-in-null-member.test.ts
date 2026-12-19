/**
 * SQLite/D1 `in`/`nin` with a null list member. `json_each` yields SQL NULL for a JSON null, so a plain
 * `col NOT IN (…, NULL)` is NULL for every present value and `col IN (NULL)` never holds. The reference
 * treats null as an ordinary member. Each case asserts the engine equals the reference, but for a stored
 * null in a scalar column, which a columnar store can't tell from a missing field.
 */
import { describe, it, expect } from "vitest";
import "fake-indexeddb/auto";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, scalar, embedded } from "../properties/factories.js";
import { any, inList, notInList } from "../expressions/builders.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { D1Backend, type D1Database, type D1PreparedStatement } from "../backends/sqlite/D1Backend.js";
import type { Backend } from "../core/Backend.js";
import type { StandardSchemaV1 } from "../core/standardSchema.js";
import type { JsonValue } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

class FakeD1 implements D1Database {
  constructor(private readonly db: InstanceType<typeof DatabaseSync>) {}
  prepare(sql: string): D1PreparedStatement {
    const db = this.db;
    let params: unknown[] = [];
    const stmt: D1PreparedStatement = {
      bind: (...p: unknown[]) => ((params = p), stmt),
      all: async <T,>() => ({ results: db.prepare(sql).all(...(params as never[])) as T[] }),
      run: async () => ({ success: true, meta: { changes: Number(db.prepare(sql).run(...(params as never[])).changes) } })
    } as never;
    return stmt;
  }
  async batch(statements: D1PreparedStatement[]): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const s of statements) out.push(await s.run());
    return out;
  }
  async exec(sql: string): Promise<unknown> {
    this.db.exec(sql);
    return { count: 0 };
  }
}

const anything: StandardSchemaV1<unknown, JsonValue> = { "~standard": { version: 1, vendor: "t", validate: (v) => ({ value: v as JsonValue }) } };
const mixed = () => scalar<JsonValue, JsonValue>(anything, { encode: (v) => v, decode: (v) => v });

let idbN = 0;
const engines: Array<[string, () => Backend]> = [
  ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))],
  ["D1", () => new D1Backend(new FakeD1(new DatabaseSync(":memory:")))],
  ["IndexedDB", () => new IndexedDBBackend({ name: `zlv3_${idbN++}` })]
];

async function typed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const repo = orm.define({ name: "zlv3_tick", properties: { status: text() } });
  await orm.ready();
  for (const [uuid, status] of [["open", "open"], ["closed", "closed"], ["absent", undefined]] as const)
    repo.save(repo.createInstance((status === undefined ? { uuid } : { uuid, status }) as never));
  await repo.persist();
  const ids = async (e: ReturnType<typeof inList>) => (await repo.all().filter(e).list()).map((r) => r.uuid).sort();
  return { ninNull: await ids(notInList("status", [null])), ninNullClosed: await ids(notInList("status", [null, "closed"])) };
}

async function untyped(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const repo = orm.define({ name: "zlv3_mixed", properties: { v: mixed() } });
  await orm.ready();
  for (const [uuid, v] of [["one", 1], ["nul", null], ["absent", undefined], ["s", "x"]] as Array<[string, JsonValue | undefined]>)
    repo.save(repo.createInstance(v === undefined ? { uuid } : { uuid, v }));
  await repo.persist();
  const ids = async (e: ReturnType<typeof inList>) => (await repo.all().filter(e).list()).map((r) => r.uuid).sort();
  return { inNull: await ids(inList("v", [null])), ninNullOne: await ids(notInList("v", [null, 1])) };
}

// Inside any(): the element's own type, for a list holding null (a string element is no JSON text to json_type).
async function elements(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const repo = orm.define({ name: "zlv3_elems", properties: { tags: embedded<JsonValue[]>() } });
  await orm.ready();
  for (const [uuid, tags] of [["an", ["a", null]], ["b", ["b"]], ["num", [1, true]], ["none", []]] as Array<[string, JsonValue[]]>)
    repo.save(repo.createInstance({ uuid, tags }));
  await repo.persist();
  const ids = async (e: ReturnType<typeof inList>) => (await repo.all().filter(e).list()).map((r) => r.uuid).sort();
  return {
    inNullB: await ids(any("tags", inList("value", [null, "b"]))),
    ninNullA: await ids(any("tags", notInList("value", [null, "a"]))),
    inNull: await ids(any("tags", inList("value", [null])))
  };
}

describe("L3: in/notIn lists holding null", () => {
  for (const [name, open] of engines) {
    it(`declared text(): notInList([null]) / notInList([null, 'closed']) [${name}]`, async () => {
      const expected = await typed(new InMemoryBackend());
      expect(expected).toEqual({ ninNull: ["absent", "closed", "open"], ninNullClosed: ["absent", "open"] });
      expect(await typed(open())).toEqual(expected);
    });
    it(`scalar(): inList([null]) / notInList([null, 1]) [${name}]`, async () => {
      const expected = await untyped(new InMemoryBackend());
      expect(expected).toEqual({ inNull: ["nul"], ninNullOne: ["absent", "s"] });
      // A columnar store keeps a stored null as SQL NULL, the same as a missing field (as Postgres and
      // MySQL do): `nul` reads back absent, so `inList([null])` finds it in neither.
      expect(await untyped(open())).toEqual(name === "IndexedDB" ? expected : { inNull: [], ninNullOne: ["absent", "nul", "s"] });
    });
    it(`any(tags, inList/notInList with null) [${name}]`, async () => {
      const expected = await elements(new InMemoryBackend());
      expect(expected).toEqual({ inNullB: ["an", "b"], ninNullA: ["b", "num"], inNull: ["an"] });
      expect(await elements(open())).toEqual(expected);
    });
  }
});
