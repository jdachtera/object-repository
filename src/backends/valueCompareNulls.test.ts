/**
 * Comparisons of value expressions with a null or missing side, held to the in-memory reference on every
 * engine (src/testing/engines.testutil.ts).
 *
 * The reference compares two-valued (`compareJson`), reading a missing field as null: `=` holds for
 * null = null and `!=` for 5 != null, an ordering never holds with a null side, and `<=`/`>=` hold when
 * the sides are equal, two nulls included. Every compiler builds that rule (SQL: `compareFragment`, shared
 * by SQLite and the columnar compiler; Mongo: `compareValues`) rather than the engine's own:
 * - Mongo's aggregation operators order by BSON type, missing and null below every number, so
 *   `lte(field("qty"), field("min_qty"))` would match a null `qty`; and `$eq` tells missing from null, so
 *   `cmp(field("x"), "=", null)` would miss a record without `x`.
 * - SQL is three-valued: `x = NULL` and `x <> 5` with a null `x` are NULL, which WHERE and CASE take as
 *   false.
 */
import { describe, expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { ScalarProperty } from "../properties/ScalarProperty.js";
import { float, integer, text } from "../properties/factories.js";
import { eq, neq, lt, lte, gt, gte, not, type Expression } from "../expressions/index.js";
import { cmp, cond, field, lit, mul, neg, negate } from "../expressions/values.js";
import { compileValue, compileWhere } from "./sql/compile.js";
import { mysqlDialect, postgresDialect } from "./sql/dialect.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("vcn_");

/** A float that may also be null (the factories' `float()` refuses null). */
function nullableFloat(): ScalarProperty<number | null, number | null> {
  const base = float();
  return new ScalarProperty<number | null, number | null>({
    schema: {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value) => (value === null ? { value: null } : (base.schema["~standard"].validate(value) as { value: number }))
      }
    },
    codec: { encode: (value) => value, decode: (stored) => stored ?? null },
    type: "float"
  });
}

async function stock(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({
    name: "vcn_stock",
    properties: { name: text(), qty: nullableFloat(), min_qty: nullableFloat(), out: integer(), since: integer() }
  });
  await orm.ready();
  const rows: Array<{ name: string; qty?: number | null; min_qty?: number | null }> = [
    { name: "zero", qty: 0, min_qty: 0 },
    { name: "null", qty: null, min_qty: 0 },
    { name: "absent", min_qty: 0 },
    { name: "five", qty: 5, min_qty: 0 },
    { name: "bothAbsent" },
    { name: "bothNull", qty: null, min_qty: null }
  ];
  for (const row of rows) items.save(items.createInstance({ uuid: row.name, ...row }));
  await items.persist();
  return items;
}

onEveryEngine(engines, "filters comparing value expressions treat null and missing as the reference does", async (backend) => {
  const items = await stock(backend);
  const qty = field("qty");
  const min = field("min_qty");
  const filters: Record<string, Expression> = {
    lteFields: lte(qty, min), // Magento's qty <= min_qty: never a null qty, but two nulls are equal
    ltFields: lt(qty, min),
    gteFields: gte(min, qty),
    gtLiteral: gt(qty, lit(1)),
    ltLiteral: lt(qty, lit(1)),
    eqNull: eq(qty, null),
    neqNull: neq(qty, null),
    neqFive: neq(qty, 5),
    eqFields: eq(qty, min),
    neqFields: neq(qty, min),
    notLt: not(lt(qty, lit(1))),
    notEqNull: not(eq(qty, null)),
    nullLeft: eq(lit(null), qty),
    nullOrdered: lte(qty, lit(null)), // only a null qty equals null
    literals: eq(lit(3), lit(3))
  };
  const out: Record<string, string[]> = {};
  for (const [name, where] of Object.entries(filters)) out[name] = (await items.all().filter(where).list()).map((row) => row.name).sort();
  return out;
});

