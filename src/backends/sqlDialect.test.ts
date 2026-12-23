/**
 * Compile-only tests for the columnar Postgres / MySQL dialects — they assert the exact SQL the
 * compiler emits (no database needed), the way the Mongo tests assert `compileMongoFilter`. This is
 * the main check for MySQL (which has no in-process engine to run against here) and the fine-grained
 * check for Postgres alongside the pg-mem behavioral test. Fields are real columns, so filters/values are
 * plain column references — no JSON extraction or casts.
 */
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { compileWhere, compileValue, compileAggregate, compileOrder, compileWindow } from "./sql/compile.js";
import { castTruncate, postgresDialect as PG, mysqlDialect as MY, physicalIndexName } from "./sql/dialect.js";
import { sqliteDialect as SQLITE } from "./sql/sqliteDialect.js";
import { lowerToSql } from "./sql/lower.js";
import { eq, gt, inList, notInList, between, and, or, not, exists, size, startsWith } from "../expressions/index.js";
import { field, mod, mul, cond, cmp } from "../expressions/index.js";
import type { AggregatePlan, ExpressionNode, ValueNode } from "../core/QueryPlan.js";

const w = (expr: { serialize: () => import("../core/QueryPlan.js").ExpressionNode }, d: typeof PG | typeof MY) =>
  compileWhere(expr.serialize(), d);

