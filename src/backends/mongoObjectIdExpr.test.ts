/**
 * Under `objectIdIdentity`, value expressions read the key and the reference fields as the model's ids
 * (hex strings): `field("uuid")` reads `_id`, not a `uuid` field no document has, and `field("owner")`
 * an ObjectId read as its string — so comparisons with an id, group keys and computed patches over them
 * give the reference's answers (M9). Live Mongo only: skipped without MONGO_URL unless REQUIRE_LIVE_DBS.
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
    expect(expected.byOwner2).toBe(1);
    expect(await scenario(await mongo())).toEqual(expected);
  });
});
