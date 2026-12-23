/**
 * Operators of value expressions over operands of another kind than they take (text in arithmetic, a number in a
 * concatenation, a comparison of text with a number, branches of different kinds). The reference reads each value
 * for what it is; Postgres and Mongo refuse them, for the whole query, and SQLite and MySQL answer by rules of their
 * own. Every engine is held to the reference, as a group key, in a filter, as a sort key and summed.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { array, bigint, boolean, date, decimal, embedded, float, integer, json, text } from "../properties/factories.js";
import { any, and, compare, eq, gt, neq, not, or } from "../expressions/builders.js";
import {
  add, anyOf, bitAnd, cmp, coalesce, concat, cond, datePart, dateToString, div, field, lit, lower, mod, month, mul, neg, replaceAll, strLen, sub, substr, toInt, year,
  type ValueExpr
} from "../expressions/values.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("vkd_");

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({
    name: "vkd_rows",
    properties: {
      n: integer(), price: float(), label: text(), open: boolean(), day: date(), meta: json(), tags: array(), profile: embedded<Record<string, unknown>>(),
      big: bigint(), cost: decimal({ precision: 8, scale: 2 })
    }
  });
  await orm.ready();
  const day = (text: string) => new Date(`${text}T23:30:00Z`);
  for (const row of [
    { uuid: "a", n: 7, price: 1.5, label: "12", open: true, day: day("2024-02-29"), meta: { a: 1 }, tags: [1, null, "x"], profile: { score: 4, name: "Ann" }, big: 5n, cost: "1.50" },
    { uuid: "b", n: 0, price: 0.1, label: "abc", open: false, day: day("1969-12-30"), meta: [1], tags: [], profile: { score: "9", list: [{ k: 1 }, null, 2] }, big: -5n, cost: "-1.50" },
    { uuid: "c" },
    { uuid: "d", n: -3, price: 1e15, label: " 5 ", open: true, tags: [[1, 2], { k: 5 }], profile: { score: "n/a" } },
    { uuid: "e", n: 2, price: 1e-7, label: "", profile: { score: null } },
    { uuid: "f", n: 2, label: "0x10", profile: { score: [1, 2] } },
    { uuid: "g", n: 2, label: "-1.5e2", profile: { score: true, name: "Infinity" } }
  ]) rows.save(rows.createInstance(row as never));
  await rows.persist();
  return rows;
}

const byText = (a: unknown, b: unknown) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1);

/** Everything a value expression is computed for in the store. */
async function answers(backend: Backend, exprs: Record<string, ValueExpr>, sorted = true) {
  const rows = await seed(backend);
  const out: Record<string, unknown> = {};
  for (const [name, expr] of Object.entries(exprs)) {
    out[name] = {
      groups: (await rows.all().groupByExpr(expr, (a) => ({ count: a.count() }))).map((group) => [group.key, group.count]).sort(byText),
      over: (await rows.all().filter(gt(expr, 1)).listUuids()).sort(),
      not: (await rows.all().filter(neq(expr, "12")).listUuids()).sort(),
      ...(sorted ? { order: await rows.all().sort(expr).sort("uuid").listUuids() } : {}),
      sum: await rows.all().aggregate((a) => ({ sum: a.sum(expr), most: a.max(expr) }))
    };
  }
  return JSON.parse(JSON.stringify(out)) as unknown; // -0 is 0 to an engine
}

