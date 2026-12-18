/**
 * D1Backend runs the compiling SQLite backend over an *asynchronous*, batch-only driver. The fake D1
 * here is backed by `node:sqlite` but exposes D1's shape (`prepare().bind().all()/run()`, `batch()`,
 * async everywhere), so this proves the async seam round-trips end to end and that `persist` commits
 * through `batch()` — without a real Workers runtime.
 */
import { describe, it, expect, vi } from "vitest";
import { D1Backend, type D1Database, type D1PreparedStatement } from "./sqlite/D1Backend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, array, boolean } from "../properties/factories.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { eq, gt, lte } from "../expressions/index.js";
import { inc, push, addToSet, pull } from "../repository/patch.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

/** A minimal async D1 over node:sqlite — every call returns a Promise; `batch` is one transaction. */
class FakeD1 implements D1Database {
  constructor(private readonly db: InstanceType<typeof DatabaseSync>) {}
  prepare(sql: string): D1PreparedStatement {
    return new FakeStmt(this.db, sql);
  }
  async batch(statements: D1PreparedStatement[]): Promise<unknown[]> {
    this.db.exec("BEGIN");
    try {
      const out: unknown[] = [];
      for (const s of statements) out.push(await s.run());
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
  constructor(private readonly db: InstanceType<typeof DatabaseSync>, private readonly sql: string) {}
  bind(...params: unknown[]): D1PreparedStatement {
    this.params = params;
    return this;
  }
  async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...(this.params as never[])) as T[] };
  }
  async run(): Promise<unknown> {
    const { changes } = this.db.prepare(this.sql).run(...(this.params as never[]));
    // D1's real result shape: the row count lives under `meta`, not at the top level.
    return { success: true, meta: { changes: Number(changes) } };
  }
}

