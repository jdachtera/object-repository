/**
 * What a value expression of a few hundred bytes can make of a small record, or of the statement a database is sent:
 * no more than a multiple of what went in. Each of the hostile ones here takes a process, or a database, out of
 * service a level or two deeper.
 */
import { describe, expect, it } from "vitest";
import { compileMongoFilter } from "../backends/mongo/MongoBackend.js";
import { compileValue } from "../backends/sql/compile.js";
import { mysqlDialect, postgresDialect, type SqlDialect } from "../backends/sql/dialect.js";
import { sqliteDialect } from "../backends/sql/sqliteDialect.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend } from "../core/Backend.js";
import type { ValueNode } from "../core/QueryPlan.js";
import type { WireMethod } from "../core/Transport.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import { float, integer, text } from "../properties/factories.js";
import { ValidationError } from "../properties/schema.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { add, bitXor, cmp, coalesce, concat, cond, div, eq, field, fold, lit, lower, md5, mod, mul, neg, replaceAll } from "./index.js";
import { dateToString, strLen, substr, switchExpr, toInt, upper, year, type ValueExpr } from "./index.js";
import { textGrowth } from "./textGrowth.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const nested = (levels: number, around: (inner: ValueExpr) => ValueExpr, inner: ValueExpr): ValueExpr =>
  levels ? around(nested(levels - 1, around, inner)) : inner;
const within = <T>(limit: number, run: () => T): T => {
  const start = performance.now();
  const result = run();
  expect(performance.now() - start).toBeLessThan(limit);
  return result;
};

const t = field("t");
const tenfold = (of: ValueExpr): ValueExpr => replaceAll(of, "a", "a".repeat(10));
/** What a careful application may write: a dozen levels. */
const SHORT = substr(concat(upper(coalesce(t, "")), "-", field("u")), 0, 40);
const SLUG = lower(replaceAll(replaceAll(replaceAll(SHORT, "Ä", "AE"), "Ö", "OE"), " ", "_"));
const HONEST = cond(
  cmp(mod(add(mul(strLen(SLUG), 3), field("n")), 97), "<=", 48),
  div(neg(field("n")), 4),
  mod(field("n"), 7)
);

describe("the text of a statement", () => {
  const columns = new Map(Object.entries({ t: "text", u: "text", n: "integer", m: "integer", f: "float" }));
  const n = field("n");
  const hostile: Record<string, (levels: number) => ValueExpr> = {
    "lower()": (levels) => nested(levels, lower, t),
    "strings in turn": (levels) => nested(levels >> 1, (inner) => upper(replaceAll(inner, "x", "y")), t),
    "mod() of a remainder": (levels) => nested(levels >> 1, (inner) => mod(inner, 7), field("f")),
    "mod() by a remainder": (levels) => nested(levels >> 1, (inner) => mod(7.5, inner), field("f")),
    "a quotient of a quotient": (levels) => nested(levels, (inner) => div(7, inner), n),
    "a comparison of comparisons": (levels) => nested(
      levels,
      (inner) => cmp(coalesce(inner, null), "<=", cmp(n, "<=", 5)),
      cmp(n, "<=", field("m"))
    ),
    "bitXor()": (levels) => bitXor(...Array.from({ length: levels + 1 }, () => n)),
    "toInt()": (levels) => nested(levels >> 1, (inner) => toInt(neg(inner)), field("f"))
  };

  it.each(Object.entries(hostile))("doesn't double with each level of %s", (_name, make) => {
    for (const dialect of [sqliteDialect, postgresDialect, mysqlDialect]) {
      const small = compileValue(make(2).serialize(), dialect, columns);
      expect(small?.sql, dialect.name).toBeTypeOf("string");
      const large = compileValue(make(14).serialize(), dialect, columns);
      expect(large?.sql.length ?? 0, dialect.name).toBeLessThan(25_000);
    }
    const inMongo = (levels: number) => JSON.stringify(compileMongoFilter(eq(make(levels), 1).serialize())).length;
    expect(inMongo(12)).toBeLessThan(12 * inMongo(2));
  });

  it("has no $let in what another binds, for Mongo to go through twice as often with each level", () => {
    const inBindings = (expr: unknown, within = false): number => {
      if (typeof expr !== "object" || expr === null) return 0;
      return Object.entries(expr).reduce((count, [key, value]) => {
        const { vars, in: body } = key === "$let" ? (value as { vars: unknown; in: unknown }) : { vars: null, in: value };
        return count + (key === "$let" && within ? 1 : 0) + inBindings(vars, true) + inBindings(body, within);
      }, 0);
    };
    const dated = (levels: number) => nested(levels, (inner) => dateToString(year(inner), "%Y"), n);
    for (const make of [...Object.values(hostile), dated]) {
      expect(inBindings(compileMongoFilter(eq(make(8), 1).serialize()))).toBe(0);
    }
  });

  it("is measured while it is put together: hundreds of levels take no time", () => {
    within(3_000, () => {
      for (const make of Object.values(hostile))
        for (const dialect of [sqliteDialect, postgresDialect, mysqlDialect]) {
          expect(compileValue(make(300).serialize(), dialect, columns)?.sql.length ?? 0).toBeLessThan(500_000);
        }
      const many = concat(...Array.from({ length: 300 }, () => nested(9, (inner) => replaceAll(inner, "x", "y".repeat(3)), t)));
      expect(compileValue(many.serialize(), mysqlDialect, columns)).toBeNull();
    });
  });

  it("holds an honest expression of a dozen levels, and a long switch", () => {
    const branches = Array.from(
      { length: 5_000 },
      (_, i): [ValueExpr, number] => [cmp(field("uuid"), "=", `0123456789abcdef0123456789ab${i}`), i]
    );
    for (const dialect of [sqliteDialect, postgresDialect, mysqlDialect]) {
      expect(compileValue(HONEST.serialize(), dialect, columns), dialect.name).not.toBeNull();
      expect(compileValue(switchExpr(branches, 0).serialize(), dialect, columns), dialect.name).not.toBeNull();
    }
  });

  it("is left as it was after an expression that can't be compiled", () => {
    const broken = { type: "arith", op: "!", operands: [n.serialize(), n.serialize()] } as unknown as ValueNode;
    expect(() => compileValue(broken, sqliteDialect, columns)).toThrow("Unknown arithmetic operator");
    expect(compileValue(hostile["a quotient of a quotient"]!(14).serialize(), mysqlDialect as SqlDialect, columns)).toBeNull();
    expect(compileValue(HONEST.serialize(), sqliteDialect, columns)).not.toBeNull();
  });
});

