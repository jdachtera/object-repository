/**
 * L4 (verified): SQLite/D1 compile date parts and dateToString as `strftime(fmt, (x) / 1000, 'unixepoch')`.
 * The integer division truncates toward zero, so a pre-1970 instant with a non-zero millisecond part
 * lands one second late: 1969-12-31T23:59:59.999Z reads as 1970-01-01 00:00:00. Asserts the reference's
 * answer. Fails today: SQLite and D1. IndexedDB passes.
 */
import { describe, it, expect } from "vitest";
import "fake-indexeddb/auto";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, date } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { field, year, datePart, dateToString } from "../expressions/values.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { D1Backend, type D1Database, type D1PreparedStatement } from "../backends/sqlite/D1Backend.js";
import type { Backend } from "../core/Backend.js";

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
  ["IndexedDB", () => new IndexedDBBackend({ name: `zlv4_${idbN++}` })]
];

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const repo = orm.define({ name: "zlv4_events", properties: { at: date(), s: integer() } });
  await orm.ready();
  repo.save(repo.createInstance({ uuid: "a", at: new Date(-1), s: 0 })); // 1969-12-31T23:59:59.999Z
  repo.save(repo.createInstance({ uuid: "b", at: new Date(-1500), s: 0 })); // 1969-12-31T23:59:58.500Z
  await repo.persist();
  const byYear = (await repo.all().groupByExpr(year(field("at")), (a) => ({ n: a.count() }))).map((g) => `${g.key}:${g.n}`).sort();
  const in1969 = (await repo.all().filter(eq(year(field("at")), 1969)).list()).map((r) => r.uuid).sort();
  const strings = (await repo.all().groupByExpr(dateToString(field("at"), "%Y-%m-%d %H:%M:%S"), (a) => ({ n: a.count() }))).map((g) => String(g.key)).sort();
  await repo.patchWhere(eq("uuid", "b"), { s: datePart("second", field("at")) });
  const fresh = new RepositoryManager({ backend });
  const check = fresh.define({ name: "zlv4_events", properties: { at: date(), s: integer() } });
  await fresh.ready();
  return { byYear, in1969, strings, secondOfB: (await check.get("b"))?.s };
}

describe("L4: date parts of a pre-1970 instant with milliseconds", () => {
  for (const [name, open] of engines) {
    it(`year / dateToString / second of -1 ms and -1500 ms [${name}]`, async () => {
      const expected = await scenario(new InMemoryBackend());
      expect(expected).toEqual({ byYear: ["1969:2"], in1969: ["a", "b"], strings: ["1969-12-31 23:59:58", "1969-12-31 23:59:59"], secondOfB: 58 });
      expect(await scenario(open())).toEqual(expected);
    });
  }
});
