/**
 * A store that can't be opened for a while: IndexedDB, whose upgrade another tab keeps waiting. A flush it couldn't
 * begin is told to have failed. What a `persist()` was to store stays queued for the next one, which the error invites;
 * a write that is stored at once is the caller's to make again, and mustn't turn up later (or be made twice).
 */
import { describe, it, expect } from "vitest";
import "fake-indexeddb/auto";
import { RepositoryManager } from "./RepositoryManager.js";
import { date, decimal, integer, relationToOne, text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { inc, set } from "./patch.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { multiWriteBackend } from "../backends/decorators/MultiWriteBackend.js";
import { observe } from "../backends/decorators/ObservabilityBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import type { Backend } from "../core/Backend.js";

const layers: Record<string, (store: Backend) => Backend> = {
  "the store itself": (store) => store,
  "a PolicyBackend": (store) => new PolicyBackend(store, {}),
  "a HooksBackend, observed": (store) => observe(new HooksBackend(store, { beforeSave: () => {} })),
  "a SyncBackend": (store) => new SyncBackend({ local: store, remote: new InMemorySyncTarget() }),
  "a multiWriteBackend": (store) => multiWriteBackend({ primary: store, secondaries: [new InMemoryBackend()] })
};

type Ref = { uuid: string };
const define = (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  return {
    items: orm.define({ name: "Item", properties: { name: text(), n: integer(), price: decimal({ scale: 1 }) } }),
    notes: orm.define({ name: "Note", properties: { line: text() }, softDelete: true }),
    parts: orm.define({ name: "Part", properties: { item: relationToOne<Ref>({ model: "Item", onDelete: "cascade" }) } })
  };
};

let databases = 0;
/** Two items, a part of the first and a removed note in a database that `down` keeps from being opened, or opened again. */
async function open(over: (store: Backend) => Backend) {
  let isDown = false;
  let afterNextRead = false;
  const factory = {
    open: (...args: [string, number?]) => {
      if (isDown) throw new Error("another tab has it");
      return indexedDB.open(...args);
    }
  } as unknown as IDBFactory;
  class Store extends IndexedDBBackend {
    override async queryUuids(...args: Parameters<IndexedDBBackend["queryUuids"]>) {
      const uuids = await super.queryUuids(...args);
      if (afterNextRead) down();
      return uuids;
    }
  }
  const name = `blocked-${databases++}`;
  const store = new Store({ name, factory });
  const down = () => {
    store.close();
    isDown = true;
    afterNextRead = false;
  };
  const { items, notes, parts } = define(over(store));
  const [a, b] = ["a", "b"].map((uuid) => items.createInstance({ uuid, name: uuid, n: 1, price: "1.0" }));
  items.save(a!).save(b!);
  parts.save(parts.createInstance({ uuid: "p", item: a }));
  notes.remove(notes.createInstance({ uuid: "n", line: "" }));
  await items.persist();
  /** The models as another tab has them. */
  const theirs = () => define(over(new IndexedDBBackend({ name })));
  const stored = async () => {
    const { items, notes, parts } = theirs();
    return {
      items: (await items.all().sort("uuid").list()).map((item) => `${item.uuid} ${item.name} ${item.n} ${item.price}`),
      parts: (await parts.all().list()).map((part) => part.item?.uuid),
      notes: await notes.all().count()
    };
  };
  const downAfterNextRead = () => void (afterNextRead = true);
  return { items, notes, parts, theirs, stored, down, downAfterNextRead, up: () => void (isDown = false) };
}

const failure = (call: Promise<unknown>) => call.then(() => "none", (error: Error) => error.message);
const seeded = ["a a 1 1.0", "b b 1 1.0"];

for (const [layer, over] of Object.entries(layers)) {
  describe(`through ${layer}`, () => {
    it("a write that is stored at once isn't stored later when it has failed, and can be made again", async () => {
      const { items, notes, stored, down, up } = await open(over);
      const row = { set: { name: "c", n: 1, price: "1.0" } };
      const writes: Record<string, () => Promise<unknown>> = {
        // (A multiWriteBackend has no create().)
        create: () => (layer === "a multiWriteBackend" ? items.upsert(eq("uuid", "c"), row) : items.create({ uuid: "c", ...row.set })),
        upsert: () => items.upsert(eq("uuid", "d"), { set: { name: "d", n: 1, price: "1.0" } }),
        patch: () => items.patch("a", { price: inc("1.5") }),
        patchWhere: () => items.patchWhere(eq("uuid", "b"), { price: inc("1.5"), name: set("bb") }),
        restore: () => notes.restore("n")
      };
      const failed: Record<string, string> = {};
      for (const [name, write] of Object.entries(writes)) {
        down();
        failed[name] = await failure(write());
        up();
        items.save(items.createInstance({ uuid: "x", name, n: 1, price: "1.0" }));
        await items.persist();
      }
      expect(failed).toEqual(Object.fromEntries(Object.keys(writes).map((name) => [name, "another tab has it"])));
      expect(await stored()).toEqual({ items: [...seeded, "x restore 1 1.0"], parts: ["a"], notes: 0 });
      for (const write of Object.values(writes)) await write();
      const made = ["a a 1 2.5", "b bb 1 2.5", "c c 1 1.0", "d d 1 1.0", "x restore 1 1.0"];
      expect(await stored()).toEqual({ items: made, parts: ["a"], notes: 1 });
    });

    it("what a persist() was to store waits for the next one, which tells what becomes of it", async () => {
      const { items, stored, down, up } = await open(over);
      const save = (uuid: string) => items.save(items.createInstance({ uuid, name: uuid, n: 1, price: "1.0" }));
      down();
      save("c");
      expect(await failure(items.persist())).toBe("another tab has it");
      save("d");
      const upserting = items.upsert(eq("uuid", "x"), { set: { name: "x" } }); // "c" and "d" go ahead of it
      expect(await failure(upserting)).toBe("another tab has it");
      expect(await failure(items.persist())).toBe("another tab has it");
      up();
      save("e");
      await items.persist();
      expect((await stored()).items).toEqual([...seeded, "c c 1 1.0", "d d 1 1.0", "e e 1 1.0"]);
    });

    it("a removal waits with what hangs on it, which is worked out again", async () => {
      for (const moment of ["down", "downAfterNextRead"] as const) {
        const { items, theirs, stored, up, ...store } = await open(over);
        store[moment]();
        items.remove((await items.get("a"))!);
        items.save(items.createInstance({ uuid: "c", name: "c", n: 1, price: "1.0" }));
        expect(await failure(items.persist())).toBe("another tab has it");
        up();
        // Another tab has moved the part on meanwhile.
        const other = theirs();
        const part = (await other.parts.get("p"))!;
        part.item = (await other.items.get("b"))!;
        await other.parts.save(part).persist();
        await items.persist();
        expect(await stored()).toEqual({ items: ["b b 1 1.0", "c c 1 1.0"], parts: ["b"], notes: 0 });
      }
    });
  });
}

describe("through a multiWriteBackend", () => {
  it("what waited for the primary reaches the secondary with it", async () => {
    const second = new InMemoryBackend();
    const { items, down, up } = await open((store) => multiWriteBackend({ primary: store, secondaries: [second] }));
    down();
    items.save(items.createInstance({ uuid: "c", name: "c", n: 1, price: "1.0" }));
    expect(await failure(items.persist())).toBe("another tab has it");
    up();
    await items.persist();
    expect((await define(second).items.all().sort("uuid").list()).map((item) => item.uuid)).toEqual(["a", "b", "c"]);
  });
});
