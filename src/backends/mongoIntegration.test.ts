/**
 * Live MongoDB integration — validates the real `MongoBackend` against an actual `mongod`, which the
 * fake-evaluator unit tests can't (real `$group`/`$dateToString`/`$nin` semantics, the real driver's
 * `ObjectId`, real `createIndex`/unique enforcement, atomic `upsert`).
 *
 * Connection: `MONGO_URL` if set, else an in-memory `mongod` (downloaded on first run). If neither is
 * reachable here (sandbox/offline), the whole suite skips — it never breaks the build.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { requireLiveDb } from "../testing/liveDb.testutil.js";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { MongoMemoryServer } from "mongodb-memory-server";
import { MongoBackend, objectIdIdentity, type MongoDatabase, type MongoIdentity } from "./mongo/MongoBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, array, date } from "../properties/factories.js";
import { eq, gt, exists, size, inList, mul, field, year, startsWith } from "../expressions/index.js";
import { inc, push, pull, set } from "../repository/patch.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

let server: MongoMemoryServer | undefined;
let client: MongoClient | undefined;
let db: Db | undefined;

beforeAll(async () => {
  try {
    let url = process.env.MONGO_URL;
    if (!url) {
      // Pin a real release (the auto-detected latest can 404 on the CDN for newer distros).
      server = await MongoMemoryServer.create({ binary: { version: process.env.MONGOMS_VERSION ?? "8.0.4" } });
      url = server.getUri();
    }
    client = new MongoClient(url);
    await client.connect();
    db = client.db("orm_integration");
    // Each run starts empty: the counts below would otherwise grow with every run.
    await db.dropDatabase();
  } catch (error) {
      requireLiveDb(error);
    db = undefined; // no server reachable → skip the suite
  }
}, 120_000);

afterAll(async () => {
  await client?.close().catch(() => {});
  await server?.stop().catch(() => {});
});

function orm(identity?: MongoIdentity) {
  return new RepositoryManager({
    backend: new MongoBackend(db as unknown as MongoDatabase, identity),
    ...(identity ? { generateId: () => new ObjectId().toString() } : {})
  });
}

describe("MongoBackend against a real mongod", () => {
  it("round-trips CRUD and a representative filter set", async (ctx) => {
    if (!db) return ctx.skip();
    const users = orm().define({ name: "users_a", properties: { name: text(), age: integer(), tags: array<string>() } });
    for (const [name, age, tags] of [["Ann", 30, ["x"]], ["Bo", 40, ["y", "z"]], ["Cy", 20, []]] as const) {
      users.save(users.createInstance({ name, age, tags: [...tags] }));
    }
    await users.persist();

    expect(await users.all().count()).toBe(3);
    expect((await users.all().filter(gt("age", 25)).list()).map((u) => u.name).sort()).toEqual(["Ann", "Bo"]);
    expect((await users.all().filter(inList("name", ["Ann", "Cy"])).list()).length).toBe(2);
    expect((await users.all().filter(size("tags", 0)).list()).map((u) => u.name)).toEqual(["Cy"]);
    expect((await users.all().filter(startsWith("name", "A")).list()).map((u) => u.name)).toEqual(["Ann"]);
    // computed filter: age * 2 > 70 → only Bo (80)
    expect((await users.all().filter(gt(mul(field("age"), 2), 70)).list()).map((u) => u.name)).toEqual(["Bo"]);
  });

  it("pushes aggregate / groupBy down to a real $group", async (ctx) => {
    if (!db) return ctx.skip();
    const sales = orm().define({ name: "sales_a", properties: { region: text(), amount: integer() } });
    for (const [region, amount] of [["eu", 10], ["eu", 30], ["us", 100]] as const) {
      sales.save(sales.createInstance({ region, amount }));
    }
    await sales.persist();

    expect(await sales.all().aggregate((a) => ({ n: a.count(), total: a.sum("amount") }))).toEqual({ n: 3, total: 140 });
    const byRegion = await sales.all().groupBy("region", (a) => ({ total: a.sum("amount") }));
    expect(byRegion.find((g) => g.key === "eu")!.total).toBe(40);
  });

  it("groups by a computed date expression (real $year over $toDate)", async (ctx) => {
    if (!db) return ctx.skip();
    const events = orm().define({ name: "events_a", properties: { ts: date(), amount: integer() } });
    for (const [y, amount] of [[2023, 10], [2024, 20], [2024, 5]] as const) {
      events.save(events.createInstance({ ts: new Date(Date.UTC(y, 0, 1)), amount }));
    }
    await events.persist();
    const byYear = await events.all().groupByExpr(year(field("ts")), (a) => ({ total: a.sum("amount") }));
    expect(byYear.find((g) => g.key === 2024)!.total).toBe(25);
  });

  it("applies patch ops natively (inc, array push/pull) and atomic upsert", async (ctx) => {
    if (!db) return ctx.skip();
    const repo = orm().define({ name: "acct_a", properties: { email: text(), n: integer(), tags: array<string>() } });
    const a = repo.createInstance({ email: "a@x.com", n: 0, tags: ["a"] });
    repo.save(a);
    await repo.persist();

    expect((await repo.patch(a.uuid, { n: inc(5), tags: push("b", "c") }))!.tags).toEqual(["a", "b", "c"]);
    expect((await repo.patch(a.uuid, { tags: pull("a") }))!.n).toBe(5);

    // atomic upsert by key: insert then update the same doc
    const created = await repo.upsert(eq("email", "z@x.com"), { set: { n: 1 }, setOnInsert: { email: "z@x.com", tags: [] } });
    const updated = await repo.upsert(eq("email", "z@x.com"), { set: { n: 2 } });
    expect(updated.uuid).toBe(created.uuid);
    expect(updated.n).toBe(2);
    expect(await repo.all().count()).toBe(2);
  });

  it("adopts ObjectId _id and FK fields via the real driver", async (ctx) => {
    if (!db) return ctx.skip();
    const manager = orm(objectIdIdentity(ObjectId as never, { fav_a: ["userId"] }));
    const users = manager.define({ name: "user_a", properties: { email: text() } });
    const favs = manager.define({ name: "fav_a", properties: { userId: text(), label: text() } });

    const user = users.createInstance({ email: "a@x.com" });
    users.save(user);
    await users.persist();
    expect(user.uuid).toMatch(/^[0-9a-f]{24}$/); // a real ObjectId hex

    favs.save(favs.createInstance({ userId: user.uuid, label: "liked" }));
    await favs.persist();

    // stored as ObjectId; queryable by the hex; reads back as hex
    const rawUser = await db.collection("user_a").findOne({});
    expect(rawUser!._id).toBeInstanceOf(ObjectId);
    const rawFav = await db.collection("fav_a").findOne({});
    expect(rawFav!.userId).toBeInstanceOf(ObjectId);
    const [fav] = await favs.all().filter(eq("userId", user.uuid)).list();
    expect(fav!.userId).toBe(user.uuid);
  });

  it("upserts an insert half holding the uuid, the match's fields and a field set also writes", async (ctx) => {
    if (!db) return ctx.skip();
    const backend = new MongoBackend(db as unknown as MongoDatabase, objectIdIdentity(ObjectId as never));
    const id = new ObjectId().toString();
    const byKey = eq("key", "a").serialize();
    // The insert half may be the whole new record: its uuid (stored as _id), the match's equality field,
    // and `hits`, which `set` writes too — the server refuses one path under $set and $setOnInsert.
    await backend.upsert("ups_a", byKey, { hits: 5 }, { uuid: id, key: "a", hits: 0, label: "x" }, SYSTEM_CONTEXT);
    // Another call brings another uuid: an update keeps the stored one, and only `set` applies.
    await backend.upsert("ups_a", byKey, { hits: 6 }, { uuid: new ObjectId().toString(), key: "a", hits: 0, label: "q" }, SYSTEM_CONTEXT);
    // Matched by uuid itself: the filter's _id and the insert half's are the same value.
    const other = new ObjectId().toString();
    await backend.upsert("ups_a", eq("uuid", other).serialize(), { hits: 1, label: "y" }, { uuid: other, key: "b", hits: 0, label: "z" }, SYSTEM_CONTEXT);
    const docs = await db.collection("ups_a").find({}, { sort: { key: 1 } }).toArray();
    expect(docs.map((doc) => [String(doc._id), doc.key, doc.hits, doc.label])).toEqual([
      [id, "a", 6, "x"],
      [other, "b", 1, "y"]
    ]);
  });

  it("pages over a sort holding uuid with ObjectId keys: the _id sort keeps its first direction", async (ctx) => {
    if (!db) return ctx.skip();
    const members = orm(objectIdIdentity(ObjectId as never)).define({ name: "member_a", properties: { email: text() } });
    for (let i = 1; i <= 5; i++) members.save(members.createInstance({ email: `m${i}` })); // ObjectIds ascend
    await members.persist();
    const seen: string[] = [];
    let page = await members.all().sort("uuid", true).page({ limit: 2 }); // page() appends uuid ASC
    seen.push(...page.items.map((member) => member.email));
    while (page.hasMore) {
      page = await members.all().sort("uuid", true).page({ limit: 2, after: page.nextCursor });
      seen.push(...page.items.map((member) => member.email));
    }
    expect(seen).toEqual(["m5", "m4", "m3", "m2", "m1"]);
  });

  it("creates declared indexes (unique enforced, TTL/text/partial accepted)", async (ctx) => {
    if (!db) return ctx.skip();
    const manager = orm();
    manager.define({
      name: "doc_a",
      properties: { a: text(), b: text(), title: text(), createdAt: date() },
      indexes: [
        { name: "ab", fields: ["a", "b"], unique: true },
        { name: "ttl", fields: ["createdAt"], ttlSeconds: 3600 },
        { name: "search", fields: ["title"], text: true },
        { name: "partial", fields: ["a"], where: exists("a") }
      ]
    });

    // define() starts building them; ready() settles once they are built.
    await manager.ready();
    const collection = db.collection("doc_a");
    const names = (await collection.listIndexes().toArray()).map((ix) => ix.name as string);
    expect(names).toEqual(expect.arrayContaining(["ab", "ttl", "search", "partial"]));

    const indexes = await collection.listIndexes().toArray();
    expect(indexes.find((ix) => ix.name === "ab")!.unique).toBe(true);
    expect(indexes.find((ix) => ix.name === "ttl")!.expireAfterSeconds).toBe(3600);
    // Over the BSON date copy of createdAt: Mongo's TTL monitor never expires by an epoch-ms number.
    expect(indexes.find((ix) => ix.name === "ttl")!.key).toEqual({ "__ttl.createdAt": 1 });
    expect(indexes.find((ix) => ix.name === "search")!.key).toMatchObject({ _fts: "text" });
    expect(indexes.find((ix) => ix.name === "partial")!.partialFilterExpression).toEqual({ a: { $exists: true } });

    // As in SQL, a key with a missing or null part isn't enforced; a full duplicate is refused.
    await collection.insertMany([{ _id: "n1" }, { _id: "n2" }, { _id: "n3", a: null, b: "x" }, { _id: "n4", a: null, b: "x" }] as never);
    await collection.insertOne({ _id: "d1", a: "1", b: "2" } as never);
    await expect(collection.insertOne({ _id: "d2", a: "1", b: "2" } as never)).rejects.toMatchObject({ code: 11000 });
  });
});
