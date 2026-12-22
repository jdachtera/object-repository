/**
 * What a Mongo document holds that the model says nothing of: another application's fields, in the driver's
 * own types (ObjectId, Decimal128, Long, Binary, Timestamp, …), at the top or inside an embedded value.
 * Whatever goes over the records — a migration's pass, a copy, a patch computed in memory — writes back what
 * it changes and nothing else, and a value it copies is the same value. Live Mongo only.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Binary, BSON, Code, Decimal128, Long, MaxKey, MongoClient, ObjectId, Timestamp, UUID, type Db } from "mongodb";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { bigint, date, decimal, embedded, integer, text } from "../properties/factories.js";
import { MongoBackend, objectIdIdentity, type MongoDatabase } from "../backends/mongo/MongoBackend.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { eq } from "../expressions/builders.js";
import { inc, set } from "../repository/patch.js";
import type { Migration, MigrationBuilder } from "./types.js";
import { requireLiveDb } from "../testing/liveDb.testutil.js";

const live = !!process.env.MONGO_URL || !!process.env.REQUIRE_LIVE_DBS;
const MODEL = "docs";

/** One of each, as the driver writes and reads them; `embedded()` values hold them too. */
const foreign = () => ({
  ref: new ObjectId("64b000000000000000000001"),
  amount: Decimal128.fromString("1.50"),
  total: Long.fromString("9007199254740993"),
  blob: new Binary(Buffer.from([1, 2, 255])),
  token: new UUID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa").toBinary(),
  stamp: new Timestamp({ t: 7, i: 3 }),
  code: new Code("function () {}"),
  top: new MaxKey(),
  match: /a+/i,
  when: new Date(1700000000000),
  list: [new ObjectId("64b000000000000000000002"), [Decimal128.fromString("2.5")], { by: new ObjectId("64b000000000000000000003") }]
});
const document = () => ({
  name: "a",
  n: 1,
  price: Decimal128.fromString("12.30"),
  big: Long.fromString("9007199254740995"),
  at: 1700000000000,
  meta: { views: 1, ...foreign() },
  ...foreign()
});
const properties = () => ({ name: text(), n: integer(), price: decimal({ precision: 12, scale: 2 }), big: bigint(), at: date(), meta: embedded<Record<string, unknown>>() });