describe("SQL dialect compilation (columnar)", () => {
  it("comparisons reference real columns (quoted per dialect)", () => {
    expect(w(gt("age", 30), PG)).toEqual({ sql: `"age" > ?`, params: [30] });
    expect(w(eq("name", "Ann"), PG)).toEqual({ sql: `"name" = ?`, params: ["Ann"] });
    expect(w(gt("age", 30), MY)).toEqual({ sql: "`age` > ?", params: [30] });
    expect(w(eq("name", "Ann"), MY)).toEqual({ sql: "`name` = ?", params: ["Ann"] });
  });

  it("in / nin (nin also matches a missing field)", () => {
    expect(w(inList("age", [1, 2]), PG)).toEqual({ sql: `"age" IN (?, ?)`, params: [1, 2] });
    expect(w(notInList("role", ["admin"]), PG)).toEqual({
      sql: `("role" IS NULL OR "role" NOT IN (?))`,
      params: ["admin"]
    });
  });

  it("between, and/or/not compose", () => {
    expect(w(between("age", 18, 65), PG)).toEqual({ sql: `"age" BETWEEN ? AND ?`, params: [18, 65] });
    expect(w(and(gt("age", 18), eq("city", "eu")), PG)).toEqual({ sql: `("age" > ? AND "city" = ?)`, params: [18, "eu"] });
    expect(w(or(eq("a", "x"), eq("b", "y")), PG)!.sql).toBe(`("a" = ? OR "b" = ?)`);
    expect(w(not(gt("age", 5)), PG)!.sql).toBe(`NOT COALESCE(("age" > ?), FALSE)`);
  });

  it("computed expr filter (price * qty > 100) — numeric literals inline, operands null-coerced", () => {
    // operands are COALESCE'd to 0 so a null field matches the in-memory reference (`num()`), not NULL. The first is
    // made a double, as the reference computes: in 64-bit integers a product past them fails the statement.
    expect(w(gt(mul(field("price"), field("qty")), 100), PG)).toEqual({
      sql: `((COALESCE("price", 0)::double precision * COALESCE("qty", 0)) > 100)`,
      params: []
    });
    expect(w(gt(mul(field("price"), field("qty")), 100), MY)!.sql).toBe(
      "(((COALESCE(`price`, 0) * 1e0) * COALESCE(`qty`, 0)) > 100)"
    );
  });

  it("ops without push-down yet return null (backend scans instead)", () => {
    expect(w(exists("x"), PG)).toBeNull();
    expect(w(size("tags", 2), PG)).toBeNull();
    expect(w(startsWith("title", "A"), PG)).toBeNull();
    expect(w(exists("x"), MY)).toBeNull();
  });

  it("sum/avg stay exact: a non-integer number's values come back, an integer AVG is SUM over COUNT", () => {
    const columns = new Map([["region", "text"], ["price", "float"], ["qty", "integer"], ["day", "date"]]);
    const plan: AggregatePlan = {
      model: "Sale",
      where: { type: "all" },
      groupBy: [],
      aggregates: [
        { name: "total", op: "sum", value: { type: "field", path: "price" } },
        { name: "mean", op: "avg", value: { type: "field", path: "price" } },
        { name: "units", op: "sum", value: { type: "field", path: "qty" } },
        { name: "perLine", op: "avg", value: { type: "field", path: "qty" } },
        { name: "lineTotal", op: "sum", value: mul(field("price"), field("qty")).serialize() },
        { name: "padded", op: "sum", value: { type: "coalesce", operands: [{ type: "field", path: "price" }, { type: "lit", value: null }, { type: "lit", value: 0 }] } },
        { name: "late", op: "avg", value: { type: "field", path: "day" } },
        { name: "top", op: "max", value: { type: "field", path: "price" } },
        { name: "hits", op: "sum", value: cond(cmp(field("qty"), ">", 0), 1, 0).serialize() },
        { name: "share", op: "avg", value: cond(cmp(field("qty"), ">", 0), field("price"), 0).serialize() }
      ]
    };
    const pg = compileAggregate(plan, PG, columns)!;
    expect(pg.columns).toBe(
      `array_agg("price") AS a0, array_agg("price") AS a1, COALESCE(SUM("qty"), 0) AS a2, SUM("qty") AS a3, COUNT("qty") AS c3, ` +
        `array_agg((COALESCE("price", 0)::double precision * COALESCE("qty", 0))) AS a4, array_agg(COALESCE("price", NULL, 0)) AS a5, SUM("day") AS a6, COUNT("day") AS c6, ` +
        `COALESCE(MAX("price"), 0) AS a7, COALESCE(SUM(CASE WHEN COALESCE(("qty" > 0), FALSE) THEN 1 ELSE 0 END), 0) AS a8, ` +
        `array_agg(CASE WHEN COALESCE(("qty" > 0), FALSE) THEN "price" ELSE 0 END) AS a9`
    );
    // A cond over integer literals sums exactly in SQL; one with a float branch comes back as values.
    expect(pg.finish).toEqual(["values", "values", undefined, "ratio", "values", "values", "ratio", undefined, undefined, "values"]);
    expect(compileAggregate(plan, MY, columns)!.columns).toContain("JSON_ARRAYAGG(`price`) AS a0");
    // A reduction over a value that isn't a number declines the push-down (the reference ignores it, SQL doesn't).
    expect(compileAggregate({ ...plan, aggregates: [{ name: "label", op: "sum", value: { type: "field", path: "region" } }] }, PG, columns)).toBeNull();
    // Without the column types no field is known to be a number: sum/avg/min/max don't push down.
    expect(compileAggregate(plan, PG)).toBeNull();
    expect(compileAggregate({ ...plan, aggregates: [{ name: "n", op: "count" }] }, PG)!.finish).toBeUndefined();
  });

  it("aggregate compiles to GROUP BY with COALESCE'd reductions over columns", () => {
    const plan: AggregatePlan = {
      model: "Sale",
      where: { type: "all" },
      groupBy: [{ type: "field", path: "region" }],
      aggregates: [
        { name: "n", op: "count" },
        { name: "total", op: "sum", value: { type: "field", path: "amount" } }
      ]
    };
    // An integer SUM is exact, so it stays a native reduction (a float one comes back as values, above).
    expect(compileAggregate(plan, PG, new Map([["region", "text"], ["amount", "integer"]]))).toEqual({
      columns: `"region" AS g0, COUNT(*) AS a0, COALESCE(SUM("amount"), 0) AS a1`,
      groupBy: ` GROUP BY "region"`,
      params: [],
      groupParams: []
    });
  });

  it("finalize renumbers placeholders for Postgres, leaves MySQL positional", () => {
    expect(PG.finalize("a = ? AND b = ?")).toBe("a = $1 AND b = $2");
    expect(MY.finalize("a = ? AND b = ?")).toBe("a = ? AND b = ?");
  });

  it("value expressions: coalesce / neg / concat / vand / switch", () => {
    expect(compileValue({ type: "coalesce", operands: [{ type: "field", path: "a" }, { type: "lit", value: 0 }] }, PG)).toEqual({
      sql: `COALESCE("a", 0)`,
      params: []
    });
    expect(compileValue({ type: "neg", operand: { type: "field", path: "a" } }, PG)).toEqual({ sql: `(-COALESCE("a", 0))`, params: [] });

    const concat = { type: "concat" as const, operands: [{ type: "field" as const, path: "a" }, { type: "lit" as const, value: "!" }] };
    expect(compileValue(concat, PG)).toEqual({ sql: `(COALESCE("a", '') || COALESCE(?, ''))`, params: ["!"] });
    expect(compileValue(concat, MY)).toEqual({ sql: "CONCAT(COALESCE(`a`, ''), COALESCE(?, ''))", params: ["!"] });

    const vand = {
      type: "vand" as const,
      operands: [
        { type: "vcompare" as const, op: ">" as const, left: { type: "field" as const, path: "a" }, right: { type: "lit" as const, value: 1 } },
        { type: "vnot" as const, operand: { type: "vor" as const, operands: [] } }
      ]
    };
    // `"a" > 1` is NULL for a null "a", which NOT would keep NULL: the comparison is coalesced to false.
    expect(compileValue(vand, PG)).toEqual({ sql: `(COALESCE(("a" > 1), FALSE) AND (NOT FALSE))`, params: [] });

    const sw = {
      type: "switch" as const,
      branches: [{ when: { type: "vcompare" as const, op: "=" as const, left: { type: "field" as const, path: "t" }, right: { type: "lit" as const, value: "a" } }, then: { type: "lit" as const, value: 1 } }],
      otherwise: { type: "lit" as const, value: 0 }
    };
    expect(compileValue(sw, PG)).toEqual({ sql: `CASE WHEN COALESCE(("t" = ?), FALSE) THEN 1 ELSE 0 END`, params: ["a"] });
  });

  it("mod binds an operand's params once per place the dialect's truncation names it", () => {
    // `a % (t = 'x' ? 8 : 3)`: the divisor carries a bound string, and pg-mem's truncation repeats
    // its argument (a corrected CAST, since it has no trunc()).
    const divisor = {
      type: "cond" as const,
      test: { type: "vcompare" as const, op: "=" as const, left: { type: "field" as const, path: "t" }, right: { type: "lit" as const, value: "x" } },
      then: { type: "lit" as const, value: 8 },
      otherwise: { type: "lit" as const, value: 3 }
    };
    const modulo = { type: "arith" as const, op: "%" as const, operands: [{ type: "field" as const, path: "a" }, divisor] };
    const PG_MEM = { ...PG, truncate: castTruncate, bitwise: false };
    for (const d of [PG, PG_MEM, MY]) {
      const out = compileValue(modulo, d)!;
      expect(out.sql.split("?").length - 1).toBe(out.params.length);
      expect(new Set(out.params)).toEqual(new Set(["x"]));
    }
    expect(compileValue(modulo, PG_MEM)!.sql).not.toContain("trunc(");
    expect(compileValue(modulo, PG_MEM)!.params).toHaveLength(2 + 7); // WHEN and A's divisor, then 7 in the truncation
    expect(compileValue(modulo, PG)!.params).toHaveLength(3); // WHEN, A's divisor, trunc(x)
    expect(compileValue(modulo, MY)!.params).toHaveLength(2); // WHEN, and MySQL's own %
  });

  it("the remainder of whole numbers is the engine's own, which is exact", () => {
    const columns = new Map([["a", "integer"], ["b", "integer"], ["f", "float"]]);
    const of = (left: string, right: string) => compileValue(mod(field(left), field(right)).serialize(), PG, columns)!.sql;
    expect(of("a", "b")).toBe(`(CASE WHEN COALESCE("b", 0) = 0 THEN 0 ELSE COALESCE("a", 0) % COALESCE("b", 0) END)`);
    expect(of("f", "b")).toBe(
      `(CASE WHEN COALESCE("b", 0) = 0 THEN 0 ELSE (COALESCE("f", 0)::double precision - COALESCE("b", 0) * trunc(COALESCE("f", 0)::double precision / COALESCE("b", 0))) END)`
    );
  });

  it("returns null for value ops it can't emit (date parts), so the backend scans", () => {
    expect(compileValue({ type: "datepart", part: "year", operand: { type: "field", path: "ts" } }, PG)).toBeNull();
    expect(compileValue({ type: "datestring", format: "%Y", operand: { type: "field", path: "ts" } }, MY)).toBeNull();
  });

  it("filter edge cases fall back (dotted path, mixed-type IN, boolean compare)", () => {
    expect(w(eq("a.b", "x"), PG)).toBeNull(); // nested path → scan
    expect(compileWhere({ type: "in", property: "x", values: [1, "a"] }, PG)).toBeNull(); // mixed types
    expect(compileWhere({ type: "compare", property: "active", comparator: "=", value: true }, PG)).toBeNull(); // boolean
    expect(compileWhere({ type: "in", property: "x", values: [] }, PG)).toEqual({ sql: "0=1", params: [] });
    expect(compileWhere({ type: "nin", property: "x", values: [] }, PG)).toEqual({ sql: "1=1", params: [] });
  });

  it("maps stored-type tags to column types, and builds columnar DDL", () => {
    expect(PG.columnType("integer")).toBe("bigint");
    expect(PG.columnType("boolean")).toBe("boolean");
    expect(PG.columnType("date")).toBe("bigint");
    // Every text-backed column orders by code point, whatever the database's collation (wordpress-1 …).
    for (const tag of ["uuid", "text", "json", "array", "embedded", "scalar", "someCustomTag"]) {
      expect(PG.columnType(tag)).toBe(`text COLLATE "C"`);
    }
    expect(MY.columnType("text")).toBe("longtext"); // not TEXT, which stops at 65,535 bytes (wordpress-4 …)
    expect(MY.columnType("uuid")).toBe("varchar(255)"); // a caller-chosen key of up to 255 chars (nextcloud-1)
    expect(MY.columnType("boolean")).toBe("tinyint(1)");

    const create = PG.createTable("Song", [
      { name: "title", type: "text" },
      { name: "plays", type: "integer" }
    ]);
    expect(create).toBe(
      `CREATE TABLE IF NOT EXISTS "Song" ("uuid" text COLLATE "C" PRIMARY KEY, "title" text COLLATE "C", "plays" bigint, "_extra" text COLLATE "C")`
    );
    expect(PG.upsert("Song", ["uuid", "title", "_extra"])).toBe(
      `INSERT INTO "Song" ("uuid", "title", "_extra") VALUES ($1, $2, $3) ON CONFLICT (uuid) DO UPDATE SET "title" = excluded."title", "_extra" = excluded."_extra"`
    );
    expect(MY.upsert("Song", ["uuid", "title"])).toBe(
      "INSERT INTO `Song` (`uuid`, `title`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `title` = VALUES(`title`)"
    );
    expect(PG.createIndex("Song", "by_title", ["title"], true)).toBe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "by_title" ON "Song" ("title")`
    );

    // MySQL DDL + batched statements
    const myCreate = MY.createTable("Song", [
      { name: "title", type: "text" },
      { name: "plays", type: "integer" }
    ]);
    expect(myCreate).toBe(
      "CREATE TABLE IF NOT EXISTS `Song` (`uuid` varchar(255) PRIMARY KEY, `title` longtext, `plays` bigint, `_extra` longtext) COLLATE=utf8mb4_0900_bin"
    ); // uuid PK stays varchar (indexable); NO PAD binary collation (wordpress-3)
    // Without column types, columns index whole; with them, a TEXT-backed column gets a (255) prefix.
    expect(MY.createIndex("Song", "by_title", ["title"], false)).toBe("CREATE INDEX `by_title` ON `Song` (`title`)");
    expect(MY.createIndex("Song", "by_title", ["title"], false, new Map([["title", "text"]]))).toBe(
      "CREATE INDEX `by_title` ON `Song` (`title`(255))"
    );
    // A unique index keys a TEXT column on a hash of its whole value too, after the columns (discourse-2);
    // the numeric column indexes whole.
    const hash = (column: string) => `(CAST(UNHEX(SHA2(\`${column}\`, 256)) AS BINARY(32)))`;
    expect(MY.createIndex("Song", "ti_pl", ["title", "plays"], true, new Map([["title", "text"], ["plays", "integer"]]))).toBe(
      `CREATE UNIQUE INDEX \`ti_pl\` ON \`Song\` (\`title\`(255), \`plays\`, ${hash("title")})`
    );
    // Several TEXT columns share InnoDB's 3072-byte key: their prefixes shrink to fit, evenly.
    const texts = new Map([["a", "text"], ["b", "json"], ["c", "text"], ["d", "text"]]);
    expect(MY.createIndex("Song", "abcd", ["a", "b", "c", "d"], false, texts)).toBe("CREATE INDEX `abcd` ON `Song` (`a`(192), `b`(192), `c`(192), `d`(192))");
    expect(MY.createIndex("Song", "abc", ["uuid", "a", "c"], true, texts)).toBe(
      `CREATE UNIQUE INDEX \`abc\` ON \`Song\` (\`uuid\`, \`a\`(248), \`c\`(248), ${hash("a")}, ${hash("c")})`
    );
    // A JSON key part (a relation in the overflow) is a hash of its JSON text, NULL for a JSON null.
    const term = "JSON_EXTRACT(`_extra`, '$.term')";
    expect(MY.createIndex("Song", "rel", [{ column: "_extra", path: ["term"] }, "plays"], true, new Map([["plays", "integer"]]))).toBe(
      `CREATE UNIQUE INDEX \`rel\` ON \`Song\` (\`plays\`, (CAST(UNHEX(SHA2(CASE WHEN JSON_TYPE(${term}) <> 'NULL' THEN CAST(${term} AS CHAR CHARACTER SET utf8mb4) END, 256)) AS BINARY(32))))`
    );
    expect(PG.createIndex("Song", "rel", [{ column: "_extra", path: ["meta", "term"] }, "plays"], true)).toBe(
      `CREATE UNIQUE INDEX IF NOT EXISTS "rel" ON "Song" ((CASE WHEN ("_extra"::jsonb -> 'meta' ->> 'term') IS NOT NULL THEN ("_extra"::jsonb -> 'meta' -> 'term') END), "plays")`
    );
    expect(MY.upsertMany("Song", ["uuid", "title"], 2)).toBe(
      "INSERT INTO `Song` (`uuid`, `title`) VALUES (?, ?), (?, ?) ON DUPLICATE KEY UPDATE `title` = VALUES(`title`)"
    );
    expect(MY.deleteMany("Song", 2)).toBe("DELETE FROM `Song` WHERE uuid IN (?, ?)");
    // Postgres multi-row upsert numbers placeholders across every tuple
    expect(PG.upsertMany("Song", ["uuid", "title"], 2)).toBe(
      `INSERT INTO "Song" ("uuid", "title") VALUES ($1, $2), ($3, $4) ON CONFLICT (uuid) DO UPDATE SET "title" = excluded."title"`
    );
  });

  it("an index name longer than the engine keeps ends in a hash of the whole name, within the limit", () => {
    const declared = "index_issue_relations_on_issue_from_id_and_issue_to_id"; // Redmine's (redmine-3)
    expect(physicalIndexName("rm_relations", "by_from")).toBe("rm_relations_by_from"); // unchanged within the limit
    expect(physicalIndexName("rm", "songId-userId")).toBe("rm_songId_userId");
    const pg = physicalIndexName("rm_issue_relations", declared, PG.maxIdentifierLength);
    const my = physicalIndexName("rm_issue_relations", declared, MY.maxIdentifierLength);
    expect([pg.length, my.length]).toEqual([63, 64]);
    expect(pg).toMatch(/^rm_issue_relations_index_issue_relations_on_issue_from_[0-9a-f]{8}$/);
    expect(physicalIndexName("rm_issue_relations", declared, 63)).toBe(pg); // stable
    // Two names that share their first 63 characters stay two indexes.
    expect(physicalIndexName("rm_issue_relations", `${declared}_and_type`, 63)).not.toBe(pg);
    // A name of exactly 64 characters was built on MySQL, and still is under that name.
    expect(physicalIndexName("m", "x".repeat(62), MY.maxIdentifierLength)).toBe(`m_${"x".repeat(62)}`);
    // Migration lowering names it the same way, so a migration's dropIndex finds what provisioning built.
    const drop = (dialect: typeof PG) => lowerToSql({ kind: "dropIndex", model: "rm_issue_relations", index: declared }, dialect, new Set())![0]!.sql;
    expect(drop(PG)).toBe(`DROP INDEX IF EXISTS "${pg}"`);
    expect(drop(MY)).toBe(`DROP INDEX \`${my}\` ON \`rm_issue_relations\``);
  });

  it("upsertMany's optional updateColumns restricts the DO UPDATE / ON DUPLICATE KEY set (dirty-field tracking)", () => {
    // The VALUES/insert side always carries every column — only the update clause narrows.
    expect(PG.upsertMany("Song", ["uuid", "title", "plays", "_extra"], 1, ["plays"])).toBe(
      `INSERT INTO "Song" ("uuid", "title", "plays", "_extra") VALUES ($1, $2, $3, $4) ON CONFLICT (uuid) DO UPDATE SET "plays" = excluded."plays"`
    );
    expect(MY.upsertMany("Song", ["uuid", "title", "plays"], 1, ["plays"])).toBe(
      "INSERT INTO `Song` (`uuid`, `title`, `plays`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE `plays` = VALUES(`plays`)"
    );
    // Multiple restricted columns, still one shared multi-row statement.
    expect(PG.upsertMany("Song", ["uuid", "title", "plays"], 2, ["title", "plays"])).toBe(
      `INSERT INTO "Song" ("uuid", "title", "plays") VALUES ($1, $2, $3), ($4, $5, $6) ON CONFLICT (uuid) DO UPDATE SET "title" = excluded."title", "plays" = excluded."plays"`
    );
  });

  it("writes no operator into a statement but the ones there are", () => {
    // A plan can come from a client: an operator is a part of it like any other.
    const smuggled = { type: "arith", op: '+ (SELECT MAX("pin") FROM "secrets") +', operands: [{ type: "lit", value: 0 }, { type: "lit", value: 0 }] } as never;
    for (const d of [PG, MY]) {
      expect(() => compileValue(smuggled, d)).toThrow("Unknown arithmetic operator");
      expect(() => compileWhere({ type: "expr", left: smuggled, comparator: ">", right: { type: "lit", value: 0 } }, d)).toThrow("Unknown arithmetic operator");
    }
  });

  it("computes in a filter only on the rows its other conditions keep", () => {
    const where = and(eq("team", "a"), and(gt(mul(field("n"), 2), 5), inList("n", [1, 2])));
    expect(w(where, PG)).toEqual({
      sql: `("team" = ? AND "n" IN (?, ?) AND CASE WHEN "team" = ? AND "n" IN (?, ?) THEN ((COALESCE("n", 0)::double precision * COALESCE(2, 0)) > 5) ELSE FALSE END)`,
      params: ["a", 1, 2, "a", 1, 2]
    });
    expect(w(and(gt(mul(field("n"), 2), 5)), PG)!.sql).not.toContain("CASE");
  });

  // Placeholders take their values by position. MySQL's driver leaves out what is one too many at the end, so every
  // condition behind the miscounted one is compared with another's value, an access rule's among them.
  it("binds a value for every place in a statement, and no other", () => {
    const columns = new Map([["name", "text"], ["n", "integer"], ["f", "float"], ["on", "boolean"], ["at", "date"], ["tags", "array"], ["big", "bigint"], ["price", "decimal(10,2)"]]);
    const { value: node } = fc.letrec<Record<"value", ValueNode>>((tie) => {
      const [value, op] = [tie("value"), fc.constantFrom("=", "!=", ">", "<", ">=", "<=")];
      const some = fc.array(value, { minLength: 1, maxLength: 3 });
      return {
        value: fc.oneof(
          { maxDepth: 4, withCrossShrink: true },
          fc.oneof(
            fc.constantFrom("name", "name", "n", "f", "on", "at", "uuid", "owner").map((path) => ({ type: "field", path })),
            fc.constantFrom("?", "a", "", 0, 2, -1.5, true, null).map((literal) => ({ type: "lit", value: literal }))
          ),
          fc.record({ type: fc.constant("arith"), op: fc.constantFrom("+", "-", "*", "/", "%", "&", "|", "^"), operands: fc.array(value, { minLength: 2, maxLength: 2 }) }),
          fc.record({ type: fc.constantFrom("concat", "coalesce", "vand", "vor"), operands: some }),
          fc.record({ type: fc.constantFrom("neg", "vnot"), operand: value }),
          fc.record({ type: fc.constant("vcompare"), op, left: value, right: value }),
          fc.record({ type: fc.constant("cond"), test: value, then: value, otherwise: value }),
          fc.record({ type: fc.constant("switch"), branches: fc.array(fc.record({ when: value, then: value }), { minLength: 1, maxLength: 2 }), otherwise: value }),
          fc.record({ type: fc.constant("fn"), fn: fc.constantFrom("lower", "upper", "length", "md5", "toNumber", "toInt"), operand: value }),
          fc.record({ type: fc.constant("fn"), fn: fc.constant("substr"), operand: value, args: fc.constantFrom([1], [0, 2]) }),
          fc.record({ type: fc.constant("fn"), fn: fc.constant("replaceAll"), operand: value, args: fc.constantFrom(["a", "b"], ["?", ""]) })
        ) as fc.Arbitrary<ValueNode>
      };
    });
    const holes = (sql: string) => sql.split("?").length - 1;
    let compiled = 0;
    fc.assert(
      fc.property(node, node, (a, b) => {
        for (const d of [PG, MY, SQLITE]) {
          const where = { type: "and", expressions: [eq("name", "x").serialize(), { type: "expr", left: a, comparator: ">", right: b }] } as ExpressionNode;
          const order = [{ property: "", expr: a, descending: true, nulls: "first" as const }];
          const plan = { model: "m", where: { type: "all" as const } };
          const window = compileWindow({ ...plan, partitionBy: [b], order, functions: [{ name: "r", kind: "rowNumber" }] }, d, columns);
          const grouped = compileAggregate({ ...plan, groupBy: [a], aggregates: [{ name: "x", op: "sum", value: b }, { name: "y", op: "countDistinct", value: b }] }, d, columns, d === PG);
          const frags = [compileValue(a, d, columns), compileWhere(where, d, columns), compileOrder(order, d, columns), window && { sql: window.columns, params: window.params }];
          frags.push(grouped && { sql: grouped.columns + grouped.groupBy, params: [...grouped.params, ...grouped.groupParams] });
          for (const frag of frags) if (frag && ++compiled) expect([d.name, frag.sql, frag.params.length]).toEqual([d.name, frag.sql, holes(frag.sql)]);
        }
      }),
      { numRuns: 1000 }
    );
    expect(compiled).toBeGreaterThan(1000);
  });

  it("paging clauses differ (Postgres bare OFFSET, MySQL max-LIMIT OFFSET)", () => {
    expect(PG.paging(10, 5)).toBe(" LIMIT 10 OFFSET 5");
    expect(PG.paging(null, 5)).toBe(" OFFSET 5");
    expect(PG.paging(null, 0)).toBe("");
    expect(MY.paging(10, 5)).toBe(" LIMIT 10 OFFSET 5");
    expect(MY.paging(null, 5)).toBe(" LIMIT 18446744073709551615 OFFSET 5");
    expect(MY.paging(null, 0)).toBe("");
  });
});
