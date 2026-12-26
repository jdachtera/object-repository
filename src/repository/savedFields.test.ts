/**
 * A save writes the fields that changed on the instance, and no other: what else has been written of the record since,
 * by a `patch()` made before the save was flushed or by another process, stays, and the instance and the caches show
 * it. That goes for the stores that keep whole records (in memory, IndexedDB) as for those that set single fields.
 */
import { describe, it, expect } from "vitest";
import { useEngines, onEveryEngine, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { decimal, embedded, integer, text } from "../properties/factories.js";
import { eq, gt } from "../expressions/builders.js";
import { inc, set } from "./patch.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import { SYSTEM_CONTEXT as ctx, type Context, type JsonObject } from "../core/types.js";
import { isTransactional, type Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const engines = useEngines("sfi_");
withD1(engines);
withReplicaSet(engines);

async function open(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({
    name: "sfi_item",
    properties: {
      tag: text(),
      n: integer(),
      price: decimal({ scale: 1 }),
      place: text(),
      shelf: integer(),
      info: embedded<{ a: number; b?: number }>()
    },
    indexes: [{ name: "spot", fields: ["place", "shelf"], unique: true }]
  });
  await orm.ready();
  return { orm, items };
}

/** `backend` as a process sees it that hears nothing of the others' writes. */
const alone = (backend: Backend): Backend =>
  new Proxy(backend, {
    get(target, name) {
      if (name === "changes") return () => () => {};
      const value = Reflect.get(target, name, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });

const stored = async (backend: Backend, uuid = "a") => {
  const [row] = await backend.query({ model: "sfi_item", where: eq("uuid", uuid).serialize(), order: [], paging: { start: 0 } }, ctx);
  return row && [row.tag, row.n, row.place, row.shelf, row.info];
};

describe("a patch() between a save() and the flush of it", () => {
  onEveryEngine(engines, "stays, on the instance and in the caches too", async (backend) => {
    const { items } = await open(backend);
    const item = items.createInstance({ uuid: "a", tag: "one", n: 1, price: "1.0", place: "p", shelf: 1, info: { a: 1 } });
    await items.save(item).persist();
    expect((await items.all().filter(gt("n", 3)).list()).length).toBe(0);
    item.tag = "two";
    items.save(item);
    await items.patch("a", { n: inc(1) }); // by the store itself
    await items.patch("a", { price: inc("0.5") }); // computed here
    await items.patchWhere(eq("uuid", "a"), { n: inc(2), info: set({ a: 2 }) });
    await items.persist();
    const seen = [item.tag, item.n, item.price, item.info];
    expect(seen).toEqual(["two", 4, "1.5", { a: 2 }]);
    expect(await items.get("a")).toBe(item);
    expect((await items.all().filter(gt("n", 3)).list())).toEqual([item]);
    // And it isn't taken for an edit.
    await items.save(item).persist();
    return { seen, stored: await stored(backend) };
  });
});

describe("a patch() of a record whose save waits", () => {
  onEveryEngine(engines, "leaves the instance that is saved the record's one", async (backend) => {
    const { items } = await open(alone(backend));
    const others = (await open(backend)).items;
    const values = { tag: "one", n: 5, price: "1.0", place: "p", info: { a: 1 } };
    for (const [i, returning] of [false, true].entries()) {
      const [uuid, taken] = [`new${i}`, `taken${i}`];
      const item = items.createInstance({ ...values, uuid, shelf: i });
      items.save(item);
      const patch = (id: string) => (returning ? items.patch(id, { n: inc(1) }, { returning }) : items.patch(id, { n: inc(1) }));
      expect(await patch(uuid)).toBeNull(); // it isn't stored yet
      expect(await items.get(uuid)).toBe(item); // (told that there is none, an application would make it again, and store that)
      // Nor may it be another's record by then.
      const own = items.createInstance({ ...values, uuid: taken, shelf: 10 + i });
      items.save(own);
      await others.create({ ...values, uuid: taken, n: 1, shelf: 20 + i });
      expect(await patch(taken)).not.toBeNull();
      expect(await items.get(taken)).toBe(own);
      await items.persist();
      expect([(await stored(backend, uuid))![1], (await stored(backend, taken))![1]]).toEqual([5, 5]);
    }
    return null;
  });

  onEveryEngine(engines, "in a transaction brings it up to what is patched", async (backend) => {
    const { orm, items } = await open(backend);
    const values = { tag: "one", n: 0, price: "1.0", place: "p", info: { a: 1 } };
    await items.create({ ...values, uuid: "old", shelf: 0 });
    for (const [i, uuid] of ["old", "new"].entries()) {
      await orm.transaction(async (tx) => {
        const mine = tx.repository<typeof items>("sfi_item");
        const item = (await mine.get(uuid)) ?? mine.createInstance({ ...values, uuid, shelf: i });
        item.n = 5;
        await mine.save(item).persist();
        item.tag = "edit";
        await mine.patch(uuid, { n: inc(1) });
        expect((await mine.patch(uuid, { n: inc(1) }, { returning: true }))!.after.n).toBe(7);
        await mine.patchWhere(eq("uuid", uuid), { n: inc(1) });
        expect([item.n, item.tag, (await mine.get(uuid)) === item]).toEqual([8, "edit", true]);
        await mine.save(item).persist(); // the edit alone
      });
      expect((await stored(backend, uuid))!.slice(0, 2)).toEqual(["edit", 8]);
      expect((await items.get(uuid))!.n).toBe(8);
    }
    return null;
  });
});

describe("a patch() while a save of the record is on its way", () => {
  onEveryEngine(engines, "stays for everybody who holds the record, whoever saves it, in a transaction too", async (backend) => {
    const { orm, items } = await open(backend);
    const others = (await open(backend)).items;
    const item = items.createInstance({ uuid: "a", tag: "one", n: 1, place: "p", shelf: 1 });
    await items.save(item).persist();
    const theirs = (await others.get("a"))!;
    const seen: unknown[] = [];
    const see = async () => seen.push([item.tag, item.n, theirs.tag, theirs.n, (await others.get("a"))?.n, (await stored(backend))![1]]);
    item.tag = "two";
    items.save(item);
    await others.patch("a", { n: inc(1) });
    await items.persist();
    await see();
    // The other way round: whoever hears of it needn't have made either.
    theirs.tag = "three";
    others.save(theirs);
    await others.patch("a", { n: inc(1) });
    await others.persist();
    await see();
    if (!isTransactional(backend) || !backend.capabilities.transactions) {
      await orm.transaction(async (tx) => {
        const own = (await tx.repository<typeof items>("sfi_item").get("a"))!;
        own.tag = "four";
        tx.repository<typeof items>("sfi_item").save(own);
        await others.patch("a", { n: inc(1) }); // (another manager's: no part of this transaction)
      });
      await see();
    }
    const all = [["two", 2, "two", 2, 2, 2], ["three", 3, "three", 3, 3, 3], ["four", 4, "four", 4, 4, 4]];
    expect(seen).toEqual(all.slice(0, seen.length));
    return null;
  });
});

it("nobody hears of a field that is hidden from them, though the one who saves the record knows of it", async () => {
  const hide = (_model: string, { identity }: Context) => (identity ? ["n"] : []);
  const policed = new PolicyBackend(new SQLiteBackend(new DatabaseSync(":memory:")), { hide });
  const { items } = await open(policed);
  const theirs = new RepositoryManager({ backend: policed, context: { identity: { id: "user" } } });
  const seen = theirs.define({ name: "sfi_item", properties: { tag: text(), n: integer() } });
  const item = items.createInstance({ uuid: "a", tag: "one", place: "p", shelf: 1 });
  await items.save(item).persist();
  const held = (await seen.get("a"))!;
  item.tag = "two";
  items.save(item);
  await items.patch("a", { n: set(5) });
  await items.persist();
  expect([item.tag, item.n, held.tag, held.n, (await seen.get("a"))?.n]).toEqual(["two", 5, "two", undefined, undefined]);
});

describe("a patch() through a layer that reads the record and saves it", () => {
  onEveryEngine(engines, "leaves the instance with what was saved just before it", async (backend) => {
    const { items } = await open(new HooksBackend(backend, {}));
    const item = items.createInstance({ uuid: "a", tag: "one", n: 1, place: "p", shelf: 1 });
    await items.save(item).persist();
    item.tag = "two";
    items.save(item);
    await items.patch("a", { n: inc(1) });
    const seen = [item.tag, item.n, (await items.get("a"))?.tag, (await stored(backend))![0]];
    expect(seen).toEqual(["two", 2, "two", "two"]);
    return seen;
  });
});

describe("a field another process has changed since the record was read", () => {
  onEveryEngine(engines, "stays when another one is saved", async (backend) => {
    const { items } = await open(alone(backend));
    const others = (await open(alone(backend))).items;
    await items.save(items.createInstance({ uuid: "a", tag: "one", n: 1, place: "p", shelf: 1, info: { a: 1 } })).persist();
    const mine = (await items.get("a"))!;
    const theirs = (await others.get("a"))!;
    Object.assign(theirs, { n: 7, info: { a: 9 } });
    await others.save(theirs).persist();
    mine.tag = "two";
    await items.save(mine).persist();
    // Of one saved twice in a flush, each of the fields either save changed.
    mine.tag = "three";
    items.save(mine);
    mine.place = undefined as never;
    await items.save(mine).persist();
    const out = await stored(backend);
    expect([...out!.slice(0, 2), out![2] ?? null, ...out!.slice(3)]).toEqual(["three", 7, null, 1, { a: 9 }]);
    return [out![0], out![1], out![2] ?? null, out![3], out![4]];
  });

  onEveryEngine(engines, "counts for a unique index together with the one that is saved", async (backend) => {
    const { items } = await open(alone(backend));
    const others = (await open(alone(backend))).items;
    items.save(items.createInstance({ uuid: "a", place: "p", shelf: 1 })).save(items.createInstance({ uuid: "b", place: "q", shelf: 2 }));
    await items.persist();
    const mine = (await items.get("a"))!;
    const theirs = (await others.get("a"))!;
    theirs.shelf = 2;
    await others.save(theirs).persist();
    mine.place = "q"; // with their shelf, that is where "b" is
    await expect(items.save(mine).persist()).rejects.toBeInstanceOf(UniqueConstraintError);
    return stored(backend);
  });
});

it("two tabs over one IndexedDB keep each other's changes", async () => {
  const tab = async () => (await open(new IndexedDBBackend({ name: "sfi_tabs" }))).items;
  const [one, two] = [await tab(), await tab()];
  await one.create({ uuid: "a", tag: "one", n: 1, place: "p", shelf: 1 });
  const [mine, theirs] = [(await one.get("a"))!, (await two.get("a"))!];
  theirs.n = 2;
  await two.save(theirs).persist();
  const told: JsonObject[] = [];
  mine.tag = "two";
  await one.save(mine).persist();
  told.push({ tag: mine.tag, n: mine.n });
  const third = (await (await tab()).get("a"))!;
  expect([third.tag, third.n, told[0]]).toEqual(["two", 2, { tag: "two", n: 2 }]); // read for the write, and so known now
});

/** `backend`, whose flushes take as long as `waits` says, one after the other. */
const slowly = (backend: Backend, waits: Array<number | Promise<void>>): Backend =>
  new Proxy(backend, {
    get(target, name) {
      if (name === "persist") {
        return async (context: Context) => {
          const taken = target.takePending!()!;
          const wait = waits.shift() ?? 0;
          await (typeof wait === "number" ? new Promise((resolve) => setTimeout(resolve, wait)) : wait);
          const since = target.takePending!()!;
          target.restorePending!(taken);
          const flushing = target.persist(context);
          target.restorePending!(since);
          return flushing;
        };
      }
      const value = Reflect.get(target, name, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });

describe("several saves of one record that meet in one flush", () => {
  onEveryEngine(engines, "each write the fields they changed, whoever made them", async (backend) => {
    const [mine, theirs, thirds] = [(await open(backend)).items, (await open(backend)).items, (await open(backend)).items];
    await mine.save(mine.createInstance({ uuid: "a", tag: "one", n: 1, place: "p", shelf: 1 })).persist();
    const [a, b, c] = [(await mine.get("a"))!, (await theirs.get("a"))!, (await thirds.get("a"))!];
    a.n = 2;
    mine.save(a);
    b.tag = "two";
    theirs.save(b);
    c.shelf = 3;
    thirds.save(c);
    await theirs.persist();
    const seen = [await stored(backend), ...[a, b, c].map((item) => [item.tag, item.n, item.place, item.shelf, null])];
    expect(seen.map((item) => item!.slice(0, 4))).toEqual([0, 1, 2, 3].map(() => ["two", 2, "p", 3]));
    return seen[0];
  });
});

describe("a save of an instance that doesn't show what is queued of the record", () => {
  onEveryEngine(engines, "writes what changed on it, and not the rest as it was before", async (backend) => {
    const waits: number[] = [];
    const { items } = await open(slowly(backend, waits));
    for (const uuid of ["a", "b"]) items.save(items.createInstance({ uuid, tag: "one", n: 1, place: uuid, shelf: 1 }));
    await items.persist();
    const first = (await items.get("a"))!;
    first.n = 2;
    items.save(first).save(items.createInstance({ uuid: "c", place: "b", shelf: 1 })); // refused: the spot is taken
    waits.push(10);
    const refused = items.persist();
    first.n = 3;
    items.save(first); // before that is known
    await expect(refused).rejects.toThrow(UniqueConstraintError);
    const again = (await items.get("a"))!; // read anew, for the one that was refused is given up
    again.tag = "two";
    await items.save(again).persist();
    expect([(await stored(backend))!.slice(0, 4), again.n]).toEqual([["two", 3, "a", 1], 3]);
    // The instance saved can be set back all the same.
    again.n = 4;
    items.save(again);
    again.n = 3;
    await items.save(again).persist();
    return (await stored(backend))!.slice(0, 4);
  }, undefined, { "Postgres (pg-mem)": "pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation)" });

  onEveryEngine(engines, "nor what it has taken from somebody else's write since", async (backend) => {
    const waits: number[] = [];
    const slow = slowly(backend, waits);
    const [{ items }, { items: others }] = [await open(slow), await open(slow)];
    await items.save(items.createInstance({ uuid: "a", tag: "one", n: 0, place: "a", shelf: 1 })).persist();
    const [mine, theirs] = [(await items.get("a"))!, (await others.get("a"))!];
    mine.n = 1;
    waits.push(5, 40);
    const first = items.save(mine).persist();
    mine.shelf = 2;
    const second = items.save(mine).persist(); // names n, too, for it isn't known to be stored yet
    await first;
    theirs.n = 7;
    waits.push(0);
    await others.save(theirs).persist();
    mine.tag = "two"; // (n shows 7 here: that is none of this one's doing)
    const third = items.save(mine).persist();
    await second; // stores n = 1 once more
    const between = await others.patch("a", { n: set(9) });
    await third;
    const n = (await stored(backend))![1];
    expect([between!.n, n]).toEqual([9, 9]);
    return n;
  });
});

describe("a field patched there and back while a save of the record is on its way", () => {
  onEveryEngine(engines, "is held as it is stored", async (backend) => {
    const waits: Array<number | Promise<void>> = [];
    const slow = slowly(backend, waits);
    const [{ items }, { items: others }] = [await open(slow), await open(slow)];
    const item = items.createInstance({ uuid: "a", tag: "open", n: 0, place: "p", shelf: 1 });
    await items.save(item).persist();
    const theirs = (await others.get("a"))!;
    const seen: unknown[] = [];
    const see = async (call: Promise<unknown>) => {
      seen.push([item.tag, theirs.tag, (await stored(backend))![0]]);
      await call;
      seen.push([item.tag, item.n, theirs.tag, theirs.n, ...(await stored(backend))!.slice(0, 2)]);
    };
    // (Until the others are done, however long they take: of writes that overlap, pg-mem may answer the earlier one last.)
    let written = () => {};
    item.n = 1;
    waits.push(new Promise((resolve) => (written = resolve)));
    const saving = items.save(item).persist();
    await items.patch("a", { tag: set("shut") });
    await items.patch("a", { tag: set("open") });
    setTimeout(written);
    await see(saving);
    // By a save of somebody else's, likewise.
    item.n = 2;
    waits.push(new Promise((resolve) => (written = resolve)), 0, 0);
    const again = items.save(item).persist();
    for (const tag of ["shut", "open"]) {
      theirs.tag = tag;
      await others.save(theirs).persist();
    }
    setTimeout(written);
    await see(again);
    const open3 = ["open", "open", "open"];
    expect(seen).toEqual([open3, ["open", 1, "open", 1, "open", 1], open3, ["open", 2, "open", 2, "open", 2]]);
    return seen;
  });
});
