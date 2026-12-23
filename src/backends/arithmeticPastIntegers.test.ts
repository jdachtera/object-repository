/**
 * Arithmetic is in doubles, as the reference computes. Postgres and MySQL compute whole numbers in 64 bits, and refuse
 * the statement over a product past them: one record with large numbers failed everybody's query over `n * m`. So they do
 * past a double's range, and Postgres over a number too close to zero for one: the records are read then, and computed here.
 */
import { expect } from "vitest";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { float, integer, text } from "../properties/factories.js";
import { add, and, bitAnd, bitOr, div, eq, existsIn, field, gt, lt, mod, mul, neg, sub, toInt, type ValueExpr } from "../expressions/index.js";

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

onEveryEngine(engines, "a group key past the exact integers is a number, that an answer can be written with", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "api_keys", properties: { n: integer(), f: float() } });
  await orm.ready();
  [{ n: MOST, f: 1e15 }, { n: 1, f: 2 ** 60 }, { n: 1, f: 2 ** 60 }].forEach((row, i) => rows.queueCreate({ uuid: `r${i}`, ...row } as never));
  await rows.persist();
  const groups = async (value: ValueExpr) =>
    (await rows.all().groupByExpr(value, (a) => ({ count: a.count() }))).map((group) => [group.key, group.count]).sort((a, b) => Number(a[0]) - Number(b[0]));
  const [sum, whole] = [await groups(add(field("n"), 1)), await groups(toInt(field("f")))];
  expect(JSON.parse(JSON.stringify([sum, whole]))).toEqual([[[2, 2], [MOST + 1, 1]], [[1e15, 1], [2 ** 60, 2]]]);
  return [sum, whole];
});

onEveryEngine(engines, "a float past what a double holds, or too close to zero, fails no read over what is computed from it", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "api_floats", properties: { n: integer(), f: float() } });
  const others = orm.define({ name: "api_others", properties: { of: text() } });
  await orm.ready();
  const values = [{ n: 1, f: 3 }, { n: 2, f: 0.5 }, { n: 3, f: 1e308 }, { n: 4, f: 5e-324 }, { n: 5, f: -1e308 }, { n: 6, f: 1.7976931348623157e308 }];
  values.forEach((row, i) => rows.queueCreate({ uuid: `r${i}`, ...row } as never));
  others.queueCreate({ uuid: "o", of: "r2" } as never);
  await rows.persist();
  await others.persist();
  const f = field("f");
  const uuids = (list: Array<{ uuid: string }>) => list.map(({ uuid }) => uuid).sort();
  const told = async (value: ValueExpr) => {
    const list = rows.all().filter(gt(value, 5));
    const groups = await rows.all().groupByExpr(value, (a) => ({ count: a.count() }));
    return {
      list: uuids(await list.list()),
      count: await list.count(),
      sorted: uuids(await rows.all().sort(value).sort("uuid").slice(0, 3).list()),
      beside: uuids(await rows.all().filter(and(lt("n", 4), gt(value, 5))).sort("n").list()),
      groups: groups.map((group) => [String(group.key), group.count]).sort(),
      sum: (await rows.all().filter(lt("n", 3)).aggregate((a) => ({ sum: a.sum(value) }))).sum,
      ranks: (await rows.all().sort(value).windowed({}, (w) => ({ rank: w.rank() }))).map(({ uuid, rank }) => `${uuid} ${rank}`).sort()
    };
  };
  const answers = { square: await told(mul(f, f)), inverse: await told(div(1, f)) };
  // (The engines don't agree on these for numbers like that: here, that they are no failure.)
  await rows.all().filter(gt(mod(f, 3), 1)).count();
  await rows.all().aggregate((a) => ({ sum: a.sum(mul(f, 10)), most: a.max(mul(f, f)), mean: a.avg(div(1, f)) }));
  expect(answers.square).toMatchObject({ list: ["r0", "r2", "r4", "r5"], count: 4, beside: ["r0", "r2"], sum: 9.25 });
  const referenced = await rows.all().filter(and(existsIn("api_others", { uuid: "of" }), gt(mul(f, f), 5))).list();
  expect(uuids(referenced)).toEqual(["r2"]);
  expect(await rows.removeWhere(gt(mul(f, f), 5))).toBe(4);
  return { ...answers, left: uuids(await rows.all().list()) };
});