describe("the texts an expression makes", () => {
  const many = (count: number, of: ValueExpr) => concat(...Array.from({ length: count }, () => of));
  const escaped = [["&", "&amp;"], ["<", "&lt;"], [">", "&gt;"], ['"', "&quot;"], ["'", "&#39;"]].reduce(
    (of, [find, by]) => replaceAll(of, find!, by!),
    t
  );

  it.each<[string, ValueExpr]>([
    ["a full name", concat(field("first"), " ", field("last"))],
    ["thirty fields of a line", concat(...Array.from({ length: 30 }, (_, i) => [field(`f${i}`), ";"]).flat())],
    ["HTML escaped", concat("<p>", escaped, "</p>")],
    ["a dozen letters written out", [..."äöüßæøåéèêëï"].reduce((of, letter) => replaceAll(of, letter, "xx"), lower(t))],
    ["line breaks and blanks", replaceAll(replaceAll(replaceAll(t, "\r\n", "\n"), "  ", " "), " ", "")],
    ["folded", fold(concat(lower(t), " ", field("u")))],
    ["a dozen levels", HONEST],
    ["a long text of its own", concat("x".repeat(100_000), t)]
  ])("may be %s", (_name, expr) => {
    expect(textGrowth(expr.serialize())).toBeLessThan(20);
  });

  it.each<[string, ValueExpr]>([
    ["a replacement in a replacement", nested(3, tenfold, t)],
    ["of the expression's own text", nested(3, tenfold, lit("a"))],
    ["of more than one character each", nested(3, (inner) => replaceAll(inner, "aa", "aa".repeat(10)), t)],
    ["of one and two characters in turn", nested(4, (inner) => replaceAll(replaceAll(inner, "a", "bb"), "bb", "aaaaaaaa"), t)],
    ["one long replacement", replaceAll(t, "a", "b".repeat(200))],
    ["a field again and again", many(200, t)],
    ["what is joined joined", nested(7, (inner) => concat(inner, inner), t)],
    ["a field joined to what is replaced", many(20, tenfold(t))],
    ["folded and replaced in turn", nested(2, (inner) => fold(replaceAll(inner, "a", "\ufdfa")), t)],
    ["a number's digits", nested(3, (inner) => replaceAll(inner, "1", "1".repeat(10)), concat(field("n")))],
    ["in what is only measured", cmp(strLen(nested(3, tenfold, t)), "=", 1)],
    ["in what is only tested", cond(cmp(nested(3, tenfold, t), "=", "x"), 1, 2)],
    ["in one of several", coalesce("x", switchExpr([[cmp(t, "=", "x"), nested(3, tenfold, t)]], "y"))],
    ["and cut or hashed again", md5(substr(nested(3, tenfold, t), 0, 3))]
  ])("may not be %s", (_name, expr) => {
    expect(textGrowth(expr.serialize())).toBeGreaterThan(100);
    for (const dialect of [sqliteDialect, postgresDialect, mysqlDialect]) {
      expect(compileValue(expr.serialize(), dialect), dialect.name).toBeNull();
    }
  });

  it("are judged at once, however many replacements there are", () => {
    const letters = Array.from({ length: 500 }, (_, i) => String.fromCharCode(0x4e00 + i));
    within(1_000, () => {
      expect(textGrowth(letters.reduce((of, letter) => replaceAll(of, letter, "xy"), t).serialize())).toBe(2);
      expect(
        textGrowth(letters.reduce((of, letter, i) => replaceAll(of, letter, letters[(i + 1) % 500]!.repeat(3)), t).serialize())
      ).toBe(Infinity);
      expect(textGrowth(letters.reduce((of, letter) => replaceAll(of, letter, "x".repeat(1_000_000)), t).serialize())).toBe(Infinity);
      const wide = concat(...Array.from({ length: 15_000 }, (_, i) => field(`f${i}`)));
      for (const around of [(inner: ValueExpr) => concat(inner, "x"), (inner: ValueExpr) => coalesce(inner, t), lower]) {
        expect(textGrowth(nested(500, around, wide).serialize())).toBe(1);
      }
    });
  });

  it("have a longest: a longer one is refused before it is made", () => {
    const record = { t: "a".repeat(1_000), long: "b".repeat(1024 * 1024) };
    const refused = (expr: ValueExpr) => within(1_500, () => expect(() => expr.evaluate(record)).toThrow(ValidationError));
    refused(nested(4, tenfold, t));
    refused(many(5, field("long")));
    refused(replaceAll(field("long"), "b", "12345"));
    refused(replaceAll(field("long"), "bb", "0123456789"));
    expect(
      () => many(5, field("long")).evaluate(record)
    ).toThrow("A value expression would make more than 4 million characters of text: join or replace less.");
    expect((many(4, field("long")).evaluate(record) as string).length).toBe(4 * 1024 * 1024);
    // One longer than that already is cut, folded and replaced in as before, where it gets no longer.
    const longer = { t: "aB".repeat(3 * 1024 * 1024) };
    expect((lower(t).evaluate(longer) as string).length).toBe(6 * 1024 * 1024);
    expect((replaceAll(t, "aB", "x").evaluate(longer) as string).length).toBe(3 * 1024 * 1024);
    expect(strLen(t).evaluate(longer)).toBe(6 * 1024 * 1024);
    expect(replaceAll(t, "x", "yy").evaluate(longer)).toBe(longer.t);
  });

  it("count and cut characters, not halves of them", () => {
    const record = { t: "a\ud83d\ude00b\ud83d\ude00\ud83d" };
    expect(
      [strLen(t), substr(t, 1, 2), substr(t, 3), substr(t, 4, 9), substr(t, 9), substr(t, 0, 0)].map((expr) => expr.evaluate(record))
    ).toEqual([5, "\ud83d\ude00b", "\ud83d\ude00\ud83d", "\ud83d", "", ""]);
  });
});