describe("D1Backend (async, batch-based SQLite over a fake D1)", () => {
  it("round-trips the full stack through the async driver", async () => {
    const d1 = new FakeD1(new DatabaseSync(":memory:"));
    const orm = new RepositoryManager({ backend: new D1Backend(d1) });
    const users = orm.define({ name: "User", properties: { name: text(), age: integer() } });

    for (const [name, age] of [["Ann", 30], ["Bo", 40], ["Cy", 20]] as const) {
      users.save(users.createInstance({ name, age }));
    }
    await users.persist();

    expect(await users.all().count()).toBe(3);
    expect((await users.all().filter(gt("age", 25)).sort("age").list()).map((u) => u.name)).toEqual(["Ann", "Bo"]);
    const byAge = await users.all().groupBy("age", (a) => ({ n: a.count() }));
    expect(byAge.find((g) => g.key === 30)!.n).toBe(1);

    // patch (async UPDATE) + re-read
    const ann = (await users.all().filter(eq("name", "Ann")).list())[0]!;
    await users.patch(ann.uuid, { age: inc(1) });
    expect((await users.get(ann.uuid))!.age).toBe(31);

    // remove + persist
    users.remove(ann);
    await users.persist();
    expect(await users.all().count()).toBe(2);
  });

  it("commits writes through D1 batch() (its only atomicity primitive)", async () => {
    const d1 = new FakeD1(new DatabaseSync(":memory:"));
    const batchSpy = vi.spyOn(d1, "batch");
    const orm = new RepositoryManager({ backend: new D1Backend(d1) });
    const items = orm.define({ name: "Item", properties: { label: text() } });

    items.save(items.createInstance({ label: "a" }));
    items.save(items.createInstance({ label: "b" }));
    await items.persist();

    expect(batchSpy).toHaveBeenCalledTimes(1); // one atomic batch, not BEGIN/COMMIT
    expect(batchSpy.mock.calls[0]![0]).toHaveLength(1); // both rows in one multi-row INSERT
    expect(await items.all().count()).toBe(2);
  });

  it("re-saving a uuid updates in place via ON CONFLICT in the batch", async () => {
    const d1 = new FakeD1(new DatabaseSync(":memory:"));
    const orm = new RepositoryManager({ backend: new D1Backend(d1) });
    const items = orm.define({ name: "Doc", properties: { title: text() } });
    const doc = items.createInstance({ title: "v1" });
    items.save(doc);
    await items.persist();
    doc.title = "v2";
    items.save(doc);
    await items.persist();
    expect(await items.all().count()).toBe(1);
    expect((await items.get(doc.uuid))!.title).toBe("v2");
  });

  it("push / addToSet / pull store real JSON arrays, not JSON strings", async () => {
    const d1 = new FakeD1(new DatabaseSync(":memory:"));
    const orm = new RepositoryManager({ backend: new D1Backend(d1) });
    const users = orm.define({ name: "Tagged", properties: { name: text(), tags: array<string>() } });
    const user = users.createInstance({ name: "x", tags: ["a"] });
    users.save(user);
    await users.persist();

    expect((await users.patch(user.uuid, { tags: push("b", "c") }))!.tags).toEqual(["a", "b", "c"]);
    expect((await users.patch(user.uuid, { tags: addToSet("c", "d") }))!.tags).toEqual(["a", "b", "c", "d"]);
    expect((await users.patch(user.uuid, { tags: pull("b") }))!.tags).toEqual(["a", "c", "d"]);
    expect((await users.get(user.uuid))!.tags).toEqual(["a", "c", "d"]);
  });

  it("patchWhere and a conditional patch count the rows they wrote", async () => {
    const d1 = new FakeD1(new DatabaseSync(":memory:"));
    const orm = new RepositoryManager({ backend: new D1Backend(d1) });
    const days = orm.define({ name: "Day", properties: { used: integer() } });
    const a = days.createInstance({ used: 1 });
    days.save(a);
    days.save(days.createInstance({ used: 5 }));
    await days.persist();

    expect(await days.patchWhere(gt("used", 0), { used: inc(1) })).toBe(2);
    expect(await days.patchWhere(gt("used", 100), { used: inc(1) })).toBe(0);
    expect((await days.patch(a.uuid, { used: inc(1) }, { where: lte("used", 2) }))!.used).toBe(3);
    expect(await days.patch(a.uuid, { used: inc(1) }, { where: lte("used", 2) })).toBeNull();
  });

  it("patch, patchWhere and upsert write a boolean, and announce each row they wrote", async () => {
    const backend = new D1Backend(new FakeD1(new DatabaseSync(":memory:")));
    const events: unknown[] = [];
    backend.changes((event) => events.push([event.kind, event.uuid, event.record?.key, event.record?.on]), SYSTEM_CONTEXT);
    const orm = new RepositoryManager({ backend });
    const flags = orm.define({ name: "Flag", properties: { key: integer(), on: boolean() } });
    flags.save(flags.createInstance({ uuid: "a", key: 1, on: true }));
    flags.save(flags.createInstance({ uuid: "b", key: 2, on: true }));
    await flags.persist();
    events.length = 0;

    expect((await flags.patch("a", { on: false }))!.on).toBe(false);
    expect(await flags.patchWhere(eq("key", 2), { on: false })).toBe(1);
    expect((await flags.upsert(eq("key", 2), { set: { on: true } })).on).toBe(true);
    expect((await flags.upsert(eq("key", 3), { set: { on: false }, setOnInsert: { key: 3 } })).on).toBe(false);
    const inserted = (await flags.all().filter(eq("key", 3)).list())[0]!.uuid;
    expect(events).toEqual([
      ["saved", "a", 1, false],
      ["saved", "b", 2, false],
      ["saved", "b", 2, true],
      ["saved", inserted, 3, false]
    ]);
  });

  it("insert-only create reports inserted from batch meta.changes", async () => {
    const orm = new RepositoryManager({ backend: new D1Backend(new FakeD1(new DatabaseSync(":memory:"))) });
    const users = orm.define({ name: "User", properties: { name: text() } });
    expect((await users.create({ uuid: "u1", name: "first" }, { onConflict: "ignore" })).inserted).toBe(true);
    expect((await users.create({ uuid: "u1", name: "second" }, { onConflict: "ignore" })).inserted).toBe(false);
    expect((await users.get("u1"))!.name).toBe("first");
    await expect(users.create({ uuid: "u1", name: "third" })).rejects.toThrow();
  });
});
