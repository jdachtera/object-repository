/**
 * The pure helpers behind group-key decoding and the mistyped-comparand fold, over the driver forms each
 * engine hands back (aggregateParity.test.ts and mistypedComparand.test.ts run them on every engine).
 */
import { describe, it, expect } from "vitest";
import { text, integer, float, boolean, date, json, array, embedded, scalar, relationToOne, relationToMany, computed } from "../properties/factories.js";
import { field, lit, cmp, cond, coalesce, switchExpr, add, concat, year, dateToString, negate } from "../expressions/values.js";
import type { ValueNode } from "../core/QueryPlan.js";
import type { PropertyMap } from "../properties/infer.js";
import { decodeGroupKey, foldMistypedComparand, pushableGroupKey, storedJsonType } from "./storedForm.js";

const properties = {
  n: integer(),
  f: float(),
  flag: boolean(),
  day: date(),
  name: text(),
  blob: json<{ a: number }>(),
  tags: array<string>(),
  doc: embedded(),
  custom: scalar({ "~standard": { version: 1, vendor: "t", validate: (v: unknown) => ({ value: v as string }) } }, { encode: (v: string) => v, decode: (s: string) => s }),
  owner: relationToOne({ model: "Owner" }),
  inline: relationToOne({ model: "Owner", storage: "embed" }),
  members: relationToMany({ model: "Owner" }),
  derived: computed(() => 1)
} as unknown as PropertyMap;

const key = (node: { serialize(): ValueNode }, raw: Parameters<typeof decodeGroupKey>[1]) => decodeGroupKey(node.serialize(), raw, properties);

describe("decodeGroupKey", () => {
  it("decodes a plain field through the driver's form and the property's codec", () => {
    expect(key(field("n"), "7")).toBe(7); // node-postgres bigint
    expect(key(field("f"), 1.5)).toBe(1.5);
    for (const t of [true, 1, "1", "t", "true"]) expect(key(field("flag"), t)).toBe(true);
    for (const f of [false, 0, "0", "f", "false"]) expect(key(field("flag"), f)).toBe(false);
    expect(key(field("day"), "1767657600000")).toEqual(new Date(1767657600000));
    expect(key(field("name"), "12")).toBe("12"); // a text key is never read as a number
    expect(key(field("blob"), '{"a":1}')).toEqual({ a: 1 });
    expect(key(field("custom"), "007")).toBe("007");
    expect(key(field("uuid"), "u1")).toBe("u1");
    expect(key(field("n"), null)).toBeNull();
    expect(key(field("n"), undefined)).toBeNull();
    expect(key(field("doc.sub"), 1)).toBe(1); // a dotted path passes through
    expect(key(field("undeclared"), "x")).toBe("x");
  });

  it("keys a relation by the related record's uuid", () => {
    expect(key(field("owner"), "o1")).toBe("o1");
    expect(key(field("inline"), { uuid: "o2", name: "Bo" })).toBe("o2");
    expect(key(field("owner"), 12)).toBe("12");
    expect(key(field("members"), ["o1", { uuid: "o2" }])).toEqual(["o1", "o2"]);
    expect(key(field("members"), "o1")).toBe("o1");
  });

  it("gives a computed key its expression's result type", () => {
    expect(key(cmp(field("n"), ">", 1), 1)).toBe(true);
    expect(key(negate(field("flag")), 0)).toBe(false);
    expect(key(add(field("n"), 1), "8")).toBe(8);
    expect(key(add(field("n"), 1), "3.5000")).toBe(3.5); // MySQL DECIMAL / Postgres numeric
    expect(key(add(field("n"), 1), "")).toBe(""); // not a number: left alone
    expect(key(year(field("day")), "2026")).toBe(2026);
    expect(key(concat(field("name"), "!"), "x!")).toBe("x!");
    expect(key(dateToString(field("day"), "%Y"), "2026")).toBe("2026");
    expect(key(coalesce(field("n"), lit(null), 0), "4")).toBe(4);
    expect(key(coalesce(field("n"), field("name")), "4")).toBe("4"); // mixed types: unknown, left alone
    expect(key(cond(field("flag"), field("day"), 0), "5")).toBe(5); // a date inside an expression is epoch ms
    expect(key(switchExpr([[field("flag"), "a"]], "b"), "a")).toBe("a");
    expect(key(lit(true), 1)).toBe(true);
    expect(key(lit({ a: 1 } as never), "x")).toBe("x");
    expect(key(field("owner"), "o1")).toBe("o1");
    expect(key(cond(field("flag"), field("owner"), "none"), "o1")).toBe("o1");
  });
});

describe("pushableGroupKey", () => {
  it("pushes down a key the driver returns in a decodable form", () => {
    const push = (node: { serialize(): ValueNode }) => pushableGroupKey(node.serialize(), properties);
    for (const name of ["n", "f", "flag", "day", "name", "blob", "uuid", "owner", "undeclared", "derived", "doc.sub"]) expect(push(field(name))).toBe(true);
    for (const name of ["tags", "doc", "custom", "inline", "members"]) expect(push(field(name))).toBe(false);
    expect(push(cmp(field("custom"), "=", "x"))).toBe(true);
  });
});

describe("storedJsonType + foldMistypedComparand", () => {
  it("knows the stored JSON type of a built-in scalar and the uuid only", () => {
    expect(["n", "f", "day", "name", "blob", "flag", "uuid"].map((p) => storedJsonType(properties, p))).toEqual(["number", "number", "number", "string", "string", "boolean", "string"]);
    expect(["tags", "doc", "custom", "owner", "derived", "n.x", "nope"].map((p) => storedJsonType(properties, p))).toEqual(Array(7).fill(undefined));
  });

  it("folds a mistyped comparand to the reference's answer", () => {
    const none = { type: "in", property: "n", values: [] };
    expect(foldMistypedComparand({ type: "compare", property: "n", comparator: "=", value: "1" }, "number")).toEqual(none);
    expect(foldMistypedComparand({ type: "compare", property: "n", comparator: "<=", value: true }, "number")).toEqual(none);
    expect(foldMistypedComparand({ type: "compare", property: "n", comparator: "!=", value: "1" }, "number")).toEqual({ type: "all" });
    expect(foldMistypedComparand({ type: "compare", property: "n", comparator: "=", value: 1 }, "number")).toBeNull();
    expect(foldMistypedComparand({ type: "compare", property: "n", comparator: "=", value: null }, "number")).toBeNull();
    expect(foldMistypedComparand({ type: "between", property: "n", lowerEnd: 1, upperEnd: "9" }, "number")).toEqual(none);
    expect(foldMistypedComparand({ type: "between", property: "n", lowerEnd: 1, upperEnd: 9 }, "number")).toBeNull();
    expect(foldMistypedComparand({ type: "in", property: "n", values: [1, "2", null] }, "number")).toEqual({ type: "in", property: "n", values: [1, null] });
    expect(foldMistypedComparand({ type: "nin", property: "n", values: ["1"] }, "number")).toEqual({ type: "nin", property: "n", values: [] });
    expect(foldMistypedComparand({ type: "in", property: "n", values: [1, 2] }, "number")).toBeNull();
  });
});
