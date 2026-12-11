/**
 * The DDL a partial unique index is built with, compiled without a database: the predicate's values
 * written in as literals (index DDL binds none), a native `WHERE` on Postgres, `CASE WHEN … END` key
 * parts on MySQL (and on pg-mem, whose partial indexes can't be trusted), and the presence tests of a
 * key field folded away (`uniqueScope`), so `unique` + `where: isNotNull(x)` over `x` is a plain unique
 * index. partialUnique.test.ts runs the same declarations on every engine.
 */
import { describe, expect, it } from "vitest";
import { postgresDialect as PG, mysqlDialect as MY } from "./sql/dialect.js";
import { compileIndexPredicate, partialIndexWhere } from "./sql/indexPredicate.js";
import { lowerToSql } from "./sql/lower.js";
import { inlineParams, sqlLiteral } from "./util/inlineSql.js";
import { uniqueScope } from "./util/unique.js";
import { and, contains, eq, exists, inList, isNotNull, isNull, neq, not, or } from "../expressions/builders.js";
import type { IndexSpec } from "../core/Backend.js";
import type { Expression } from "../expressions/Expression.js";

const partial = (where: Expression, fields = ["k"], unique = true): IndexSpec => ({
  name: "live_k",
  fields: fields.map((path) => ({ path })),
  unique,
  where: where.serialize()
});
const COLUMNS = new Map([
  ["k", "text"],
  ["n", "integer"],
  ["status", "text"],
  ["active", "boolean"],
  ["tags", "array"]
]);

describe("literals for index DDL", () => {
  it("writes each value the way its engine would have bound it", () => {
    expect(sqlLiteral("sqlite", true)).toBe("1");
    expect(sqlLiteral("postgres", false)).toBe("FALSE");
    expect(sqlLiteral("mysql", true)).toBe("TRUE");
    expect(sqlLiteral("postgres", null)).toBe("NULL");
    expect(sqlLiteral("sqlite", 2.5)).toBe("2.5");
    expect(sqlLiteral("mysql", -3)).toBe("(-3)"); // never `- -3` running into a `--` comment
    expect(sqlLiteral("postgres", "it's")).toBe("'it''s'");
    expect(sqlLiteral("sqlite", { a: 1 })).toBe(`'{"a":1}'`);
  });

  it("writes a backslash so no server setting can read it as an escape", () => {
    expect(sqlLiteral("postgres", "a\\b'c")).toBe("E'a\\\\b''c'");
    expect(sqlLiteral("mysql", "a\\é")).toBe("_utf8mb4 X'615cc3a9'");
    expect(sqlLiteral("sqlite", "a\\b")).toBe("'a\\b'");
  });

  it("refuses a value with no literal", () => {
    expect(() => sqlLiteral("postgres", Number.NaN)).toThrow(/No SQL literal/);
    expect(() => sqlLiteral("mysql", Number.POSITIVE_INFINITY)).toThrow(/No SQL literal/);
    expect(() => sqlLiteral("postgres", ["a"])).toThrow(/No postgres literal/);
  });

  it("replaces the placeholders, not a ? inside a quoted string or identifier", () => {
    const literal = (value: unknown) => sqlLiteral("postgres", value as never);
    expect(inlineParams(`"a?" = ? AND b = '?' AND \`c?\` IN (?, ?)`, ["x?", 1, -2], literal)).toBe(`"a?" = 'x?' AND b = '?' AND \`c?\` IN (1, (-2))`);
    expect(() => inlineParams("a = ? AND b = ?", [1], literal)).toThrow(/more placeholders/);
    expect(() => inlineParams("a = ?", [1, 2], literal)).toThrow(/1 placeholder\(s\) for 2/);
  });
});

describe("uniqueScope: which records hold a unique index's key", () => {
  const scope = (where: Expression, fields = ["k"]) => uniqueScope(partial(where, fields));

  it("folds a test of a key field's presence, which holding a key implies", () => {
    expect(scope(exists("k"))).toBeUndefined();
    expect(scope(isNotNull("k"))).toBeUndefined();
    expect(scope(and(isNotNull("k"), eq("status", "live")))).toEqual(eq("status", "live").serialize());
    expect(scope(or(exists("k"), eq("status", "live")))).toBeUndefined();
    expect(scope(and(isNotNull("k"), isNotNull("n")), ["k", "n"])).toBeUndefined();
  });

  it("a predicate that can't hold leaves no record a key", () => {
    expect(scope(isNull("k"))).toEqual({ type: "or", expressions: [] });
    expect(scope(not(exists("k")))).toEqual({ type: "or", expressions: [] });
    expect(scope(and(exists("k", false), eq("status", "live")))).toEqual({ type: "or", expressions: [] });
  });

  it("leaves the rest as it is", () => {
    expect(scope(isNull("deletedAt"))).toEqual(isNull("deletedAt").serialize());
    expect(scope(not(and(eq("status", "x"), exists("k"))))).toEqual(not(eq("status", "x")).serialize());
    expect(scope(or(exists("k", false), eq("status", "a"), eq("status", "b")))).toEqual(or(eq("status", "a"), eq("status", "b")).serialize());
    expect(uniqueScope({ name: "plain", fields: [{ path: "k" }], unique: true })).toBeUndefined();
  });
});

