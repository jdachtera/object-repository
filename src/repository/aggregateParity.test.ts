/**
 * Aggregates and their group keys are the same on every engine (ARCHITECTURE.md §11: a backend can
 * change a query's performance, never its result).
 *
 * - Group keys. The push-down engines returned each key as the driver handed it back: an `integer()` key
 *   as a numeric string on Postgres, a `boolean()` key and a comparison as 0/1 on SQLite and MySQL, a
 *   `date()` key as the stored epoch (a string on Postgres), arithmetic as a numeric string on Postgres
 *   and MySQL. A key is now the field's value as an instance holds it (`groupBy`'s `T[K]`: a `Date`, a
 *   codec-decoded value), and a computed key is the JSON value of its expression, of its result type.
 * - The in-memory fallback (reference, IndexedDB, decorators) reduced hydrated instances, so a `date()`
 *   was dropped as a non-number (`max` was 0), a `cmp` of a date against epoch ms never held, and a
 *   codec'd field summed its runtime value instead of the stored one the push-down engines sum. It now
 *   reduces the stored rows, as push-down does.
 * - A key over a relation is the related record's uuid on every engine, not a loaded instance.
 */
import { describe, it, expect, expectTypeOf } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text, integer, float, boolean, date, scalar, relationToOne, computed } from "../properties/factories.js";
import { ScalarProperty } from "../properties/ScalarProperty.js";
import { eq, gt } from "../expressions/builders.js";
import { field, cmp, cond, allOf, negate, div, mul, coalesce, concat, year, dateToString, type ValueExpr } from "../expressions/values.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import type { Backend } from "../core/Backend.js";
import type { Model } from "./Repository.js";
import type { StandardSchemaV1 } from "../core/standardSchema.js";

const engines = useEngines("agp_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

/** The engines whose aggregate push-down can't yet group by a relation (it lives in the `_extra` column). */
const RELATION_KEY_PENDING = new Set(["Postgres (pg-mem)", "Postgres", "MySQL"]);

const day = (d: number): Date => new Date(Date.UTC(2026, 0, d));
const TODAY = day(12).getTime();

const accept = <T>(type: string): StandardSchemaV1<unknown, T> => ({
  "~standard": { version: 1, vendor: "test", validate: (v) => (typeof v === type ? { value: v as T } : { issues: [{ message: type }] }) }
});

/** A money amount over an integer column: runtime 1.5 ↔ stored 150 (a codec the reduction must see through). */
const cents = () => new ScalarProperty<number, number>({ schema: accept<number>("number"), codec: { encode: (v) => Math.round(v * 100), decode: (s) => s / 100 }, type: "integer" });

/** A custom scalar whose stored strings look like JSON numbers — a key no driver may reinterpret. */
const code = () => scalar<string, string>(accept<string>("string"), { encode: (v) => v, decode: (s) => s });

function define(orm: RepositoryManager) {
  const owners = orm.define({ name: "agp_owners", properties: { name: text() } });
  const items = orm.define({
    name: "agp_items",
    properties: {
      n: integer(),
      big: integer(),
      f: float(),
      flag: boolean(),
      day: date(),
      label: text(),
      amount: cents(),
      code: code(),
      owner: relationToOne<Model<typeof owners>>({ model: "agp_owners" }),
      doubled: computed<number>((row) => (row.n as number) * 2)
    }
  });
  return { owners, items };
}

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const models = define(orm);
  await orm.ready();
  const { owners, items } = models;
  const o1 = owners.createInstance({ uuid: "o1", name: "Ann" });
  const o2 = owners.createInstance({ uuid: "o2", name: "Bo" });
  owners.save(o1).save(o2);
  items.save(items.createInstance({ uuid: "i1", n: 7, big: 3_000_000_001, f: 1.5, flag: true, day: day(6), label: "x", amount: 1.5, code: "007", owner: o1 }));
  items.save(items.createInstance({ uuid: "i2", n: 7, big: 3_000_000_001, f: 1.5, flag: false, day: day(6), label: "y", amount: 0.25, code: "12", owner: o1 }));
  items.save(items.createInstance({ uuid: "i3", n: 12, big: 5, f: 2.25, flag: true, day: day(15), label: "x", amount: 0.5, code: "007", owner: o2 }));
  items.save(items.createInstance({ uuid: "i4", n: 12, big: 5, f: 2.25, flag: false, label: "z", amount: 1, code: "true" })); // no day, no owner
  await owners.persist();
  await items.persist();
  return models;
}

/** A key as plain, comparable data: its runtime type and value. */
const show = (key: unknown): string => (key instanceof Date ? `Date ${key.toISOString().slice(0, 10)}` : `${key === null ? "null" : typeof key} ${String(key)}`);
const groups = (rows: Array<{ key: unknown; n: number }>): Array<[string, number]> => rows.map((g): [string, number] => [show(g.key), g.n]).sort();

