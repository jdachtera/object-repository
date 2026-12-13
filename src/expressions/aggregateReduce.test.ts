/**
 * The reference `sum`/`avg` add with compensation (Kahan–Babuška–Neumaier), step for step what SQLite's
 * `SUM`/`AVG` compute since 3.43. A plain left-to-right double sum gives 0.6000000000000001 for
 * 0.1 + 0.2 + 0.3, and a different answer for the same values in another order.
 */
import { describe, it, expect } from "vitest";
import { compensatedSum, reduceWithExpr } from "./aggregateReduce.js";
import { field } from "./values.js";
import type { JsonObject } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

describe("compensatedSum", () => {
  it("rounds the sum once, where a plain sum rounds at every step", () => {
    expect(compensatedSum([0.1, 0.2, 0.3])).toBe(0.6);
    expect(compensatedSum([10.1, 20.2, 30.3])).toBe(60.6);
    expect(compensatedSum(Array(10).fill(0.1))).toBe(1);
    expect(compensatedSum([1e16, 1, -1e16])).toBe(1); // the 1 a plain sum loses
    expect(compensatedSum([])).toBe(0);
    expect(compensatedSum([1e308, 1e308])).toBe(Infinity); // an overflowed error term is dropped
  });

  it("is SQLite's SUM, and doesn't depend on the order of the values", () => {
    const db = new DatabaseSync(":memory:");
    let seed = 7;
    const random = () => ((seed = (seed * 48271) % 2147483647) / 2147483647);
    for (let set = 0; set < 200; set++) {
      const values = Array.from({ length: 3 + Math.floor(random() * 40) }, () => Math.round(random() * 1e6) / 100);
      const sqlite = (db.prepare(`SELECT SUM(v) AS s FROM (${values.map((v) => `SELECT ${v} AS v`).join(" UNION ALL ")})`).get() as { s: number }).s;
      expect(compensatedSum(values)).toBe(sqlite);
      expect(compensatedSum([...values].reverse())).toBe(sqlite);
    }
  });

  it("is what sum and avg reduce with", () => {
    const rows: JsonObject[] = [{ v: 0.1 }, { v: 0.2 }, { v: 0.3 }, { v: null }, {}];
    expect(reduceWithExpr("sum", field("v"), rows)).toBe(0.6);
    expect(reduceWithExpr("avg", field("v"), rows)).toBe(0.6 / 3);
  });
});

describe("min/max over a very large row set", () => {
  it("reduce 250k values without spreading them into Math.min/Math.max (which overflows the stack)", () => {
    const rows: JsonObject[] = Array.from({ length: 250_000 }, (_, i) => ({ uuid: String(i), n: i }));
    expect(reduceWithExpr("max", field("n"), rows)).toBe(249_999);
    expect(reduceWithExpr("min", field("n"), rows)).toBe(0);
  });
});
