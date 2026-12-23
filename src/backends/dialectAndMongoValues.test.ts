import { describe, it, expect } from "vitest";
import { castTruncate, postgresDialect as pg, mysqlDialect as my } from "./sql/dialect.js";
import { compileMongoFilter } from "./mongo/MongoBackend.js";
import { eq, field, cond, cmp, allOf, anyOf, negate, neg, switchExpr, month, dateToString, concat, coalesce, div, mod } from "../expressions/index.js";
import type { ValueExpr } from "../expressions/index.js";

describe("SQL dialect statement builders", () => {
  it("builds multi-row upserts, restricted to the requested update columns", () => {
    expect(pg.upsertMany("T", ["uuid", "a"], 2)).toBe(
      'INSERT INTO "T" ("uuid", "a") VALUES ($1, $2), ($3, $4) ON CONFLICT (uuid) DO UPDATE SET "a" = excluded."a"'
    );
    expect(pg.upsertMany("T", ["uuid", "a", "b"], 1, ["b"])).toContain('DO UPDATE SET "b" = excluded."b"');
    expect(pg.upsert("T", ["uuid", "a"])).toContain("VALUES ($1, $2)");
    expect(my.upsertMany("T", ["uuid", "a"], 2)).toBe(
      "INSERT INTO `T` (`uuid`, `a`) VALUES (?, ?), (?, ?) ON DUPLICATE KEY UPDATE `a` = VALUES(`a`)"
    );
    expect(my.upsertMany("T", ["uuid", "a", "b"], 1, ["b"])).toContain("UPDATE `b` = VALUES(`b`)");
    expect(my.upsert("T", ["uuid", "a"])).toContain("VALUES (?, ?)");
  });

  it("builds deletes with positional or numbered placeholders", () => {
    expect(pg.deleteByUuid("T")).toBe('DELETE FROM "T" WHERE uuid = $1');
    expect(pg.deleteMany("T", 2)).toBe('DELETE FROM "T" WHERE uuid IN ($1, $2)');
    expect(my.deleteByUuid("T")).toBe("DELETE FROM `T` WHERE uuid = ?");
    expect(my.deleteMany("T", 2)).toBe("DELETE FROM `T` WHERE uuid IN (?, ?)");
  });

  it("renders paging, truncation and null ordering per dialect", () => {
    expect([pg.paging(null, 0), pg.paging(null, 5), pg.paging(10, 5)]).toEqual(["", " OFFSET 5", " LIMIT 10 OFFSET 5"]);
    expect([my.paging(null, 0), my.paging(null, 5), my.paging(10, 5)]).toEqual([
      "",
      " LIMIT 18446744073709551615 OFFSET 5",
      " LIMIT 10 OFFSET 5"
    ]);
    expect(pg.truncate("x")).toBe("trunc(x)");
    // CAST rounds; the CASE steps it back toward zero (pg-mem has no trunc()).
    expect(castTruncate("x")).toBe(
      "(CAST(x AS bigint) - CASE WHEN x >= 0 AND CAST(x AS bigint) > x THEN 1 WHEN x < 0 AND CAST(x AS bigint) < x THEN -1 ELSE 0 END)"
    );
    expect(my.truncate("x")).toBe("truncate(x, 0)");
    expect([pg.nullsOrder(true), pg.nullsOrder(false)]).toEqual([" NULLS LAST", " NULLS FIRST"]);
    expect([my.nullsOrder(true), my.nullsOrder(false)]).toEqual(["", ""]);
  });

  it("builds the DDL used by migrations", () => {
    expect(pg.dropColumn("T", "c")).toBe('ALTER TABLE "T" DROP COLUMN "c"');
    expect(pg.renameColumn("T", "a", "b")).toBe('ALTER TABLE "T" RENAME COLUMN "a" TO "b"');
    expect(pg.alterColumnType("T", "a", "X")).toBe('ALTER TABLE "T" ALTER COLUMN "a" TYPE X');
    expect(pg.addColumn("T", "c", "X")).toBe('ALTER TABLE "T" ADD COLUMN IF NOT EXISTS "c" X');
    expect(pg.dropTable("T")).toBe('DROP TABLE IF EXISTS "T"');
    expect(pg.dropIndex("T", "i")).toBe('DROP INDEX IF EXISTS "i"');
    expect(my.dropColumn("T", "c")).toBe("ALTER TABLE `T` DROP COLUMN `c`");
    expect(my.renameColumn("T", "a", "b")).toBe("ALTER TABLE `T` RENAME COLUMN `a` TO `b`");
    expect(my.alterColumnType("T", "a", "X")).toBe("ALTER TABLE `T` MODIFY COLUMN `a` X");
    expect(my.dropTable("T")).toBe("DROP TABLE IF EXISTS `T`");
    expect(my.dropIndex("T", "i")).toBe("DROP INDEX `i` ON `T`");
  });

  it("scopes introspection queries to the model's table", () => {
    for (const d of [pg, my]) {
      for (const q of [d.columnsQuery("T"), d.indexesQuery("T"), d.columnTypesQuery("T")]) expect(q.params).toEqual(["T"]);
    }
    expect(pg.indexesQuery("T").sql).toContain("pg_indexes");
    // Only where an unqualified name is created: a same-named table in another schema (Supabase's
    // auth.users) or database is not the model's.
    expect(pg.indexesQuery("T").sql).toContain("schemaname = current_schema()");
    for (const q of [pg.columnsQuery("T"), pg.columnTypesQuery("T")]) expect(q.sql).toContain("table_schema = current_schema()");
    for (const q of [my.columnsQuery("T"), my.indexesQuery("T"), my.columnTypesQuery("T")]) expect(q.sql).toContain("table_schema = DATABASE()");
  });
});

