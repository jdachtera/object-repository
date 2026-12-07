// M5 (documented residual, docs/QUERY_SURFACE.md:80-82): $eq with an array comparand also matches a
// stored array holding it as an element. Fails on Mongo only.
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, array } from "../properties/factories.js";
import { eq, contains } from "../expressions/builders.js";
import { useMongo, parity } from "./vharness.testutil.js";
import type { Backend } from "../core/Backend.js";
import type { Expression } from "../expressions/Expression.js";
import type { JsonValue } from "../core/types.js";

const m = useMongo();
const q = (where: Expression) => async (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "zzmv_m5", properties: { name: text(), xs: array<JsonValue>() } });
  await orm.ready();
  rows.save(rows.createInstance({ uuid: "nested", name: "nested", xs: [[1, 2], 3] }));
  rows.save(rows.createInstance({ uuid: "flat", name: "flat", xs: [1, 2] }));
  await rows.persist();
  return (await rows.all().filter(where).list()).map((r) => r.uuid).sort();
};
describe("M5 nested-array equality", () => {
  parity(m, "eq(xs, [1,2])", q(eq("xs", [1, 2])));
  parity(m, "contains(xs, [1,2])", q(contains("xs", [1, 2] as never)));
});
