/**
 * A Mongo collection another application writes: an `embedded()` value there may hold what JSON doesn't — an ObjectId (as
 * Mongoose gives every subdocument), a Long, a Decimal128 — or fields named by numbers, which JavaScript reads back in
 * another order than they are stored in. A patch of one key inside it finds the record, and leaves the rest as it is.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Decimal128, Long, MongoClient, ObjectId, type Db } from "mongodb";
import { RepositoryManager } from "./RepositoryManager.js";
import { inc, set } from "./patch.js";
import { embedded, integer, text } from "../properties/factories.js";
import { and, eq } from "../expressions/index.js";
import { MongoBackend, objectIdIdentity } from "../backends/mongo/MongoBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { mongoFixtureDb } from "../testing/engines.testutil.js";
import { requireLiveDb } from "../testing/liveDb.testutil.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

/** Values as a document may hold them, beside `b`: 1. */
const values: Record<string, () => object> = {
  "an ObjectId": () => ({ b: 1, ref: new ObjectId() }),
  "a subdocument's _id": () => ({ b: 1, _id: new ObjectId() }),
  "a list of subdocuments": () => ({ b: 1, list: [{ _id: new ObjectId(), v: 1 }], deep: { er: { _id: new ObjectId() } } }),
  "a Long past 2^53": () => ({ b: 1, big: Long.fromString("9007199254740995") }),
  "a Decimal128": () => ({ b: 1, amount: Decimal128.fromString("1.50") }),
  "a date, a null and a fraction": () => ({ b: 1, at: new Date(5), none: null, f: 1.5 }),
  "numbered fields in another order": () => new Map<string, unknown>([["b", 1], ["10", "ten"], ["2", new Map<string, unknown>([["y", 1], ["3", new ObjectId()], ["1", 2]])]])
};

/** `value` with the type of each value in it, for a comparison that tells an ObjectId from its text. */
const typed = (value: unknown): unknown => {
  if (value === null || typeof value !== "object") return value;
  if ("_bsontype" in value) return `${String(value._bsontype)} ${String(value)}`;
  if (value instanceof Date) return `Date ${value.getTime()}`;
  if (Array.isArray(value)) return value.map(typed);
  return Object.fromEntries((value instanceof Map ? [...value] : Object.entries(value)).map(([key, inner]) => [key, typed(inner)]));
};

const define = (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  return { orm, docs: orm.define({ name: "pbv_docs", properties: { title: text(), n: integer(), info: embedded<Record<string, unknown>>() } }) };
};
type Docs = ReturnType<typeof define>["docs"];

/** The ways to change one key inside the value, each to set `b` to 2. */
const changes: Record<string, (docs: Docs, uuid: string, orm: RepositoryManager) => Promise<unknown>> = {
  "patch()": (docs, uuid) => docs.patch(uuid, { "info.b": inc(1) } as never),
  "patch() with a guard": (docs, uuid) => docs.patch(uuid, { "info.b": set(2) } as never, { where: eq("n", 1) }),
  "patch() returning": (docs, uuid) => docs.patch(uuid, { "info.b": set(2) } as never, { returning: true }),
  "patchWhere()": (docs, uuid) => docs.patchWhere(and(eq("uuid", uuid), eq("n", 1)), { "info.b": inc(1), title: "patched" } as never),
  "a patch() in a transaction": (docs, uuid, orm) => orm.transaction((tx) => tx.repository<Docs>("pbv_docs").patch(uuid, { "info.b": set(2) } as never)),
  "an edit and save()": async (docs, uuid) => {
    const doc = (await docs.get(uuid))!;
    doc.info!.b = 2;
    await docs.save(doc).persist();
  }
};

const layers: Record<string, (backend: Backend) => Backend> = {
  "the store": (backend) => backend,
  "an access policy": (backend) => new PolicyBackend(backend, {}),
  hooks: (backend) => new HooksBackend(backend, { beforeSave: () => {} })
};

