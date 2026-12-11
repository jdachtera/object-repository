// Negation and boolean values over an absent field are two-valued, as in the reference: not(), negate,
// allOf/anyOf (SQL-5), a cond with a non-boolean test (SQL-12), and a group key with a bound text literal
// (SQL-10). Every engine is compared with the reference (InMemory); the "sum of cond with float branch"
// probes are controls.
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, float, boolean, relationToOne } from "../properties/factories.js";
import { eq, lt, not, between, inList, startsWith, and } from "../expressions/builders.js";
import { field, cmp, cond, allOf, anyOf, negate, concat, switchExpr, add } from "../expressions/values.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
import type { Model } from "../repository/Repository.js";

const engines = useEngines("zzsqva_");

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const owners = orm.define({ name: "zzsqva_owners", properties: { name: text() } });
  const items = orm.define({
    name: "zzsqva_items",
    properties: {
      n: integer(),
      f: float(),
      flag: boolean(),
      label: text(),
      owner: relationToOne<Model<typeof owners>>({ model: "zzsqva_owners" })
    }
  });
  await orm.ready();
  const o1 = owners.createInstance({ uuid: "o1", name: "Ann" });
  owners.save(o1);
  items.save(items.createInstance({ uuid: "i1", n: 1, f: 0.1, flag: true, label: "x", owner: o1 }));
  items.save(items.createInstance({ uuid: "i2", n: 7, f: 0.2, flag: false, label: "y" }));
  items.save(items.createInstance({ uuid: "i3", n: 12, f: 0.3, label: "x" })); // no flag
  items.save(items.createInstance({ uuid: "i4", f: 0.4 })); // no n, label, flag, owner
  await owners.persist();
  await items.persist();
  return { items, owners };
}

const ids = (rows: Array<{ uuid: string }>) => rows.map((r) => r.uuid).sort();
const keys = (rows: Array<{ key: unknown; c: number }>) => rows.map((r) => [JSON.stringify(r.key), r.c]).sort();

describe("negation and truth over absent values", () => {
  onEveryEngine(engines, "groupByExpr over concat with a bound text literal", async (b) => {
    const { items } = await seed(b);
    return keys(await items.all().groupByExpr(concat(field("label"), "!"), (a) => ({ c: a.count() })));
  });
  onEveryEngine(engines, "groupByMany over concat with a bound text literal", async (b) => {
    const { items } = await seed(b);
    const rows = await items.all().groupByMany([concat(field("label"), "!"), field("n")], (a) => ({ c: a.count() }));
    return rows.map((r) => [JSON.stringify(r.key), r.c]).sort();
  });
  onEveryEngine(engines, "not(eq) keeps rows where the field is absent", async (b) => {
    const { items } = await seed(b);
    return ids(await items.all().filter(not(eq("label", "x"))).list());
  });
  onEveryEngine(engines, "not(lt) keeps rows where the field is absent", async (b) => {
    const { items } = await seed(b);
    return ids(await items.all().filter(not(lt("n", 5))).list());
  });
  onEveryEngine(engines, "not(between) keeps absent", async (b) => {
    const { items } = await seed(b);
    return ids(await items.all().filter(not(between("n", 0, 5))).list());
  });
  onEveryEngine(engines, "not(eq relation) keeps absent", async (b) => {
    const { items } = await seed(b);
    return ids(await items.all().filter(not(eq("owner", "o1"))).list());
  });
  onEveryEngine(engines, "not(startsWith) keeps absent", async (b) => {
    const { items } = await seed(b);
    return ids(await items.all().filter(not(startsWith("label", "x"))).list());
  });
  onEveryEngine(engines, "not(inList) keeps absent", async (b) => {
    const { items } = await seed(b);
    return ids(await items.all().filter(not(inList("label", ["x"]))).list());
  });
  onEveryEngine(engines, "count(not(eq))", async (b) => {
    const { items } = await seed(b);
    return items.all().filter(not(and(eq("label", "x"), eq("n", 1)))).count();
  });
  onEveryEngine(engines, "groupByExpr negate over a null boolean", async (b) => {
    const { items } = await seed(b);
    return keys(await items.all().groupByExpr(negate(field("flag")), (a) => ({ c: a.count() })));
  });
  onEveryEngine(engines, "groupByExpr allOf/anyOf over a null boolean", async (b) => {
    const { items } = await seed(b);
    return {
      and: keys(await items.all().groupByExpr(allOf(field("flag"), true), (a) => ({ c: a.count() }))),
      or: keys(await items.all().groupByExpr(anyOf(field("flag"), false), (a) => ({ c: a.count() })))
    };
  });
  onEveryEngine(engines, "sum of cond over negate of null boolean", async (b) => {
    const { items } = await seed(b);
    return items.all().aggregate((a) => ({ s: a.sum(cond(negate(field("flag")), 1, 0)) }));
  });
  onEveryEngine(engines, "filter eq(negate(flag), true)", async (b) => {
    const { items } = await seed(b);
    return ids(await items.all().filter(eq(negate(field("flag")), true)).list());
  });
  onEveryEngine(engines, "cond with a numeric test", async (b) => {
    const { items } = await seed(b);
    return items.all().aggregate((a) => ({ s: a.sum(cond(field("n"), 1, 0)) }));
  });
  onEveryEngine(engines, "cond with a text test", async (b) => {
    const { items } = await seed(b);
    return items.all().aggregate((a) => ({ s: a.sum(cond(field("label"), 1, 0)) }));
  });
  onEveryEngine(engines, "sum of cond with float branch", async (b) => {
    const { items } = await seed(b);
    return items.all().aggregate((a) => ({
      s: a.sum(cond(cmp(field("n"), ">", 0), field("f"), 0)),
      av: a.avg(cond(cmp(field("n"), ">", 0), field("f"), 0)),
      s2: a.sum(switchExpr([[cmp(field("n"), ">", 5), field("f")]], field("n"))),
      av2: a.avg(switchExpr([[cmp(field("n"), ">", 5), field("f")]], field("n"))),
      s3: a.sum(cond(cmp(field("n"), ">", 0), field("n"), null)),
      av3: a.avg(cond(cmp(field("n"), ">", 0), field("n"), null)),
      av4: a.avg(field("n")),
      s5: a.sum(add(field("f"), field("f")))
    }));
  });
  onEveryEngine(engines, "grouped avg/sum of cond with float branch", async (b) => {
    const { items } = await seed(b);
    const rows = await items.all().groupBy("label", (a) => ({
      s: a.sum(cond(cmp(field("n"), ">", 0), field("f"), 0)),
      av: a.avg(cond(cmp(field("n"), ">", 5), field("f"), null)),
      av3: a.avg(cond(cmp(field("n"), ">", 5), field("n"), null))
    }));
    return rows.map((r) => [r.key, r.s, r.av, r.av3]).sort();
  });
});