describe("an operator over operands of another kind than it takes", () => {
  onEveryEngine(engines, "arithmetic reads text as the number it spells, true as 1 and anything else as 0", (backend) =>
    answers(backend, {
      times: mul(field("label"), 2),
      plus: add(field("label"), field("n")),
      minus: sub(field("label"), field("n")),
      over: div(field("n"), field("label")),
      rest: mod(field("label"), 5),
      negative: neg(field("label")),
      bits: bitAnd(field("label"), 6),
      boolean: add(field("open"), 1),
      negated: neg(field("open")),
      comparisons: add(cmp(field("n"), "=", 2), anyOf(field("open"), 0)),
      json: add(field("meta"), 1),
      array: add(field("tags"), 1),
      object: add(field("profile"), 1),
      lowered: add(lower(field("label")), 1),
      either: add(coalesce(field("label"), field("n")), 1),
      literal: mul(lit("x"), 2),
      spelled: add(field("n"), "3"),
      bigint: add(field("big"), 1),
      decimal: add(field("cost"), 1),
      byZero: div(1, 0)
    }));

  // The path was Mongo's to compute with before: one record with another kind of value there failed it for all.
  onEveryEngine(engines, "arithmetic and orderings over a path inside an embedded() field take each record's value for what it is", (backend) =>
    answers(backend, {
      plus: add(field("profile.score"), 1),
      named: add(field("profile.name"), 1),
      missing: add(field("profile.none"), 1),
      above: cmp(field("profile.score"), ">", 3),
      below: cmp(field("profile.score"), "<", "a"),
      least: cmp(field("profile.score"), ">=", field("profile.none")),
      list: cmp(field("profile.list"), ">", 1),
      two: cmp(field("profile.score"), "<=", field("profile.name"))
    }));

  onEveryEngine(engines, "a concatenation writes numbers, booleans, arrays and objects as the reference does", (backend) =>
    answers(backend, {
      integer: concat(field("n"), "x"),
      float: concat(field("price"), " EUR"),
      boolean: concat(field("open"), "!"),
      date: concat(field("day"), "ms"),
      month: concat(year(field("day")), "-", month(field("day"))),
      json: concat(field("meta"), "x"),
      array: concat(field("tags"), "x"),
      object: concat(field("profile"), "x"),
      number: concat("#", field("profile.score")),
      list: concat(field("profile.list"), "x"),
      name: concat(field("profile.name"), "x"),
      computed: concat(mul(field("n"), 2), field("label")),
      literal: concat(1.5, field("label"), true, null),
      comparison: concat(cmp(field("n"), "=", 2), "x"),
      length: concat(strLen(field("label")), "x"),
      bigint: concat(field("big"), "x"),
      nothing: concat(field("none"), "x")
    }));

  onEveryEngine(engines, "values of different kinds beside each other stay what they are", (backend) =>
    answers(
      backend,
      {
        text: coalesce(field("label"), field("n")),
        number: coalesce(field("n"), "none"),
        date: coalesce(field("day"), "never"),
        boolean: coalesce(field("open"), 0),
        branches: cond(cmp(field("n"), "=", 2), "two", field("n")),
        fields: cond(cmp(field("n"), "=", 2), field("open"), field("label"))
      },
      false // text and numbers have no order beside each other
    ));

  onEveryEngine(engines, "a comparison of a computed value with one of another kind never holds", (backend) =>
    answers(backend, {
      text: cmp(lower(field("label")), "=", 12),
      joined: cmp(concat(field("label"), ""), "=", 12),
      above: cmp(lower(field("label")), ">", 1),
      least: cmp(lower(field("label")), "<=", field("n")),
      number: cmp(add(field("n"), 1), "=", "8"),
      below: cmp(add(field("n"), 1), ">", "5"),
      fields: cmp(lower(field("label")), "!=", field("n"))
    }));

  onEveryEngine(engines, "a value that reads no field is computed whatever its kind", (backend) =>
    answers(backend, {
      year: year(0),
      text: dateToString(lit(0), "%Y"),
      zoned: datePart("hour", 0, "Europe/Berlin"),
      spelled: dateToString("5", "%Y"),
      none: dateToString("x", "%Y"),
      nothing: year(null),
      sum: year(add(1, 2)),
      untaken: cond(cmp(field("n"), "=", 2), year(lit(true)), 1),
      length: strLen(5),
      cut: substr(5, 1),
      whole: toInt("5.7"),
      folded: lower("AB"),
      replaced: replaceAll("a b c", " ", "-"),
      far: year(1e16), // past the last date there is
      farZoned: dateToString(-1e16, "%Y", "Europe/Berlin")
    }));

  onEveryEngine(engines, "what an engine finds to be constant while it plans the query is no trap either", (backend) =>
    answers(backend, {
      date: year(anyOf("", field("n"))),
      number: neg(cmp(null, "<", field("profile.score"))),
      text: concat(anyOf(true, field("n")), "x"),
      length: strLen(cond(anyOf(true, field("n")), 5, field("profile.name"))),
      list: cmp(field("profile"), "<=", field("profile")),
      replaced: cmp(field("label"), "=", replaceAll("1-2", "-", ""))
    }));

  onEveryEngine(engines, "a text from no field is compared by code point, not as the database's language orders it", async (backend) => {
    const rows = await seed(backend);
    const label = cond(field("open"), "B", "a");
    const twoCases = cond(field("open"), "paid", "Paid");
    const found = async (where: Parameters<ReturnType<typeof rows.all>["filter"]>[0]) => (await rows.all().filter(where).listUuids()).sort();
    return {
      sorted: await rows.all().sort(label).sort("uuid").listUuids(),
      above: await found(compare(label, ">", "Z")),
      fixed: await found(compare(lit("12"), ">=", lit("-1.5e2"))),
      cut: await found(compare(replaceAll("a-b", "-", ""), "<", lower("B"))),
      equal: await found(compare(twoCases, "=", "paid")),
      groups: (await rows.all().groupByExpr(twoCases, (g) => ({ count: g.count() }))).map((group) => [group.key, group.count]).sort(byText),
      kinds: await rows.all().aggregate((g) => ({ kinds: g.countDistinct(twoCases) }))
    };
  });

  onEveryEngine(engines, "a json() field, and a test that never holds, are group keys", async (backend) => {
    const rows = await seed(backend);
    const groups = async (expr: ValueExpr) =>
      (await rows.all().groupByExpr(expr, (g) => ({ count: g.count() }))).map((group) => [group.key, group.count]).sort(byText);
    return { json: await groups(field("meta")), never: await groups(cmp(field("price"), "<", null)) };
  });

  onEveryEngine(engines, "a letter dateToString doesn't know stays as it is", (backend) =>
    answers(backend, { odd: dateToString(field("day"), "%q %j %Y%%q") }));

  onEveryEngine(engines, "a divisor the engine finds to be zero while it plans the query divides nothing", (backend) =>
    answers(backend, {
      byText: div(anyOf(field("day"), "x"), cond(anyOf(true, field("n")), 0, field("price"))),
      rest: mod(field("n"), cond(anyOf(true, field("n")), "none", field("price")))
    }));

  onEveryEngine(engines, "any() takes a condition that computes, by itself and beside others", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const orders = orm.define({ name: "vkd_orders", properties: { n: integer(), lines: array() } });
    await orm.ready();
    for (const [uuid, n, lines] of [
      ["a", 1, [{ ordered: 1, sent: 2 }, { ordered: 5, sent: 5 }]],
      ["b", 2, [{ ordered: 1, sent: 2 }]],
      ["c", 3, [3, 4, 5]],
      ["d", 4, undefined]
    ] as const) orders.save(orders.createInstance({ uuid, n, ...(lines ? { lines: [...lines] } : {}) } as never));
    await orders.persist();
    const done = any("lines", compare(field("ordered"), "=", field("sent")));
    const found = async (where: Parameters<ReturnType<typeof orders.all>["filter"]>[0]) => (await orders.all().filter(where).listUuids()).sort();
    return {
      found: await found(done),
      scalar: await found(any("lines", gt(field("value"), 4))),
      computed: await found(any("lines", gt(mul(field("ordered"), 2), 5))),
      beside: await found(and(done, eq("n", 1))),
      either: await found(or(done, eq("n", 4))),
      negated: await found(not(done)),
      count: await orders.all().filter(done).count(),
      sum: await orders.all().filter(done).aggregate((a) => ({ sum: a.sum("n") })),
      patched: await orders.patchWhere(done, { n: 11 }),
      after: await found(eq("n", 11)),
      removed: await orders.removeWhere(done),
      left: await found(gt("n", 0))
    };
  });

  // As a server without the application's models hands one on.
  it("over a model the backend knows no types of, too [Mongo]", async (context) => {
    await engines.exclusive("Mongo", async () => {
      const backend = await engines.list.find((engine) => engine.name === "Mongo")!.open();
      if (!backend) return context.skip();
      const records = [["a", "12"], ["b", "x"], ["c", 3], ["d", true], ["e", null]] as const;
      for (const [uuid, value] of records) backend.save("vkd_loose", { uuid, value }, SYSTEM_CONTEXT);
      await backend.persist(SYSTEM_CONTEXT);
      const found = async (where: ReturnType<typeof gt>) =>
        (await backend.query({ model: "vkd_loose", where: where.serialize(), order: [], paging: { start: 0 } }, SYSTEM_CONTEXT)).map((row) => row.uuid).sort();
      expect(await found(gt(mul(field("value"), 2), 1))).toEqual(["a", "c", "d"]);
      expect(await found(eq(concat(field("value"), "!"), "3!"))).toEqual(["c"]);
      expect(await found(gt(field("value"), 1))).toEqual(["c"]);
    });
  });
});
