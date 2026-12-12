// A group key that binds a parameter (a text literal, a comparison, a cond) works on every engine: Postgres
// refuses a GROUP BY that repeats the select-list expression with fresh placeholders, so the key is grouped
// by its select-list position. Every engine is compared with the reference (InMemory).
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, boolean } from "../properties/factories.js";
import { eq, inList } from "../expressions/builders.js";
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
  onEveryEngine(engines, "a key that binds a parameter, on a model with a column named like its alias (g0)", async (b) => {
    const orm = new RepositoryManager({ backend: b });
    const items = orm.define({ name: "zzsqgb_aliased", properties: { g0: integer(), flag: boolean() } });
    await orm.ready();
    [1, 2, 3].forEach((n) => items.save(items.createInstance({ uuid: `a${n}`, g0: n, flag: n !== 2 })));
    await items.persist();
    return keys(await items.all().groupByExpr(cond(field("flag"), "yes", "no"), (a) => ({ c: a.count() })));
  });
  onEveryEngine(engines, "a key that binds a parameter under a filter with an IN list over 1,000 values", async (b) => {
    const items = await seed(b);
    const list = [1, 7, 12, ...Array.from({ length: 1500 }, (_, i) => i + 100)];
    return keys(await items.all().filter(inList("n", list)).groupByExpr(cond(field("flag"), "yes", "no"), (a) => ({ c: a.count() })));
  });
});
