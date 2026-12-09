/**
 * MongoBackend over indexes an earlier deploy or release left in the database (live `mongod`).
 *
 * - A TTL index over `__ttl.<field>` that the model no longer declares (taken out of define(), or its
 *   field renamed) used to keep deleting documents by a copy no write kept in step any more. Registration
 *   now keeps that copy in step, reports the index through onProvisionError with the dropIndex to run,
 *   and lets writes go on; a migration's dropIndex and renameField take the copy away.
 * - A unique index the previous release built under the same name with another partial filter (the bare
 *   `where`, or none at all) made ready() reject and every write fail. It is kept, still enforcing
 *   uniqueness, and reported with the dropIndex that rebuilds it as declared.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MongoClient, type Db } from "mongodb";
import { requireLiveDb } from "../testing/liveDb.testutil.js";
import { MongoBackend, type MongoDatabase } from "./mongo/MongoBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { date, text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const MONGO_URL = process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017";
const MONGO_RS_URL = process.env.MONGO_RS_URL;
const DAY = 86_400_000;
const TAG = `${process.pid}_${Math.floor(Math.random() * 1e6)}`;

const mongo = (database: Db): MongoDatabase => database as unknown as MongoDatabase;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let client: MongoClient | undefined;
let db: Db | undefined;

beforeAll(async () => {
  try {
    const candidate = new MongoClient(MONGO_URL, { serverSelectionTimeoutMS: 2000 });
    await candidate.connect();
    client = candidate;
    db = candidate.db(`zz_index_upgrade_${TAG}`);
  } catch (error) {
    requireLiveDb(error);
  }
});

afterAll(async () => {
  await db?.dropDatabase().catch(() => {});
  await client?.close().catch(() => {});
});

beforeEach(async () => {
  await db?.dropDatabase();
});

const raw = async (database: Db, collection: string) =>
  Object.fromEntries((await database.collection(collection).find({}).toArray()).map((doc) => [String(doc.uuid), doc]));
const copyOf = (doc: Record<string, unknown> | undefined, path: string): number | null =>
  ((doc?.__ttl as Record<string, Date> | undefined)?.[path] as Date | undefined)?.getTime() ?? null;
const messages = (errors: unknown[]) => errors.map((error) => (error as Error).message);

describe("MongoBackend: a TTL index the model no longer declares", () => {
  it("keeps its __ttl copy in step, reports the dropIndex to run, and lets writes go on", async (ctx) => {
    if (!db) return ctx.skip();
    const v1 = new RepositoryManager({ backend: new MongoBackend(mongo(db)) });
    const s1 = v1.define({ name: "zzttl_sessions", properties: { name: text(), seenAt: date() }, indexes: [{ name: "ttl", fields: ["seenAt"], ttlSeconds: 3600 }] });
    await v1.ready();
    const t0 = Date.now();
    s1.save(s1.createInstance({ uuid: "keep", name: "keep", seenAt: new Date(t0) }));
    await s1.persist();

    // The next deploy takes the TTL index out of define(); the index stays in the database.
    const errors: unknown[] = [];
    const backend = new MongoBackend(mongo(db));
    const v2 = new RepositoryManager({ backend, onProvisionError: (_model, error) => errors.push(error) });
    const s2 = v2.define({ name: "zzttl_sessions", properties: { name: text(), seenAt: date() } });
    await expect(v2.ready()).resolves.toBeUndefined();
    expect(messages(errors)).toEqual([expect.stringMatching(/TTL index "ttl" on "zzttl_sessions".*db\.zzttl_sessions\.dropIndex\("ttl"\)/s)]);

    // Every write keeps the copy the index reads in step with the field.
    await s2.patch("keep", { seenAt: new Date(t0 + 365 * DAY) });
    expect(copyOf((await raw(db, "zzttl_sessions")).keep, "seenAt")).toBe(t0 + 365 * DAY);
    s2.save(s2.createInstance({ uuid: "new", name: "new", seenAt: new Date(t0 + DAY) }));
    await s2.persist();
    expect(copyOf((await raw(db, "zzttl_sessions")).new, "seenAt")).toBe(t0 + DAY);
    await s2.patchWhere(eq("name", "new"), { seenAt: new Date(t0 + 2 * DAY) });
    expect(copyOf((await raw(db, "zzttl_sessions")).new, "seenAt")).toBe(t0 + 2 * DAY);

    // A migration's dropIndex drops it and takes the copy with it; nothing is reported after that.
    await backend.lowerMigrationOp({ kind: "dropIndex", model: "zzttl_sessions", index: "ttl" }, SYSTEM_CONTEXT);
    expect((await db.collection("zzttl_sessions").listIndexes().toArray()).map((ix) => ix.name)).not.toContain("ttl");
    const after = await raw(db, "zzttl_sessions");
    expect([copyOf(after.keep, "seenAt"), copyOf(after.new, "seenAt")]).toEqual([null, null]);
    const later: unknown[] = [];
    const v3 = new RepositoryManager({ backend: new MongoBackend(mongo(db)), onProvisionError: (_model, error) => later.push(error) });
    v3.define({ name: "zzttl_sessions", properties: { name: text(), seenAt: date() } });
    await v3.ready();
    expect(later).toEqual([]);
  });

  it("a migration renaming the TTL field takes the copy the old index reads away", async (ctx) => {
    if (!db) return ctx.skip();
    const v1 = new RepositoryManager({ backend: new MongoBackend(mongo(db)) });
    const s1 = v1.define({ name: "zzttl_renamed", properties: { seenAt: date() }, indexes: [{ name: "ttl_seen", fields: ["seenAt"], ttlSeconds: 3600 }] });
    await v1.ready();
    s1.save(s1.createInstance({ uuid: "a", seenAt: new Date() }));
    await s1.persist();

    const v2 = new RepositoryManager({ backend: new MongoBackend(mongo(db)), onProvisionError: () => {} });
    const s2 = v2.define({ name: "zzttl_renamed", properties: { lastSeen: date() } });
    await v2.ready();
    await v2.migrate([{ name: "0001_rename_seen", up: (m) => m.renameField("zzttl_renamed", "seenAt", "lastSeen", "date") }]);
    const doc = (await raw(db, "zzttl_renamed")).a!;
    expect(doc.seenAt).toBeUndefined();
    expect(typeof doc.lastSeen).toBe("number");
    expect(copyOf(doc, "seenAt")).toBeNull();
    expect((await s2.get("a"))?.lastSeen).toBeInstanceOf(Date);
  });
});

describe("MongoBackend: a unique index the previous release built", () => {
  it("keeps a unique `where` index built with the bare filter: ready() resolves, writes go on, uniqueness holds", async (ctx) => {
    if (!db) return ctx.skip();
    // What the previous release built: partialFilterExpression = the compiled `where`, no key filter.
    await db.collection("zzuq_posts").createIndex({ slug: 1 }, { name: "pub_slug", unique: true, partialFilterExpression: { status: { $eq: "publish" } } });
    await db.collection("zzuq_posts").insertOne({ uuid: "a", slug: "hello", status: "publish" });
    const errors: unknown[] = [];
    const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db)), onProvisionError: (_model, error) => errors.push(error) });
    const posts = orm.define({
      name: "zzuq_posts",
      properties: { slug: text(), status: text() },
      indexes: [{ name: "pub_slug", fields: ["slug"], unique: true, where: eq("status", "publish") }]
    });
    await expect(orm.ready()).resolves.toBeUndefined();
    expect(messages(errors)).toEqual([expect.stringMatching(/unique index "pub_slug" on "zzuq_posts".*db\.zzuq_posts\.dropIndex\("pub_slug"\)/s)]);

    posts.save(posts.createInstance({ uuid: "d", slug: "draft-1", status: "draft" }));
    await posts.persist();
    posts.save(posts.createInstance({ uuid: "dup", slug: "hello", status: "publish" }));
    await expect(posts.persist()).rejects.toThrow();
    expect(Object.keys(await raw(db, "zzuq_posts")).sort()).toEqual(["a", "d"]);
  });

  it("keeps a plain unique index built before the key filter existed", async (ctx) => {
    if (!db) return ctx.skip();
    await db.collection("zzuq_users").createIndex({ email: 1 }, { name: "email_u", unique: true });
    const errors: unknown[] = [];
    const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db)), onProvisionError: (_model, error) => errors.push(error) });
    const users = orm.define({ name: "zzuq_users", properties: { email: text() }, indexes: [{ name: "email_u", fields: ["email"], unique: true }] });
    await expect(orm.ready()).resolves.toBeUndefined();
    expect(messages(errors)).toEqual([expect.stringMatching(/db\.zzuq_users\.dropIndex\("email_u"\)/)]);
    users.save(users.createInstance({ uuid: "u1", email: "a@x" }));
    await users.persist();
    users.save(users.createInstance({ uuid: "u2", email: "a@x" }));
    await expect(users.persist()).rejects.toThrow();

    // Dropped as reported, the next registration builds it as declared, and nothing more is reported.
    await db.collection("zzuq_users").dropIndex("email_u");
    const later: unknown[] = [];
    const next = new RepositoryManager({ backend: new MongoBackend(mongo(db)), onProvisionError: (_model, error) => later.push(error) });
    next.define({ name: "zzuq_users", properties: { email: text() }, indexes: [{ name: "email_u", fields: ["email"], unique: true }] });
    await next.ready();
    expect(later).toEqual([]);
    expect((await db.collection("zzuq_users").listIndexes().toArray()).find((ix) => ix.name === "email_u")!.partialFilterExpression).toBeDefined();
  });

  it("still fails closed on a unique index of that name over other fields", async (ctx) => {
    if (!db) return ctx.skip();
    await db.collection("zzuq_other").createIndex({ handle: 1 }, { name: "email_u", unique: true });
    const orm = new RepositoryManager({ backend: new MongoBackend(mongo(db)), onProvisionError: () => {} });
    const users = orm.define({ name: "zzuq_other", properties: { email: text(), handle: text() }, indexes: [{ name: "email_u", fields: ["email"], unique: true }] });
    await expect(orm.ready()).rejects.toThrow();
    users.save(users.createInstance({ email: "a@x" }));
    await expect(users.persist()).rejects.toThrow();
  });
});

describe.runIf(MONGO_RS_URL)("MongoBackend: a TTL index the model no longer declares, against the TTL monitor (MONGO_RS_URL)", () => {
  let rs: MongoClient;
  let rsDb: Db;
  beforeAll(async () => {
    rs = new MongoClient(MONGO_RS_URL!, { serverSelectionTimeoutMS: 5000 });
    await rs.connect();
    rsDb = rs.db(`zz_index_upgrade_rs_${TAG}`);
    await rsDb.dropDatabase();
  });
  afterAll(async () => {
    await rsDb?.dropDatabase().catch(() => {});
    await rs?.close().catch(() => {});
  });

  it("a record whose date moved a year out survives after the TTL declaration is removed (ttlMonitorSleepSecs=1)", async () => {
    const v1 = new RepositoryManager({ backend: new MongoBackend(mongo(rsDb)) });
    const s1 = v1.define({ name: "zzttl_rs", properties: { name: text(), seenAt: date() }, indexes: [{ name: "ttl", fields: ["seenAt"], ttlSeconds: 3 }] });
    await v1.ready();
    s1.save(s1.createInstance({ uuid: "keep", name: "keep", seenAt: new Date() }));
    s1.save(s1.createInstance({ uuid: "stale", name: "stale", seenAt: new Date() }));
    await s1.persist();
    const v2 = new RepositoryManager({ backend: new MongoBackend(mongo(rsDb)), onProvisionError: () => {} });
    const s2 = v2.define({ name: "zzttl_rs", properties: { name: text(), seenAt: date() } });
    await v2.ready();
    await s2.patch("keep", { seenAt: new Date(Date.now() + 365 * DAY) });
    // The index is still there (reported, not dropped): it expires by the field's current value.
    let stale = true;
    for (let i = 0; i < 20 && stale; i++) {
      await sleep(1000);
      stale = (await rsDb.collection("zzttl_rs").countDocuments({ uuid: "stale" })) > 0;
    }
    expect(stale).toBe(false);
    expect(await rsDb.collection("zzttl_rs").countDocuments({ uuid: "keep" })).toBe(1);
  }, 60_000);
});
