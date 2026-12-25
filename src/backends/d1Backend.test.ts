/**
 * D1Backend runs the compiling SQLite backend over an *asynchronous*, batch-only driver. The fake D1
 * here is backed by `node:sqlite` but exposes D1's shape (`prepare().bind().all()/run()`, `batch()`,
 * async everywhere), so this proves the async seam round-trips end to end and that `persist` commits
 * through `batch()` — without a real Workers runtime.
 */
import { describe, it, expect, vi } from "vitest";
import { D1Backend, type D1Database } from "./sqlite/D1Backend.js";
import { FakeD1 } from "../testing/fakeD1.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, array, boolean } from "../properties/factories.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { add, eq, field, gt, gte, lte } from "../expressions/index.js";
import { inc, push, addToSet, pull, set } from "../repository/patch.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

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

  it("a write that is answered after a later one doesn't leave the older record with those who serve it", async () => {
    let slowly: Promise<void> | undefined;
    class Slow extends FakeD1 {
      override prepare(sql: string): ReturnType<FakeD1["prepare"]> {
        const statement = super.prepare(sql);
        const all = statement.all.bind(statement);
        statement.all = async <T,>() => {
          const [until, answer] = [slowly, await all<T>()];
          if (sql.startsWith("UPDATE")) (slowly = undefined), await until;
          return answer;
        };
        return statement;
      }
    }
    const backend = new D1Backend(new Slow(new DatabaseSync(":memory:")));
    const define = () => new RepositoryManager({ backend }).define({ name: "Raced", properties: { n: integer(), m: integer() } });
    const [here, others] = [define(), define()];
    await here.create({ uuid: "a", n: 0, m: 0 });
    const [a, b] = [(await here.get("a"))!, (await others.get("a"))!];
    for (const n of [1, 2, 3]) {
      let letGo!: () => void;
      slowly = new Promise((resolve) => (letGo = resolve));
      const first = here.patch("a", { m: n });
      await expect.poll(() => slowly).toBe(undefined);
      if (n === 1) await others.patch("a", { n });
      else if (n === 2) await others.save(Object.assign(b, { n })).persist();
      else await here.save(Object.assign(a, { n })).persist();
      letGo();
      await first;
      for (const its of [here, others]) expect(await its.get("a")).toMatchObject({ n, m: n });
      expect([a, b]).toEqual([await here.get("a"), await others.get("a")]);
    }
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

/**
 * D1 has no interactive transaction: what a backend reads is outside the batch that writes, so a write
 * built on a read loses to a concurrent writer. Each case here races 20 callers (two managers on one
 * database, as two Worker requests are) and holds the result to what a real transaction gives.
 */
describe("D1Backend under concurrent writers", () => {
  const setup = async () => {
    const d1 = new FakeD1(new DatabaseSync(":memory:"));
    const open = async () => {
      const orm = new RepositoryManager({ backend: new D1Backend(d1) });
      const shares = orm.define({ name: "Share", properties: { opened: integer(), used: integer(), ver: integer(), owner: text({ required: false }), seen: array<string>() } });
      await orm.ready();
      return shares;
    };
    const a = await open();
    const b = await open();
    a.save(a.createInstance({ uuid: "s", opened: 0, used: 0, ver: 0, seen: [] }));
    await a.persist();
    return { d1, a, b, open };
  };
  const twenty = <T>(fn: (i: number) => Promise<T>) => Promise.all(Array.from({ length: 20 }, (_, i) => fn(i)));

  it("counts 20 parallel incs as 20", async () => {
    const { a, b } = await setup();
    await twenty((i) => (i % 2 ? a : b).patch("s", { opened: inc(1) }));
    expect((await a.all().filter(eq("uuid", "s")).select({ opened: true }))[0]!.opened).toBe(20);
  });

  it("lets a guarded spend cap through exactly as often as it fits", async () => {
    const { a, b } = await setup();
    // $10 reservations under a $60 cap: 6 fit.
    const won = await twenty((i) => (i % 2 ? a : b).patch("s", { used: inc(10) }, { where: lte("used", 60 - 10) }));
    expect(won.filter(Boolean)).toHaveLength(6);
    expect((await a.all().filter(eq("uuid", "s")).select({ used: true }))[0]!.used).toBe(60);
  });

  it("gives a version-guarded claim to one caller", async () => {
    const { a, b } = await setup();
    const won = await twenty((i) => (i % 2 ? a : b).patch("s", { owner: `w${i}`, ver: 1 }, { where: eq("ver", 0) }));
    expect(won.filter(Boolean)).toHaveLength(1);
  });

  it("applies 20 parallel array pushes (compare-and-set) without losing one", async () => {
    const { a, b } = await setup();
    await twenty((i) => (i % 2 ? a : b).patch("s", { seen: push(`u${i}`) }));
    const [row] = await a.all().filter(eq("uuid", "s")).select({ seen: true });
    expect([...row!.seen].sort()).toEqual(Array.from({ length: 20 }, (_, i) => `u${i}`).sort());
  });

  it("holds a patch it computes itself to its guard, and to what it computes from", async () => {
    const { d1, a, b, open } = await setup();
    /** Another request writes, right after the row was read for the next patch. */
    const meanwhile = (write: () => Promise<unknown>) => {
      const prepare = d1.prepare.bind(d1);
      d1.prepare = (sql: string) => {
        const statement = prepare(sql);
        const all = statement.all.bind(statement);
        if (/^SELECT \*/.test(sql)) {
          d1.prepare = prepare;
          statement.all = (async () => {
            const rows = await all();
            await write();
            return rows;
          }) as typeof statement.all;
        }
        return statement;
      };
    };
    await b.patch("s", { used: 10 });
    meanwhile(() => b.patch("s", { used: 0 }));
    expect(await a.patch("s", { seen: push("vip") }, { where: gte("used", 10) })).toBeNull();
    meanwhile(() => b.patch("s", { used: 20, owner: "b" }));
    expect(await a.patch("s", { ver: set(add(field("used"), 1)) })).toMatchObject({ ver: 21, used: 20, owner: "b" });
    meanwhile(() => b.patch("s", { owner: "c" })); // (nothing the patch goes by)
    expect(await a.patch("s", { seen: push("vip") }, { where: gte("used", 10) })).toMatchObject({ seen: ["vip"], owner: "c" });
    expect(await (await open()).get("s")).toMatchObject({ used: 20, ver: 21, seen: ["vip"], owner: "c" });
  });

  it("refuses all but one racing create({ onConflict: 'fail' }), and reports an ignored one as not inserted", async () => {
    const { open } = await setup();
    // One manager per request, as Worker requests are.
    const requests = await Promise.all(Array.from({ length: 20 }, () => open()));
    const outcomes = await Promise.all(
      requests.map((shares, i) =>
        shares.create({ uuid: "new", opened: i, used: 0, ver: 0, seen: [] }).then(
          (r) => (r.inserted ? "inserted" : "not inserted"),
          (error: Error) => error.name
        )
      )
    );
    expect(outcomes.filter((o) => o === "inserted")).toHaveLength(1);
    expect(new Set(outcomes.filter((o) => o !== "inserted"))).toEqual(new Set(["UniqueConstraintError"]));
    const ignored = await Promise.all(requests.map((shares, i) => shares.create({ uuid: "other", opened: i, used: 0, ver: 0, seen: [] }, { onConflict: "ignore" })));
    expect(ignored.filter((r) => r.inserted)).toHaveLength(1);
    const stored = await requests[0]!.all().filter(eq("uuid", "other")).select({ opened: true });
    expect(stored).toHaveLength(1);
    expect(ignored.findIndex((r) => r.inserted)).toBe(stored[0]!.opened); // the one told it inserted is the one stored
  });
});

describe("D1Backend per request", () => {
  it("fills a portable index for the stored records, leaving an edit made meanwhile its own words", async () => {
    const backend = new D1Backend(new FakeD1(new DatabaseSync(":memory:")));
    const properties = { body: text() };
    const before = new RepositoryManager({ backend }).define({ name: "Doc", properties });
    for (const uuid of ["a", "b", "c"]) await before.create({ uuid, body: `old ${uuid}` });
    const index = { name: "words", fields: ["body"], text: true, portable: true };
    const orm = new RepositoryManager({ backend });
    const docs = orm.define({ name: "Doc", properties, indexes: [index] });
    await orm.ready();
    const live = new RepositoryManager({ backend }).define({ name: "Doc", properties, indexes: [index] });
    const query = vi.spyOn(backend, "query");
    query.mockImplementation(async (...args) => {
      const rows = await D1Backend.prototype.query.apply(backend, args);
      if (args[0].model === "Doc" && args[0].paging.end !== undefined && rows.length === 3) await live.patch("b", { body: set("new") });
      return rows;
    });
    await orm.migrate([{ name: "0001_words", up: (m) => m.addIndex("Doc", index) }]);
    query.mockRestore();
    const words = (await backend.query({ model: "Doc", where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, SYSTEM_CONTEXT)).map((row) => row.__words_body);
    expect(words).toEqual([["", "a", "old"], ["", "new"], ["", "c", "old"]]);
    expect((await docs.all().search("new", { fields: ["body"], index: "words" })).map((hit) => hit.record.uuid)).toEqual(["b"]);
  });

  it("asks nothing about the layout with ensureSchema: false", async () => {
    const d1 = new FakeD1(new DatabaseSync(":memory:"));
    const setup = new RepositoryManager({ backend: new D1Backend(d1) });
    setup.define({ name: "Note", properties: { body: text() } });
    await setup.ready();
    const prepared: string[] = [];
    const counting: D1Database = { prepare: (sql) => (prepared.push(sql), d1.prepare(sql)), batch: (s) => d1.batch(s), exec: (sql) => d1.exec(sql) };
    const orm = new RepositoryManager({ backend: new D1Backend(counting, { ensureSchema: false }) });
    const notes = orm.define({ name: "Note", properties: { body: text() } });
    await orm.ready();
    await notes.all().list();
    expect(prepared.filter((sql) => /pragma_table_info|PRAGMA/i.test(sql))).toEqual([]);
  });

  it("reads a model it wasn't given the fields of as its stored columns", async () => {
    const d1 = new FakeD1(new DatabaseSync(":memory:"));
    const orm = new RepositoryManager({ backend: new D1Backend(d1) });
    const notes = orm.define({ name: "Note", properties: { body: text(), n: integer() } });
    await orm.ready();
    notes.save(notes.createInstance({ uuid: "n1", body: "hello", n: 2 }));
    await notes.persist();
    const bare = new D1Backend(d1);
    const rows = await bare.query({ model: "Note", where: { type: "all" }, order: [], paging: { start: 0 } }, SYSTEM_CONTEXT);
    expect(rows).toEqual([{ uuid: "n1", body: "hello", n: 2 }]);
  });
});
