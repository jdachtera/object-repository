/**
 * MongoBackend against a real `mongod`: what it builds, refuses and keeps in step, read back with the
 * driver itself. The cross-engine contracts live in indexProvisioning.test.ts and persistAtomicity.test.ts.
 *
 * - TTL: a `date()` is stored as epoch-ms, which Mongo's TTL monitor never expires by, so every write
 *   keeps a BSON date copy of the field (`__ttl.<field>`) and the TTL index is built over the copy.
 * - Partial indexes compile to the grammar a `partialFilterExpression` takes, and refuse the rest by name.
 * - A failed index build fails the model's writes with its cause, and is tried again by the next write.
 * - A failed persist puts back exactly what it overwrote.
 * - With MONGO_RS_URL (a replica set), a persist runs as one multi-document transaction, and the TTL
 *   monitor is seen to expire a document (start that server with `--setParameter ttlMonitorSleepSecs=1`).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ClientSession, Decimal128, MongoClient, ObjectId, type CreateIndexesOptions, type Db, type IndexSpecification } from "mongodb";
import { requireLiveDb } from "../testing/liveDb.testutil.js";
import { isProvisionWarning } from "../core/Backend.ts";
import { UniqueConstraintError } from "./util/unique.js";
import { MongoBackend, objectIdIdentity, type MongoDatabase } from "./mongo/MongoBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { array, date, decimal, integer, text } from "../properties/factories.js";
import { and, eq, gt, gte, inList, isNotNull, isNull, neq, not, or, startsWith } from "../expressions/index.js";
import { field, add } from "../expressions/values.js";
import { inc, push, set, unset } from "../repository/patch.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const MONGO_URL = process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017";
const MONGO_RS_URL = process.env.MONGO_RS_URL;
const DAY = 86_400_000;
/** 2100-01-01: no TTL index in these tests expires a record dated from it. */
const FUTURE = Date.UTC(2100, 0, 1);

let client: MongoClient | undefined;
let db: Db | undefined;

beforeAll(async () => {
  try {
    const candidate = new MongoClient(MONGO_URL, { serverSelectionTimeoutMS: 2000 });
    await candidate.connect();
    client = candidate;
    db = candidate.db("mongo_provisioning");
  } catch (error) {
    requireLiveDb(error);
  }
});

afterAll(async () => {
  await client?.close().catch(() => {});
});

beforeEach(async () => {
  await db?.dropDatabase();
});

/** The driver's `Db` as the backend takes it (its `createIndex` is typed narrower than the backend's view). */
const mongo = (database: Db): MongoDatabase => database as unknown as MongoDatabase;

/** The stored documents of `collection`, by `uuid` (raw: what the driver reads). */
const raw = async (collection: string) => Object.fromEntries((await db!.collection(collection).find({}).toArray()).map((doc) => [String(doc.uuid), doc]));

describe("MongoBackend key index", () => {
  it("builds a unique index on uuid, so a write, get or delete by key doesn't scan the collection", async (ctx) => {
    if (!db) return ctx.skip();
    const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db)) });
    const items = orm.define({ name: "keyed", properties: { label: text() } });
    await orm.ready();
    const index = (await db.collection("keyed").listIndexes().toArray()).find((ix) => ix.name === "uuid_1");
    expect(index).toMatchObject({ key: { uuid: 1 }, unique: true, sparse: true });
    items.save(items.createInstance({ uuid: "a", label: "x" }));
    await items.persist();
    const plan = (await db.collection("keyed").find({ uuid: "a" }).explain()) as { queryPlanner: { winningPlan: unknown } };
    expect(JSON.stringify(plan.queryPlanner.winningPlan)).toContain("IXSCAN");
  });

  it("builds none over an _id key, which has its own", async (ctx) => {
    if (!db) return ctx.skip();
    const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db), objectIdIdentity(ObjectId)), generateId: () => new ObjectId().toHexString() });
    const adopted = orm.define({ name: "adopted", properties: { label: text() } });
    await orm.ready();
    adopted.save(adopted.createInstance({ label: "x" }));
    await adopted.persist();
    expect((await db.collection("adopted").listIndexes().toArray()).map((ix) => ix.name)).toEqual(["_id_"]);
  });
});

