/**
 * `create()` on Mongo while another process inserts the same uuid, between the read that finds it free and the write
 * itself: as on every engine, one of the two has inserted it, and the other is told. On a standalone server and on a
 * replica set, alone and beside other writes.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoClient, ObjectId } from "mongodb";
import { MongoBackend, objectIdIdentity } from "./mongo/MongoBackend.js";
import { UniqueConstraintError } from "./util/unique.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import { mongoFixtureDb } from "../testing/engines.testutil.js";
import { requireLiveDb } from "../testing/liveDb.testutil.js";

const servers = { "a standalone server": process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017", "a replica set": process.env.MONGO_RS_URL };

const define = (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  return { orm, tags: orm.define({ name: "mcr_tags", properties: { label: text({ unique: true }), n: integer() } }) };
};

for (const [server, url] of Object.entries(servers)) {
  describe.skipIf(!url)(`create() of a uuid another process inserts meanwhile, on ${server}`, () => {
    const client = new MongoClient(url ?? "mongodb://none", { serverSelectionTimeoutMS: 5000 });
    const db = client.db(mongoFixtureDb("mcr_"));
    let live = false;
    beforeAll(async () => {
      try {
        await client.connect();
        live = true;
      } catch (error) {
        requireLiveDb(error);
      }
    });
    afterAll(async () => {
      if (live) await db.dropDatabase();
      await client.close();
    });

    for (const adopted of [false, true]) {
      it(`tells who was first (${adopted ? "by _id" : "by uuid"})`, async (context) => {
        if (!live) return context.skip();
        await db.dropDatabase();
        const identity = adopted ? objectIdIdentity(ObjectId as never) : undefined;
        const theirs = define(new MongoBackend(db as never, identity));
        await theirs.orm.ready();
        const uuid = (name: string) => (adopted ? new ObjectId().toHexString() : name);
        const [first, second, third, beside] = [uuid("t1"), uuid("t2"), uuid("t3"), uuid("t4")];

        /** What the other process does once this one has found the uuid free, after `reads` reads of it. */
        let meanwhile: (() => Promise<unknown>) | undefined;
        let reads = 1;
        const raced = {
          client: { startSession: () => client.startSession() }, // another client than the other process's
          command: (command: Record<string, unknown>) => db.command(command),
          collection: (name: string) =>
            new Proxy(db.collection(name), {
              get(collection, member) {
                const value = Reflect.get(collection, member) as (...args: unknown[]) => unknown;
                if (member !== "find") return typeof value === "function" ? value.bind(collection) : value;
                return (...args: Parameters<typeof collection.find>) => ({
                  toArray: async () => {
                    const found = await collection.find(...args).toArray();
                    if (!meanwhile || --reads > 0) return found;
                    const then = meanwhile;
                    meanwhile = undefined;
                    reads = 1;
                    await then();
                    return found;
                  }
                });
              }
            })
        };
        const mine = define(new MongoBackend(raced as never, identity));
        await mine.orm.ready();
        const stored = async () => {
          const { tags } = define(new MongoBackend(db as never, identity));
          return (await tags.all().sort("label").list()).map((tag) => [tag.uuid, tag.label, tag.n]);
        };

        meanwhile = () => theirs.tags.create({ uuid: first, label: "a theirs", n: 1 });
        await expect(mine.tags.create({ uuid: first, label: "mine", n: 2 })).rejects.toBeInstanceOf(UniqueConstraintError);
        meanwhile = () => theirs.tags.create({ uuid: second, label: "b theirs", n: 1 });
        expect((await mine.tags.create({ uuid: second, label: "mine", n: 2 }, { onConflict: "ignore" })).inserted).toBe(false);
        expect((await mine.tags.get(second))?.label).toBe("b theirs");
        expect(await stored()).toEqual([[first, "a theirs", 1], [second, "b theirs", 1]]);

        // Beside other writes: all or none of them.
        const together = async (onConflict: "fail" | "ignore") => {
          mine.tags.save(mine.tags.createInstance({ uuid: beside, label: "c beside", n: 0 }));
          mine.tags.queueCreate({ uuid: third, label: "mine", n: 2 }, { onConflict });
          await mine.tags.persist();
        };
        meanwhile = () => theirs.tags.create({ uuid: third, label: "d theirs", n: 1 });
        await expect(together("fail")).rejects.toBeInstanceOf(UniqueConstraintError);
        const before = [[first, "a theirs", 1], [second, "b theirs", 1], [third, "d theirs", 1]];
        expect(await stored()).toEqual(before);
        await db.collection("mcr_tags").deleteOne({ label: "d theirs" });
        meanwhile = () => theirs.tags.create({ uuid: third, label: "d theirs", n: 1 });
        await together("ignore");
        expect(await stored()).toEqual([...before.slice(0, 2), [beside, "c beside", 0], before[2]]);
        expect((await mine.tags.get(third))?.label).toBe("d theirs");

        // When another of them is refused, the rest is taken back, but not what the other process has inserted.
        await db.collection("mcr_tags").deleteMany({ label: { $in: ["d theirs", "c beside"] } });
        if (server === "a standalone server") reads = 2; // the second is of what is to be put back
        meanwhile = () => theirs.tags.create({ uuid: third, label: "d theirs", n: 1 });
        mine.tags.queueCreate({ uuid: third, label: "mine", n: 2 }, { onConflict: "ignore" });
        mine.tags.save(mine.tags.createInstance({ uuid: beside, label: "a theirs", n: 0 }));
        await expect(mine.tags.persist()).rejects.toBeInstanceOf(UniqueConstraintError);
        expect(await stored()).toEqual(before);
      });
    }

    it("stores a record that another process has removed whole", async (context) => {
      if (!live) return context.skip();
      await db.dropDatabase();
      const { orm, tags } = define(new MongoBackend(db as never));
      await orm.ready();
      await tags.create({ uuid: "t", label: "before", n: 1 });
      await db.collection("mcr_tags").deleteOne({ uuid: "t" });
      expect((await tags.create({ uuid: "t", label: "after", n: 1 })).inserted).toBe(true);
      const { _id, ...stored } = (await db.collection("mcr_tags").findOne({ uuid: "t" }))!;
      expect(stored).toEqual({ uuid: "t", label: "after", n: 1 });
      // What a client from before 3.0.0 sends: the fields that changed since it read the record.
      await db.collection("mcr_tags").deleteMany({});
      const backend = new MongoBackend(db as never);
      backend.save("mcr_tags", { uuid: "t", label: "again", n: 1 }, SYSTEM_CONTEXT, ["label"], "fail");
      await backend.persist(SYSTEM_CONTEXT);
      expect(await db.collection("mcr_tags").countDocuments({ label: "again", n: 1 })).toBe(1);
    });
  });
}
