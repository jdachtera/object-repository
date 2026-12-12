/**
 * A value the store computes natively is held to its field's range as the checked path holds it: a
 * `float()` to a finite number (R5), a `date()` to the `Date` range (R5, V8). SQLite and Mongo computed
 * `mul`/`inc` in the store and stored Infinity or an epoch past ±8.64e15 ms (Invalid Date); every
 * engine now refuses it with ValidationError and writes nothing, as the reference does. And a date
 * bucket over text Number() can't read is null on Mongo, as in the reference, not a failed query (M8).
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { date, float, integer, text } from "../properties/factories.js";
import { eq, gt } from "../expressions/builders.js";
import { add, field, lit, year, dateToString } from "../expressions/values.js";
import { inc, mul, set } from "./patch.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("rcrg_");
const DAY = 86_400_000;

async function outcome(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return { ok: await fn() };
  } catch (e) {
    return { threw: (e as Error).name };
  }
}

const shown = (value: unknown) => (value instanceof Date ? (Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString()) : value);

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "rcrg_items", properties: { f: float(), due: date(), n: integer() } });
  await orm.ready();
  items.save(items.createInstance({ uuid: "a", f: 1e308, due: new Date(8.6e15), n: 1 }));
  items.save(items.createInstance({ uuid: "b", f: 3, due: new Date(Date.UTC(2026, 0, 1)), n: 2 }));
  await items.persist();
  return items;
}

async function stored(backend: Backend) {
  const items = new RepositoryManager({ backend }).define({ name: "rcrg_items", properties: { f: float(), due: date(), n: integer() } });
  return (await items.all().list()).map((r) => [r.uuid, r.f, shown(r.due)]).sort();
}

describe("R5/V8 a native computed patch is held to its field's range", () => {
  onEveryEngine(engines, "patch mul(10) on a float holding 1e308", async (b) => {
    const items = await seed(b);
    return [await outcome(async () => (await items.patch("a", { f: mul(10) }))?.f), await stored(b)];
  });
  onEveryEngine(engines, "patch inc past the Date range on a date()", async (b) => {
    const items = await seed(b);
    return [await outcome(async () => shown((await items.patch("a", { due: inc(DAY) }))?.due)), await stored(b)];
  });
  onEveryEngine(engines, "patch set(expr) into a date() past the Date range", async (b) => {
    const items = await seed(b);
    return [await outcome(async () => shown((await items.patch("a", { due: set(add(field("due"), lit(DAY))) }))?.due)), await stored(b)];
  });
  onEveryEngine(engines, "guarded patch mul(10) on a float holding 1e308", async (b) => {
    const items = await seed(b);
    return [await outcome(async () => (await items.patch("a", { f: mul(10) }, { where: gt("n", 0) }))?.f), await stored(b)];
  });
  onEveryEngine(engines, "patchWhere inc on dates, one past the range", async (b) => {
    const items = await seed(b);
    return [await outcome(() => items.patchWhere(gt("n", 0), { due: inc(DAY) })), await stored(b)];
  });
  onEveryEngine(engines, "patchWhere mul on floats, one past the range", async (b) => {
    const items = await seed(b);
    return [await outcome(() => items.patchWhere(gt("n", 0), { f: mul(10) })), await stored(b)];
  });
  onEveryEngine(engines, "in-range computed patches still apply", async (b) => {
    const items = await seed(b);
    await items.patch("b", { f: mul(10), due: inc(DAY) });
    await items.patchWhere(eq("uuid", "b"), { f: mul(2) });
    return stored(b);
  });
});

describe("M8 a date bucket over text Number() can't read", () => {
  async function labels(backend: Backend) {
    const orm = new RepositoryManager({ backend });
    const rows = orm.define({ name: "rcrg_labels", properties: { label: text(), n: integer() } });
    await orm.ready();
    rows.save(rows.createInstance({ uuid: "1", label: "2020-01-01", n: 1 }));
    rows.save(rows.createInstance({ uuid: "2", label: "1700000000000", n: 2 }));
    rows.save(rows.createInstance({ uuid: "3", label: "1.7e12", n: 3 }));
    rows.save(rows.createInstance({ uuid: "4", n: 4 }));
    // Number() trims whitespace, reads empty text as 0 and takes a leading "+".
    rows.save(rows.createInstance({ uuid: "5", label: "", n: 5 }));
    rows.save(rows.createInstance({ uuid: "6", label: "   ", n: 6 }));
    rows.save(rows.createInstance({ uuid: "7", label: " 1700000000000 ", n: 7 }));
    rows.save(rows.createInstance({ uuid: "8", label: "\t1700000000000\n", n: 8 }));
    rows.save(rows.createInstance({ uuid: "9", label: "+1700000000000", n: 9 }));
    await rows.persist();
    return rows;
  }
  onEveryEngine(engines, "groupByExpr(year(label))", async (b) => {
    const rows = await labels(b);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const groups = (await (rows.all() as any).groupByExpr(year(field("label")), (a: any) => ({ c: a.count() }))) as { key: unknown; c: number }[];
    return groups.map((g) => [g.key, g.c]).sort();
  });
  onEveryEngine(engines, "filter eq(year(label), 2023)", async (b) => {
    const rows = await labels(b);
    return (await rows.all().filter(eq(year(field("label")), 2023)).listUuids()).sort();
  });
  onEveryEngine(engines, "dateToString over text", async (b) => {
    const rows = await labels(b);
    return (await rows.all().filter(eq(dateToString(field("label"), "%Y"), "2023")).listUuids()).sort();
  });

  it("the reference reads text it can't parse as no date", async () => {
    const rows = await labels(engines.reference());
    expect((await rows.all().filter(eq(year(field("label")), 2023)).listUuids()).sort()).toEqual(["2", "3", "7", "8", "9"]);
  });
});
