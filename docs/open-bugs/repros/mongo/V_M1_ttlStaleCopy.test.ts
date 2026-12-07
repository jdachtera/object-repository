// M1: a TTL index left in the database after it is taken out of define() keeps deleting by a frozen
// __ttl copy. Needs a mongod with ttlMonitorSleepSecs=1, e.g. MONGO_URL="mongodb://127.0.0.1:27018/?replicaSet=rs0".
// Fails on Mongo (regression: the __ttl copy is new in 19579fc..HEAD).
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, date } from "../properties/factories.js";
import { set } from "../repository/patch.js";
import { useMongo, mongoBackend } from "./vharness.testutil.js";

const m = useMongo();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
describe("M1 stale __ttl copy", () => {
  it("a record whose date moved a year out survives after the TTL declaration is removed", async () => {
    const db = await m.db();
    const v1 = new RepositoryManager({ backend: mongoBackend(db) });
    const s1 = v1.define({ name: "zzmv_m1", properties: { name: text(), seenAt: date() }, indexes: [{ name: "ttl", fields: ["seenAt"], ttlSeconds: 3 }] });
    await v1.ready();
    s1.save(s1.createInstance({ uuid: "keep", name: "keep", seenAt: new Date() }));
    await s1.persist();
    const v2 = new RepositoryManager({ backend: mongoBackend(db) });
    const s2 = v2.define({ name: "zzmv_m1", properties: { name: text(), seenAt: date() } });
    await v2.ready();
    await s2.patch("keep", { seenAt: set(new Date(Date.now() + 365 * 86_400_000)) });
    console.log("stored:", JSON.stringify(await db.collection("zzmv_m1").findOne({ uuid: "keep" })));
    let alive = true;
    for (let i = 0; i < 15 && alive; i++) {
      await sleep(1000);
      alive = (await db.collection("zzmv_m1").countDocuments({ uuid: "keep" })) > 0;
    }
    expect(alive).toBe(true);
  }, 60_000);
});
