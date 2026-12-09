// SQL-13: MySQL computes div() over integers as DECIMAL with div_precision_increment (4) more digits, so a
// group key of n / 3 is 0.33333. Compared with InMemory.
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer } from "../properties/factories.js";
import { gt } from "../expressions/builders.js";
import { field, div } from "../expressions/values.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("zzsqdiv_");

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "zzsqdiv_rows", properties: { n: integer() } });
  await orm.ready();
  [1, 2, 3].forEach((n) => rows.save(rows.createInstance({ uuid: `r${n}`, n })));
  await rows.persist();
  return rows;
}

describe("division", () => {
  onEveryEngine(engines, "filter on an integer divided by 3", async (b) => {
    const rows = await seed(b);
    return (await rows.all().filter(gt(div(field("n"), 3), 0.3333333)).list()).map((r) => r.uuid).sort();
  });
  onEveryEngine(engines, "group key of an integer divided by 3", async (b) => {
    const rows = await seed(b);
    return (await rows.all().groupByExpr(div(field("n"), 3), (a) => ({ c: a.count() }))).map((g) => g.key).sort();
  });
});
