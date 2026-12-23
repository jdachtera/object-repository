import type { D1Database, D1PreparedStatement } from "../backends/sqlite/D1Backend.js";

type DatabaseSync = InstanceType<(typeof import("node:sqlite"))["DatabaseSync"]>;

/** A minimal async D1 over node:sqlite — every call returns a Promise; `batch` is one transaction. */
export class FakeD1 implements D1Database {
  constructor(private readonly db: DatabaseSync) {}
  prepare(sql: string): D1PreparedStatement {
    return new FakeStmt(this.db, sql);
  }
  async batch(statements: D1PreparedStatement[]): Promise<unknown[]> {
    // One transaction, run without yielding: as on D1, no other statement lands inside a batch.
    this.db.exec("BEGIN");
    try {
      const out = statements.map((s) => (s as FakeStmt).runNow());
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  async exec(sql: string): Promise<unknown> {
    this.db.exec(sql);
    return { count: 0 };
  }
}

class FakeStmt implements D1PreparedStatement {
  private params: unknown[] = [];
  constructor(private readonly db: DatabaseSync, private readonly sql: string) {}
  bind(...params: unknown[]): D1PreparedStatement {
    this.params = params;
    return this;
  }
  async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...(this.params as never[])) as T[] };
  }
  async run(): Promise<unknown> {
    return this.runNow();
  }
  runNow(): unknown {
    // D1's real result shape: a `RETURNING` statement's rows under `results`, the row count under `meta`.
    if (/\bRETURNING\b/i.test(this.sql)) {
      const results = this.db.prepare(this.sql).all(...(this.params as never[]));
      return { success: true, results, meta: { changes: results.length } };
    }
    const { changes } = this.db.prepare(this.sql).run(...(this.params as never[]));
    return { success: true, results: [], meta: { changes: Number(changes) } };
  }
}
