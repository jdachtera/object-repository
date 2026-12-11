/**
 * The reference is the spec for values (DECISIONS.md §4). Comparisons written as value expressions fold
 * a mistyped comparand as plain filters do (V2), a partial unique index's predicate does too (V3), SQLite
 * holds an untyped path and a text match to the comparand's JSON type (V5), and a null comparand is equal
 * only to a stored null and unordered (V7). Every engine is compared with the reference.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, boolean, date, embedded, relationToOne } from "../properties/factories.js";
import { eq, neq, gt, lte, gte, inList, startsWith } from "../expressions/builders.js";
import { field, cmp, cond, div, concat } from "../expressions/values.js";
import { inc, set } from "../repository/patch.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("rvvv_");
const day = (d: number): Date => new Date(Date.UTC(2026, 0, d));

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const owners = orm.define({ name: "rvvv_owners", properties: { name: text() } });
  const items = orm.define({
    name: "rvvv_items",
    properties: {
      n: integer(),
      flag: boolean(),
      day: date(),
      day2: date(),
      label: text(),
      doc: embedded<{ s?: string; flag?: boolean }>(),
      owner: relationToOne<any>({ model: "rvvv_owners" })
    }
  });
  await orm.ready();
  const o1 = owners.createInstance({ uuid: "o1", name: "Ann" });
  owners.save(o1);
  await owners.persist();
  items.save(items.createInstance({ uuid: "i1", n: 7, flag: true, day: day(6), day2: day(20), label: "x", doc: { s: "abc", flag: true }, owner: o1 } as any));
  items.save(items.createInstance({ uuid: "i2", n: 12, flag: false, day: day(15), day2: day(15), label: "y", doc: { s: "xyz", flag: false } } as any));
  items.save(items.createInstance({ uuid: "i3", label: "z", doc: {} } as any)); // n, flag, day, day2, owner absent
  await items.persist();
  return { orm, items };
}

const ids = async (backend: Backend, where: any) => {
  const { items } = await seed(backend);
  return (await items.all().filter(where).listUuids()).sort();
};
const attempt = async (fn: () => Promise<unknown>) => {
  try {
    return await fn();
  } catch (e) {
    return `threw: ${(e as Error).message.slice(0, 80)}`;
  }
};
const groupKeys = async (backend: Backend, expr: any) => {
  const { items } = await seed(backend);
  return attempt(async () =>
    (await items.all().groupByExpr(expr, (a: any) => ({ c: a.count() })))
      .map((r: any) => [r.key, r.c])
      .sort((x: any, y: any) => String(x[0]).localeCompare(String(y[0])))
  );
};

/** The reference and every engine must give `expected` (used where the reference itself is wrong). */
function expectEverywhere(title: string, scenario: (backend: Backend) => Promise<unknown>, expected: unknown, timeout = 120_000): void {
  it(`${title} [reference]`, async () => expect(await scenario(engines.reference())).toEqual(expected), timeout);
  for (const engine of engines.list) {
    it(`${title} [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      try {
        expect(await scenario(backend)).toEqual(expected);
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    }, timeout);
  }
}

describe("V2 C41 not folded for value-expression comparisons", () => {
  // Fails on Postgres, pg-mem, MySQL (2a, 2d, 2e, 2f); SQLite, Mongo, Postgres, pg-mem (2b); SQLite, MySQL, Postgres, pg-mem (2c, 2g).
  onEveryEngine(engines, "V2a filter eq(field(n), '7')", (b) => ids(b, eq(field("n"), "7")));
  onEveryEngine(engines, "V2b filter gt(field(label), 9)", (b) => attempt(() => ids(b, gt(field("label"), 9))));
  onEveryEngine(engines, "V2c filter eq(field(flag), 1)", (b) => attempt(() => ids(b, eq(field("flag"), 1))));
  onEveryEngine(engines, "V2d patchWhere(eq(field(n), '7'))", async (b) => {
    const { items } = await seed(b);
    const n = await items.patchWhere(eq(field("n"), "7"), { label: set("p") } as any);
    return [n, (await items.all().filter(eq("label", "p")).listUuids()).sort()];
  });
  onEveryEngine(engines, "V2e patch guard where eq(field(n), '7')", async (b) => {
    const { items } = await seed(b);
    return ((await items.patch("i1", { label: set("q") } as any, { where: eq(field("n"), "7") })) as any)?.label ?? null;
  });
  onEveryEngine(engines, "V2f sum(cond(cmp(field(n), '=', '7'), 1, 0))", async (b) => {
    const { items } = await seed(b);
    return attempt(() => items.all().aggregate((a: any) => ({ s: a.sum(cond(cmp(field("n"), "=", "7"), 1, 0)) })));
  });
  onEveryEngine(engines, "V2g groupByExpr(cmp(field(flag), '=', 1))", (b) => groupKeys(b, cmp(field("flag"), "=", 1)));
});

describe("V3 a partial unique index whose predicate has a mistyped comparand", () => {
  // Fails on Postgres, pg-mem, MySQL (they refuse the second row).
  onEveryEngine(engines, "V3 two rows sharing code where tier = '1' (tier is an integer)", async (b) => {
    const orm = new RepositoryManager({ backend: b });
    const rows = orm.define({
      name: "rvvv_part",
      properties: { tier: integer(), code: text() },
      indexes: [{ name: "rvvv_part_code", fields: ["code"], unique: true, where: eq("tier", "1") }]
    } as any);
    await orm.ready();
    rows.save(rows.createInstance({ uuid: "p1", tier: 1, code: "K" } as any));
    rows.save(rows.createInstance({ uuid: "p2", tier: 1, code: "K" } as any));
    return attempt(async () => {
      await rows.persist();
      return (await rows.all().listUuids()).sort();
    }).then((r) => (typeof r === "string" ? "refused" : r));
  });
});

describe("V5 C41 on SQLite: dotted embedded paths and text matches on a non-text field", () => {
  // Fails on SQLite only.
  onEveryEngine(engines, "V5a gt('doc.s', 9)", (b) => ids(b, gt("doc.s", 9)));
  onEveryEngine(engines, "V5b eq('doc.flag', 1)", (b) => ids(b, eq("doc.flag", 1)));
  onEveryEngine(engines, "V5c startsWith('n', '7') on an integer", (b) => ids(b, startsWith("n" as any, "7")));
});

describe("V7 plain-filter null comparands disagree across engines", () => {
  // V7a fails on SQLite; V7b-d fail on Mongo.
  onEveryEngine(engines, "V7a neq('n', null)", (b) => ids(b, neq("n", null)));
  onEveryEngine(engines, "V7b lte('n', null)", (b) => ids(b, lte("n", null)));
  onEveryEngine(engines, "V7c gte('n', null)", (b) => ids(b, gte("n", null)));
  onEveryEngine(engines, "V7d inList('n', [null])", (b) => ids(b, inList("n", [null])));
});

