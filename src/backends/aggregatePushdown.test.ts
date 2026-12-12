/**
 * Aggregates pushed down to a backend, held to the in-memory reference on every engine
 * (src/testing/engines.testutil.ts).
 *
 * - Non-numeric operands. `sum`/`avg`/`min`/`max` ignore every value that isn't a number (the reference,
 *   aggregateReduce.ts), so over text they give 0. Pushed down they didn't: MAX/MIN of text returned the
 *   text (`Number()` of it NaN) on SQLite, MySQL, pg-mem and Mongo, MySQL's SUM read '42' as 42, and live
 *   Postgres refused the query (COALESCE(text, integer), SUM(text)). The SQL backends now push one down
 *   only over an operand the declared field types prove numeric, and Mongo sees only numbers (`$type`).
 * - A group key over a to-one relation. The relation lives in the `_extra` JSON on Postgres and MySQL,
 *   but the GROUP BY named a column `post` that doesn't exist, and the query failed. It is now the
 *   relation's uuid, read from `_extra`, as SQLite and Mongo already gave.
 */
import { describe, expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { boolean, float, integer, relationToOne, text } from "../properties/factories.js";
import type { Model } from "../repository/Repository.js";
import { inList } from "../expressions/index.js";
import { add, cmp, coalesce, concat, cond, field, lit, mul, neg, switchExpr, year } from "../expressions/values.js";
import { compileAggregate, compileWindow } from "./sql/compile.js";
import { mysqlDialect, postgresDialect } from "./sql/dialect.js";
import { numericOperand } from "./sql/valueSql.js";
import type { AggregatePlan, ValueNode } from "../core/QueryPlan.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("agp_");

async function answers(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const values = orm.define({
    name: "agp_values",
    properties: { entry_id: integer(), field_id: integer(), value: text(), num: integer(), price: float(), flag: boolean() }
  });
  await orm.ready();
  const rows = [
    [1, 20, "Printer on fire", 4, 1.5, true],
    [1, 21, "high", 2, 2.5, false],
    [2, 20, "Coffee", 5, 0.5, true],
    [3, 20, "42", 3, 1, false],
    [3, 21, "-7", 6, 2, true]
  ] as const;
  rows.forEach(([entry_id, field_id, value, num, price, flag], i) =>
    values.save(values.createInstance({ uuid: `v${i}`, entry_id, field_id, value, num, price, flag }))
  );
  await values.persist();
  return { values };
}

onEveryEngine(engines, "sum/avg/min/max ignore text, booleans and comparisons, grouped and global", async (backend) => {
  const { values } = await answers(backend);
  const subject = cond(cmp(field("field_id"), "=", 20), field("value"), null);
  const groups = await values.all().groupBy("entry_id", (a) => ({
    crosstab: a.max(subject),
    maxText: a.max(field("value")),
    minText: a.min(field("value")),
    sumText: a.sum(field("value")),
    avgText: a.avg(field("value")),
    maxFlag: a.max(field("flag")),
    sumFlag: a.sum(field("flag")),
    sumCmp: a.sum(cmp(field("num"), ">", 2)),
    maxConcat: a.max(concat(field("value"), lit("!"))),
    switched: a.max(switchExpr([[cmp(field("num"), ">", 3), field("value")]], field("num"))),
    mixed: a.min(coalesce(field("value"), field("num")))
  }));
  const global = await values.all().aggregate((a) => ({ v: a.max(field("value")), s: a.sum(field("value")), n: a.count() }));
  // The key is read with Number(): an integer group key comes back as a string on Postgres (a separate bug).
  return { groups: groups.map(({ key, ...rest }) => [Number(key), rest]).sort(), global };
});

onEveryEngine(engines, "sum/avg/min/max over numeric fields and expressions still agree", async (backend) => {
  const { values } = await answers(backend);
  const groups = await values.all().groupBy("entry_id", (a) => ({
    maxNum: a.max("num"),
    revenue: a.sum(mul(field("num"), field("price"))),
    avgWhen: a.avg(cond(cmp(field("field_id"), "=", 20), field("num"), null)),
    minFilled: a.min(coalesce(field("num"), lit(0))),
    negated: a.max(neg(field("num"))),
    shifted: a.sum(add(field("num"), lit(1))),
    distinct: a.countDistinct("value")
  }));
  const global = await values.all().filter(inList("entry_id", [1, 3])).aggregate((a) => ({ s: a.sum("num"), m: a.min("price") }));
  return { groups: groups.map(({ key, ...rest }) => [Number(key), rest]).sort(), global };
});

describe("which aggregates the SQL compiler pushes down", () => {
  const columns = new Map([
    ["n", "integer"],
    ["price", "float"],
    ["at", "date"],
    ["label", "text"],
    ["flag", "boolean"],
    ["code", "scalar"],
    ["meta", "json"]
  ]);
  const types = (path: string) => columns.get(path);
  const plan = (value: ValueNode, op: "sum" | "max" | "countDistinct" = "sum"): AggregatePlan => ({
    model: "M",
    where: { type: "all" },
    groupBy: [],
    aggregates: [{ name: "v", op, value }]
  });

  it("proves an operand numeric from the declared field types", () => {
    const numeric = (value: ValueNode) => numericOperand(value, types);
    expect(numeric(field("n").serialize())).toBe(true);
    expect(numeric(field("at").serialize())).toBe(true); // a date is stored as epoch milliseconds
    expect(numeric(mul(field("n"), field("price")).serialize())).toBe(true);
    expect(numeric(cond(cmp(field("label"), "=", "x"), field("n"), lit(null)).serialize())).toBe(true);
    expect(numeric(switchExpr([[cmp(field("flag"), "=", true), lit(1)]], lit(0)).serialize())).toBe(true);
    expect(numeric(year(field("at")).serialize())).toBe(true);
    for (const value of [
      field("label"),
      field("flag"),
      field("code"),
      field("meta"),
      field("undeclared"),
      field("uuid"),
      lit("5"),
      lit(true),
      cmp(field("n"), ">", 1),
      concat(field("n")),
      add(field("label"), lit(1)),
      coalesce(field("n"), field("label")),
      cond(cmp(field("n"), ">", 1), field("label"), lit(null)),
      switchExpr([[cmp(field("n"), ">", 1), field("n")]], field("label")),
      year(field("label"))
    ]) {
      expect([value.serialize(), numeric(value.serialize())]).toEqual([value.serialize(), false]);
    }
  });

  it("pushes a numeric reduction down and leaves any other to the in-memory reduction", () => {
    expect(compileAggregate(plan(field("n").serialize()), postgresDialect, columns)?.columns).toBe(`COALESCE(SUM("n"), 0) AS a0`);
    expect(compileAggregate(plan(field("label").serialize(), "max"), postgresDialect, columns)).toBeNull();
    expect(compileAggregate(plan(field("flag").serialize()), mysqlDialect, columns)).toBeNull();
    expect(compileAggregate(plan(cond(cmp(field("n"), "=", 1), field("label"), lit(null)).serialize(), "max"), mysqlDialect, columns)).toBeNull();
    expect(compileAggregate(plan(field("n").serialize()), postgresDialect)).toBeNull(); // schema unknown
    // countDistinct counts any value; it only needs a column to read.
    expect(compileAggregate(plan(field("label").serialize(), "countDistinct"), postgresDialect, columns)?.columns).toBe(`COUNT(DISTINCT "label") AS a0`);
    expect(compileAggregate(plan(field("code").serialize(), "countDistinct"), postgresDialect, columns)).toBeNull();
  });

  it("keys a group on a field kept as JSON by its JSON value, a null and a missing key as one", () => {
    const byPost: AggregatePlan = { model: "M", where: { type: "all" }, groupBy: [field("post").serialize()], aggregates: [{ name: "n", op: "count" }] };
    const pg = `(CASE WHEN ("_extra"::jsonb ->> 'post') IS NOT NULL THEN ("_extra"::jsonb -> 'post') END)`;
    expect(compileAggregate(byPost, postgresDialect, columns)).toEqual({ columns: `${pg} AS g0, COUNT(*) AS a0`, groupBy: ` GROUP BY ${pg}`, params: [], groupParams: [] });
    const my = "JSON_EXTRACT(`_extra`, '$.post')";
    expect(compileAggregate(byPost, mysqlDialect, columns)?.columns).toBe(`(CASE WHEN JSON_TYPE(${my}) <> 'NULL' THEN ${my} END) AS g0, COUNT(*) AS a0`);
    // A value expression over such a field (or a window partition on it) is evaluated in memory instead.
    const expr: AggregatePlan = { ...byPost, groupBy: [concat(field("post"), lit("!")).serialize()] };
    expect(compileAggregate(expr, postgresDialect, columns)).toBeNull();
    expect(
      compileWindow({ model: "M", where: { type: "all" }, partitionBy: [field("post").serialize()], order: [], functions: [{ name: "r", kind: "rank" }] }, postgresDialect, columns)
    ).toBeNull();
  });
});

// ─── a group key over a to-one relation ──────────────────────────────────────────────────────────

async function comments(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const posts = orm.define({ name: "agp_posts", properties: { ID: integer() } });
  const comments = orm.define({
    name: "agp_comments",
    properties: { comment_ID: integer(), post: relationToOne<Model<typeof posts>>({ model: "agp_posts" }), approved: text() }
  });
  await orm.ready();
  const p10 = posts.createInstance({ uuid: "10", ID: 10 });
  const p11 = posts.createInstance({ uuid: "11", ID: 11 });
  posts.save(p10).save(p11);
  [p10, p10, p11, null].forEach((post, i) =>
    comments.save(comments.createInstance({ uuid: String(i + 1), comment_ID: i + 1, post, approved: i % 2 ? "1" : "0" }))
  );
  await posts.persist();
  await comments.persist();
  return comments;
}

const described = (key: unknown) => (key !== null && typeof key === "object" ? `object ${(key as { uuid: string }).uuid}` : `${typeof key} ${String(key)}`);

// The key a group over a relation carries is settled outside the backends (the reference keys by the
// related object today); every engine that pushes the group down keys it by the related uuid.
for (const name of ["SQLite", "Postgres (pg-mem)", "Postgres", "MySQL", "Mongo"]) {
  it(`groupBy over a relationToOne pushes down and keys by the related uuid [${name}]`, async (context) => {
    const backend = await engines.list.find((engine) => engine.name === name)!.open();
    if (!backend) return context.skip();
    const repo = await comments(backend);
    const byPost = await repo.all().groupBy("post", (a) => ({ n: a.count(), top: a.max("comment_ID") }));
    const byExpr = await repo.all().groupByExpr(field("post"), (a) => ({ n: a.count() }));
    const byBoth = await repo.all().groupByMany([field("post"), field("approved")], (a) => ({ n: a.count() }));
    expect(byPost.map((g) => [described(g.key), g.n, g.top]).sort()).toEqual([
      ["object null", 1, 4],
      ["string 10", 2, 2],
      ["string 11", 1, 3]
    ]);
    expect(byExpr.map((g) => [described(g.key), g.n]).sort()).toEqual([
      ["object null", 1],
      ["string 10", 2],
      ["string 11", 1]
    ]);
    expect(byBoth.map((g) => [...g.key.map(described), g.n]).sort()).toEqual([
      ["object null", "string 1", 1],
      ["string 10", "string 0", 1],
      ["string 10", "string 1", 1],
      ["string 11", "string 0", 1]
    ]);
  });
}

onEveryEngine(engines, "countDistinct and a window partition over a relationToOne", async (backend) => {
  const repo = await comments(backend);
  const { posts } = await repo.all().aggregate((a) => ({ posts: a.countDistinct("post"), n: a.count() }));
  const ranked = await repo.all().sort("comment_ID", true).windowed({ partitionBy: "post" }, (w) => ({ r: w.rowNumber() }));
  return { posts, ranked: ranked.map((row) => [row.comment_ID, row.r]).sort() };
});