const servers: Array<[string, string | undefined]> = [
  ["a standalone server", process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017"],
  ["a replica set", process.env.MONGO_RS_URL]
];

for (const [server, url] of servers) {
  describe(`undeclared driver types on ${server}`, () => {
    let client: MongoClient | undefined;
    let db: Db | undefined;
    beforeAll(async () => {
      if (!live || !url) return;
      try {
        client = await new MongoClient(url, { serverSelectionTimeoutMS: 5000 }).connect();
        db = client.db(`stored_types_${process.pid}`);
      } catch (error) {
        requireLiveDb(error);
      }
    });
    afterAll(async () => {
      await db?.dropDatabase().catch(() => {});
      await client?.close();
    });

    /** The document as BSON's own text, every type spelled out, after `act` had its turn with it. */
    async function stored(act: (orm: RepositoryManager, uuid: string) => Promise<unknown>, byObjectId = false, hooked = false): Promise<Record<string, unknown>> {
      await db!.dropDatabase();
      const _id = new ObjectId("64b0000000000000000000ff");
      const uuid = byObjectId ? _id.toHexString() : "u1";
      await db!.collection(MODEL).insertOne(byObjectId ? { _id, ...document() } : { _id, uuid, ...document() });
      const store = new MongoBackend(db as unknown as MongoDatabase, byObjectId ? objectIdIdentity(ObjectId as never) : undefined, { decimal128: Decimal128 });
      const backend = hooked ? new HooksBackend(store, { beforeSave: (_model, record) => void (record.n = 2) }) : store;
      await act(new RepositoryManager({ backend }), uuid);
      return written((await db!.collection(MODEL).findOne({ _id }))!);
    }
    const written = (value: unknown) => JSON.parse(BSON.EJSON.stringify(value, { relaxed: false })) as Record<string, unknown>;
    const define = (orm: RepositoryManager) => orm.define({ name: MODEL, properties: properties() });
    const migrate = async (orm: RepositoryManager, up: (m: MigrationBuilder) => void, transforms?: Migration["transforms"]) => {
      define(orm);
      await orm.ready();
      await orm.migrate([{ name: "m", up, ...(transforms ? { transforms } : {}) }]);
    };

    const PASSES: Array<[string, (orm: RepositoryManager, uuid: string) => Promise<unknown>, (doc: Record<string, any>) => void]> = [
      ["a transform", (orm) => migrate(orm, (m) => m.transform(MODEL, "t", ["name"]), { t: (row) => ({ ...row, name: "N" }) }), (doc) => (doc.name = "N")],
      [
        "a transform of a key in an embedded value",
        (orm) => migrate(orm, (m) => m.transform(MODEL, "t", ["meta"]), { t: (row) => ({ ...row, meta: { ...(row.meta as object), views: 5 } }) }),
        (doc) => (doc.meta.views = { $numberInt: "5" })
      ],
      ["a filled field", (orm) => migrate(orm, (m) => m.addField(MODEL, "tier", "text", { fill: "free" })), (doc) => (doc.tier = "free")],
      [
        "a copy of an undeclared field",
        (orm) => migrate(orm, (m) => ["ref", "amount", "total", "blob", "stamp", "match", "list"].forEach((from) => m.copyField(MODEL, from, `${from}2`, "scalar"))),
        (doc) => ["ref", "amount", "total", "blob", "stamp", "match", "list"].forEach((from) => (doc[`${from}2`] = doc[from]))
      ],
      [
        "a rename of undeclared and embedded fields",
        (orm) => migrate(orm, (m) => (m.renameField(MODEL, "ref", "owner", "scalar"), m.renameField(MODEL, "list", "items", "scalar"), m.renameField(MODEL, "meta", "about", "embedded" as never))),
        (doc) => {
          for (const [from, to] of [["ref", "owner"], ["list", "items"], ["meta", "about"]] as const) {
            doc[to] = doc[from];
            delete doc[from];
          }
        }
      ],
      ["a retype", (orm) => migrate(orm, (m) => m.retypeField(MODEL, "n", "integer", "text")), (doc) => (doc.n = "1")],
      [
        "a patch in a transaction",
        async (orm, uuid) => {
          const docs = define(orm);
          await orm.transaction(async () => {
            await docs.patch(uuid, { "meta.views": inc(1) } as never);
            await docs.patchWhere(eq("name", "a"), { name: set("b") } as never);
          });
        },
        (doc) => {
          doc.meta.views = { $numberInt: "2" };
          doc.name = "b";
        }
      ],
      ["a patch of a key in an embedded value", (orm, uuid) => define(orm).patch(uuid, { "meta.views": inc(1) } as never), (doc) => (doc.meta.views = { $numberInt: "2" })],
      ["a patch by filter of a key in an embedded value", (orm) => define(orm).patchWhere(eq("name", "a"), { "meta.views": inc(1) } as never), (doc) => (doc.meta.views = { $numberInt: "2" })],
      [
        "a patch that returns the record",
        (orm, uuid) => define(orm).patch(uuid, { name: set("b") } as never, { returning: true }),
        (doc) => (doc.name = "b")
      ]
    ];
    for (const byObjectId of [false, true]) {
      for (const [pass, act, change] of PASSES) {
        it(`${pass} leaves them as they are${byObjectId ? ", in a collection keyed by ObjectId" : ""}`, async (context) => {
          if (!db) return context.skip();
          const want = await stored(async () => {}, byObjectId);
          change(want);
          expect(await stored(act, byObjectId)).toEqual(want);
        });
      }
    }

    it("a pass leaves 64-bit integers a driver opened with useBigInt64 returns as they are", async (context) => {
      if (!db) return context.skip();
      const want = await stored(async () => {});
      want.name = "N";
      const other = await new MongoClient(url!, { useBigInt64: true }).connect();
      try {
        const backend = new MongoBackend(other.db(db.databaseName) as unknown as MongoDatabase, undefined, { decimal128: Decimal128 });
        const [, act] = PASSES[0]!;
        expect(await stored(() => act(new RepositoryManager({ backend }), "u1"))).toEqual(want);
      } finally {
        await other.close();
      }
    });

    it("a save hook leaves them as they are", async (context) => {
      if (!db) return context.skip();
      const want = await stored(async () => {});
      Object.assign(want, { name: "b", n: { $numberInt: "2" } });
      const save = async (orm: RepositoryManager, uuid: string) => {
        const docs = define(orm);
        const doc = (await docs.get(uuid))!;
        doc.name = "b";
        docs.save(doc);
        await docs.persist();
      };
      expect(await stored(save, false, true)).toEqual(want);
    });

    it("a copy of one into a text field is the text it prints", async (context) => {
      if (!db) return context.skip();
      const doc = await stored((orm) => migrate(orm, (m) => ["ref", "amount", "total"].forEach((from) => m.copyField(MODEL, from, `${from}Text`, "text"))));
      expect([doc.refText, doc.amountText, doc.totalText]).toEqual(["64b000000000000000000001", "1.50", "9007199254740993"]);
    });
  });
}
