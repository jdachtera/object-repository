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
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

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
