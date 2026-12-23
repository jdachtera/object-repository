/**
 * A save writes the fields that changed (`dirty`). Where another process has removed the document meanwhile, it inserts
 * the record, whole, as on every engine: under its own `_id`, with the copies the collection's indexes need, and
 * with values of Mongo's own as they were.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Decimal128, MongoClient, ObjectId, type Db } from "mongodb";
import { MongoBackend, objectIdIdentity } from "./mongo/MongoBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { bigint, date, decimal, embedded, integer, text } from "../properties/factories.js";
import { mongoFixtureDb } from "../testing/engines.testutil.js";
import { requireLiveDb } from "../testing/liveDb.testutil.js";

const URL = process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017";

describe("a save of a document removed meanwhile", () => {
  let client: MongoClient | undefined;
  let db: Db | undefined;
  beforeAll(async () => {
    try {
      client = await new MongoClient(URL, { serverSelectionTimeoutMS: 5000 }).connect();
      db = client.db(mongoFixtureDb("mrs_"));
    } catch (error) {
      requireLiveDb(error);
    }
  });
  afterAll(async () => {
    await db?.dropDatabase();
    await client?.close();
  });

  for (const adopted of [false, true]) {
    it(`inserts it as it would have been stored first (${adopted ? "by _id" : "by uuid"})`, async (context) => {
      if (!db) return context.skip();
      await db.dropDatabase();
      const open = () => {
        const orm = new RepositoryManager({ backend: new MongoBackend(db as never, adopted ? objectIdIdentity(ObjectId as never) : undefined, { decimal128: Decimal128 }) });
        const docs = orm.define({
          name: "mrs_docs",
          properties: { email: text(), n: integer(), big: bigint(), price: decimal({ scale: 2 }), until: date(), seen: date(), info: embedded<Record<string, unknown>>() },
          indexes: [
            { name: "ci", fields: [{ path: "email", caseInsensitive: true }], unique: true },
            { name: "ttl", fields: ["until"], ttlSeconds: 3600 },
            { name: "ttl2", fields: ["seen"], ttlSeconds: 3600 }
          ]
        });
        return { orm, docs };
      };
      const { orm, docs } = open();
      await orm.ready();
      const uuid = adopted ? new ObjectId().toHexString() : "a";
      const soon = new Date(Date.now() + 1000);
      await docs.create({ uuid, email: "Ann@x", n: 1, big: 5n, price: "1.50", until: soon, seen: soon, info: { a: 1 } });
      const ref = new ObjectId();
      await db.collection("mrs_docs").updateOne({}, { $set: { "info.ref": ref, extra: { ref } } });
      const mine = open().docs;
      const doc = (await mine.get(uuid))!;
      const { _id, ...before } = (await db.collection("mrs_docs").findOne({}))!;
      await db.collection("mrs_docs").deleteMany({});
      Object.assign(doc, { n: 2, until: undefined });
      await mine.save(doc).persist();
      const { _id: id, ...after } = (await db.collection("mrs_docs").findOne({}))!;
      if (adopted) expect(id).toEqual(_id);
      const { until: _until, __ttl: ttl, ...rest } = before as Record<string, unknown>;
      expect(Object.keys(ttl as object).sort()).toEqual(["seen", "until"]);
      expect(after).toEqual({ ...rest, n: 2, __ttl: { seen: (ttl as Record<string, unknown>).seen } });
      expect((after.info as { ref: unknown }).ref).toBeInstanceOf(ObjectId);
    });
  }
});
