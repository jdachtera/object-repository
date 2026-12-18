/**
 * `lower`, `upper`, `toNumber`, `toInt`: the reference's answer on every engine — in filters, group keys,
 * projections, aggregates and computed patches — and pushed down where the engine can match it.
 *
 * Case folding is ASCII only ("Ä" stays "Ä"), as `includesText(…, { caseInsensitive })` folds, so that an
 * engine whose `LOWER` folds Unicode (MySQL) evaluates in memory rather than answer differently.
 * Numbers are read strictly from text: " 12", "12abc", "0x1f", "" and "Infinity" are null.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, float, boolean } from "../properties/factories.js";
import { eq, gt, inList } from "./builders.js";
import { field, lower, upper, toNumber, toInt, applyFn, cmp, concat } from "./values.js";
import { set } from "../repository/patch.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
import type { ScanEvent } from "../backends/sql/SqlBackend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("txf_");

const ROWS = [
  { uuid: "a", name: "Ann", raw: "12", n: 3, f: -2.7, on: true },
  { uuid: "b", name: "ANN", raw: "-2.7", n: -8, f: 2.5, on: false },
  { uuid: "c", name: "ann ", raw: "1e3", n: 0, f: 0.5 },
  { uuid: "d", name: "Äpfel", raw: " 12", n: 7 },
  { uuid: "e", name: "zoë", raw: "12abc" },
  { uuid: "f", raw: "0x1f" },
  { uuid: "g", name: "", raw: "" },
  { uuid: "h", name: "Ünïcödé MiXed", raw: "1." },
  // Out of a double's range: null everywhere (Mongo would otherwise fail the query).
  { uuid: "i", raw: "1e400" },
  { uuid: "j", raw: "-1e-400" }
];

function define(orm: RepositoryManager) {
  return orm.define({ name: "txf_rows", properties: { name: text(), raw: text(), n: integer(), f: float(), on: boolean() } });
}

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = define(orm);
  await orm.ready();
  for (const row of ROWS) rows.save(rows.createInstance(row as never));
  await rows.persist();
  return rows;
}

const uuids = (list: Array<{ uuid: string }>) => list.map((row) => row.uuid).sort();

describe("the reference", () => {
  it("folds ASCII only and reads numbers strictly", () => {
    expect(["Ann", "ÄpFEL", "zoë", 5, true, null, undefined].map((v) => applyFn("lower", v as never))).toEqual(["ann", "Äpfel", "zoë", null, null, null, null]);
    expect(applyFn("upper", "straße ÿ")).toBe("STRAßE ÿ");
    const reads = ["12", "-2.7", "+3", "1e3", "1.", ".5", " 12", "12 ", "12abc", "0x1f", "", "Infinity", "NaN", "1e400", "--1", "1e-400", "0.0e-999", "5e-324"];
    expect(reads.map((v) => applyFn("toNumber", v))).toEqual([12, -2.7, 3, 1000, 1, 0.5, null, null, null, null, null, null, null, null, null, null, 0, 5e-324]);
    expect([-2.7, 2.7, "-0.5", 5, null, true].map((v) => applyFn("toInt", v as never))).toEqual([-2, 2, 0, 5, null, null]);
    expect(Object.is(applyFn("toInt", -0.5), 0)).toBe(true); // never -0
  });
});

describe("text functions on every engine", () => {
  onEveryEngine(engines, "lower/upper in filters", async (backend) => {
    const rows = await seed(backend);
    return {
      ann: uuids(await rows.all().filter(eq(lower(field("name")), "ann")).list()),
      upper: uuids(await rows.all().filter(eq(upper(field("name")), "ÄPFEL")).list()),
      unicode: uuids(await rows.all().filter(eq(lower(field("name")), "Ünïcödé mixed")).list()),
      cmp: uuids(await rows.all().filter(eq(cmp(lower(field("name")), "=", lower(concat("A", "NN"))), true)).list()),
      nonText: uuids(await rows.all().filter(eq(lower(field("n")), null)).list())
    };
  });

  onEveryEngine(engines, "lower as a group key and in a projection", async (backend) => {
    const rows = await seed(backend);
    const groups = await rows.all().groupByExpr(lower(field("name")), (a) => ({ n: a.count() }));
    const projected = await rows.all().filter(inList("uuid", ["a", "d", "f"])).sort("uuid").select({ l: lower(field("name")), u: upper(field("name")) } as never);
    return { groups: groups.map((g) => [g.key, g.n]).sort((x, y) => String(x[0]).localeCompare(String(y[0]))), projected };
  });

  onEveryEngine(engines, "toNumber/toInt in filters, projections and aggregates", async (backend) => {
    const rows = await seed(backend);
    const projected = await rows.all().sort("uuid").select({ num: toNumber(field("raw")), int: toInt(field("raw")), fi: toInt(field("f")), ni: toNumber(field("n")) } as never);
    const { total } = await rows.all().aggregate((a) => ({ total: a.sum(toNumber(field("raw"))) }));
    const { truncated } = await rows.all().aggregate((a) => ({ truncated: a.sum(toInt(field("f"))) }));
    return {
      big: uuids(await rows.all().filter(gt(toNumber(field("raw")), 10)).list()),
      negative: uuids(await rows.all().filter(eq(toInt(field("raw")), -2)).list()),
      projected,
      total,
      truncated
    };
  });

  onEveryEngine(engines, "computed patches with lower/toInt", async (backend) => {
    const rows = await seed(backend);
    await rows.patchWhere(inList("uuid", ["a", "b", "d"]), { name: lower(field("name")) });
    await rows.patchWhere(inList("uuid", ["a", "b"]), { n: toInt(field("raw")) });
    return (await rows.all().filter(inList("uuid", ["a", "b", "d"])).sort("uuid").list()).map((r) => [r.uuid, r.name, r.n]);
  });

  it("the reference's answers", async () => {
    const rows = await seed(engines.reference());
    expect(uuids(await rows.all().filter(eq(lower(field("name")), "ann")).list())).toEqual(["a", "b"]);
    expect(uuids(await rows.all().filter(gt(toNumber(field("raw")), 10)).list())).toEqual(["a", "c"]);
    await rows.patchWhere(inList("uuid", ["a", "b"]), { n: toInt(field("raw")), name: set("x") as never });
    expect((await rows.all().filter(inList("uuid", ["a", "b"])).sort("uuid").list()).map((r) => r.n)).toEqual([12, -2]);
  });
});

describe("push-down on SQLite", () => {
  it("compiles lower/upper and numeric toInt to SQL; text casts run in memory", async () => {
    const scans: ScanEvent[] = [];
    const rows = await seed(new SQLiteBackend(new DatabaseSync(":memory:"), { onScan: (event) => scans.push(event) }));
    await rows.all().filter(eq(lower(field("name")), "ann")).list();
    await rows.all().filter(eq(toInt(field("f")), -2)).list();
    expect(scans).toEqual([]);
    await rows.all().filter(gt(toNumber(field("raw")), 10)).list();
    expect(scans).toHaveLength(1);
  });
});