describe("aggregates and group keys agree on every engine", () => {
  for (const engine of every) {
    describe(engine.name, () => {
      const open = async (skip: () => void): Promise<Backend> => {
        const backend = await engine.open();
        if (!backend) skip();
        return backend!;
      };

      it("a field key comes back as the field's runtime value", async (context) => {
        const { items } = await seed(await open(() => context.skip()));
        const by = async (key: "n" | "big" | "f" | "flag" | "day" | "label" | "amount" | "code") => groups(await items.all().groupBy(key, (a) => ({ n: a.count() })));
        expect(await by("n")).toEqual([["number 12", 2], ["number 7", 2]]);
        expect(await by("big")).toEqual([["number 3000000001", 2], ["number 5", 2]]);
        expect(await by("f")).toEqual([["number 1.5", 2], ["number 2.25", 2]]);
        expect(await by("flag")).toEqual([["boolean false", 2], ["boolean true", 2]]);
        expect(await by("day")).toEqual([["Date 2026-01-06", 2], ["Date 2026-01-15", 1], ["null null", 1]]);
        expect(await by("label")).toEqual([["string x", 2], ["string y", 1], ["string z", 1]]);
        expect(await by("amount")).toEqual([["number 0.25", 1], ["number 0.5", 1], ["number 1", 1], ["number 1.5", 1]]);
        expect(await by("code")).toEqual([["string 007", 2], ["string 12", 1], ["string true", 1]]);

        // a Map built from the keys finds them by their declared type
        const byFlag = new Map((await items.all().groupBy("flag", (a) => ({ n: a.count() }))).map((g) => [g.key, g.n]));
        expect([byFlag.get(true), byFlag.get(false)]).toEqual([2, 2]);
        const [first] = await items.all().filter(eq("n", 7)).groupBy("day", (a) => ({ n: a.count() }));
        expect(first!.key).toBeInstanceOf(Date);
        expectTypeOf(first!.key).toEqualTypeOf<Date>();

        // groupByMany decodes a plain field key the same way
        const many = await items.all().groupByMany([field("flag"), field("day"), field("n")], (a) => ({ n: a.count() }));
        expect(many.map((g) => g.key.map(show).join(" | ")).sort()).toEqual([
          "boolean false | Date 2026-01-06 | number 7",
          "boolean false | null null | number 12",
          "boolean true | Date 2026-01-06 | number 7",
          "boolean true | Date 2026-01-15 | number 12"
        ]);
      });

      it("a computed key is a JSON value of its expression's type", async (context) => {
        const { items } = await seed(await open(() => context.skip()));
        const by = async (key: ValueExpr) =>
          groups(await items.all().groupByExpr(key, (a) => ({ n: a.count() })));
        expect(await by(cmp(field("n"), ">", 10))).toEqual([["boolean false", 2], ["boolean true", 2]]);
        expect(await by(allOf(field("flag"), cmp(field("n"), "<", 10)))).toEqual([["boolean false", 3], ["boolean true", 1]]);
        expect(await by(negate(field("flag")))).toEqual([["boolean false", 2], ["boolean true", 2]]);
        expect(await by(div(field("n"), 2))).toEqual([["number 3.5", 2], ["number 6", 2]]);
        expect(await by(mul(field("big"), 2))).toEqual([["number 10", 2], ["number 6000000002", 2]]);
        expect(await by(coalesce(field("n"), 0))).toEqual([["number 12", 2], ["number 7", 2]]);
        expect(await by(cond(cmp(field("n"), ">", 10), field("n"), 0))).toEqual([["number 0", 2], ["number 12", 2]]);
        // (field operands only: Postgres refuses a GROUP BY expression with a bound text parameter in it)
        expect(await by(concat(field("label"), field("label")))).toEqual([["string xx", 2], ["string yy", 1], ["string zz", 1]]);
        expect(await by(year(field("day")))).toEqual([["null null", 1], ["number 2026", 3]]);
        expect(await by(dateToString(field("day"), "%Y-%m"))).toEqual([["null null", 1], ["string 2026-01", 3]]);

        // arithmetic on a bucket key is arithmetic, not string concatenation
        const [bucket] = await items.all().filter(eq("n", 7)).groupByExpr(mul(field("n"), 100), (a) => ({ n: a.count() }));
        expect((bucket!.key as number) + 1).toBe(701);
      });

      it("reduces stored values: dates as epoch ms, codec'd fields in their stored form", async (context) => {
        const { items } = await seed(await open(() => context.skip()));
        const totals = await items.all().aggregate((a) => ({
          first: a.min(field("day")),
          last: a.max(field("day")),
          dated: a.sum(cond(cmp(field("day"), ">", 0), 1, 0)),
          cents: a.sum("amount"),
          most: a.max("amount")
        }));
        expect(totals).toEqual({ first: day(6).getTime(), last: day(15).getTime(), dated: 3, cents: 325, most: 150 });
        // (over dated rows: how Mongo orders a missing operand inside an expression is a separate issue)
        const { overdue } = await items.all().filter(gt("day", 0)).aggregate((a) => ({ overdue: a.sum(cond(cmp(field("day"), "<", TODAY), 1, 0)) }));
        expect(overdue).toBe(2);

        const perLabel = await items.all().groupBy("label", (a) => ({ last: a.max(field("day")), cents: a.sum("amount") }));
        expect(perLabel.map((g) => [g.key, g.last, g.cents]).sort()).toEqual([
          ["x", day(15).getTime(), 200],
          ["y", day(6).getTime(), 25],
          ["z", 0, 100]
        ]);

        // the same stored values a filter compares
        expect(await items.all().filter(eq("amount", 150)).count()).toBe(1);
      });

      it("an empty set reduces to zeros", async (context) => {
        const { items } = await seed(await open(() => context.skip()));
        const none = items.all().filter(eq("label", "nope"));
        expect(await none.aggregate((a) => ({ n: a.count(), s: a.sum("n"), hi: a.max(field("day")) }))).toEqual({ n: 0, s: 0, hi: 0 });
        expect(await none.groupBy("flag", (a) => ({ n: a.count() }))).toEqual([]);
      });

      const relationKeys = async (backend: Backend) => {
        const { items } = await seed(backend);
        const byOwner = await items.all().groupBy("owner", (a) => ({ n: a.count() }));
        expectTypeOf(byOwner[0]!.key).toEqualTypeOf<string | null>();
        return {
          groupBy: groups(byOwner),
          groupByExpr: groups(await items.all().groupByExpr(field("owner"), (a) => ({ n: a.count() }))),
          distinctOwners: (await items.all().aggregate((a) => ({ d: a.countDistinct("owner") }))).d
        };
      };
      const expected = { groupBy: [["null null", 1], ["string o1", 2], ["string o2", 1]], groupByExpr: [["null null", 1], ["string o1", 2], ["string o2", 1]], distinctOwners: 2 };
      // Postgres, pg-mem and MySQL push the GROUP BY down onto a column that doesn't exist (a relation lives in
      // `_extra`) and throw; the SQL compiler's fix is the backends lane's (C10). Flip these once it lands.
      (RELATION_KEY_PENDING.has(engine.name) ? it.fails : it)("a key over a relation is the related record's uuid", async (context) => {
        expect(await relationKeys(await open(() => context.skip()))).toEqual(expected);
      });
    });
  }
});

