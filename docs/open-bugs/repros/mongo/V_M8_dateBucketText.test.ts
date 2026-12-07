// M8: a date bucket (year/dateToString) over a value Number() can't read throws on Mongo; the reference gives null.
// Fails on Mongo only. At 19579fc ($toDate alone) the same data also threw (on the numeric string);
// HEAD ($toDate($toLong)) throws on any non-numeric string, ISO dates included.
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { field, year } from "../expressions/values.js";
import { eq } from "../expressions/builders.js";
import { useMongo, parity } from "./vharness.testutil.js";
import type { Backend } from "../core/Backend.js";

const m = useMongo();
async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "zzmv_m8", properties: { label: text(), n: integer() } });
  await orm.ready();
  rows.save(rows.createInstance({ uuid: "1", label: "2020-01-01", n: 1 }));
  rows.save(rows.createInstance({ uuid: "2", label: "1700000000000", n: 2 }));
  rows.save(rows.createInstance({ uuid: "3", n: 3 }));
  await rows.persist();
  return rows;
}
const attempt = async (f: () => Promise<unknown>) => { try { return await f(); } catch (e) { return `threw: ${(e as Error).message.slice(0, 80)}`; } };
describe("M8 $toLong over a non-numeric string", () => {
  parity(m, "groupByExpr(year(label))", async (backend) => {
    const rows = await seed(backend);
    return attempt(async () => ((await (rows.all() as any).groupByExpr(year(field("label")), (a: any) => ({ c: a.count() }))) as any[]).map((g) => [g.key, g.c]).sort());
  });
  parity(m, "filter eq(year(label), 2023)", async (backend) => {
    const rows = await seed(backend);
    return attempt(() => rows.all().filter(eq(year(field("label")), 2023)).count());
  });
});
