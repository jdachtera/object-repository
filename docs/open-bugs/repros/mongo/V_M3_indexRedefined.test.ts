// M3: after an index keeps its name but changes its definition (new ttlSeconds, one more key), every
// write to the model fails on Mongo; SQL engines (and Mongo at 19579fc) keep writing. Asserts the write
// succeeds. Fails on Mongo only (regression: persist now awaits ensure()).
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, date } from "../properties/factories.js";
import { set } from "../repository/patch.js";
import { useMongo, mongoBackend } from "./vharness.testutil.js";
import type { Backend } from "../core/Backend.js";

const m = useMongo();
async function redeploy(backend: Backend, first: object, second: object) {
  const props = { name: text(), n: integer(), at: date() };
  const v1 = new RepositoryManager({ backend, onProvisionError: () => {} });
  const a = v1.define({ name: "zzmv_m3", properties: props, indexes: [first] } as never) as any;
  await v1.ready();
  a.save(a.createInstance({ uuid: "1", name: "x", n: 1, at: new Date() }));
  await a.persist();
  const v2 = new RepositoryManager({ backend, onProvisionError: () => {} });
  const b = v2.define({ name: "zzmv_m3", properties: props, indexes: [second] } as never) as any;
  await v2.ready().catch(() => {}); // ready() rejected at 19579fc too; the point is the writes
  let write = "ok";
  try {
    b.save(b.createInstance({ uuid: "2", name: "y", n: 2, at: new Date() }));
    await b.persist();
  } catch (e) {
    write = `failed: ${(e as Error).message.slice(0, 100)}`;
  }
  let patched = "ok";
  try {
    await b.patch("1", { n: set(5) });
  } catch (e) {
    patched = `failed: ${(e as Error).message.slice(0, 60)}`;
  }
  return { write, patched, rows: (await b.all().list()).length };
}
describe("M3 an index redefined under the same name blocks every Mongo write", () => {
  it("ttlSeconds 3600 -> 7200", async () => {
    const r = await redeploy(mongoBackend(await m.db()), { name: "ix", fields: ["at"], ttlSeconds: 3600 }, { name: "ix", fields: ["at"], ttlSeconds: 7200 });
    console.log("ttl change:", JSON.stringify(r));
    expect(r).toEqual({ write: "ok", patched: "ok", rows: 2 });
  });
  it("plain index [name] -> [name, n]", async () => {
    const r = await redeploy(mongoBackend(await m.db()), { name: "ix", fields: ["name"] }, { name: "ix", fields: ["name", "n"] });
    console.log("key change:", JSON.stringify(r));
    expect(r).toEqual({ write: "ok", patched: "ok", rows: 2 });
  });
});