describe("a client", () => {
  const hostile = nested(3, tenfold, t).serialize();
  const all = { type: "all" };
  const paging = { start: 0 };

  async function served(backend: Backend, records: JsonObject[]) {
    const orm = new RepositoryManager({ backend });
    orm.define({ name: "Post", properties: { t: text(), u: text(), n: integer() } });
    await orm.ready();
    for (const record of records) backend.save("Post", record, ctx);
    await backend.persist(ctx);
    const adapter = new BackendAdapter({ backend, models: orm });
    return (method: WireMethod, params: unknown) => adapter.handle({ method, params }, ctx);
  }

  it("is refused an expression that grows, wherever it stands", async () => {
    for (const backend of [new InMemoryBackend(), new SQLiteBackend(new DatabaseSync(":memory:"))]) {
      const request = await served(backend, [{ uuid: "1", t: "a", u: "b", n: 1 }]);
      const where = { type: "expr", left: hostile, comparator: "=", right: { type: "lit", value: "x" } };
      const answers = await Promise.all([
        request("query", { plan: { model: "Post", where, order: [], paging } }),
        request("count", { plan: { model: "Post", where: { type: "not", expression: where }, order: [], paging } }),
        request("query", { plan: { model: "Post", where: all, order: [{ property: "", expr: hostile, descending: false }], paging } }),
        request("aggregate", { plan: { model: "Post", where: all, groupBy: [hostile], aggregates: [] } }),
        request("aggregate", {
          plan: { model: "Post", where: all, groupBy: [], aggregates: [{ name: "a", op: "collect", value: hostile }] }
        }),
        request("patchMany", { model: "Post", where: all, ops: { t: { kind: "setExpr", value: hostile } } })
      ]);
      for (const answer of answers) expect(answer).toMatchObject(
        { ok: false, error: { code: "INVALID_REQUEST", message: expect.stringContaining("join or replace less") } }
      );
    }
  });

  it("can't make a stored text grow without end, a patch at a time", async () => {
    for (const backend of [new InMemoryBackend(), new SQLiteBackend(new DatabaseSync(":memory:"))]) {
      const request = await served(backend, [{ uuid: "1", t: "a".repeat(1024 * 1024), u: "b", n: 1 }]);
      const doubled = () => request(
        "patchMany",
        { model: "Post", where: all, ops: { t: { kind: "setExpr", value: concat(t, t).serialize() } } }
      );
      expect([(await doubled()).ok, (await doubled()).ok]).toEqual([true, true]);
      expect(await doubled()).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
      const [row] = await backend.query({ model: "Post", where: { type: "all" }, order: [], paging }, ctx);
      expect((row!.t as string).length).toBe(4 * 1024 * 1024);
    }
  });

  it("can't fill the memory with a text of its own for every record", async () => {
    const request = await served(new InMemoryBackend(), Array.from({ length: 200 }, (_, i) => ({ uuid: String(i), t: "a", n: i })));
    const long = concat("x".repeat(2 * 1024 * 1024), field("uuid")).serialize();
    const order = [{ property: "", expr: long, descending: false }];
    const sorted = await request("query", { plan: { model: "Post", where: all, order, paging: { start: 0, end: 1 } } });
    const grouped = await request("aggregate", { plan: { model: "Post", where: all, groupBy: [long], aggregates: [] } });
    for (const answer of [sorted, grouped]) expect(answer).toMatchObject(
      { ok: false, error: { code: "VALIDATION_FAILED", message: expect.stringContaining("filter the records further") } }
    );
  });

  it("gets the answer of an expression too large for the database's statement", async () => {
    const scans: unknown[] = [];
    const request = await served(
      new SQLiteBackend(new DatabaseSync(":memory:"), { onScan: (scan) => scans.push(scan) }),
      [{ uuid: "1", t: "a", n: 5 }, { uuid: "2", t: "b", n: 6 }]
    );
    const count = async (left: ValueExpr, right: ValueExpr) => (
      await request("count", { plan: { model: "Post", where: eq(left, right).serialize(), order: [], paging } })
    ).result;
    expect(await count(nested(14, lower, upper(t)), lit("a"))).toBe(1);
    expect(scans).toEqual([]);
    expect(await count(nested(40, (inner) => div(30, inner), field("n")), field("n"))).toBe(2);
    expect(scans).toHaveLength(1);
  });
});

