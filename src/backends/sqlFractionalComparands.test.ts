// SQL-11: a fractional or huge number compared with an integer() column is bound as text and Postgres (and
// pg-mem) fail to parse it as bigint, inline and through the = ANY path for long lists. Compared with InMemory.
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, float, relationToOne, scalar, date } from "../properties/factories.js";
import { eq, gt, inList, notInList, lt, neq, between } from "../expressions/builders.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
import type { Model } from "../repository/Repository.js";
import type { StandardSchemaV1 } from "../core/standardSchema.js";

const engines = useEngines("zzsqnum_");
const anyValue: StandardSchemaV1<unknown, string | number> = { "~standard": { version: 1, vendor: "t", validate: (v) => ({ value: v as string | number }) } };

const AWKWARD = ["x", "it's", 'q"uote', "back\\slash", "{brace}", "a,b", "NULL", "", " ", "é😀", "\\\"", "[1]"];

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const owners = orm.define({ name: "zzsqnum_owners", properties: { name: text() } });
  const items = orm.define({
    name: "zzsqnum_items",
    properties: {
      n: integer(),
      f: float(),
      label: text(),
      code: scalar<string | number, string | number>(anyValue, { encode: (v) => v as never, decode: (s) => s }),
      owner: relationToOne<Model<typeof owners>>({ model: "zzsqnum_owners" })
    }
  });
  await orm.ready();
  const o1 = owners.createInstance({ uuid: "o1", name: "Ann" });
  owners.save(o1);
  AWKWARD.forEach((label, i) => items.save(items.createInstance({ uuid: `i${i}`, n: i, f: i / 10, label, code: i % 2 ? String(i) : i, owner: i % 3 ? o1 : null })));
  items.save(items.createInstance({ uuid: "none" }));
  await owners.persist();
  await items.persist();
  return { items, owners };
}

const ids = (rows: Array<{ uuid: string }>) => rows.map((r) => r.uuid).sort();
const filler = (n: number, f: (i: number) => unknown) => Array.from({ length: n }, (_, i) => f(i));

describe("IN lists", () => {
  for (const size of [0, 1500]) {
    onEveryEngine(engines, `inList of awkward strings (+${size})`, async (b) => {
      const { items } = await seed(b);
      return ids(await items.all().filter(inList("label", [...AWKWARD.slice(1), ...(filler(size, (i) => `zz${i}`) as string[])])).list());
    });
    onEveryEngine(engines, `notInList of awkward strings (+${size})`, async (b) => {
      const { items } = await seed(b);
      return ids(await items.all().filter(notInList("label", [...AWKWARD.slice(2), ...(filler(size, (i) => `zz${i}`) as string[])])).list());
    });
    onEveryEngine(engines, `inList of a relation (+${size})`, async (b) => {
      const { items } = await seed(b);
      return ids(await items.all().filter(inList("owner", ["o1", ...(filler(size, (i) => `zz${i}`) as string[])])).list());
    });
    onEveryEngine(engines, `inList of a scalar column, mixed types (+${size})`, async (b) => {
      const { items } = await seed(b);
      return ids(await items.all().filter(inList("code", [1, "1", 2, "3", 4, ...(filler(size, (i) => i + 100) as number[])])).list());
    });
    onEveryEngine(engines, `inList of fractional numbers on an integer column (+${size})`, async (b) => {
      const { items } = await seed(b);
      return ids(await items.all().filter(inList("n", [1.5, 2, ...(filler(size, (i) => i + 100.5) as number[])])).list());
    });
    onEveryEngine(engines, `inList of floats incl. 1e21 (+${size})`, async (b) => {
      const { items } = await seed(b);
      return ids(await items.all().filter(inList("f", [0.1, 0.30000000000000004, 1e21, 1e-7, ...(filler(size, (i) => i + 100.5) as number[])])).list());
    });
  }
  onEveryEngine(engines, "eq/gt/lt with a fractional comparand on an integer column", async (b) => {
    const { items } = await seed(b);
    return {
      eq: ids(await items.all().filter(eq("n", 1.5)).list()),
      gt: ids(await items.all().filter(gt("n", 9.5)).list()),
      lt: ids(await items.all().filter(lt("n", 1.5)).list())
    };
  });
  onEveryEngine(engines, "lt with 1e21 on an integer column", async (b) => {
    const { items } = await seed(b);
    return ids(await items.all().filter(lt("n", 1e21)).list());
  });
  onEveryEngine(engines, "neq and between with fractional or huge ends on an integer column", async (b) => {
    const { items } = await seed(b);
    return {
      neq: ids(await items.all().filter(neq("n", 1.5)).list()),
      between: ids(await items.all().filter(between("n", 0.5, 3.5)).list()),
      huge: ids(await items.all().filter(between("n", -1e21, 1e21)).list())
    };
  });
  onEveryEngine(engines, "a fractional comparand on a date() column", async (b) => {
    const orm = new RepositoryManager({ backend: b });
    const events = orm.define({ name: "zzsqnum_events", properties: { at: date() } });
    await orm.ready();
    [1000, 2000, 3000].forEach((ms, i) => events.save(events.createInstance({ uuid: `e${i}`, at: new Date(ms) })));
    events.save(events.createInstance({ uuid: "none" }));
    await events.persist();
    return {
      gt: ids(await events.all().filter(gt("at", 1500.5)).list()),
      between: ids(await events.all().filter(between("at", 999.5, 2000.5)).list()),
      notIn: ids(await events.all().filter(notInList("at", [1000.5, 2000])).list())
    };
  });
});