describe("the partial unique index's SQL predicate", () => {
  it("compiles as a query's filter, with its values inlined", () => {
    expect(partialIndexWhere("t", partial(eq("status", "live")), PG, COLUMNS)).toBe(`"status" = 'live'`);
    expect(partialIndexWhere("t", partial(and(isNull("status"), inList("n", [3, 4]))), MY, COLUMNS)).toBe("(`status` IS NULL AND `n` IN (3, 4))");
    // `!=` matches a missing field, as the reference's does
    expect(partialIndexWhere("t", partial(neq("status", "gone")), PG, COLUMNS)).toBe(`("status" <> 'gone' OR "status" IS NULL)`);
  });

  it("compares a boolean column with a boolean literal", () => {
    expect(partialIndexWhere("t", partial(eq("active", true)), PG, COLUMNS)).toBe(`"active" = TRUE`);
    expect(partialIndexWhere("t", partial(neq("active", false)), MY, COLUMNS)).toBe("(`active` <> FALSE OR `active` IS NULL)");
    expect(partialIndexWhere("t", partial(not(or(eq("active", true), eq("status", "x")))), PG, COLUMNS)).toBe(`NOT COALESCE((("active" = TRUE OR "status" = 'x')), FALSE)`);
    expect(compileIndexPredicate(and().serialize(), PG, COLUMNS)).toEqual({ sql: "1=1", params: [] });
    expect(compileIndexPredicate(or().serialize(), PG, COLUMNS)).toEqual({ sql: "0=1", params: [] });
    // a boolean against a column of another type stays with compileWhere, which has no form for it
    expect(compileIndexPredicate(eq("status", true).serialize(), PG, COLUMNS)).toBeNull();
  });

  it("is not built for a plain unique, a non-unique, or a presence-only partial index", () => {
    expect(partialIndexWhere("t", { name: "k", fields: [{ path: "k" }], unique: true }, PG, COLUMNS)).toBeUndefined();
    expect(partialIndexWhere("t", partial(eq("status", "live"), ["k"], false), PG, COLUMNS)).toBeUndefined();
    expect(partialIndexWhere("t", partial(isNotNull("k")), MY, COLUMNS)).toBeUndefined();
  });

  it("refuses a predicate with no SQL form, naming the index and the model", () => {
    expect(() => partialIndexWhere("t", partial(exists("status")), PG, COLUMNS)).toThrow(/partial unique index "live_k" on "t": its `where` has no Postgres SQL form/);
    expect(() => partialIndexWhere("t", partial(contains("tags", "x")), MY, COLUMNS)).toThrow(/no MySQL SQL form/);
    expect(() => partialIndexWhere("t", partial(not(exists("status"))), PG, COLUMNS)).toThrow(/no Postgres SQL form/);
    expect(() => partialIndexWhere("t", partial(or(eq("status", "a"), exists("status"))), PG, COLUMNS)).toThrow(/no Postgres SQL form/);
  });
});

describe("the partial index's DDL", () => {
  it("Postgres: a native partial index, or keyed parts where its partial indexes can't be trusted", () => {
    expect(PG.createIndex("t", "t_live_k", ["k", "n"], true, COLUMNS, `"status" = 'live'`)).toBe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "t_live_k" ON "t" ("k", "n") WHERE "status" = 'live'`
    );
    expect(PG.createIndex("t", "t_live_k", ["k", "n"], true, COLUMNS, `"status" = 'live'`, true)).toBe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "t_live_k" ON "t" ((CASE WHEN "status" = 'live' THEN "k" END), (CASE WHEN "status" = 'live' THEN "n" END))`
    );
  });

  it("MySQL: each part only where the predicate holds, a TEXT column as a hash of its whole value", () => {
    expect(MY.createIndex("t", "t_live_k", ["k", "n"], true, COLUMNS, "`status` = 'live'")).toBe(
      "CREATE UNIQUE INDEX `t_live_k` ON `t` ((CAST(UNHEX(SHA2(CASE WHEN `status` = 'live' THEN `k` END, 256)) AS BINARY(32))), (CASE WHEN `status` = 'live' THEN `n` END))"
    );
    // no column types: every part keyed on the value itself
    expect(MY.createIndex("t", "t_live_k", ["k"], true, undefined, "`status` = 'live'")).toBe("CREATE UNIQUE INDEX `t_live_k` ON `t` ((CASE WHEN `status` = 'live' THEN `k` END))");
  });

  it("a migration's addIndex and createModel carry the predicate, unfinalized", () => {
    const present = new Set(["uuid", "k", "status", "_extra"]);
    const types = new Map([
      ["k", "text"],
      ["status", "text"]
    ]);
    // a `?` in a value is text: finalizing would have numbered it as a placeholder
    const index = partial(eq("status", "live?"));
    expect(lowerToSql({ kind: "addIndex", model: "t", index }, PG, present, types)).toEqual([
      { sql: `CREATE UNIQUE INDEX IF NOT EXISTS "t_live_k" ON "t" ("k") WHERE "status" = 'live?'`, params: [] }
    ]);
    expect(lowerToSql({ kind: "addIndex", model: "t", index }, PG, present, types, true)?.[0]?.sql).toBe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "t_live_k" ON "t" ((CASE WHEN "status" = 'live?' THEN "k" END))`
    );
    const created = lowerToSql(
      {
        kind: "createModel",
        model: "t",
        fields: [
          { name: "k", type: "text" },
          { name: "status", type: "text" }
        ],
        indexes: [index]
      },
      MY,
      new Set()
    );
    expect(created?.[1]?.sql).toBe("CREATE UNIQUE INDEX `t_live_k` ON `t` ((CAST(UNHEX(SHA2(CASE WHEN `status` = 'live?' THEN `k` END, 256)) AS BINARY(32))))");
    expect(() => lowerToSql({ kind: "addIndex", model: "t", index: partial(exists("status")) }, PG, present, types)).toThrow(/no Postgres SQL form/);
  });
});