const engines = useEngines("esz_");
onEveryEngine(engines, "an honest expression of a dozen levels, in a filter, a sort and a sum", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "esz_rows", properties: { t: text(), u: text(), n: integer() } });
  await orm.ready();
  const texts = ["Ärger im Büro", "", "Straße 5", undefined, "ÖÖÖ", "a b c d", "😀 x"];
  for (let i = 0; i < 40; i++) rows.queueCreate({
    uuid: `r${String(i).padStart(2, "0")}`,
    ...(texts[i % 7] === undefined ? {} : { t: texts[i % 7] }),
    u: `u${i}`,
    ...(i % 9 ? { n: i * 13 - 200 } : {})
  } as never);
  await rows.persist();
  return {
    found: (await rows.all().filter(eq(HONEST, mod(field("n"), 7))).sort("uuid").list()).map((row) => row.uuid),
    sorted: (await rows.all().sort(HONEST).sort("uuid").list()).map((row) => row.uuid),
    sum: await rows.all().aggregate((a) => ({ total: a.sum(HONEST), most: a.max(HONEST) }))
  };
});

onEveryEngine(engines, "functions nested two dozen deep, which take a store no longer than a few do", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "esz_deep", properties: { t: text(), n: integer(), f: float() } });
  await orm.ready();
  for (const [t, n] of [["AbC", 5], ["x", 7]] as const) rows.queueCreate({ t, n, f: n + 0.5 } as never);
  await rows.persist();
  const deep: ValueExpr[] = [
    nested(24, lower, t),
    nested(24, lower, field("n")),
    nested(20, (inner) => mod(field("f"), inner), field("n")),
    nested(22, (inner) => toInt(inner), field("f"))
  ];
  const found: number[] = [];
  for (const value of deep) {
    const start = performance.now();
    found.push(await rows.all().filter(eq(coalesce(value, 5), 5)).count(), await rows.all().filter(eq(coalesce(value, "x"), "x")).count());
    expect(performance.now() - start).toBeLessThan(3_000);
  }
  return found;
});
