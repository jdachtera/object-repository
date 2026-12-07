// M2: a patch mixing a computed set (setExpr) with push/addToSet/pull loses the array op on Mongo.
// Fails on Mongo only (pre-existing at 19579fc). Run: MONGO_URL=mongodb://127.0.0.1:27017 pnpm exec vitest run <this file>
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, float, array } from "../properties/factories.js";
import { set, push, addToSet, pull } from "../repository/patch.js";
import { field, add } from "../expressions/values.js";
import { eq } from "../expressions/builders.js";
import { useMongo, parity } from "./vharness.testutil.js";
import type { Backend } from "../core/Backend.js";

const m = useMongo();
async function open(backend: Backend, tags: string[]) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "zzmv_m2", properties: { name: text(), total: float(), tags: array<string>() } });
  await orm.ready();
  items.save(items.createInstance({ uuid: "a", name: "x", total: 1, tags }));
  await items.persist();
  return items;
}
describe("M2 setExpr beside array ops", () => {
  parity(m, "patch: set(add(total,1)) + push", async (backend) => {
    const items = await open(backend, ["t1"]);
    await items.patch("a", { total: set(add(field("total"), 1)), tags: push("t2") });
    const row = await items.get("a");
    return { total: row!.total, tags: row!.tags };
  });
  parity(m, "patchWhere: setExpr + addToSet, then setExpr + pull", async (backend) => {
    const items = await open(backend, ["t1", "t3"]);
    await items.patchWhere(eq("name", "x"), { total: set(add(field("total"), 1)), tags: addToSet("t2") });
    await items.patchWhere(eq("name", "x"), { total: set(add(field("total"), 1)), tags: pull("t1") });
    const row = await items.get("a");
    return { total: row!.total, tags: row!.tags };
  });
});
