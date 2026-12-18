/**
 * SQLite runs every write on one connection. `persist` and `upsert` bracket their statements with
 * BEGIN…COMMIT and await between them, so without serialization anything else issued on the same backend
 * in that window shares the open transaction: a second persist or upsert fails and loses its rows, a
 * patch is undone by the other call's ROLLBACK after reporting success, and a read sees uncommitted rows.
 * Each case asserts the reference's answer. D1 (whose persist is one `batch`, here a synchronous fake as
 * the real one is atomic server-side) runs the same cases.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { D1Backend, type D1Database, type D1PreparedStatement } from "../backends/sqlite/D1Backend.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

/** A D1 whose `batch` is atomic (synchronous inside), as the real service is. */
class SyncBatchD1 implements D1Database {
  constructor(private readonly db: InstanceType<typeof DatabaseSync>) {}
  prepare(sql: string): D1PreparedStatement {
    const db = this.db;
    let params: unknown[] = [];
    const stmt: D1PreparedStatement & { runSync(): unknown } = {
      bind: (...p: unknown[]) => ((params = p), stmt),
      all: async <T,>() => ({ results: db.prepare(sql).all(...(params as never[])) as T[] }),
      run: async () => stmt.runSync(),
      runSync: () => ({ success: true, meta: { changes: Number(db.prepare(sql).run(...(params as never[])).changes) } })
    } as never;
    return stmt;
  }
  async batch(statements: D1PreparedStatement[]): Promise<unknown[]> {
    this.db.exec("BEGIN");
    try {
      const out = statements.map((s) => (s as unknown as { runSync(): unknown }).runSync());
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

const engines: Array<[string, () => Backend]> = [
  ["reference", () => new InMemoryBackend()],
  ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))],
  ["D1", () => new D1Backend(new SyncBatchD1(new DatabaseSync(":memory:")))]
];

const all = { type: "all" } as const;
const byUuid = (uuid: string) => ({ type: "compare", property: "uuid", comparator: "=", value: uuid }) as const;
const q = (model: string, where: object) => ({ model, where, order: [], paging: { start: 0 } }) as never;