describe("the in-memory aggregate path", () => {
  it("reduces the stored rows through a decorator that doesn't push aggregates down", async () => {
    const backend = new PolicyBackend(new InMemoryBackend(), {});
    const { items } = await seed(backend);
    expect(await items.all().aggregate((a) => ({ last: a.max(field("day")), cents: a.sum("amount") }))).toEqual({ last: day(15).getTime(), cents: 325 });
    const [group] = await items.all().filter(eq("n", 7)).groupBy("day", (a) => ({ n: a.count() }));
    expect(group!.key).toEqual(day(6));
  });

  it("refuses to group or reduce by a computed field, which no engine stores", async () => {
    const { items } = await seed(new InMemoryBackend());
    await expect(items.all().groupBy("doubled", (a) => ({ n: a.count() }))).rejects.toThrow(/computed field "doubled"/);
    await expect(items.all().aggregate((a) => ({ s: a.sum("doubled") }))).rejects.toThrow(/computed field "doubled"/);
    await expect(items.all().groupByExpr(cond(cmp(field("doubled"), ">", 1), 1, 0), (a) => ({ n: a.count() }))).rejects.toThrow(/computed field/);
  });

  it("warns when it reduces a very large set in memory", async () => {
    const orm = new RepositoryManager();
    const rows = orm.define({ name: "agp_many", properties: { n: integer() } });
    for (let i = 0; i < 50_001; i++) rows.save(rows.createInstance({ n: i % 3 }));
    await rows.persist();
    const warn = console.warn;
    const messages: string[] = [];
    console.warn = (message: string) => void messages.push(message);
    try {
      expect((await rows.all().aggregate((a) => ({ n: a.count() }))).n).toBe(50_001);
    } finally {
      console.warn = warn;
    }
    expect(messages.join("\n")).toMatch(/aggregating 50001 rows in memory on "agp_many"/);
  }, 60_000);
});
