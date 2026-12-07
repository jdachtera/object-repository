// M7: a unique index over an embedded() field holding arrays is enforced per element on Mongo.
// Fails on Mongo only (pre-existing; A4a refuses only declared array() fields).
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, embedded } from "../properties/factories.js";
import { useMongo, parity } from "./vharness.testutil.js";
import type { Backend } from "../core/Backend.js";

const m = useMongo();
describe("M7 unique over embedded<string[]>", () => {
  parity(m, "['a','b'] then ['b','c'] then ['b','a'] then ['a','b']", async (backend: Backend) => {
    const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
    const rows = orm.define({ name: "zzmv_m7", properties: { name: text(), members: embedded<string[]>() }, indexes: [{ name: "members_u", fields: ["members"], unique: true }] });
    await orm.ready();
    const out: string[] = [];
    for (const [uuid, members] of [["1", ["a", "b"]], ["2", ["b", "c"]], ["3", ["b", "a"]], ["4", ["a", "b"]]] as const) {
      try {
        rows.save(rows.createInstance({ uuid, name: uuid, members: [...members] }));
        await rows.persist();
        out.push(`${uuid}:ok`);
      } catch {
        out.push(`${uuid}:dup`);
      }
    }
    return out;
  });
});