describe("concurrent writes on one SQLite backend queue instead of interleaving", () => {
  for (const [name, open] of engines) {
    it(`two orm.transaction commits at once both store their rows [${name}]`, async () => {
      const orm = new RepositoryManager({ backend: open() });
      const notes = orm.define({ name: "zlv1_notes", properties: { body: text() } });
      await orm.ready();
      const tx = (prefix: string) =>
        orm.transaction(async (scope) => {
          const r = scope.repository("zlv1_notes") as typeof notes;
          for (let i = 0; i < 50; i++) r.save(r.createInstance({ uuid: `${prefix}${i}`, body: prefix }));
        });
      const results = await Promise.allSettled([tx("a"), tx("b")]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(await notes.all().count()).toBe(100);
    });

    it(`two concurrent upserts on different keys both store [${name}]`, async () => {
      const orm = new RepositoryManager({ backend: open() });
      const notes = orm.define({ name: "zlv1_keys", properties: { body: text({ unique: true }), n: integer() } });
      await orm.ready();
      const results = await Promise.allSettled([notes.upsert(eq("body", "k1"), { set: { n: 1 } }), notes.upsert(eq("body", "k2"), { set: { n: 2 } })]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      expect((await notes.all().list()).map((x) => `${x.body}:${x.n}`).sort()).toEqual(["k1:1", "k2:2"]);
    });

    it(`a second persist issued while the first is writing stores its row [${name}]`, async () => {
      const backend = open();
      await (backend as { registerModel?(m: string, i: unknown[]): Promise<void> }).registerModel?.("zlv1_items", []);
      for (let i = 0; i < 20; i++) backend.save("zlv1_items", { uuid: `a${i}`, n: 0 }, ctx);
      const first = backend.persist(ctx);
      backend.save("zlv1_items", { uuid: "b", n: 0 }, ctx);
      const second = backend.persist(ctx);
      const results = await Promise.allSettled([first, second]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      expect((await backend.query(q("zlv1_items", all), ctx)).length).toBe(21);
    });

    it(`a patch that resolved (and announced n=42) is not rolled back by a failing persist [${name}]`, async () => {
      const backend = open() as Backend & { patch(model: string, uuid: string, ops: object, c: unknown): Promise<void> };
      if (typeof backend.patch !== "function") return; // the in-memory reference has no native patch
      await (backend as { registerModel?(m: string, i: unknown[]): Promise<void> }).registerModel?.("zlv1_items", [
        { name: "code", fields: [{ path: "code" }], unique: true }
      ]);
      backend.save("zlv1_items", { uuid: "p", code: "p", n: 0 }, ctx);
      await backend.persist(ctx);
      const announced: unknown[] = [];
      backend.changes?.((e) => announced.push((e as { record?: { n?: number } }).record?.n), ctx);
      for (let i = 0; i < 20; i++) backend.save("zlv1_items", { uuid: `x${i}`, code: `c${i}`, n: 0 }, ctx);
      backend.save("zlv1_items", { uuid: "dup", code: "p", n: 0 }, ctx); // fails the whole batch
      const persisting = backend.persist(ctx).then(() => "ok", (e: Error) => e.name);
      const patching = backend.patch("zlv1_items", "p", { n: { kind: "set", value: 42 } }, ctx).then(() => "ok", (e: Error) => e.message);
      const [persisted, patched] = await Promise.all([persisting, patching]);
      expect(persisted).toBe("UniqueConstraintError");
      const stored = (await backend.query(q("zlv1_items", byUuid("p")), ctx))[0] as { n: number };
      // The patch reported success: what it wrote must be what is stored.
      if (patched === "ok") expect(stored.n).toBe(42);
      if (announced.includes(42)) expect(stored.n).toBe(42);
    });

    it(`a read during a failing persist sees no uncommitted rows [${name}]`, async () => {
      const backend = open();
      await (backend as { registerModel?(m: string, i: unknown[]): Promise<void> }).registerModel?.("zlv1_items", [
        { name: "code", fields: [{ path: "code" }], unique: true }
      ]);
      backend.save("zlv1_items", { uuid: "p", code: "p" }, ctx);
      await backend.persist(ctx);
      for (let i = 0; i < 20; i++) backend.save("zlv1_items", { uuid: `x${i}`, code: `c${i}` }, ctx);
      backend.save("zlv1_items", { uuid: "dup", code: "p" }, ctx);
      const persisting = backend.persist(ctx).then(() => "ok", (e: Error) => e.name);
      for (let t = 0; t < 10; t++) await Promise.resolve();
      const seen = (await backend.query(q("zlv1_items", all), ctx)).length;
      expect(await persisting).toBe("UniqueConstraintError");
      expect(seen).toBe(1);
    });
  }
});

describe("the SQLite connection queue has no re-entrant deadlock", () => {
  const open = () => new SQLiteBackend(new DatabaseSync(":memory:"));

  it("a transaction that reads inside its callback commits while another transaction commits", async () => {
    const orm = new RepositoryManager({ backend: open() });
    const notes = orm.define({ name: "zlv1_reent", properties: { body: text(), n: integer() } });
    await orm.ready();
    await notes.create({ uuid: "seed", body: "s", n: 0 });
    const tx = (prefix: string) =>
      orm.transaction(async (scope) => {
        const r = scope.repository("zlv1_reent") as typeof notes;
        expect(await notes.all().count()).toBeGreaterThanOrEqual(1); // a read on the outer repository
        for (let i = 0; i < 10; i++) r.save(r.createInstance({ uuid: `${prefix}${i}`, body: prefix, n: 0 }));
        expect(await r.all().count()).toBeGreaterThanOrEqual(1);
      });
    await Promise.all([tx("a"), tx("b")]);
    expect(await notes.all().count()).toBe(21);
  });

  it("a change listener that queries the backend as a persist is announced does not wait on itself", async () => {
    const backend = open();
    await backend.registerModel("zlv1_listen", []);
    const seen: Promise<number>[] = [];
    backend.changes(() => seen.push(backend.count(q("zlv1_listen", all), ctx)), ctx);
    backend.save("zlv1_listen", { uuid: "a" }, ctx);
    backend.save("zlv1_listen", { uuid: "b" }, ctx);
    await backend.persist(ctx);
    expect(await Promise.all(seen)).toEqual([2, 2]);
  });

  it("migrate() runs its DDL and data steps while other work queues on the same backend", async () => {
    const backend = open();
    const orm = new RepositoryManager({ backend });
    const migrating = orm.migrate([
      {
        name: "0001_zlv1",
        up: (m) => {
          m.createModel("zlv1_mig", [{ name: "email", type: "text" }], [{ name: "email", fields: [{ path: "email" }], unique: true }]);
          m.addField("zlv1_mig", "n", "integer", { fill: 7 });
          m.addIndex("zlv1_mig", { name: "n", fields: [{ path: "n" }] });
        }
      }
    ]);
    // A write to another model queues behind (or ahead of) the migration's statements. (A write to the
    // model the migration creates would provision its table first, without the declared columns.)
    backend.save("zlv1_other", { uuid: "w", email: "w@x" }, ctx);
    const [report] = await Promise.all([migrating, backend.persist(ctx)]);
    expect(report.applied).toEqual(["0001_zlv1"]);
    expect((await backend.query(q("zlv1_other", all), ctx)).length).toBe(1);
    backend.save("zlv1_mig", { uuid: "m", email: "m@x", n: 1 }, ctx);
    await backend.persist(ctx);
    expect((await backend.query(q("zlv1_mig", all), ctx)).length).toBe(1);
  });
});
