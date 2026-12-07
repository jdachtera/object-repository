// M6: inList/notInList with a null member treat an absent field as null on Mongo (eq/neq(null) do not).
// Fails on Mongo only (pre-existing).
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, embedded } from "../properties/factories.js";
import { inList, notInList } from "../expressions/builders.js";
import { useMongo, parity } from "./vharness.testutil.js";
import type { Backend } from "../core/Backend.js";
import type { Expression } from "../expressions/Expression.js";

const m = useMongo();
const q = (where: Expression) => async (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "zzmv_m6", properties: { name: text(), doc: embedded<Record<string, unknown>>() } });
  await orm.ready();
  rows.save(rows.createInstance({ uuid: "explicit", name: "e", doc: { s: null } }));
  rows.save(rows.createInstance({ uuid: "absent", name: "a", doc: {} }));
  rows.save(rows.createInstance({ uuid: "value", name: "v", doc: { s: "x" } }));
  await rows.persist();
  return (await rows.all().filter(where).list()).map((r) => r.uuid).sort();
};
describe("M6 null inside IN lists", () => {
  parity(m, "inList(doc.s, [null])", q(inList("doc.s", [null])));
  parity(m, "notInList(doc.s, [null])", q(notInList("doc.s", [null])));
});
