/**
 * An upsert naming a field in both `set` and `setOnInsert`, held to the in-memory reference on every
 * engine (src/testing/engines.testutil.ts).
 *
 * `Repository.upsert` documents the merge: an insert creates `{ ...setOnInsert, ...set }` (set wins), an
 * update applies `set` alone. MongoBackend sent such a field under both `$set` and `$setOnInsert`, and
 * the server refuses any update naming one path under two operators ("Updating the path 'hits' would
 * create a conflict at 'hits'") — before it looks for a match, so the update path failed too. The
 * Repository makes such an overlap itself with `timestamps`: a `set` of `createdAt` (an import keeping
 * the original date) met the `createdAt` it adds to the insert half. `$setOnInsert` now leaves out every
 * field `$set` writes, compared by stored name.
 */
import { expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import { MongoBackend, type MongoDatabase } from "./mongo/MongoBackend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const engines = useEngines("uov_");

onEveryEngine(engines, "upsert with a field in both set and setOnInsert: set wins on insert, alone on update", async (backend) => {
  const define = (manager: RepositoryManager) =>
    manager.define({ name: "uov_counters", properties: { key: text({ unique: true }), hits: integer(), label: text() } });
  const orm = new RepositoryManager({ backend });
  const counters = define(orm);
  await orm.ready();
  counters.save(counters.createInstance({ uuid: "b", key: "b", hits: 1, label: "y" }));
  await counters.persist();

  const row = (record: { key: string; hits: number; label: string }) => [record.key, record.hits, record.label];
  const calls = {
    insert: row(await counters.upsert(eq("key", "a"), { set: { hits: 5 }, setOnInsert: { key: "a", hits: 0, label: "x" } })),
    updateInserted: row(await counters.upsert(eq("key", "a"), { set: { hits: 6 }, setOnInsert: { key: "a", hits: 0, label: "q" } })),
    updateSaved: row(await counters.upsert(eq("key", "b"), { set: { hits: 7, label: "w" }, setOnInsert: { key: "b", hits: 0, label: "z" } }))
  };
  // What the store holds, read through a fresh manager rather than an identity-map instance.
  const stored = await define(new RepositoryManager({ backend })).all().sort("key").list();
  return { calls, stored: stored.map(row) };
});

onEveryEngine(engines, "upsert with timestamps keeps a createdAt the caller sets, on insert and on update", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const posts = orm.define({ name: "uov_posts", timestamps: true, properties: { slug: text({ unique: true }), title: text() } });
  await orm.ready();
  const imported = new Date(Date.UTC(2019, 4, 1));
  const before = Date.now();
  // An import keeps the original date: `createdAt` in `set`, where the Repository adds its own to the insert half.
  const inserted = await posts.upsert(eq("slug", "hello"), { set: { title: "Hello", createdAt: imported }, setOnInsert: { slug: "hello" } });
  const updated = await posts.upsert(eq("slug", "hello"), { set: { title: "Hello again", createdAt: new Date(Date.UTC(2019, 4, 2)) }, setOnInsert: { slug: "hello" } });
  return {
    inserted: [inserted.title, inserted.createdAt.toISOString(), inserted.updatedAt.getTime() >= before],
    updated: [updated.title, updated.createdAt.toISOString(), updated.updatedAt.getTime() >= before],
    count: await posts.all().count()
  };
});

it("MongoBackend.upsert sends a field set writes under $set alone, by stored name", async () => {
  const sent: object[] = [];
  const collection = {
    find: () => ({ toArray: async () => [] }),
    updateOne: async (_filter: object, update: object) => {
      sent.push(update);
      return { upsertedId: "k1" };
    },
    createIndex: async () => "ok"
  };
  const backend = new MongoBackend({ collection: () => collection } as unknown as MongoDatabase, {
    field: "_id",
    encode: (uuid) => `oid:${uuid}`,
    decode: (stored) => String(stored).replace(/^oid:/, "")
  });
  await backend.upsert(
    "uov_raw",
    eq("key", "a").serialize(),
    { hits: 5, "meta.seen": true, uuid: "u1" },
    { uuid: "u1", key: "a", hits: 0, label: "x", meta: { seen: false, by: "me" } },
    SYSTEM_CONTEXT
  );
  // `uuid` is stored as `_id`, `meta` holds `meta.seen`: neither repeats under $setOnInsert.
  expect(sent).toEqual([{ $set: { hits: 5, "meta.seen": true, _id: "oid:u1" }, $setOnInsert: { key: "a", label: "x" } }]);
});
