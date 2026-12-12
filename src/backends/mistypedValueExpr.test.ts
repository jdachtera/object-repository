// A value-expression comparison (the field() form) with a mistyped literal, or between columns of different
// stored types, gets the reference's answer (SQL-8): it used to be coerced on Postgres, pg-mem and MySQL, or
// refused by Postgres, where the reference never matches. Compared with InMemory.
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { eq, gt } from "../expressions/builders.js";
import { field, cmp, cond } from "../expressions/values.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("zzsqvq_");

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "zzsqvq_rows", properties: { n: integer(), label: text() } });
  await orm.ready();
  rows.save(rows.createInstance({ uuid: "r1", n: 7, label: "7" }));
  rows.save(rows.createInstance({ uuid: "r2", n: 0, label: "abc" }));
  await rows.persist();
  return rows;
}
const ids = (rows: Array<{ uuid: string }>) => rows.map((r) => r.uuid).sort();

describe("mistyped comparands in value expressions", () => {
  onEveryEngine(engines, "eq(field(label), 7)", async (b) => ids(await (await seed(b)).all().filter(eq(field("label"), 7)).list()));
  onEveryEngine(engines, "eq(field(label), 0)", async (b) => ids(await (await seed(b)).all().filter(eq(field("label"), 0)).list()));
  onEveryEngine(engines, "eq(field(n), '7')", async (b) => ids(await (await seed(b)).all().filter(eq(field("n"), "7")).list()));
  onEveryEngine(engines, "gt(field(n), '10')", async (b) => ids(await (await seed(b)).all().filter(gt(field("n"), "10")).list()));
  onEveryEngine(engines, "cmp(label, =, n) as a key", async (b) => (await (await seed(b)).all().groupByExpr(cmp(field("label"), "=", field("n")), (a) => ({ c: a.count() }))).map((g) => [g.key, g.c]).sort());
  onEveryEngine(engines, "sum(cond(cmp(n,=,'7'),1,0))", async (b) => (await (await seed(b)).all().aggregate((a) => ({ s: a.sum(cond(cmp(field("n"), "=", "7"), 1, 0)) }))).s);
});