describe("MongoBackend TTL indexes", () => {
  const define = (orm: RepositoryManager) =>
    orm.define({
      name: "sessions",
      properties: { token: text(), seenAt: date(), hits: integer({ default: 0 }), tags: array<string>({ default: () => [] }) },
      indexes: [{ name: "sessions_ttl", fields: ["seenAt"], ttlSeconds: 3600 }]
    });

  it("builds the index over a BSON date copy that every write keeps in step, and reads never return", async (ctx) => {
    if (!db) return ctx.skip();
    // The driver's own `Db.client` and `Db.command` are what the backend runs a transaction with.
    const transactional: Pick<MongoDatabase, "client" | "command"> = db;
    expect(transactional.client).toBe(client);
    const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db)) });
    const sessions = define(orm);
    await orm.ready();
    const [index] = (await db.collection("sessions").listIndexes().toArray()).filter((ix) => ix.name === "sessions_ttl");
    expect(index).toMatchObject({ key: { "__ttl.seenAt": 1 }, expireAfterSeconds: 3600 });

    // Far in the future: Mongo's TTL monitor (every 60 s) deletes a record whose copy has expired, and a
    // past date would let it remove the records mid-test.
    const t0 = FUTURE;
    const copy = async (uuid: string) => ((await raw("sessions"))[uuid]?.__ttl as { seenAt?: Date } | undefined)?.seenAt?.getTime() ?? null;

    // persist: a new record, then a dirty save of the field (and of another field, which leaves the copy)
    const s1 = sessions.createInstance({ uuid: "s1", token: "a", seenAt: new Date(t0) });
    sessions.save(s1);
    sessions.save(sessions.createInstance({ uuid: "s2", token: "b", seenAt: new Date(t0) }));
    await sessions.persist();
    expect(await copy("s1")).toBe(t0);
    s1.seenAt = new Date(t0 + DAY);
    sessions.save(s1);
    await sessions.persist();
    expect(await copy("s1")).toBe(t0 + DAY);
    s1.token = "a2";
    sessions.save(s1);
    await sessions.persist();
    expect(await copy("s1")).toBe(t0 + DAY);

    // reads: neither a record nor a change event carries the copy
    const read = await define(new RepositoryManager({ backend: new MongoBackend(mongo(db)) })).get("s1");
    expect(Object.keys(read!)).not.toContain("__ttl");
    expect((await sessions.all().filter(eq("token", "a2")).list()).map((row) => Object.keys(row).includes("__ttl"))).toEqual([false]);

    // patch: a value, an increment (computed by the server), an expression, and an increment beside an
    // array op (which a pipeline update can't hold, so the copy follows in a second update)
    await sessions.patch("s1", { seenAt: new Date(t0 + 2 * DAY) });
    expect(await copy("s1")).toBe(t0 + 2 * DAY);
    await sessions.patch("s1", { seenAt: inc(DAY) });
    expect(await copy("s1")).toBe(t0 + 3 * DAY);
    await sessions.patch("s1", { seenAt: set(add(field("seenAt"), DAY)) });
    expect(await copy("s1")).toBe(t0 + 4 * DAY);
    await sessions.patch("s1", { seenAt: inc(DAY), tags: push("x") });
    expect(await copy("s1")).toBe(t0 + 5 * DAY);
    expect((await raw("sessions")).s1!.tags).toEqual(["x"]);
    // patchWhere, and a guarded patch
    expect(await sessions.patchWhere(eq("token", "b"), { seenAt: new Date(t0 + 7 * DAY) })).toBe(1);
    expect(await copy("s2")).toBe(t0 + 7 * DAY);
    await sessions.patch("s2", { seenAt: inc(DAY) }, { where: eq("token", "b") });
    expect(await copy("s2")).toBe(t0 + 8 * DAY);
    // A field the patch removes takes its copy with it.
    await sessions.patch("s2", { seenAt: unset() });
    expect(await copy("s2")).toBe(null);

    // upsert: from `set` on an update, from `setOnInsert` on an insert
    await sessions.upsert(eq("token", "a2"), { set: { seenAt: new Date(t0 + 9 * DAY) } });
    expect(await copy("s1")).toBe(t0 + 9 * DAY);
    const inserted = await sessions.upsert(eq("token", "c"), { set: { hits: 1 }, setOnInsert: { token: "c", seenAt: new Date(t0 + 10 * DAY) } });
    expect(await copy(inserted.uuid)).toBe(t0 + 10 * DAY);
  });

  it("a migration's dropField takes the copy with the field, and its addIndex fills the copy in for stored documents", async (ctx) => {
    if (!db) return ctx.skip();
    const backend = new MongoBackend(mongo(db));
    const orm = new RepositoryManager({ backend });
    const sessions = orm.define({ name: "sessions", properties: { token: text(), seenAt: date() } });
    await orm.ready();
    // Written before any TTL index: no copy.
    sessions.save(sessions.createInstance({ uuid: "s1", token: "a", seenAt: new Date(FUTURE) }));
    sessions.save(sessions.createInstance({ uuid: "s2", token: "b" }));
    await sessions.persist();
    expect((await raw("sessions")).s1!.__ttl).toBeUndefined();

    const added = await backend.lowerMigrationOp({ kind: "addIndex", model: "sessions", index: { name: "ttl", fields: [{ path: "seenAt" }], ttlSeconds: 60 } }, SYSTEM_CONTEXT);
    expect(added).toEqual({ rows: 1 });
    expect(((await raw("sessions")).s1!.__ttl as { seenAt: Date }).seenAt.getTime()).toBe(FUTURE);
    expect((await raw("sessions")).s2!.__ttl).toBeUndefined();
    // and the writes after it keep the copy
    await sessions.patch("s2", { seenAt: new Date(FUTURE + 1000) });
    expect(((await raw("sessions")).s2!.__ttl as { seenAt: Date }).seenAt.getTime()).toBe(FUTURE + 1000);

    await backend.lowerMigrationOp({ kind: "dropField", model: "sessions", field: "seenAt" }, SYSTEM_CONTEXT);
    const after = await raw("sessions");
    expect([after.s1!.seenAt, (after.s1!.__ttl as Record<string, unknown>).seenAt, after.s2!.seenAt]).toEqual([undefined, undefined, undefined]);
  });

  it("refuses a TTL index over anything but one date() field, and reports an index of its name already there over another key", async (ctx) => {
    if (!db) return ctx.skip();
    const tries = async (declare: (orm: RepositoryManager) => void) => {
      const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db!)), onProvisionError: () => {} });
      declare(orm);
      return orm.ready().then(
        () => "built",
        (error: Error) => error.message
      );
    };
    const integerField = (orm: RepositoryManager) =>
      orm.define({ name: "ttl_refused", properties: { expiresAt: integer() }, indexes: [{ name: "ttl", fields: ["expiresAt"], ttlSeconds: 60 }] });
    const twoFields = (orm: RepositoryManager) =>
      orm.define({ name: "ttl_refused", properties: { a: date(), b: date() }, indexes: [{ name: "ttl", fields: ["a", "b"], ttlSeconds: 60 }] });
    expect(await tries(integerField)).toMatch(/TTL index "ttl" on "ttl_refused".*"expiresAt" is declared integer\(\)\.$/);
    expect(await tries(twoFields)).toMatch(/one date\(\) field\.$/);

    // A TTL index of the same name already there, over the epoch-ms field itself rather than its copy.
    await db.collection("sessions").createIndex({ seenAt: 1 }, { name: "sessions_ttl", expireAfterSeconds: 3600 });
    // A TTL index carries no constraint: it is reported (a ProvisionWarning, with the dropIndex), and
    // writes go on.
    const errors: unknown[] = [];
    const backend = new MongoBackend(mongo(db));
    const orm = new RepositoryManager({ backend, onProvisionError: (_model, error) => errors.push(error) });
    const sessions = orm.define({ name: "sessions", properties: { seenAt: date() }, indexes: [{ name: "sessions_ttl", fields: ["seenAt"], ttlSeconds: 3600 }] });
    await orm.ready();
    expect(errors).toHaveLength(1);
    expect(isProvisionWarning(errors[0])).toBe(true);
    expect(String((errors[0] as Error).message)).toMatch(/another definition \(\{"seenAt":1\}, expireAfterSeconds 3600\).*db\.sessions\.dropIndex\("sessions_ttl"\)/s);
    sessions.save(sessions.createInstance({ seenAt: new Date() }));
    await sessions.persist();
    // Dropped and registered again, it is built over the copy.
    await db.collection("sessions").dropIndex("sessions_ttl");
    const again = new RepositoryManager({ backend, onProvisionError: () => {} });
    again.define({ name: "sessions", properties: { seenAt: date() }, indexes: [{ name: "sessions_ttl", fields: ["seenAt"], ttlSeconds: 3600 }] });
    await again.ready();
    expect((await db.collection("sessions").listIndexes().toArray()).find((ix) => ix.name === "sessions_ttl")!.key).toEqual({ "__ttl.seenAt": 1 });
  });
});

