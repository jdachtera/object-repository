/**
 * Arithmetic is in doubles, as the reference computes. Postgres and MySQL compute whole numbers in 64 bits, and refuse
 * the statement over a product past them: one record with large numbers failed everybody's query over `n * m`. So they do
 * past a double's range, and Postgres over a number too close to zero for one: the records are read then, and computed here.
 */
import { expect } from "vitest";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { array, bigint, embedded, float, integer, text, vector } from "../properties/factories.js";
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

onEveryEngine(engines, "a sum of bigint() values past 64 bits is exact, and a record with something else there fails nobody's", async (backend) => {
  const before = new RepositoryManager({ backend });
  before.define({ name: "api_bigs", properties: { g: integer() } });
  await before.ready();
  // Stored before `n` was declared.
  for (const [uuid, n] of Object.entries({ x: 1.5, y: "abc", z: { a: 1 } })) backend.save("api_bigs", { uuid, g: 2, n }, SYSTEM_CONTEXT);
  await backend.persist(SYSTEM_CONTEXT);
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "api_bigs", properties: { g: integer(), n: bigint() } });
  await orm.ready();
  const most = 2n ** 63n - 1n;
  const values = [[1, most], [1, most], [2, 5n], [3, -most], [3, 7n]] as const;
  for (const [i, [g, n]] of values.entries()) await rows.create({ uuid: `r${i}`, g, n });
  const groups = await rows.all().groupBy("g", (a) => ({ sum: a.sum("n"), least: a.min("n"), most: a.max("n") }));
  const told = groups.sort((a, b) => a.key! - b.key!).map(({ key, sum, least, most }) => [key, ...[sum, least, most].map(String)]);
  expect(told).toEqual([
    [1, String(2n * most), String(most), String(most)],
    [2, "5", "5", "5"],
    [3, String(7n - most), String(-most), "7"]
  ]);
  expect((await rows.all().aggregate((a) => ({ sum: a.sum("n") }))).sum).toBe(most + 12n);
  return told;
}, undefined, { "Postgres (pg-mem)": "pg-mem hands a 64-bit integer over as a rounded number" });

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

onEveryEngine(engines, "nor a read that no statement answers whole: a sort by a path or a list, a search, a tree", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({
    name: "api_notes",
    properties: {
      f: float(),
      body: text(),
      parent: text({ index: true }),
      meta: embedded<{ k: string }>(),
      tags: array<string>(),
      near: vector({ dimensions: 2 })
    },
    indexes: [{ name: "words", fields: ["body"], text: true }]
  });
  await orm.ready();
  for (const [uuid, f, parent] of [["a", 1, ""], ["b", 2, "a"], ["c", 1e308, "a"], ["d", 3, "c"]] as const) {
    rows.save(rows.createInstance({ uuid, f, parent, body: "a red fox", meta: { k: uuid }, tags: [uuid], near: [f > 2 ? 1 : 0.5, 1] }));
  }
  await rows.persist();
  const large = gt(mul(field("f"), 10), 15);
  const matching = rows.all().filter(large);
  const uuids = (list: Array<{ uuid: string }>) => list.map(({ uuid }) => uuid);
  const tree = await rows.all().filter(eq("uuid", "a")).recurse({ uuid: "parent" }, { where: large });
  const answers = {
    path: uuids(await matching.sort(field("meta.k")).list()),
    list: uuids(await matching.sort("tags").slice(0, 2).list()),
    page: uuids((await matching.sort("tags").page({ limit: 2 })).items),
    most: await matching.aggregate((a) => ({ count: a.count(), last: a.maxText(field("meta.k")) })),
    ranks: (await matching.sort("tags").windowed({}, (w) => ({ at: w.rowNumber() }))).map(({ uuid, at }) => `${uuid}${at}`).sort(),
    search: uuids((await matching.search("fox", { fields: ["body"], index: "words" })).map(({ record }) => record)).sort(),
    nearest: uuids((await matching.nearest("near", [1, 1], { limit: 3 })).map(({ record }) => record)),
    tree: tree.map(({ record, depth }) => `${record.uuid}${depth}`)
  };
  expect(answers).toEqual({
    path: ["b", "c", "d"],
    list: ["b", "c"],
    page: ["b", "c"],
    most: { count: 3, last: "d" },
    ranks: ["b1", "c2", "d3"],
    search: ["b", "c", "d"],
    nearest: ["c", "d", "b"],
    tree: ["a0", "b1", "c1", "d2"]
  });
  return answers;
});
