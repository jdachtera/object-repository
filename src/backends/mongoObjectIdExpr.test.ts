/**
 * Under `objectIdIdentity`, value expressions read the key and the reference fields as the model's ids
 * (hex strings): `field("uuid")` reads `_id`, not a `uuid` field no document has, and `field("owner")`
 * an ObjectId read as its string — so comparisons with an id, group keys and computed patches over them
 * give the reference's answers. Live Mongo only: skipped without MONGO_URL unless REQUIRE_LIVE_DBS.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoClient, ObjectId, type Db } from "mongodb";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, relationToOne, text } from "../properties/factories.js";
import { eq, neq } from "../expressions/builders.js";
import { cmp, concat, field } from "../expressions/values.js";
import { set } from "../repository/patch.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { MongoBackend, objectIdIdentity, type MongoDatabase } from "./mongo/MongoBackend.js";
import { requireLiveDb } from "../testing/liveDb.testutil.js";
import type { Backend } from "../core/Backend.js";

const live = !!process.env.MONGO_URL || !!process.env.REQUIRE_LIVE_DBS;
let client: MongoClient | undefined;
let db: Db | undefined;
let n = 0;

beforeAll(async () => {
  if (!live) return;
  try {
    client = await new MongoClient(process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017", { serverSelectionTimeoutMS: 2000 }).connect();
  } catch (error) {
    requireLiveDb(error);
  }
});
afterAll(async () => {
  await db?.dropDatabase().catch(() => {});
  await client?.close();
});

async function mongo(): Promise<Backend> {
  await db?.dropDatabase();
  db = client!.db(`moe_${process.pid}_${n++}`);
  return new MongoBackend(db as unknown as MongoDatabase, objectIdIdentity(ObjectId as never, { moe_items: ["owner", "owner2"] }));
}

const O1 = "64b000000000000000000001";
const I1 = "64b0000000000000000000a1";
const I2 = "64b0000000000000000000a2";

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const owners = orm.define({ name: "moe_owners", properties: { name: text() } });
  const items = orm.define({ name: "moe_items", properties: { n: integer(), label: text(), owner: relationToOne({ model: "moe_owners" }), owner2: relationToOne({ model: "moe_owners" }) } });
  await orm.ready();
  const o = owners.createInstance({ uuid: O1, name: "Ann" });
  owners.save(o);
  await owners.persist();
  items.save(items.createInstance({ uuid: I1, n: 1, owner: o } as never));
  items.save(items.createInstance({ uuid: I2, n: 2 } as never));
  await items.persist();
  const groups = (await (items.all() as any).groupByExpr(cmp(field("owner"), "=", O1), (a: any) => ({ c: a.count() }))) as { key: unknown; c: number }[];
  await items.patchWhere(eq(field("uuid"), I2), { label: set(concat(field("uuid"), "!")) } as never);
  // A computed copy of an id into a reference field is found by an equality on it, as on the reference.
  await items.patchWhere(eq("uuid", I1), { owner2: set(field("owner")) } as never);
  // So is an id a patch sets as it is.
  await items.patch(I2, { owner2: O1 } as never);
  return {
    byOwner: await items.all().filter(eq(field("owner"), O1)).count(),
    byUuid: await items.all().filter(eq(field("uuid"), I1)).count(),
    byOwner2: await items.all().filter(eq("owner2", O1)).count(),
    byOwner2Expr: await items.all().filter(eq(field("owner2"), O1)).count(),
    notUuid: await items.all().filter(neq(field("uuid"), I1)).count(),
    groups: groups.map((g) => [g.key, g.c]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    labels: (await items.all().list()).map((r) => [r.uuid, r.label ?? null]).sort()
  };
}

describe("objectIdIdentity and value expressions", () => {
  it.skipIf(!live)("compare, group and compute over the key and reference fields as the reference does", async (context) => {
    if (!client) return context.skip();
    const expected = await scenario(new InMemoryBackend());
    expect(expected.byOwner).toBe(1);
    expect(expected.byOwner2).toBe(2);
    expect(await scenario(await mongo())).toEqual(expected);
  });
});

describe("a custom MongoIdentity and value expressions (M14)", () => {
  const custom = (withExpressions: boolean) => ({
    field: "key",
    encode: (id: string) => `k:${id}`,
    decode: (stored: unknown) => String(stored).slice(2),
    ...(withExpressions ? { expressions: { read: (stored: unknown) => ({ $substrCP: [stored, 2, 1000] }), write: (id: unknown) => ({ $concat: ["k:", id] }) } } : {})
  });

  async function scenario(backend: Backend) {
    const orm = new RepositoryManager({ backend });
    const items = orm.define({ name: "moe_custom", properties: { n: integer() } });
    await orm.ready();
    items.save(items.createInstance({ uuid: "a1", n: 1 }));
    items.save(items.createInstance({ uuid: "a2", n: 2 }));
    await items.persist();
    const groups = (await (items.all() as any).groupByExpr(field("uuid"), (a: any) => ({ c: a.count() }))) as { key: unknown; c: number }[];
    return { byUuid: await items.all().filter(eq(field("uuid"), "a1")).count(), keys: groups.map((g) => g.key).sort() };
  }

  it.skipIf(!live)("with expressions: reads its key as the model's id", async (context) => {
    if (!client) return context.skip();
    await db?.dropDatabase();
    db = client.db(`moe_${process.pid}_${n++}`);
    const backend = new MongoBackend(db as unknown as MongoDatabase, custom(true));
    expect(await scenario(backend)).toEqual(await scenario(new InMemoryBackend()));
  });

  it.skipIf(!live)("without them: refuses the value expression rather than read the stored key", async (context) => {
    if (!client) return context.skip();
    await db?.dropDatabase();
    db = client.db(`moe_${process.pid}_${n++}`);
    const backend = new MongoBackend(db as unknown as MongoDatabase, custom(false));
    await expect(scenario(backend)).rejects.toThrow(/aggregation expressions/);
  });
});

describe("an identity that keeps the model's id as it is", () => {
  it.skipIf(!live)("needs no mapping in value expressions, group keys or countDistinct", async (context) => {
    if (!client) return context.skip();
    await db?.dropDatabase();
    db = client.db(`moe_${process.pid}_${n++}`);
    const identity = { field: "_id", encode: (id: string) => id, decode: (stored: unknown) => String(stored), references: { moe_kept: ["owner"] } };
    const run = async (backend: Backend) => {
      const orm = new RepositoryManager({ backend });
      const owners = orm.define({ name: "moe_kowners", properties: { name: text() } });
      const items = orm.define({ name: "moe_kept", properties: { n: integer(), owner: relationToOne({ model: "moe_kowners" }) } });
      await orm.ready();
      const o = owners.createInstance({ uuid: "o1", name: "Ann" });
      owners.save(o);
      await owners.persist();
      items.save(items.createInstance({ uuid: "a1", n: 1, owner: o } as never));
      items.save(items.createInstance({ uuid: "a2", n: 2, owner: o } as never));
      await items.persist();
      return {
        byUuid: await items.all().filter(eq(field("uuid"), "a1")).count(),
        byOwner: await items.all().filter(eq(field("owner"), "o1")).count(),
        distinct: await items.all().aggregate((a: any) => ({ c: a.countDistinct("owner") }))
      };
    };
    expect(await run(new MongoBackend(db as unknown as MongoDatabase, identity))).toEqual(await run(new InMemoryBackend()));
  });
});