describe("MongoBackend partial indexes", () => {
  it("compiles a partial index's where to a partialFilterExpression, with the key filter of a unique index", async (ctx) => {
    if (!db) return ctx.skip();
    const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db)) });
    orm.define({
      name: "statuses",
      properties: { uri: text(), status: text(), n: integer() },
      indexes: [
        { name: "uri", fields: ["uri"], unique: true, where: isNotNull("uri") },
        { name: "open", fields: ["n"], where: and(or(eq("status", "open"), inList("status", ["new", "held"])), gt("n", 1), isNull("uri"), eq("uuid", "x")) }
      ]
    });
    await orm.ready();
    const indexes = Object.fromEntries((await db.collection("statuses").listIndexes().toArray()).map((ix) => [ix.name, ix.partialFilterExpression]));
    const nonNull = { $type: ["double", "string", "object", "array", "binData", "objectId", "bool", "date", "int", "long", "decimal"] };
    expect(indexes.uri).toEqual({ $and: [{ uri: nonNull }, { uri: nonNull }] });
    expect(indexes.open).toEqual({
      $and: [{ $or: [{ status: { $eq: "open" } }, { status: { $in: ["new", "held"] } }] }, { n: { $gt: 1 } }, { uri: null }, { uuid: { $eq: "x" } }]
    });
  });

  it("refuses by name a where a partial index can't hold, and the model's writes fail with it", async (ctx) => {
    if (!db) return ctx.skip();
    for (const [where, named] of [
      [neq("status", "draft"), 'neq("status", …)'],
      [not(eq("status", "draft")), "not(…)"],
      [startsWith("status", "d"), 'a text match on "status"']
    ] as const) {
      const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db)), onProvisionError: () => {} });
      const posts = orm.define({ name: "posts", properties: { slug: text(), status: text() }, indexes: [{ name: "slug", fields: ["slug"], unique: true, where }] });
      await expect(orm.ready()).rejects.toThrow(`MongoBackend can't build the partial index "slug" on "posts": its where predicate uses ${named}`);
      posts.save(posts.createInstance({ slug: "a", status: "draft" }));
      await expect(posts.persist()).rejects.toThrow(/partial index "slug"/);
    }
    expect(await db.collection("posts").countDocuments()).toBe(0);
  });
});

