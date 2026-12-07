// M12: dotted paths through arrays match by element on Mongo, and 'xs.0' indexes the array; the
// reference's getPath does neither (docs/QUERY_SURFACE.md §4). Fails on Mongo only (pre-existing).
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, array, embedded } from "../properties/factories.js";
import { eq, gt } from "../expressions/builders.js";
import { useMongo, parity } from "./vharness.testutil.js";
import type { Backend } from "../core/Backend.js";
import type { Expression } from "../expressions/Expression.js";
import type { JsonValue } from "../core/types.js";

const m = useMongo();
const q = (where: Expression) => async (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "zzmv_m12", properties: { name: text(), xs: array<JsonValue>(), doc: embedded<Record<string, JsonValue>>() } });
  await orm.ready();
  rows.save(rows.createInstance({ uuid: "list", name: "list", xs: [5], doc: { items: [{ sku: "a" }, { sku: "b" }] } }));
  rows.save(rows.createInstance({ uuid: "flat", name: "flat", xs: [], doc: { items: { sku: "a" } } }));
  await rows.persist();
  return (await rows.all().filter(where).list()).map((r) => r.uuid).sort();
};
describe("M12 dotted paths through arrays", () => {
  parity(m, "eq('doc.items.sku', 'a')", q(eq("doc.items.sku", "a")));
  parity(m, "gt('xs.0', 0)", q(gt("xs.0", 0)));
});