onEveryEngine(engines, "patches and aggregates over comparisons with a null side agree with the reference", async (backend) => {
  const items = await stock(backend);
  const qty = field("qty");
  // Mastodon's GREATEST(last_status_at, t) over a null-able column, and a flag for a null qty.
  for (const name of ["zero", "null", "absent", "five", "bothAbsent", "bothNull"]) {
    await items.patch(name, {
      since: cond(cmp(qty, "=", null), 42, qty),
      out: cond(negate(cmp(qty, "<=", field("min_qty"))), 1, 0)
    });
  }
  const patched = (await items.all().list()).map((row) => [row.name, row.since ?? null, row.out]).sort();
  const totals = await items.all().aggregate((a) => ({
    missing: a.sum(cond(cmp(qty, "=", null), 1, 0)),
    present: a.sum(cond(cmp(qty, "!=", null), 1, 0)),
    notFive: a.sum(cond(cmp(qty, "!=", 5), 1, 0)),
    understocked: a.sum(cond(cmp(qty, "<=", field("min_qty")), 1, 0)),
    below: a.sum(cond(cmp(qty, "<", 1), 1, 0)),
    atLeast: a.sum(cond(cmp(qty, ">=", 0), 1, 0))
  }));
  return { patched, totals };
});

describe("the comparison SQL the columnar dialects build", () => {
  const sql = (where: Expression, dialect = postgresDialect) => compileWhere(where.serialize(), dialect, new Map([["qty", "float"], ["name", "text"]]));

  it("tests a null literal with IS NULL, and keeps a bare comparison where neither side can be null", () => {
    expect(sql(eq(field("qty"), null))).toEqual({ sql: `("qty" IS NULL)`, params: [] });
    expect(sql(neq(field("qty"), null))).toEqual({ sql: `(NOT ("qty" IS NULL))`, params: [] });
    expect(sql(lt(field("qty"), null))).toEqual({ sql: "FALSE", params: [] });
    expect(sql(eq(lit(null), lit(null)))).toEqual({ sql: "TRUE", params: [] });
    expect(sql(lt(lit(1), lit(2)))).toEqual({ sql: "TRUE", params: [] }); // of constants alone: worked out here
    expect(sql(lt(mul(field("qty"), 2), neg(field("qty"))))).toEqual({
      sql: `((COALESCE("qty", 0)::double precision * COALESCE(2, 0)) < (-COALESCE("qty", 0)))`,
      params: []
    });
  });

  it("coalesces a comparison with a value that may be null to the reference's answer", () => {
    expect(sql(eq(field("name"), "x"))).toEqual({ sql: `COALESCE(("name" = ?), FALSE)`, params: ["x"] });
    expect(sql(neq(field("qty"), 5))).toEqual({ sql: `COALESCE(("qty" <> 5), TRUE)`, params: [] });
    expect(sql(lte(field("qty"), field("qty")), mysqlDialect)).toEqual({
      sql: "COALESCE((`qty` <= `qty`), ((`qty` IS NULL) AND (`qty` IS NULL)))",
      params: []
    });
    expect(compileValue(cmp(field("qty"), ">", field("qty")).serialize(), postgresDialect, new Map([["qty", "float"]]))).toEqual({
      sql: `COALESCE(("qty" > "qty"), FALSE)`,
      params: []
    });
  });

  it("never asks Postgres to type a bound string in IS NULL", () => {
    expect(sql(neq(field("name"), "x"))).toEqual({ sql: `COALESCE(("name" <> ?), TRUE)`, params: ["x"] });
  });

  it("binds the parameters of a side named twice in statement order", () => {
    // Both sides may be null, so each is named twice: once compared, once tested for null.
    const columns = new Map([["n", "integer"], ["name", "text"]]);
    const label = cond(cmp(field("n"), "=", 1), lit("a"), lit("b"));
    const frag = compileValue(cmp(label, "=", field("name")).serialize(), postgresDialect, columns)!;
    expect(frag.sql).toBe(
      `COALESCE((CASE WHEN COALESCE(("n" = 1), FALSE) THEN ? ELSE ? END = "name"), ((CASE WHEN COALESCE(("n" = 1), FALSE) THEN ? ELSE ? END IS NULL) AND ("name" IS NULL)))`
    );
    expect(frag.params).toEqual(["a", "b", "a", "b"]);
  });
});