describe("MongoBackend index builds and writes", () => {
  it("asks for an index again that Mongo gave up while the collection was being made", async (ctx) => {
    if (!db) return ctx.skip();
    const lost = new Set<string>();
    const collection = db.collection.bind(db);
    const racing = Object.create(db, {
      collection: {
        value: (name: string) => {
          const found = collection(name);
          const createIndex = found.createIndex.bind(found);
          // (Seen on Mongo 8: "Index build: failed because collection dropped".)
          found.createIndex = async (keys: IndexSpecification, options?: CreateIndexesOptions) => {
            const key = JSON.stringify(keys);
            if (lost.has(key)) return createIndex(keys, options);
            lost.add(key);
            throw Object.assign(new Error("ns not found"), { code: 26, codeName: "NamespaceNotFound" });
          };
          return found;
        }
      }
    }) as Db;
    const errors: unknown[] = [];
    const orm = new RepositoryManager({ backend: new MongoBackend(mongo(racing)), onProvisionError: (_model, error) => errors.push(error) });
    orm.define({ name: "raced", properties: { a: text(), b: text() }, indexes: [{ name: "a", fields: ["a"], unique: true }, { name: "b", fields: ["b"] }] });
    await orm.ready();
    expect(errors).toEqual([]);
    expect((await db.collection("raced").listIndexes().toArray()).map((ix) => ix.name).sort()).toEqual(["_id_", "a", "b", "uuid_1"]);
  });

  /** `db`, and what runs once a `createIndex` of a name has been answered, before the one who asked hears of it (`times`: of that name). */
  const hooked = (inner: Db, answered: (name: string, times: number, refused: boolean) => Promise<unknown>, lose: string[] = []): Db => {
    const collection = inner.collection.bind(inner);
    const asked = new Map<string, number>();
    const value = (name: string) => {
      const found = collection(name);
      const createIndex = found.createIndex.bind(found);
      found.createIndex = async (keys: IndexSpecification, options?: CreateIndexesOptions) => {
        const index = options?.name ?? "uuid_1";
        asked.set(index, (asked.get(index) ?? 0) + 1);
        if (lose.includes(index) && asked.get(index) === 1) return answered(index, 1, false).then(() => index);
        const [name, error] = await createIndex(keys, options).then((built) => [built, undefined], (refusal: unknown) => ["", refusal]);
        await answered(index, asked.get(index)!, error !== undefined);
        if (error) throw error;
        return name as string;
      };
      return found;
    };
    return Object.create(inner, { collection: { value } }) as Db;
  };
  const listed = async (model: string) =>
    (await db!.collection(model).listIndexes().toArray()).map((ix) => `${ix.name}${ix.unique ? "!" : ""}`).sort();
  const people = (on: Db, email: Parameters<typeof text>[0], errors: unknown[] = []) => {
    const orm = new RepositoryManager({ backend: new MongoBackend(mongo(on)), onProvisionError: (_model, error) => errors.push(error) });
    return { orm, users: orm.define({ name: "people", properties: { email: text(email), city: text() } }) };
  };

  it("starts beside another process that replaces the same plain index by the unique one", async (ctx) => {
    if (!db) return ctx.skip();
    const store = db;
    for (const isDone of [false, true]) {
      await store.collection("people").drop().catch(() => {});
      await people(store, { index: true }).orm.ready();
      expect(await listed("people")).toEqual(["_id_", "email", "uuid_1!"]);
      // Between this one's refusal and its look at what is there, the other one has dropped the plain index, or is done.
      const other = async (name: string, times: number, refused: boolean) => {
        if (name !== "email" || times > 1 || !refused) return;
        if (isDone) return people(store, { unique: true }).orm.ready();
        await store.collection("people").dropIndex("email");
      };
      const errors: unknown[] = [];
      const { orm, users } = people(hooked(store, other), { unique: true }, errors);
      await orm.ready();
      expect(errors).toEqual([]);
      expect(await listed("people")).toEqual(["_id_", "email!", "uuid_1!"]);
      await users.create({ email: "a@x" });
      await expect(users.create({ email: "a@x" })).rejects.toBeInstanceOf(UniqueConstraintError);
    }
  });

  it("builds a plain index beside the unique one that has just replaced another on its key", async (ctx) => {
    if (!db) return ctx.skip();
    await people(db, { index: true }).orm.ready();
    const errors: unknown[] = [];
    const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db)), onProvisionError: (_model, error) => errors.push(error) });
    const indexes = [{ name: "email", fields: ["email"], unique: true }, { name: "by_email", fields: ["email"] }];
    orm.define({ name: "people", properties: { email: text(), city: text() }, indexes });
    await orm.ready();
    expect(errors).toEqual([]);
    expect(await listed("people")).toEqual(["_id_", "by_email", "email!", "uuid_1!"]);
  });

  it("doesn't take an older build's plain index for the unique one that Mongo has lost", async (ctx) => {
    if (!db) return ctx.skip();
    const store = db;
    const older = async (name: string, times: number) => {
      if (name === "email" && times === 1) await store.collection("people").createIndex({ email: 1 }, { name: "email" });
    };
    const { orm, users } = people(hooked(store, older, ["email"]), { unique: true });
    await orm.ready();
    expect(await listed("people")).toEqual(["_id_", "email!", "uuid_1!"]);
    await users.create({ email: "a@x" });
    await expect(users.create({ email: "a@x" })).rejects.toBeInstanceOf(UniqueConstraintError);
  });

  it("changes a TTL at the start that also builds other indexes", async (ctx) => {
    if (!db) return ctx.skip();
    const define = (seconds: number, ...others: string[]) => {
      const errors: unknown[] = [];
      const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db!)), onProvisionError: (_model, error) => errors.push(error) });
      const indexes = [{ name: "ttl", fields: ["at"], ttlSeconds: seconds }, ...others.map((name) => ({ name, fields: [name] }))];
      const sessions = orm.define({ name: "sessions", properties: { at: date(), a: text(), b: text(), c: text() }, indexes });
      return { orm, sessions, errors };
    };
    const first = define(3_600);
    await first.orm.ready();
    for (let i = 0; i < 5_000; i++) first.sessions.save(first.sessions.createInstance({ at: new Date(), a: `a${i}`, b: `b${i}`, c: `c${i}` }));
    await first.sessions.persist();
    const next = define(7_200, "a", "b", "c");
    await next.orm.ready();
    expect(next.errors).toEqual([]);
    const ttl = (await db.collection("sessions").listIndexes().toArray()).find(({ name }) => name === "ttl")!;
    expect(ttl.expireAfterSeconds).toBe(7_200);
  });

  it("builds a declared unique, sparse index on the key as the key's own", async (ctx) => {
    if (!db) return ctx.skip();
    for (let start = 1; start <= 2; start++) {
      const errors: unknown[] = [];
      const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db)), onProvisionError: (_model, error) => errors.push(error) });
      orm.define({ name: "keyed", properties: { a: text() }, indexes: [{ name: "by_uuid", fields: ["uuid"], unique: true, sparse: true }] });
      await orm.ready();
      expect(errors).toEqual([]);
      expect(await listed("keyed")).toEqual(["_id_", "by_uuid!"]);
    }
  });

  it("keeps an index named like one left by a replacement, where it is declared or the one it was for guards nothing", async (ctx) => {
    if (!db) return ctx.skip();
    const start = async () => {
      const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db!), undefined, { decimal128: Decimal128 }), onProvisionError: () => {} });
      orm.define({
        name: "keeps",
        properties: { code: text(), price: decimal({ precision: 10, scale: 2 }), mail: text() },
        indexes: [
          { name: "code", fields: ["code"], unique: true, where: gte("price", "10") },
          { name: "mail", fields: ["mail"], unique: true },
          { name: "mail__new", fields: ["mail", "code"], unique: true }
        ]
      });
      await orm.ready();
    };
    await start();
    // As 3.0.0-rc.9 built it, which matches no record, beside the one that a process has left.
    await db.collection("keeps").dropIndex("code");
    await db.collection("keeps").createIndex({ code: 1 }, { name: "code", unique: true, partialFilterExpression: { price: { $gte: "10" } } });
    await db.collection("keeps").createIndex({ code: 1 }, { name: "code__new", unique: true, partialFilterExpression: { price: { $gte: 10 } } });
    await start();
    expect(await listed("keeps")).toEqual(["_id_", "code!", "code__new!", "mail!", "mail__new!", "uuid_1!"]);
  });

  it("fails the writes of a model whose unique index can't be built, and builds it again on the next write", async (ctx) => {
    if (!db) return ctx.skip();
    await db.collection("members").insertMany([{ uuid: "1", user_id: 2 }, { uuid: "2", user_id: 2 }]);
    const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db)), onProvisionError: () => {} });
    const members = orm.define({ name: "members", properties: { user_id: integer({ unique: true }) } });
    await expect(orm.ready()).rejects.toThrow(/E11000/); // the index build: a driver error, not a write
    members.save(members.createInstance({ uuid: "3", user_id: 3 }));
    await expect(members.persist()).rejects.toThrow(/E11000/); // not written without the index
    await expect(members.patch("1", { user_id: 4 })).rejects.toThrow(/E11000/);
    expect(await db.collection("members").countDocuments()).toBe(2);
    await db.collection("members").deleteOne({ uuid: "2" });
    members.save(members.createInstance({ uuid: "3", user_id: 3 }));
    await members.persist();
    members.save(members.createInstance({ uuid: "4", user_id: 3 }));
    await expect(members.persist()).rejects.toMatchObject({ cause: { message: expect.stringMatching(/E11000/) } });
    expect((await db.collection("members").listIndexes().toArray()).map((ix) => ix.name)).toContain("user_id");
  });

  it("doesn't try for it again with every write while the duplicates are there, and does for other indexes", async (ctx) => {
    if (!db) return ctx.skip();
    const database = db;
    let builds = 0;
    const collection = (name: string) =>
      new Proxy(database.collection(name), {
        get: (target, method) => {
          const value = Reflect.get(target, method) as unknown;
          if (method === "createIndex") return (...args: unknown[]) => (builds++, (value as (...args: unknown[]) => unknown).apply(target, args));
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    await db.collection("members").insertMany([{ uuid: "1", email: "Ann@x" }, { uuid: "2", email: "ann@x" }]);
    const backend = new MongoBackend({ collection, command: (command: object) => database.command(command) } as never);
    const define = (unique: boolean) => {
      const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
      const indexes = [{ name: "email", fields: [{ path: "email", caseInsensitive: true }], unique }];
      return { orm, members: orm.define({ name: "members", properties: { email: text() }, indexes: unique ? indexes : [] }) };
    };
    const { orm, members } = define(true);
    await expect(orm.ready()).rejects.toThrow(/E11000/);
    builds = 0;
    for (let i = 0; i < 200; i++) await expect(members.create({ email: `m${i}` })).rejects.toThrow(/E11000/);
    expect(builds).toBeLessThan(40); // two a try: this one, and the key's
    const plain = define(false);
    await plain.orm.ready();
    await plain.members.create({ uuid: "3", email: "bob@x" });
  });

  it("a migration's addIndex refuses a unique index over a field stored documents hold arrays in", async (ctx) => {
    if (!db) return ctx.skip();
    const backend = new MongoBackend(mongo(db));
    await db.collection("inbox").insertMany([{ uuid: "1", ids: ["2", "3"] }]);
    const op = { kind: "addIndex" as const, model: "inbox", index: { name: "ids", fields: [{ path: "ids" }], unique: true } };
    await expect(backend.lowerMigrationOp(op, SYSTEM_CONTEXT)).rejects.toThrow(/unique index "ids" on "inbox": "ids" holds an array/);
    // A field that holds no array is built.
    await expect(backend.lowerMigrationOp({ ...op, index: { name: "uuid_ids", fields: [{ path: "uuid" }, { path: "other" }], unique: true } }, SYSTEM_CONTEXT)).resolves.toEqual({ rows: 0 });
  });

  it("puts back exactly what a failed persist overwrote — ObjectId keys and TTL copies included", async (ctx) => {
    if (!db) return ctx.skip();
    const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db), objectIdIdentity(ObjectId as never)), generateId: () => new ObjectId().toString() });
    const accounts = orm.define({
      name: "accounts",
      properties: { email: text({ unique: true }), seenAt: date() },
      indexes: [{ name: "ttl", fields: ["seenAt"], ttlSeconds: 3600 * 24 * 365 * 10 }]
    });
    await orm.ready();
    const a = accounts.createInstance({ email: "a@x", seenAt: new Date(Date.UTC(2026, 0, 1)) });
    const b = accounts.createInstance({ email: "b@x", seenAt: new Date(Date.UTC(2026, 0, 2)) });
    accounts.save(a);
    accounts.save(b);
    await accounts.persist();
    const before = await db.collection("accounts").find({}).sort({ email: 1 }).toArray();
    a.seenAt = new Date(Date.UTC(2027, 0, 1));
    accounts.save(a);
    accounts.remove(b);
    accounts.save(accounts.createInstance({ email: "c@x", seenAt: new Date() }));
    accounts.save(accounts.createInstance({ email: "a@x", seenAt: new Date() }));
    await expect(accounts.persist()).rejects.toMatchObject({ cause: { message: expect.stringMatching(/E11000/) } });
    expect(await db.collection("accounts").find({}).sort({ email: 1 }).toArray()).toEqual(before);
  });
});

