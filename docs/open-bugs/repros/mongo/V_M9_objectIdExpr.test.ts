// M9: under objectIdIdentity, value-expression comparisons on uuid or a reference field never match on Mongo.
// Fails on Mongo only (pre-existing).
import { describe } from "vitest";
import { ObjectId } from "mongodb";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, relationToOne } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { field } from "../expressions/values.js";
import { MongoBackend, objectIdIdentity } from "../backends/mongo/MongoBackend.js";
import { useMongo, parityWith } from "./vharness.testutil.js";
import type { Backend } from "../core/Backend.js";

const m = useMongo();
const O1 = "64b000000000000000000001";
const I1 = "64b0000000000000000000a1";
const I2 = "64b0000000000000000000a2";
async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const owners = orm.define({ name: "zzmv_m9o", properties: { name: text() } });
  const items = orm.define({ name: "zzmv_m9i", properties: { n: integer(), owner: relationToOne({ model: "zzmv_m9o" }) } });
  await orm.ready();
  const o = owners.createInstance({ uuid: O1, name: "Ann" });
  owners.save(o);
  await owners.persist();
  items.save(items.createInstance({ uuid: I1, n: 1, owner: o } as never));
  items.save(items.createInstance({ uuid: I2, n: 2 } as never));
  await items.persist();
  return {
    exprOwner: await items.all().filter(eq(field("owner"), O1)).count(),
    exprUuid: await items.all().filter(eq(field("uuid"), I1)).count()
  };
}
describe("M9 objectIdIdentity and value expressions", () => {
  parityWith(m, "eq(field('owner'), id) and eq(field('uuid'), id)", (db) => new MongoBackend(db as never, objectIdIdentity(ObjectId as never, { zzmv_m9i: ["owner"] })), scenario);
});
