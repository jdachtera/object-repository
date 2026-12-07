/**
 * `sum` and `avg` give the same number on every engine (ARCHITECTURE.md §11), and that number is the
 * compensated (Kahan–Babuška–Neumaier) sum — what SQLite ≥ 3.43 `SUM`/`AVG` compute, and Mongo's
 * double-double `$sum` on all but near-tie inputs.
 *
 * The reference added left to right: 0.1 + 0.2 + 0.3 was 0.6000000000000001 there (and on IndexedDB,
 * Postgres and MySQL) but 0.6 on SQLite and Mongo, and a plain sum depends on row order too. The reference
 * now compensates. Postgres and MySQL `SUM` add naively in scan order, so over a non-integer value they
 * return each group's values (`array_agg` / `JSON_ARRAYAGG`) and the backend sums them with the
 * reference; an integer `SUM` stays in SQL (it is exact), and an integer `AVG` divides that exact sum by
 * the count (MySQL's own `AVG` returned 1.6667 for 5/3).
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text, integer, float } from "../properties/factories.js";
import { field, mul, add, coalesce } from "../expressions/values.js";
import { eq } from "../expressions/builders.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("fag_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

const DATASETS: Record<string, number[]> = {
  tenths: [0.1, 0.2, 0.3],
  money: [10.1, 20.2, 30.3],
  ten: Array(10).fill(0.1),
  mixed: [1, 0.25, 7, 0.1, 3.3, 2]
};

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "fag_rows", properties: { set: text(), v: float(), q: integer(), n: integer() } });
  await orm.ready();
  // Inserted in reverse uuid order: an engine scanning in key order sees them reversed.
  let i = 0;
  for (const [set, values] of Object.entries(DATASETS)) {
    values.forEach((v, k) => rows.save(rows.createInstance({ uuid: String(999 - i++), set, v, q: k + 1, n: [1, 2, 2][k % 3] })));
  }
  rows.save(rows.createInstance({ uuid: "nulls", set: "empty" })); // no v, q or n
  await rows.persist();
  const totals = await rows.all().groupBy("set", (a) => ({
    sum: a.sum("v"),
    avg: a.avg("v"),
    weighted: a.sum(mul(field("v"), field("q"))),
    padded: a.sum(coalesce(field("v"), 0)),
    shifted: a.avg(add(field("v"), 0.1)),
    nAvg: a.avg("n"),
    nSum: a.sum("n")
  }));
  const overall = await rows.all().aggregate((a) => ({ sum: a.sum("v"), avg: a.avg("v") }));
  const none = await rows.all().filter(eq("set", "nothing")).aggregate((a) => ({ sum: a.sum("v"), avg: a.avg("v") }));
  return { totals: totals.map(({ key, ...values }) => [key, values] as const).sort((x, y) => String(x[0]).localeCompare(String(y[0]))), overall, none };
}

describe("float sum/avg are compensated on every engine", () => {
  for (const engine of every) {
    it(`sums and averages like the reference [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      try {
        const result = await scenario(backend);
        expect(result).toEqual(await scenario(engines.reference()));
        const byKey = Object.fromEntries(result.totals) as Record<string, Record<string, number>>;
        expect(byKey.tenths).toMatchObject({ sum: 0.6, avg: 0.19999999999999998, nAvg: 5 / 3, nSum: 5 });
        expect(byKey.money).toMatchObject({ sum: 60.6, avg: 20.2 });
        expect(byKey.ten).toMatchObject({ sum: 1, avg: 0.1 });
        expect(byKey.empty).toEqual({ sum: 0, avg: 0, weighted: 0, padded: 0, shifted: 0.1, nAvg: 0, nSum: 0 });
        expect(result.none).toEqual({ sum: 0, avg: 0 });
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    });
  }
});
