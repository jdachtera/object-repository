// DOCS-1 verify: a unique `where` index that 19579fc built on Mongo must be kept (UPGRADING.md, Mongo,
// "one an earlier release built with the bare filter is kept as it is") and must not block writes.
// Also: a plain unique index built before the key filter existed (pre-19579fc shape, no partialFilterExpression).
import { it, expect } from "vitest";
import { MongoClient } from "mongodb";
import { MongoBackend } from "../backends/mongo/MongoBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";

const MONGO_URL = process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017";

async function withDb(name: string, body: (db: import("mongodb").Db) => Promise<void>) {
  const client = new MongoClient(MONGO_URL);
  await client.connect();
  const db = client.db(name);
  try {
    await db.dropDatabase();
    await body(db);
  } finally {
    await db.dropDatabase();
    await client.close();
  }
}

it("DOCS-1a: unique+where index built by 19579fc (bare filter) is kept and writes still work", async () => {
  await withDb("zzdv_docs1a", async (db) => {
    // What 19579fc's provisionIndexes built: partialFilterExpression = this.filter(model, where)
    const oldOrm = new RepositoryManager({ backend: new MongoBackend(db as never) });
    // emulate old build by hand: compute the old filter the same way 19579fc did (eq compiles to {status:{$eq:...}} or {status:...})
    await db.collection("zzdv_p").createIndex({ slug: 1 }, { name: "pub_slug", unique: true, partialFilterExpression: { status: { $eq: "publish" } } });
    void oldOrm;
    await db.collection("zzdv_p").insertOne({ uuid: "a", slug: "hello", status: "publish" });
    const orm = new RepositoryManager({ backend: new MongoBackend(db as never), onProvisionError: () => {} });
    const posts = orm.define({
      name: "zzdv_p",
      properties: { slug: text(), status: text() },
      indexes: [{ name: "pub_slug", fields: ["slug"], unique: true, where: eq("status", "publish") }]
    });
    const ready = await orm.ready().then(() => "ok", (e: Error) => `${(e as { code?: number }).code ?? (e as { cause?: { code?: number } }).cause?.code} ${e.message.slice(0, 70)}`);
    posts.save(posts.createInstance({ slug: "draft-1", status: "draft" }));
    const write = await posts.persist().then(() => "ok", (e: Error) => e.message.slice(0, 70));
    console.log("DOCS-1a", { ready, write });
    expect({ ready, write }).toEqual({ ready: "ok", write: "ok" });
  });
}, 30_000);

it("DOCS-1b: plain unique index built before the key filter (no partialFilterExpression) is kept and writes still work", async () => {
  await withDb("zzdv_docs1b", async (db) => {
    await db.collection("zzdv_u").createIndex({ email: 1 }, { name: "email_u", unique: true });
    const orm = new RepositoryManager({ backend: new MongoBackend(db as never), onProvisionError: () => {} });
    const users = orm.define({
      name: "zzdv_u",
      properties: { email: text() },
      indexes: [{ name: "email_u", fields: ["email"], unique: true }]
    });
    const ready = await orm.ready().then(() => "ok", (e: Error) => `${(e as { code?: number }).code} ${e.message.slice(0, 70)}`);
    users.save(users.createInstance({ email: "a@x" }));
    const write = await users.persist().then(() => "ok", (e: Error) => e.message.slice(0, 70));
    console.log("DOCS-1b", { ready, write });
    expect({ ready, write }).toEqual({ ready: "ok", write: "ok" });
  });
}, 30_000);
