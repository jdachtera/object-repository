// M4: Mongo's server still seeds an upsert's insert from filter shapes the Repository does not seed:
// contains() on an array() field stores a bare string in the array field; isNull() stores an explicit null.
// Fails on Mongo only (pre-existing: Mongo seeded these at 19579fc too).
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, array } from "../properties/factories.js";
import { eq, and, isNull, exists, contains } from "../expressions/builders.js";
import { useMongo, parity } from "./vharness.testutil.js";
import type { Backend } from "../core/Backend.js";

const m = useMongo();
async function open(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "zzmv_m4", properties: { name: text(), n: integer(), nick: text(), tags: array<string>() } });
  await orm.ready();
  return items;
}
describe("M4 upsert seeds from contains/isNull on Mongo", () => {
  parity(m, "contains(tags,'x') in the match: tags must not become the string 'x'", async (backend) => {
    const items = await open(backend);
    await items.upsert(and(eq("name", "a"), contains("tags", "x")), { set: { n: 1 } } as never);
    const raw = await backend.query({ model: "zzmv_m4", where: { type: "all" }, order: [], paging: { start: 0 } }, {} as never);
    return { storedTagsType: raw.map((r) => (r.tags === undefined ? "absent" : Array.isArray(r.tags) ? "array" : typeof r.tags)) };
  });
  parity(m, "isNull(nick) in the match: nick stays absent", async (backend) => {
    const items = await open(backend);
    await items.upsert(and(eq("name", "a"), isNull("nick")), { set: { n: 1 } } as never);
    return { rows: (await items.all().list()).length, existsNick: await items.all().filter(exists("nick")).count() };
  });
});
