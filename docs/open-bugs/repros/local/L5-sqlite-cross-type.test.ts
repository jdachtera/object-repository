/**
 * L5 (verified): SQLite/D1 order values of different types by storage class (INTEGER < TEXT), so a
 * cross-type comparison the reference calls unordered (false) holds or fails wholesale; and because
 * json_extract reads `true` as 1, a boolean equals the number 1 on an untyped field. C41's fold only
 * covers a plain filter on a declared field with a literal comparand. Each case asserts the reference's
 * answer. Fails today: SQLite and D1. IndexedDB passes.
 */
import { describe, it, expect } from "vitest";
import "fake-indexeddb/auto";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text, scalar } from "../properties/factories.js";
import { lt, gt, gte, eq, inList } from "../expressions/builders.js";
import { field, cmp, cond } from "../expressions/values.js";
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
  ["IndexedDB", () => new IndexedDBBackend({ name: `zlv5_${idbN++}` })]
];

async function declared(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const repo = orm.define({ name: "zlv5_ct", properties: { n: integer(), label: text() } });
  await orm.ready();
  for (const [uuid, n, label] of [["a", 1, "x"], ["b", 9, "y"]] as const) repo.save(repo.createInstance({ uuid, n, label }));
  await repo.persist();
  const ids = async (e: ReturnType<typeof lt>) => (await repo.all().filter(e).list()).map((r) => r.uuid).sort();
  return {
    ltExpr: await ids(lt(field("n"), "5")),
    gtLabelNum: await ids(gt(field("label"), field("n"))),
    groupKey: (await repo.all().groupByExpr(cmp(field("n"), "<", "5"), (a) => ({ c: a.count() }))).map((g) => `${g.key}:${g.c}`).sort(),
    condSum: (await repo.all().groupByExpr(field("label"), (a) => ({ s: a.sum(cond(cmp(field("n"), "<", "5"), 1, 0)) }))).map((g) => `${g.key}:${g.s}`).sort()
  };
}

async function untyped(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const repo = orm.define({ name: "zlv5_mixed", properties: { v: mixed() } });
  await orm.ready();
  for (const [uuid, v] of [["one", 1], ["t", true], ["two", 2], ["str1", "1"], ["obj", { a: 1 }]] as Array<[string, JsonValue]>)
    repo.save(repo.createInstance({ uuid, v }));
  await repo.persist();
  const ids = async (e: ReturnType<typeof lt>) => (await repo.all().filter(e).list()).map((r) => r.uuid).sort();
  return { gte1: await ids(gte("v", 1)), eqTrue: await ids(eq("v", true)), inTrue: await ids(inList("v", [true])), inOne: await ids(inList("v", [1])) };
}

describe("L5: cross-type comparisons on SQLite", () => {
  for (const [name, open] of engines) {
    it(`declared integer vs string, through value expressions [${name}]`, async () => {
      const expected = await declared(new InMemoryBackend());
      expect(expected).toEqual({ ltExpr: [], gtLabelNum: [], groupKey: ["false:2"], condSum: ["x:0", "y:0"] });
      expect(await declared(open())).toEqual(expected);
    });
    it(`scalar(): ordering across types and boolean vs number equality [${name}]`, async () => {
      const expected = await untyped(new InMemoryBackend());
      expect(expected).toEqual({ gte1: ["one", "two"], eqTrue: ["t"], inTrue: ["t"], inOne: ["one"] });
      expect(await untyped(open())).toEqual(expected);
    });
  }
});
