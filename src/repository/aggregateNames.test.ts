import { describe } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";

const engines = useEngines("aggn_");

// An aggregate's result name is the caller's choice. One that a store gives a meaning of its own (Mongo's
// `_id` group key, a `$` operator prefix) must come back like any other name, on every engine.
describe("aggregate result names", () => {
  onEveryEngine(engines, "named _id, $x and constructor", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const sales = orm.define({ name: "aggn_sales", properties: { shop: text(), amount: integer() } });
    await orm.ready();
    for (const [uuid, shop, amount] of [["s1", "a", 2], ["s2", "a", 3], ["s3", "b", 5]] as const) {
      sales.save(sales.createInstance({ uuid, shop, amount }));
    }
    await sales.persist();
    const groups = await sales.all().groupBy("shop", (a) => ({ _id: a.sum("amount"), $x: a.count(), constructor: a.max("amount") }));
    return groups.map((g) => [g.key, g._id, g.$x, g.constructor]).sort();
  });
});
