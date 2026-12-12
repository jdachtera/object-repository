/**
 * Live Mongo against the InMemory reference: a computed patch beside array ops, null inside IN lists,
 * date buckets over text, and `$`-prefixed value paths. Each asserts the reference's answer.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MongoClient, type Db } from "mongodb";
import { requireLiveDb } from "../testing/liveDb.testutil.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { MongoBackend, type MongoDatabase } from "./mongo/MongoBackend.js";
import type { Backend } from "../core/Backend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, float, array, embedded } from "../properties/factories.js";
import { set, push, addToSet, pull } from "../repository/patch.js";
import { field, add } from "../expressions/values.js";
import { eq, inList, notInList } from "../expressions/builders.js";
import type { Expression } from "../expressions/Expression.js";

let client: MongoClient | undefined;
let n = 0;
const tag = `${process.pid}_${Math.floor(Math.random() * 1e6)}`;
const used: Db[] = [];

beforeAll(async () => {
  try {
    client = new MongoClient(process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017", { serverSelectionTimeoutMS: 3000 });
    await client.connect();
  } catch (error) {
    requireLiveDb(error);
    client = undefined;
  }
}, 30_000);
afterAll(async () => {
  for (const db of used) await db.dropDatabase().catch(() => {});
  await client?.close().catch(() => {});
});

function parity(title: string, scenario: (backend: Backend) => Promise<unknown>): void {
  it(title, async (ctx) => {
    if (!client) return ctx.skip();
    const db = client.db(`zzsmall_${tag}_${n++}`);
    used.push(db);
    const expected = await scenario(new InMemoryBackend());
    const actual = await scenario(new MongoBackend(db as unknown as MongoDatabase));
    expect(actual).toEqual(expected);
  }, 60_000);
}

async function open(backend: Backend, tags: string[]) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "small_arrays", properties: { name: text(), total: float(), tags: array<string>() } });
  await orm.ready();
  items.save(items.createInstance({ uuid: "a", name: "x", total: 1, tags }));
  await items.persist();
  return items;
}

describe("a computed set beside array ops keeps the array ops", () => {
  parity("patch: set(add(total,1)) + push", async (backend) => {
    const items = await open(backend, ["t1"]);
    await items.patch("a", { total: set(add(field("total"), 1)), tags: push("t2") });
    const row = await items.get("a");
    return { total: row!.total, tags: row!.tags };
  });
  parity("patchWhere: setExpr + addToSet, then setExpr + pull", async (backend) => {
    const items = await open(backend, ["t1", "t3"]);
    await items.patchWhere(eq("name", "x"), { total: set(add(field("total"), 1)), tags: addToSet("t2") });
    await items.patchWhere(eq("name", "x"), { total: set(add(field("total"), 1)), tags: pull("t1") });
    const row = await items.get("a");
    return { total: row!.total, tags: row!.tags };
  });
});

describe("a computed patch's array ops read the array as the reference does", () => {
  const open2 = async (backend: Backend, tags?: unknown[]) => {
    const orm = new RepositoryManager({ backend });
    const items = orm.define({ name: "small_arrays2", properties: { name: text(), total: float(), tags: array() } });
    await orm.ready();
    items.save(items.createInstance({ uuid: "a", name: "x", total: 1, ...(tags ? { tags } : {}) } as never));
    await items.persist();
    return items;
  };
  const after = async (items: Awaited<ReturnType<typeof open2>>) => {
    const row = await items.get("a");
    return { total: row!.total, tags: row!.tags };
  };
  const bump = { total: set(add(field("total"), 1)) };
  parity("push onto a missing array", async (backend) => {
    const items = await open2(backend);
    await items.patch("a", { ...bump, tags: push("q", "q") });
    return after(items);
  });
  parity("pull from a missing array", async (backend) => {
    const items = await open2(backend);
    await items.patch("a", { ...bump, tags: pull("q") });
    return after(items);
  });
  parity("addToSet keeps order and skips repeats, objects included", async (backend) => {
    const items = await open2(backend, ["a", { k: 1 }]);
    await items.patch("a", { ...bump, tags: addToSet("b", "a", { k: 1 }, "b", { k: 2 }, "$total") });
    return after(items);
  });
  parity("pull removes equal objects, numbers and $-strings", async (backend) => {
    const items = await open2(backend, [{ k: 1 }, 2, "$total", { k: 3 }, 2]);
    await items.patch("a", { ...bump, tags: pull({ k: 1 }, 2, "$total") });
    return after(items);
  });
});

describe("null inside IN lists matches an explicit null only", () => {
  const q = (where: Expression) => async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const rows = orm.define({ name: "small_nulls", properties: { name: text(), doc: embedded<Record<string, unknown>>() } });
    await orm.ready();
    rows.save(rows.createInstance({ uuid: "explicit", name: "e", doc: { s: null } }));
    rows.save(rows.createInstance({ uuid: "absent", name: "a", doc: {} }));
    rows.save(rows.createInstance({ uuid: "value", name: "v", doc: { s: "x" } }));
    await rows.persist();
    return (await rows.all().filter(where).list()).map((r) => r.uuid).sort();
  };
  parity("inList(doc.s, [null])", q(inList("doc.s", [null])));
  parity("inList(doc.s, [null, 'x'])", q(inList("doc.s", [null, "x"])));
  parity("notInList(doc.s, [null])", q(notInList("doc.s", [null])));
  parity("notInList(doc.s, [null, 'x'])", q(notInList("doc.s", [null, "x"])));
});

describe("a $-prefixed value path is refused, never an aggregation variable", () => {
  it("groupByExpr(field('$ROOT')) throws on Mongo and returns no document", async (ctx) => {
    if (!client) return ctx.skip();
    const db = client.db(`zzsmall_${tag}_${n++}`);
    used.push(db);
    const orm = new RepositoryManager({ backend: new MongoBackend(db as unknown as MongoDatabase) });
    const rows = orm.define({ name: "small_root", properties: { name: text(), secret: text() } });
    await orm.ready();
    rows.save(rows.createInstance({ uuid: "1", name: "a", secret: "s3cr3t" }));
    await rows.persist();
    await expect((rows.all() as any).groupByExpr(field("$ROOT"), (a: any) => ({ c: a.count() }))).rejects.toThrow(/Invalid field name/);
    await expect((rows.all() as any).groupByExpr(field("a.$b"), (a: any) => ({ c: a.count() }))).rejects.toThrow(/Invalid field name/);
  });
});
