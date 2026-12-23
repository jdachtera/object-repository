/**
 * What it takes to plan a filter: as long as it is, not as deep as it is times over. A request nests a filter a thousand
 * levels deep in some 60 KB, and is planned before a record is read.
 */
import { describe, expect, it } from "vitest";
import { compileWhere, leftToMemory, supersetOf } from "./sql/compile.js";
import { mysqlDialect, postgresDialect } from "./sql/dialect.js";
import { sqliteDialect } from "./sql/sqliteDialect.js";
import type { ExpressionNode } from "../core/QueryPlan.js";
import { conjuncts } from "./util/scan.js";
import { seededRandom } from "../testing/random.testutil.js";

const DIALECTS = [sqliteDialect, postgresDialect, mysqlDialect];
const columns = new Map(Object.entries({ n: "integer", f: "float", t: "text", tags: "array" }));

const n = (value: number): ExpressionNode => ({ type: "compare", property: "n", comparator: ">", value });
/** A condition no database here is asked for. */
const folded: ExpressionNode = { type: "textmatch", property: "t", value: "a_b", mode: "prefix", caseInsensitive: true, fold: true };
/** One a server engine can fail on. */
const computed: ExpressionNode = {
  type: "expr",
  left: { type: "arith", op: "*", operands: [{ type: "field", path: "f" }, { type: "lit", value: 2 }] },
  comparator: ">",
  right: { type: "lit", value: 3 }
};

describe("a filter with a condition the database can't take", () => {
  it.each([
    ["by itself", folded],
    ["beside one it can fail on", { type: "and", expressions: [folded, computed] }],
    ["beside a thousand others", { type: "or", expressions: [folded, ...Array.from({ length: 1_000 }, (_, i) => n(i))] }]
  ] as [string, ExpressionNode][])("is narrowed at once, however deep that is [%s]", (_name, inner) => {
    let deep = inner;
    for (let i = 0; i < 700; i++) deep = { type: i % 2 ? "and" : "or", expressions: [deep, n(i)] };
    const start = performance.now();
    for (const dialect of DIALECTS) {
      supersetOf(deep, dialect, columns);
      expect(leftToMemory(deep, dialect, columns)).toHaveLength(1);
    }
    expect(performance.now() - start).toBeLessThan(2_000); // some 50 ms; ten seconds and more when each level compiled all beneath it
  });

  it("is told apart as compiling each condition tells it", () => {
    const random = seededRandom(7);
    const pick = <T,>(...from: T[]): T => from[Math.floor(random() * from.length)]!;
    const some = (depth: number): ExpressionNode[] => Array.from({ length: Math.floor(random() * 4) }, () => filter(depth + 1));
    const filter = (depth = 0): ExpressionNode => {
      switch (depth < 5 ? pick("and", "or", "not", "leaf") : "leaf") {
        case "and":
          return { type: "and", expressions: some(depth) };
        case "or":
          return { type: "or", expressions: some(depth) };
        case "not":
          return { type: "not", expression: filter(depth + 1) };
        default:
          return structuredClone(pick<ExpressionNode>(
            n(1), folded, computed, { type: "all" },
            { type: "contains", property: "tags", value: "x" }, { type: "contains", property: "tags", value: { a: 1 } }
          ));
      }
    };
    for (let i = 0; i < 2_000; i++) {
      const node = filter();
      for (const dialect of DIALECTS) {
        const whole = conjuncts(node).filter((part) => compileWhere(part, dialect, columns) !== null);
        const left = leftToMemory(node, dialect, columns);
        expect(left.length === 0).toBe(whole.length === conjuncts(node).length);
        for (const part of conjuncts(node)) if (!whole.includes(part)) expect(left).toContain(part);
        const superset = supersetOf(node, dialect, columns);
        if (superset) expect(compileWhere(superset, dialect, columns)).not.toBeNull();
      }
    }
  });
});
