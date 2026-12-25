/**
 * A write the store refuses (or a transaction discards) must not live on in the identity map.
 *
 * `save()` caches the instance before the store has seen it, and every backend drops its whole queue
 * when a flush fails. Every write evicts its instance on a failed flush, not only `create()`/
 * `queueCreate()`: otherwise, after a refused `save()` + `persist()`, `get(uuid)` would keep returning
 * a record that a query, or a second manager over the same store, cannot find. That is the path every engine without insert-only writes (Postgres, MySQL, Mongo, IndexedDB) has to take, and
 * the one applications use to "insert, catch the duplicate, look it up again" (Magento's URL rewrites,
 * Mastodon's favourites). Run on every engine.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("rw_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

function define(orm: RepositoryManager) {
  const tags = orm.define({ name: "rw_tags", properties: { name: text() }, indexes: [{ fields: ["name"], unique: true }] });
  const notes = orm.define({ name: "rw_notes", properties: { body: text() } });
  return { tags, notes };
}

async function boot(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const models = define(orm);
  await orm.ready();
  models.tags.save(models.tags.createInstance({ uuid: "t1", name: "rails" }));
  models.tags.save(models.tags.createInstance({ uuid: "t3", name: "ruby" }));
  await models.tags.persist();
  return { orm, ...models };
}

describe("a refused flush leaves nothing in the identity map that the store doesn't hold", () => {
  for (const engine of every) {
    describe(engine.name, () => {
      const open = async (skip: () => void): Promise<Backend> => {
        const backend = await engine.open();
        if (!backend) skip();
        return backend!;
      };

      it("a refused insert is not served by get() or getMany(), and a retry still works", async (context) => {
        const backend = await open(() => context.skip());
        const { tags } = await boot(backend);
        tags.save(tags.createInstance({ uuid: "t2", name: "rails" }));
        await expect(tags.persist()).rejects.toThrow();

        expect(await tags.all().filter(eq("uuid", "t2")).count()).toBe(0);
        expect(await tags.get("t2")).toBeNull();
        expect((await tags.getMany(["t1", "t2"])).map((t) => t.uuid)).toEqual(["t1"]);
        // the get-or-create idiom now concludes the row is absent, and its retry goes in
        tags.save(tags.createInstance({ uuid: "t2", name: "rust" }));
        await tags.persist();
        expect((await define(new RepositoryManager({ backend })).tags.get("t2"))?.name).toBe("rust");
      });

      it("a refused update is re-read from the store, not served as edited", async (context) => {
        const backend = await open(() => context.skip());
        const { tags } = await boot(backend);
        const held = (await tags.get("t3"))!;
        held.name = "rails"; // collides with t1
        tags.save(held);
        await expect(tags.persist()).rejects.toThrow();
        expect((await tags.get("t3"))!.name).toBe("ruby");
        expect(held.name).toBe("rails"); // the instance you hold keeps what you gave it
      });

      it("an instance of another model that the refused flush carried is dropped too", async (context) => {
        const backend = await open(() => context.skip());
        const { tags, notes } = await boot(backend);
        notes.save(notes.createInstance({ uuid: "n1", body: "queued alongside" }));
        tags.save(tags.createInstance({ uuid: "t2", name: "rails" }));
        await expect(tags.persist()).rejects.toThrow();
        // whatever the store kept of the batch (all of it is refused where a flush is atomic), get() agrees
        const stored = await define(new RepositoryManager({ backend })).notes.get("n1");
        expect((await notes.get("n1"))?.uuid ?? null).toBe(stored?.uuid ?? null);
      });

      it("a transaction that throws drops the instances its outer writes queued", async (context) => {
        const backend = await open(() => context.skip());
        const { orm, tags } = await boot(backend);
        await expect(
          orm.transaction(async () => {
            tags.save(tags.createInstance({ uuid: "t9", name: "go" }));
            throw new Error("rolled back");
          })
        ).rejects.toThrow("rolled back");
        expect(await tags.get("t9")).toBeNull();
        await tags.persist(); // nothing left queued to resurrect it
        expect(await tags.all().filter(eq("uuid", "t9")).count()).toBe(0);
      });

      it("one that persisted them before it threw, too", async (context) => {
        if (engine.name === "Postgres (pg-mem)") return context.skip("pg-mem keeps what a rolled-back transaction wrote");
        const backend = await open(() => context.skip());
        const { orm, tags } = await boot(backend);
        const held = (await tags.get("t1"))!;
        await expect(
          orm.transaction(async (tx) => {
            held.name = "react";
            tags.save(held).save(tags.createInstance({ uuid: "t9", name: "go" }));
            await tx.repository("rw_tags").persist();
            throw new Error("rolled back");
          })
        ).rejects.toThrow("rolled back");
        expect(await tags.get("t9")).toBeNull();
        // What the application has changed on the one it holds is a change that isn't saved, again.
        expect(await tags.get("t1")).toBe(held);
        expect(held.name).toBe("react");
        expect((await define(new RepositoryManager({ backend })).tags.get("t1"))!.name).toBe("rails");
        await tags.save(held).persist();
        expect((await define(new RepositoryManager({ backend })).tags.get("t1"))!.name).toBe("react");
      });
    });
  }
});