describe("Mongo value-expression compilation", () => {
  const compile = (expr: ValueExpr) => (compileMongoFilter(eq(expr, 1).serialize()) as { $expr: { $eq: unknown[] } }).$expr.$eq[0];

  it("coerces unary minus, concat and coalesce for null parity", () => {
    expect(compile(neg(field("a")))).toEqual({ $multiply: [{ $ifNull: ["$a", 0] }, -1] });
    expect(compile(concat(field("a"), "x"))).toEqual({
      $concat: [{ $ifNull: ["$a", ""] }, { $literal: "x" }]
    });
    expect(compile(coalesce(field("a"), field("b"), 3))).toEqual({ $ifNull: ["$a", { $ifNull: ["$b", { $literal: 3 }] }] });
  });

  it("guards a zero divisor for / and %", () => {
    for (const expr of [div(field("a"), 2), mod(field("a"), 2)]) {
      const compiled = compile(expr) as { $cond: unknown[] };
      expect(compiled.$cond[1]).toBe(0);
    }
  });

  it("passes a timezone through to date operators and $dateToString", () => {
    expect(compile(month(field("t"), "Europe/Berlin"))).toEqual({ $month: { date: { $toDate: { $convert: { input: { $convert: { input: { $cond: [{ $eq: [{ $type: "$t" }, "string"] }, { $cond: [{ $eq: [{ $trim: { input: "$t" } }, ""] }, 0, { $trim: { input: "$t" } }] }, "$t"] }, to: "double", onError: null, onNull: null } }, to: "long", onError: null, onNull: null } } }, timezone: "Europe/Berlin" } });
    expect(compile(dateToString(field("t"), "%Y", "UTC"))).toEqual({
      $dateToString: { format: "%Y", date: { $toDate: { $convert: { input: { $convert: { input: { $cond: [{ $eq: [{ $type: "$t" }, "string"] }, { $cond: [{ $eq: [{ $trim: { input: "$t" } }, ""] }, 0, { $trim: { input: "$t" } }] }, "$t"] }, to: "double", onError: null, onNull: null } }, to: "long", onError: null, onNull: null } } }, timezone: "UTC" }
    });
  });

  it("takes a format or a timezone that reads like a field for the text it is", () => {
    const { $dateToString } = compile(dateToString(field("t"), "$secret", "$zone")) as { $dateToString: { format: unknown; timezone: unknown } };
    expect([$dateToString.format, $dateToString.timezone]).toEqual([{ $literal: "$secret" }, { $literal: "$zone" }]);
    expect(compile(month(field("t"), "$zone"))).toMatchObject({ $month: { timezone: { $literal: "$zone" } } });
  });

  it("compiles boolean combinators, cond and switch", () => {
    // An ordering holds only between present values: a field that may be null or missing is guarded.
    const gtA = { $and: [{ $gt: ["$a", null] }, { $gt: ["$a", { $literal: 1 }] }] };
    expect(compile(cmp(field("a"), ">", 1))).toEqual(gtA);
    expect(compile(allOf(cmp(field("a"), ">", 1), cmp(field("b"), "<", 2)))).toEqual({
      $and: [gtA, { $and: [{ $gt: ["$b", null] }, { $lt: ["$b", { $literal: 2 }] }] }]
    });
    // Equality against a value needs no guard; two sides that may both be null read missing as null.
    expect(compile(cmp(field("a"), "=", 1))).toEqual({ $eq: ["$a", { $literal: 1 }] });
    expect(compile(cmp(field("a"), "!=", field("b")))).toEqual({ $ne: [{ $ifNull: ["$a", null] }, { $ifNull: ["$b", null] }] });
    expect(compile(cmp(field("a"), "<=", field("b")))).toEqual({
      $or: [
        { $eq: [{ $ifNull: ["$a", null] }, { $ifNull: ["$b", null] }] },
        { $and: [{ $gt: ["$a", null] }, { $gt: ["$b", null] }, { $lte: ["$a", "$b"] }] }
      ]
    });
    expect(compile(cmp(field("a"), ">=", 1))).toEqual({ $and: [{ $gt: ["$a", null] }, { $gte: ["$a", { $literal: 1 }] }] });
    expect(compile(anyOf(1, 2))).toEqual({ $or: [{ $literal: 1 }, { $literal: 2 }] });
    expect(compile(negate(1))).toEqual({ $not: [{ $literal: 1 }] });
    expect(compile(cond(1, 2, 3))).toEqual({ $cond: [{ $literal: 1 }, { $literal: 2 }, { $literal: 3 }] });
    expect(compile(switchExpr([[1, 2]], 3))).toEqual({
      $switch: { branches: [{ case: { $literal: 1 }, then: { $literal: 2 } }], default: { $literal: 3 } }
    });
  });
});
