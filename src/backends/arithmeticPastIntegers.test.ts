/**
 * Arithmetic is in doubles, as the reference computes. Postgres and MySQL compute whole numbers in 64 bits, and refuse
 * the statement over a product past them: one record with large numbers failed everybody's query over `n * m`.
 */
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { float, integer } from "../properties/factories.js";
import { add, bitAnd, bitOr, div, eq, field, gt, lt, mod, mul, neg, sub, toInt } from "../expressions/index.js";

const engines = useEngines("api_");
const MOST = Number.MAX_SAFE_INTEGER;

onEveryEngine(engines, "integers whose product is past 64 bits fail no filter, sort, group or sum over it", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "api_rows", properties: { n: integer(), m: integer(), f: float() } });
  await orm.ready();
  const values = [
    { n: 3, m: 7, f: 0.5 },
    { n: MOST, m: MOST, f: 1e18 },
    { n: -MOST, m: MOST, f: 9.3e18 },
    { n: MOST, m: 0, f: -1e30 },
    { m: 5, f: -2.5 },
    { n: 1000, m: -13, f: 1e15 }
  ];
  values.forEach((row, i) => rows.queueCreate({ uuid: `r${i}`, ...row } as never));
  await rows.persist();
  const [n, m, f] = [field("n"), field("m"), field("f")];
  const found = async (expr: Parameters<typeof gt>[0]) => (await rows.all().filter(gt(expr, 5)).sort("uuid").list()).map((row) => row.uuid);
  const cube = mul(n, m, m);
  return {
    product: await found(mul(n, m)),
    cube: await found(cube),
    others: [
      await found(add(cube, n)),
      await found(sub(neg(cube), 1)),
      await found(div(cube, m)),
      await found(mod(n, m)),
      await found(mod(MOST, n))
    ],
    toInt: await found(toInt(cube)),
    float: await found(toInt(f)),
    // Past 64 bits the integer wraps around in JavaScript, and is the nearest there is on SQLite: here, that it is no failure.
    bits: [
      await rows.all().filter(eq(bitAnd(cube, 255), 17)).count(),
      await rows.all().filter(eq(bitOr(f, 1), 2)).count(),
      await found(bitAnd(n, 12))
    ],
    sorted: (await rows.all().filter(lt("m", 1000)).sort(mul(n, m)).sort("uuid").list()).map((row) => row.uuid),
    sum: await rows.all().aggregate((a) => ({ total: a.sum(mul(n, m)), least: a.min(cube), mean: a.avg(mul(n, 3)) })),
    groups: (await rows.all().groupByExpr(mul(n, m), (a) => ({ count: a.count() })))
      .map((group) => [group.key, group.count])
      .sort((a, b) => Number(a[0]) - Number(b[0]))
  };
});
