/**
 * `patchValueKinds` decides whether SQLite and Mongo may compute a patch in the store (see
 * `Repository.nativePatchable`): it must only ever say "integer" for a result that is a whole number on
 * every engine, and give up (`undefined`) where the stores compute differently from the reference.
 */
import { describe, it, expect } from "vitest";
import { inc, mul as mulBy, set, unset, patchValueKinds, type ValueKind } from "./patch.js";
import { add, coalesce, concat, cond, cmp, dateToString, div, field, lit, mod, neg, sub, switchExpr, year, allOf, anyOf, negate } from "../expressions/index.js";
import type { PatchOp } from "../core/Backend.js";

const FIELDS: Record<string, ValueKind[]> = { n: ["integer"], f: ["integer", "number"], s: ["string"], b: ["boolean"] };
const fieldKinds = (path: string) => (path in FIELDS ? new Set(FIELDS[path]) : undefined);
const kinds = (op: PatchOp, target = "n") => {
  const found = patchValueKinds(target, op, fieldKinds);
  return found ? [...found].sort() : undefined;
};

describe("patchValueKinds", () => {
  it("inc / mul keep an integer field whole only by a whole number", () => {
    expect(kinds(inc(1))).toEqual(["integer"]);
    expect(kinds(mulBy(3))).toEqual(["integer"]);
    expect(kinds(inc(0.5))).toEqual(["number"]);
    expect(kinds(inc(2 ** 60))).toEqual(["number"]); // not a safe integer: integer() refuses it
    expect(kinds(inc(1), "f")).toEqual(["number"]);
    expect(kinds(inc(1), "s")).toBeUndefined(); // a string operand: Mongo refuses, SQLite coerces
    expect(kinds(inc(1), "unknown")).toBeUndefined();
  });

  it("arithmetic is whole unless it divides, or reads a fraction", () => {
    expect(kinds(set(add(field("n"), 1)))).toEqual(["integer"]);
    expect(kinds(set(sub(field("n"), neg(field("n")))))).toEqual(["integer"]);
    expect(kinds(set(mod(field("n"), 7)))).toEqual(["integer"]);
    expect(kinds(set(div(field("n"), 2)))).toEqual(["number"]);
    expect(kinds(set(add(field("n"), lit(1.5))))).toEqual(["number"]);
    expect(kinds(set(neg(field("f"))))).toEqual(["number"]);
    expect(kinds(set(add(field("n"), field("b"))))).toBeUndefined();
    expect(kinds(set(add(field("n"), lit({ a: 1 }))))).toBeUndefined();
  });

  it("text, conditionals, dates and booleans", () => {
    expect(kinds(set(concat(field("s"), "!")))).toEqual(["string"]);
    expect(kinds(set(concat(field("s"), field("n"))))).toBeUndefined(); // Mongo's $concat refuses a number
    expect(kinds(set(coalesce(field("n"), 0)))).toEqual(["integer", "null"]);
    expect(kinds(set(cond(cmp(field("n"), ">", 0), field("n"), lit(null))))).toEqual(["integer", "null"]);
    expect(kinds(set(switchExpr([[cmp(field("n"), "=", 1), "one"]], 2)))).toEqual(["integer", "string"]);
    expect(kinds(set(year(field("n"))))).toEqual(["integer", "null"]);
    expect(kinds(set(dateToString(field("n"), "%Y")))).toEqual(["null", "string"]);
    expect(kinds(set(cmp(field("n"), ">", 0)))).toEqual(["boolean"]);
    expect(kinds(set(allOf(true, anyOf(false, negate(field("b"))))))).toEqual(["boolean"]);
    expect(kinds(set(lit(true)))).toEqual(["boolean"]);
  });

  it("only computed ops have kinds", () => {
    expect(kinds(set(5))).toBeUndefined();
    expect(kinds(unset())).toBeUndefined();
  });
});