describe.runIf(MONGO_RS_URL)("MongoBackend on a replica set (MONGO_RS_URL)", () => {
  let rs: MongoClient;
  let rsDb: Db;
  beforeAll(async () => {
    rs = new MongoClient(MONGO_RS_URL!, { serverSelectionTimeoutMS: 5000 });
    await rs.connect();
    rsDb = rs.db("mongo_provisioning_rs");
  });
  afterAll(async () => {
    await rs?.close().catch(() => {});
  });
  beforeEach(async () => {
    await rsDb.dropDatabase();
  });

  const unit = async (backend: MongoBackend) => {
    const orm = new RepositoryManager({ backend });
    const parents = orm.define({ name: "parents", properties: { name: text() } });
    const items = orm.define({ name: "items", properties: { code: text({ unique: true }) } });
    await orm.ready();
    items.save(items.createInstance({ uuid: "i1", code: "x" }));
    await items.persist();
    const outcome = await orm
      .transaction(async () => {
        parents.save(parents.createInstance({ uuid: "p1", name: "new" }));
        items.save(items.createInstance({ uuid: "i2", code: "y" }));
        items.save(items.createInstance({ uuid: "i3", code: "x" }));
      })
      .then(
        () => "committed",
        () => "refused"
      );
    return { outcome, parents: await rsDb.collection("parents").countDocuments(), items: await rsDb.collection("items").countDocuments() };
  };

  it("runs a persist of several records as one transaction: a failure writes nothing", async () => {
    const transaction = vi.spyOn(ClientSession.prototype, "withTransaction");
    const readBack = vi.spyOn(MongoBackend.prototype as unknown as { readByKey(): Promise<unknown> }, "readByKey");
    try {
      expect(await unit(new MongoBackend(mongo(rsDb)))).toEqual({ outcome: "refused", parents: 0, items: 1 });
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(readBack).not.toHaveBeenCalled(); // no documents read to put back: the transaction aborted
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("puts the writes back instead with transactions: false", async () => {
    const transaction = vi.spyOn(ClientSession.prototype, "withTransaction");
    try {
      expect(await unit(new MongoBackend(mongo(rsDb), undefined, { transactions: false }))).toEqual({ outcome: "refused", parents: 0, items: 1 });
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("expires a document by its date() field (with ttlMonitorSleepSecs=1)", async () => {
    const orm = new RepositoryManager({ backend: new MongoBackend(mongo(rsDb)) });
    const sessions = orm.define({ name: "sessions", properties: { seenAt: date() }, indexes: [{ name: "ttl", fields: ["seenAt"], ttlSeconds: 1 }] });
    await orm.ready();
    sessions.save(sessions.createInstance({ uuid: "old", seenAt: new Date(Date.now() - DAY) }));
    sessions.save(sessions.createInstance({ uuid: "new", seenAt: new Date(Date.now() + DAY) }));
    await sessions.persist();
    // Read from the server: the monitor's deletes aren't writes this process announces, so a repository
    // that has the expired document cached keeps serving it until something else invalidates its cache.
    await vi.waitFor(async () => expect((await rsDb.collection("sessions").find({}).toArray()).map((doc) => doc.uuid)).toEqual(["new"]), {
      timeout: 30_000,
      interval: 500
    });
  }, 40_000);
});
