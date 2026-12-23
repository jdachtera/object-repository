import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { text, integer } from "../properties/factories.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import type { Backend } from "../core/Backend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

function runSuite(name: string, makeBackend: () => Backend) {
  const setup = () => {
    const orm = new RepositoryManager({ backend: makeBackend() });
    return orm.define({ name: "Counter", properties: { label: text(), n: integer() } });
  };

  describe(`create() on ${name}`, () => {
    it("inserts a new record", async () => {
      const counters = setup();
      const { inserted, instance } = await counters.create({ uuid: "c1", label: "a", n: 1 });
      expect(inserted).toBe(true);
      expect(instance.uuid).toBe("c1");
      expect((await counters.get("c1"))!.n).toBe(1);
    });

    it("onConflict ignore leaves the existing record untouched", async () => {
      const counters = setup();
      await counters.create({ uuid: "c1", label: "first", n: 1 });
      const second = await counters.create({ uuid: "c1", label: "second", n: 2 }, { onConflict: "ignore" });
      expect(second.inserted).toBe(false);
      const fresh = await counters.all().list();
      expect(fresh).toHaveLength(1);
      expect(fresh[0]!.label).toBe("first");
    });

    it("onConflict fail (the default) throws and keeps the existing record", async () => {
      const counters = setup();
      await counters.create({ uuid: "c1", label: "first", n: 1 });
      await expect(counters.create({ uuid: "c1", label: "second", n: 2 })).rejects.toThrow();
      expect((await counters.all().list()).map((c) => c.label)).toEqual(["first"]);
      // the failed insert must not leave a phantom instance in the identity cache
      expect((await counters.get("c1"))!.label).toBe("first");
    });

    it("onConflict fail throws a UniqueConstraintError on every backend", async () => {
      const counters = setup();
      await counters.create({ uuid: "c1", label: "first", n: 1 });
      const err = await counters.create({ uuid: "c1", label: "second", n: 2 }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UniqueConstraintError);
    });

    it("a failed queueCreate batch does not poison the cache", async () => {
      const counters = setup();
      await counters.create({ uuid: "c1", label: "first", n: 1 });
      counters.queueCreate({ uuid: "c1", label: "second", n: 2 });
      await expect(counters.persist()).rejects.toThrow();
      expect((await counters.get("c1"))!.label).toBe("first");
    });

    it("works inside a persist batch: ignored inserts do not affect their neighbours", async () => {
      const counters = setup();
      await counters.create({ uuid: "dup", label: "kept", n: 0 });
      counters.queueCreate({ uuid: "dup", label: "lost", n: 9 }, { onConflict: "ignore" });
      counters.queueCreate({ uuid: "new", label: "added", n: 1 }, { onConflict: "ignore" });
      await counters.persist();
      const rows = await counters.all().sort("uuid").list();
      expect(rows.map((r) => [r.uuid, r.label])).toEqual([["dup", "kept"], ["new", "added"]]);
    });

    it("a failing insert aborts the whole batch", async () => {
      const counters = setup();
      await counters.create({ uuid: "dup", label: "kept", n: 0 });
      counters.queueCreate({ uuid: "ok", label: "x", n: 1 });
      counters.queueCreate({ uuid: "dup", label: "y", n: 2 }, { onConflict: "fail" });
      await expect(counters.persist()).rejects.toThrow();
      expect((await counters.all().list()).map((r) => r.uuid)).toEqual(["dup"]);
    });

    it("stores the data as they are given, though the caller goes on with the object", async () => {
      const counters = setup();
      const data = { label: "", n: 0 };
      const creating = [1, 2, 3].map((n) => counters.create(Object.assign(data, { label: `r${n}`, n })));
      data.label = "later";
      await Promise.all(creating);
      expect((await counters.all().sort("n").list()).map((r) => [r.label, r.n])).toEqual([["r1", 1], ["r2", 2], ["r3", 3]]);
    });

    it("repeated ignore-creates of one uuid insert exactly once", async () => {
      const counters = setup();
      const results = [];
      for (let i = 0; i < 5; i++) results.push(await counters.create({ uuid: "once", label: `r${i}`, n: i }, { onConflict: "ignore" }));
      expect(results.map((r) => r.inserted)).toEqual([true, false, false, false, false]);
      expect(await counters.all().count()).toBe(1);
    });
  });
}

runSuite("InMemoryBackend", () => new InMemoryBackend());
runSuite("SQLiteBackend", () => new SQLiteBackend(new DatabaseSync(":memory:")));
// PolicyBackend holds writes until persist (to check the stored row): the insert mode must ride along.
runSuite("PolicyBackend(InMemoryBackend)", () => new PolicyBackend(new InMemoryBackend(), { read: () => null, write: () => true }));

it("an insert names no changed fields, though a record of its uuid was known: the store is to write all of it", async () => {
  const store = new InMemoryBackend();
  const sent: unknown[] = [];
  const save = store.save.bind(store);
  store.save = (model, record, ctx, dirty, insert) => {
    sent.push([dirty, insert]);
    save(model, record, ctx, dirty, insert);
  };
  const counters = new RepositoryManager({ backend: store }).define({ name: "Counter", properties: { label: text(), n: integer() } });
  await counters.create({ uuid: "c1", label: "first", n: 1 });
  await counters.create({ uuid: "c1", label: "second", n: 1 }, { onConflict: "ignore" });
  expect(sent).toEqual([[undefined, "fail"], [undefined, "ignore"]]);
});
