/**
 * Filters, sorts and aggregates over a `scalar()` property, held to the in-memory reference on every
 * engine (src/testing/engines.testutil.ts).
 *
 * Postgres and MySQL keep a `scalar()` value JSON-encoded in a text column (`encodeValue`: the string B
 * as `"B"`, quotes included) but compared a filter's comparand raw: `=` and IN matched nothing, `!=` and
 * NOT IN everything, and a range compared against the leading quote (on MySQL and pg-mem `<` held for
 * every row). `=`/`!=`/IN/NOT IN now compare the comparand's encoding; a range, a sort and a value
 * expression over such a column scan (JSON text orders `10` before `9`, and a string by its quote).
 */
import { describe, expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { scalar, text, integer } from "../properties/factories.js";
import { between, eq, gte, inList, lt, lte, neq, notInList, or } from "../expressions/index.js";
import { field, cmp, cond, lit } from "../expressions/values.js";
import { compileAggregate, compileValue, compileWhere, compileWindow } from "./sql/compile.js";
import { mysqlDialect, postgresDialect } from "./sql/dialect.js";
import type { StandardSchemaV1 } from "../core/standardSchema.js";
import type { Backend } from "../core/Backend.js";
import type { Expression } from "../expressions/index.js";

const engines = useEngines("scc_");

const schema = <T>(test: (value: unknown) => boolean): StandardSchemaV1<unknown, T> => ({
  "~standard": { version: 1, vendor: "scc", validate: (value) => (test(value) ? { value: value as T } : { issues: [{ message: "invalid" }] }) }
});
const same = <T>() => ({ encode: (value: T) => value, decode: (stored: T) => stored });
/** A BigInt stored as zero-padded text — the route `scalar()`'s own doc names. */
const key = (n: bigint) => n.toString().padStart(20, "0");

function define(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({
    name: "scc_items",
    properties: {
      code: scalar<string, string>(schema((v) => typeof v === "string"), same<string>()),
      big: scalar<bigint, string>(schema((v) => typeof v === "bigint"), { encode: key, decode: (stored) => BigInt(stored) }),
      n: scalar<number, number>(schema((v) => typeof v === "number"), same<number>()),
      label: text(),
      rank: integer()
    }
  });
  return { orm, items };
}

const ROWS = [
  { uuid: "a", code: "A", big: 10n, n: 9, label: "a", rank: 1 },
  { uuid: "b", code: 'B "quoted"', big: 9007199254740993n, n: 10, label: "b", rank: 2 },
  { uuid: "c", code: "C", big: 18446744073709551615n, n: 100, label: "c", rank: 3 }
];

async function seeded(backend: Backend) {
  const { orm, items } = define(backend);
  await orm.ready();
  for (const row of ROWS) items.save(items.createInstance(row));
  await items.persist();
  return items;
}

onEveryEngine(engines, "=, !=, IN and NOT IN on a scalar() column compare the stored value, type-exactly", async (backend) => {
  const items = await seeded(backend);
  const labels = async (where: Expression) => (await items.all().filter(where).list()).map((row) => row.label).sort();
  return {
    eqCode: await labels(eq("code", 'B "quoted"')),
    neqCode: await labels(neq("code", "A")),
    inCode: await labels(inList("code", ["A", "C", "A", "missing"])),
    ninCode: await labels(notInList("code", ["A"])),
    eqBig: await labels(eq("big", key(9007199254740993n))),
    inBig: await labels(inList("big", [key(10n), key(18446744073709551615n)])),
    eqN: await labels(eq("n", 10)),
    eqNAsText: await labels(eq("n", "10")), // the reference compares type-exactly: no match
    inMixed: await labels(inList("n", [9, "100", 9])),
    orEq: await labels(or(eq("code", "A"), eq("n", 100))),
    count: await items.all().filter(eq("code", "C")).count(),
    countNin: await items.all().filter(notInList("big", [key(10n)])).count()
  };
});

onEveryEngine(engines, "ranges, BETWEEN and sorts over a scalar() column order by the value, not its JSON text", async (backend) => {
  const items = await seeded(backend);
  const labels = async (query: ReturnType<typeof items.all>) => (await query.list()).map((row) => row.label);
  const pages: string[] = [];
  let after: string | null = null;
  do {
    const page: Awaited<ReturnType<ReturnType<typeof items.all>["page"]>> = await items.all().sort("n", true).page({ limit: 1, after });
    pages.push(...page.items.map((row) => row.label));
    after = page.nextCursor;
  } while (after);
  return {
    ltCode: await labels(items.all().filter(lt("code", "B")).sort("rank")),
    gteCode: await labels(items.all().filter(gte("code", "B")).sort("rank")),
    ltBig: await labels(items.all().filter(lt("big", key(18446744073709551615n))).sort("big", true)),
    lteN: await labels(items.all().filter(lte("n", 10)).sort("rank")),
    betweenN: await labels(items.all().filter(between("n", 9, 50)).sort("rank")),
    sortN: await labels(items.all().sort("n")),
    sortNDesc: await labels(items.all().sort("n", true)),
    sortCode: await labels(items.all().sort("code", true)),
    pages,
    ranked: (await items.all().sort("n", true).windowed({}, (w) => ({ r: w.rank() }))).map((row) => [row.label, row.r]).sort()
  };
});

onEveryEngine(engines, "patchWhere, aggregates and value expressions over a scalar() column", async (backend) => {
  const items = await seeded(backend);
  const patched = await items.patchWhere(lt("n", 50), { label: "small" });
  const byCode = await items.all().groupBy("code", (a) => ({ n: a.count() }));
  const flagged = await items
    .all()
    .groupByExpr(cond(cmp(field("code"), "=", "A"), lit("first"), lit("other")), (a) => ({
      n: a.count(),
      top: a.max(cond(cmp(field("code"), "=", "C"), field("rank"), null))
    }));
  return {
    patched,
    labels: (await items.all().sort("rank").list()).map((row) => row.label),
    byCode: byCode.map((group) => [group.key, group.n]).sort(),
    flagged: flagged.map((group) => [group.key, group.n, group.top]).sort()
  };
});

describe("the SQL compiler over a scalar() column", () => {
  const columns = new Map([
    ["code", "scalar"],
    ["label", "text"],
    ["tags", "array"],
    ["address", "embedded"]
  ]);

  it("binds the JSON encoding the column holds for =, !=, IN and NOT IN", () => {
    expect(compileWhere(eq("code", "B").serialize(), postgresDialect, columns)).toEqual({ sql: `"code" = ?`, params: ['"B"'] });
    expect(compileWhere(eq("code", 5).serialize(), mysqlDialect, columns)).toEqual({ sql: "`code` = ?", params: ["5"] });
    expect(compileWhere(neq("code", true).serialize(), postgresDialect, columns)).toEqual({
      sql: `("code" <> ? OR "code" IS NULL)`,
      params: ["true"]
    });
    expect(compileWhere(inList("code", ["a", 1, "a", "1"]).serialize(), postgresDialect, columns)).toEqual({
      sql: `"code" IN (?, ?, ?)`,
      params: ['"a"', "1", '"1"']
    });
    expect(compileWhere(notInList("code", ["a"]).serialize(), mysqlDialect, columns)).toEqual({
      sql: "(`code` IS NULL OR `code` NOT IN (?))",
      params: ['"a"']
    });
  });

  it("leaves ranges, BETWEEN, a null or object comparand and value expressions over it to the scan", () => {
    expect(compileWhere(lt("code", "B").serialize(), postgresDialect, columns)).toBeNull();
    expect(compileWhere(gte("code", 1).serialize(), mysqlDialect, columns)).toBeNull();
    expect(compileWhere(between("code", 1, 2).serialize(), postgresDialect, columns)).toBeNull();
    expect(compileWhere(eq("code", null).serialize(), postgresDialect, columns)).toBeNull();
    expect(compileWhere(inList("code", [["x"]]).serialize(), postgresDialect, columns)).toBeNull();
    expect(compileValue(field("code").serialize(), postgresDialect, columns)).toBeNull();
    expect(compileValue(field("tags").serialize(), postgresDialect, columns)).toBeNull();
    expect(compileValue(field("address").serialize(), mysqlDialect, columns)).toBeNull();
    expect(compileValue(field("label").serialize(), mysqlDialect, columns)).toEqual({ sql: "`label`", params: [] });
    const plan = (order: string) => ({ model: "M", where: { type: "all" as const }, partitionBy: [], order: [{ property: order, descending: false }], functions: [{ name: "r", kind: "rank" as const }] });
    expect(compileWindow(plan("code"), postgresDialect, columns)).toBeNull();
    expect(compileWindow(plan("label"), postgresDialect, columns)).not.toBeNull();
    const groupByCode = { model: "M", where: { type: "all" as const }, groupBy: [field("code").serialize()], aggregates: [{ name: "n", op: "count" as const }] };
    expect(compileAggregate(groupByCode, postgresDialect, columns)).toBeNull();
  });
});

it("a scalar() lookup by a BigInt id is pushed down, not scanned, on Postgres", async (context) => {
  const backend = await engines.list.find((engine) => engine.name === "Postgres")!.open();
  if (!backend) return context.skip();
  const items = await seeded(backend);
  const statements: string[] = [];
  const exec = (backend as unknown as { exec: { run(sql: string, params: unknown[]): Promise<unknown> } }).exec;
  const run = exec.run.bind(exec);
  exec.run = (sql, params) => (statements.push(sql), run(sql, params));
  expect((await items.all().filter(inList("big", [key(9007199254740993n)])).list()).map((row) => row.big)).toEqual([9007199254740993n]);
  expect(statements.filter((sql) => sql.startsWith("SELECT")).every((sql) => sql.includes("WHERE") && !sql.includes("1=1"))).toBe(true);
});
