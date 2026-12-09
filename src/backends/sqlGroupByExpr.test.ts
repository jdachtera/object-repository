// A group key that binds a parameter (a text literal, a comparison, a cond) works on every engine: Postgres
// refuses a GROUP BY that repeats the select-list expression with fresh placeholders, so the key is grouped
// by ordinal position. Every engine is compared with the reference (InMemory).
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, boolean } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { field, cond, concat } from "../expressions/values.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("zzsqgb_");

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "zzsqgb_items", properties: { n: integer(), flag: boolean(), label: text() } });
  await orm.ready();
  items.save(items.createInstance({ uuid: "i1", n: 1, flag: true, label: "x" }));
  items.save(items.createInstance({ uuid: "i2", n: 7, flag: false, label: "y" }));
  items.save(items.createInstance({ uuid: "i3", n: 12, label: "x" }));
  items.save(items.createInstance({ uuid: "i4" }));
  await items.persist();
  return items;
}

const keys = (rows: Array<{ key: unknown; c: number }>) => rows.map((r) => [JSON.stringify(r.key), r.c]).sort();

describe("group keys with bound parameters", () => {
  onEveryEngine(engines, "groupByExpr over concat with a bound text literal", async (b) => {
    const items = await seed(b);
    return keys(await items.all().groupByExpr(concat(field("label"), "!"), (a) => ({ c: a.count() })));
  });
  onEveryEngine(engines, "groupByMany over concat with a bound text literal", async (b) => {
    const items = await seed(b);
    const rows = await items.all().groupByMany([concat(field("label"), "!"), field("n")], (a) => ({ c: a.count() }));
    return rows.map((r) => [JSON.stringify(r.key), r.c]).sort();
  });
  onEveryEngine(engines, "groupByExpr over a cond with bound branches", async (b) => {
    const items = await seed(b);
    return keys(await items.all().groupByExpr(cond(field("flag"), "yes", "no"), (a) => ({ c: a.count() })));
  });
  onEveryEngine(engines, "filtered groupByExpr with bound parameters in the key and the filter", async (b) => {
    const items = await seed(b);
    return keys(await items.all().filter(eq("label", "x")).groupByExpr(concat(field("label"), "?"), (a) => ({ c: a.count(), s: a.sum(field("n")) })));
  });
});