for (const [server, url] of [["standalone", process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017"], ["replica set", process.env.MONGO_RS_URL]] as const) {
  describe.skipIf(!url)(`a key inside an embedded value beside values of Mongo's own (${server})`, () => {
    let client: MongoClient | undefined;
    let db: Db | undefined;
    beforeAll(async () => {
      try {
        client = await new MongoClient(url!, { serverSelectionTimeoutMS: 5000 }).connect();
        db = client.db(mongoFixtureDb("pbv_"));
      } catch (error) {
        requireLiveDb(error);
      }
    });
    afterAll(async () => {
      await db?.dropDatabase();
      await client?.close();
    });

    for (const adopted of [true, false]) {
      for (const [layer, wrap] of Object.entries(layers)) {
        it(`${adopted ? "by _id" : "by uuid"}, through ${layer}`, async (context) => {
          if (!db) return context.skip();
          await db.dropDatabase();
          const { orm, docs } = define(wrap(new MongoBackend(db as never, adopted ? objectIdIdentity(ObjectId as never) : undefined)));
          await orm.ready();
          const wrong: string[] = [];
          for (const [what, value] of Object.entries(values)) {
            for (const [how, change] of Object.entries(changes)) {
              if (how === "patch() returning" && layer !== "the store") continue; // (a layer can't hold a record to an object for it, and says so)
              const _id = new ObjectId();
              const uuid = adopted ? _id.toHexString() : `${what} ${how}`;
              const info = value();
              await db.collection("pbv_docs").insertOne({ _id, ...(adopted ? {} : { uuid }), title: "t", n: 1, info } as never);
              const refused = await change(docs, uuid, orm).then(() => "", (error: Error) => `${how}, ${what}: ${error.message}`);
              if (refused) wrong.push(refused);
              const stored = await db.collection("pbv_docs").findOne({ _id });
              const want = { ...(typed(info) as object), b: 2 };
              if (!refused && JSON.stringify(sorted(typed(stored!.info))) !== JSON.stringify(sorted(want))) wrong.push(`${how}, ${what}: ${JSON.stringify(typed(stored!.info))}`);
            }
          }
          expect(wrong).toEqual([]);
        }, 60_000);
      }
    }

    it("a save of another field, through hooks, isn't taken for a change of the value beside it", async (context) => {
      if (!db) return context.skip();
      await db.dropDatabase();
      const { orm, docs } = define(new HooksBackend(new MongoBackend(db as never), { beforeSave: () => {} }));
      await orm.ready();
      const ref = new ObjectId();
      await db.collection("pbv_docs").insertOne({ uuid: "a", title: "t", n: 1, info: { b: 1, ref } } as never);
      const doc = (await docs.get("a"))!;
      await db.collection("pbv_docs").updateOne({ uuid: "a" } as never, { $set: { "info.b": 5 } });
      doc.title = "mine";
      await docs.save(doc).persist();
      expect(await db.collection("pbv_docs").findOne({ uuid: "a" } as never, { projection: { _id: 0 } })).toEqual({ uuid: "a", title: "mine", n: 1, info: { b: 5, ref } });
    });

    it("a client of a server, which is sent an ObjectId as text, is told at once that it can't", async (context) => {
      if (!db) return context.skip();
      await db.dropDatabase();
      const store = new MongoBackend(db as never);
      const remote = new RemoteBackend(new InProcessTransport(new BackendAdapter({ backend: store, models: define(store).orm })), new InMemoryBackend().capabilities);
      const { orm, docs } = define(json(remote));
      await remote.handshake(orm.fingerprint(), SYSTEM_CONTEXT);
      const ref = new ObjectId();
      await db.collection("pbv_docs").insertOne({ uuid: "a", title: "t", n: 1, info: { b: 1, ref } } as never);
      const start = Date.now();
      await expect(docs.patch("a", { "info.b": inc(1) } as never)).rejects.toMatchObject({ code: "PATCH_CONTENTION", message: expect.stringContaining("doesn't find it") as string });
      expect(Date.now() - start).toBeLessThan(400);
      expect(typed((await db.collection("pbv_docs").findOne({ uuid: "a" } as never))!.info)).toEqual({ b: 1, ref: `ObjectId ${ref.toHexString()}` });
    });
  });
}

/** An object's fields in one order, at each level. */
const sorted = (value: unknown): unknown =>
  value === null || typeof value !== "object" ? value : Array.isArray(value) ? value.map(sorted) : Object.entries(value).map(([key, inner]) => [key, sorted(inner)]).sort(([a], [b]) => (a! < b! ? -1 : 1));

/** What is read through `backend`, as it comes out of JSON. */
function json(backend: Backend): Backend {
  return new Proxy(backend, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== "function") return value;
      if (name !== "query") return (value as (...args: unknown[]) => unknown).bind(target);
      return async (...args: unknown[]) => JSON.parse(JSON.stringify(await (value as (...args: unknown[]) => Promise<unknown>).apply(target, args))) as unknown;
    }
  });
}
