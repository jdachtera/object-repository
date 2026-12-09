/**
 * L8 (verified): a group key over a dotted path into an embedded() field is pushed down on SQLite/D1
 * (`pushableGroupKey` treats an undeclared path as pushable) and returned as json_extract gives it: a
 * boolean as 1/0, an object as its JSON text. Asserts the reference's keys. Fails today: SQLite and D1.
 * IndexedDB passes.
 */
import { describe, it, expect } from "vitest";
import "fake-indexeddb/auto";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { embedded, float } from "../properties/factories.js";
import { field } from "../expressions/values.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { D1Backend, type D1Database, type D1PreparedStatement } from "../backends/sqlite/D1Backend.js";
import type { Backend } from "../core/Backend.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";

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

let idbN = 0;
const engines: Array<[string, () => Backend]> = [
  ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))],
  ["D1", () => new D1Backend(new FakeD1(new DatabaseSync(":memory:")))],
  ["IndexedDB", () => new IndexedDBBackend({ name: `zlv8_${idbN++}` })]
];

async function scenario(backend: Backend, name = "zlv8_emb") {
  const orm = new RepositoryManager({ backend });
  const repo = orm.define({ name, properties: { addr: embedded<{ active: boolean; geo: { x: number } }>(), amount: float() } });
  await orm.ready();
  repo.save(repo.createInstance({ uuid: "1", addr: { active: true, geo: { x: 1 } }, amount: 1 }));
  repo.save(repo.createInstance({ uuid: "2", addr: { active: false, geo: { x: 2 } }, amount: 2 }));
  // A stored null and an absent path are one group (key null), as in the reference.
  repo.save(repo.createInstance({ uuid: "3", addr: { active: null, geo: { x: 1 } } as never, amount: 3 }));
  repo.save(repo.createInstance({ uuid: "4", addr: { geo: { x: 2 } } as never, amount: 4 }));
  await repo.persist();
  const keys = (rows: Array<{ key: unknown }>) => rows.map((r) => JSON.stringify(r.key)).sort();
  return {
    active: keys(await repo.all().groupByExpr(field("addr.active"), (a) => ({ s: a.sum("amount") }))),
    geo: keys(await repo.all().groupByExpr(field("addr.geo"), (a) => ({ s: a.sum("amount") })))
  };
}

describe("L8: group keys over embedded dotted paths", () => {
  for (const [name, open] of engines) {
    it(`groupByExpr(field('addr.active')) and field('addr.geo') [${name}]`, async () => {
      const expected = await scenario(new InMemoryBackend());
      expect(expected).toEqual({ active: ["false", "null", "true"], geo: ['{"x":1}', '{"x":2}'] });
      expect(await scenario(open())).toEqual(expected);
    });
  }
});

// V12: the same keys on every engine, the live ones included.
onEveryEngine(useEngines("zlv8x_"), "V12 groupByExpr over embedded dotted paths", (backend) => scenario(backend, "zlv8x_emb"));
