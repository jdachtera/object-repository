/**
 * Each value of a compiled statement is bound in its own place. mysql2 writes values into the text on the client and
 * drops those left over, so a fragment with one too many puts every later value in the place of another: the tenant of
 * an access policy's filter, read from what the client sent.
 */
import { describe, expect, it } from "vitest";
import { compileAggregate, compileOrder, compileWhere, compileWindow, type SqlFrag } from "./sql/compile.js";
import { mysqlDialect, postgresDialect } from "./sql/dialect.js";
import { sqliteDialect } from "./sql/sqliteDialect.js";
import { SqlBackend } from "./sql/SqlBackend.js";
import { checkPaired } from "./util/inlineSql.js";
import { eq } from "../expressions/index.js";
import type { ValueNode } from "../core/QueryPlan.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { seededRandom } from "../testing/random.testutil.js";

const columns = new Map(
  Object.entries({ t: "text", n: "integer", f: "float", b: "boolean", d: "date", j: "scalar", xs: "array", e: "embedded" })
);

describe("compiled statements", () => {
  it.each([mysqlDialect, postgresDialect, sqliteDialect])("$name: a fragment has as many placeholders as values", (dialect) => {
    const random = seededRandom(7);
    const pick = <T>(of: readonly T[]): T => of[Math.floor(random() * of.length)]!;
    const leaves: ValueNode[] = [
      ...["t", "n", "f", "b", "d", "uuid"].map((path): ValueNode => ({ type: "field", path })),
      ...["x", "?", "'", "a'?`", 3, -5, 1.5, null, true].map((value): ValueNode => ({ type: "lit", value }))
    ];
    const value = (depth: number): ValueNode => {
      if (depth === 0 || random() < 0.25) return pick(leaves);
      const v = () => value(depth - 1);
      return pick<() => ValueNode>([
        () => ({ type: "arith", op: pick(["+", "-", "*", "/", "%", "&", "|", "^"] as const), operands: [v(), v()] }),
        () => ({ type: "neg", operand: v() }),
        () => ({ type: "concat", operands: [v(), v(), v()] }),
        () => ({ type: "coalesce", operands: [v(), v()] }),
        () => ({ type: "vcompare", op: pick(["=", "!=", "<", ">", "<=", ">="] as const), left: v(), right: v() }),
        () => ({ type: pick(["vand", "vor"] as const), operands: [v(), v()] }),
        () => ({ type: "vnot", operand: v() }),
        () => ({ type: "cond", test: v(), then: v(), otherwise: v() }),
        () => ({ type: "switch", branches: [{ when: v(), then: v() }], otherwise: v() }),
        () => ({ type: "fn", fn: pick(["lower", "upper", "toInt", "toNumber", "length", "md5"] as const), operand: v() }),
        () => ({ type: "fn", fn: "substr", operand: v(), args: [1, 2] }),
        () => ({ type: "fn", fn: "replaceAll", operand: v(), args: ["a?", "?b"] })
      ])();
    };
    let compiled = 0;
    const paired = (fragment: SqlFrag | null) => {
      if (!fragment) return;
      compiled++;
      checkPaired(fragment.sql, fragment.params);
    };
    for (let i = 0; i < 5_000; i++) {
      const [a, b] = [value(3), value(2)];
      const order = [{ property: "", descending: random() < 0.5, nulls: pick(["first", "last"] as const), expr: a }];
      paired(compileWhere({
        type: "and",
        expressions: [{ type: "expr", comparator: pick(["=", "!=", "<="] as const), left: a, right: b }, eq("t", "T").serialize()]
      }, dialect, columns));
      paired(compileOrder(order, dialect, columns));
      const aggregate = compileAggregate({ model: "m", where: { type: "all" }, groupBy: [a], aggregates: [
        { name: "n", op: pick(["sum", "avg", "countDistinct"] as const), value: b }
      ] }, dialect, columns);
      paired(aggregate && { sql: aggregate.columns + aggregate.groupBy, params: [...aggregate.params, ...aggregate.groupParams] });
      const ranked = compileWindow(
        { model: "m", where: { type: "all" }, partitionBy: [b], order, functions: [{ name: "r", kind: "rank" }] },
        dialect,
        columns
      );
      paired(ranked && { sql: ranked.columns, params: ranked.params });
    }
    expect(compiled).toBeGreaterThan(2_000);
  });

  it("one with more values than places isn't sent", async () => {
    const sent: string[] = [];
    const exec = { run: async (sql: string) => (sent.push(sql), []) };
    const dialect = {
      ...mysqlDialect,
      stringFn: undefined,
      caseFold: (operand: string) => `REPLACE(${operand}, ?, ?)`,
      likeMatch: (column: string) => `${column} LIKE ? OR ?`
    };
    const backend = new SqlBackend(dialect, exec);
    await backend.registerModel("m", [], [{ name: "t", type: "text" }]);
    sent.length = 0;
    const where = { type: "and" as const, expressions: [
      { type: "textmatch" as const, property: "t", value: "x", mode: "prefix" as const, caseInsensitive: false },
      eq("t", "T").serialize()
    ] };
    await expect(backend.query({ model: "m", where, order: [], paging: { start: 0 } }, SYSTEM_CONTEXT)).rejects.toThrow(/placeholders/);
    await expect(backend.count({ model: "m", where, order: [], paging: { start: 0 } }, SYSTEM_CONTEXT)).rejects.toThrow(/placeholders/);
    expect(sent).toEqual([]);
  });
});
