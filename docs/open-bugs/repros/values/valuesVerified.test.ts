/**
 * Verified repros for the "values" review findings. Every test asserts the CORRECT behaviour, so each
 * one fails today on the engines noted. `onEveryEngine` holds an engine to the in-memory reference
 * (where the reference is right); `expectEverywhere` holds the reference and every engine to an explicit
 * answer (where the reference itself is wrong).
 *
 * Run from the worktree with the live-DB env vars:
 *   mkdir -p src/zz-vv && cp <this file> src/zz-vv/ && pnpm exec vitest run src/zz-vv/valuesVerified.test.ts
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, boolean, date, embedded, relationToOne } from "../properties/factories.js";
import { eq, neq, gt, lte, gte, inList, notInList, startsWith } from "../expressions/builders.js";
import { field, cmp, cond, div, concat } from "../expressions/values.js";
import { reduceWithExpr } from "../expressions/aggregateReduce.js";
import { inc, set } from "../repository/patch.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import type { Backend } from "../core/Backend.js";
import type { JsonValue } from "../core/types.js";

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

describe("V1 select(): a comparison between two date() fields (jsonEqual treats any two Dates as equal)", () => {
  // Fails on every engine (reference included): i1 gets eq/ne/ge wrong (new jsonEqual), i2 gets gt wrong (relate on Date objects).
  expectEverywhere(
    "cmp(day, op, day2) inside select()",
    async (b) => {
      const { items } = await seed(b);
      const rows = await items.all().filter(inList("uuid", ["i1", "i2"])).sort("uuid").select({
        eq: cmp(field("day"), "=", field("day2")),
        ne: cmp(field("day"), "!=", field("day2")),
        ge: cmp(field("day"), ">=", field("day2")),
        le: cmp(field("day"), "<=", field("day2")),
        gt: cmp(field("day"), ">", field("day2")),
        lt: cmp(field("day"), "<", field("day2"))
      } as any);
      return rows;
    },
    [
      { eq: false, ne: true, ge: false, le: true, gt: false, lt: true }, // i1: Jan 6 vs Jan 20
      { eq: true, ne: false, ge: true, le: true, gt: false, lt: false } // i2: Jan 15 vs Jan 15
    ]
  );
});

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

describe("V4 C44: NUL comparands that still reach Postgres; NUL in a concat key on SQLite", () => {
  // Fails on Postgres (a-g); V4h fails on SQLite (keys cut at NUL) and on Postgres (the known GROUP BY placeholder bug).
  onEveryEngine(engines, "V4a eq('uuid', 'i1\\0')", (b) => attempt(() => ids(b, eq("uuid", "i1\u0000"))));
  onEveryEngine(engines, "V4b inList('uuid', ['i1\\0'])", (b) => attempt(() => ids(b, inList("uuid", ["i1\u0000"]))));
  onEveryEngine(engines, "V4c get('i1\\0')", async (b) => {
    const { items } = await seed(b);
    return attempt(async () => (await items.get("i1\u0000"))?.uuid ?? null);
  });
  onEveryEngine(engines, "V4d eq('owner', 'o1\\0')", (b) => attempt(() => ids(b, eq("owner", "o1\u0000"))));
  onEveryEngine(engines, "V4e eq(field(label), 'x\\0')", (b) => attempt(() => ids(b, eq(field("label"), "x\u0000"))));
  onEveryEngine(engines, "V4f neq(field(label), 'x\\0')", (b) => attempt(() => ids(b, neq(field("label"), "x\u0000"))));
  onEveryEngine(engines, "V4g sum(cond(cmp(field(label), '=', 'x\\0'), 1, 0))", async (b) => {
    const { items } = await seed(b);
    return attempt(() => items.all().aggregate((a: any) => ({ s: a.sum(cond(cmp(field("label"), "=", "x\u0000"), 1, 0)) })));
  });
  onEveryEngine(engines, "V4h groupByExpr(concat(field(label), '\\0')) keys", (b) => groupKeys(b, concat(field("label"), "\u0000")));
});

describe("V5 C41 on SQLite: dotted embedded paths and text matches on a non-text field", () => {
  // Fails on SQLite only.
  onEveryEngine(engines, "V5a gt('doc.s', 9)", (b) => ids(b, gt("doc.s", 9)));
  onEveryEngine(engines, "V5b eq('doc.flag', 1)", (b) => ids(b, eq("doc.flag", 1)));
  onEveryEngine(engines, "V5c startsWith('n', '7') on an integer", (b) => ids(b, startsWith("n" as any, "7")));
});

describe("V6 SQLite select(): an absent date() reads as 1970-01-01, a boolean as 1/0", () => {
  // Fails on SQLite only.
  onEveryEngine(engines, "V6 select({ day, flag, nul: cmp(field(day), '=', null) })", async (b) => {
    const { items } = await seed(b);
    const rows = await items.all().sort("uuid").select({ day: true, flag: true, nul: cmp(field("day"), "=", null) } as any);
    return rows.map((r: any) => [r.day ?? null, r.flag ?? null, r.nul]);
  });
});

describe("V7 plain-filter null comparands disagree across engines", () => {
  // V7a fails on SQLite; V7b-d fail on Mongo.
  onEveryEngine(engines, "V7a neq('n', null)", (b) => ids(b, neq("n", null)));
  onEveryEngine(engines, "V7b lte('n', null)", (b) => ids(b, lte("n", null)));
  onEveryEngine(engines, "V7c gte('n', null)", (b) => ids(b, gte("n", null)));
  onEveryEngine(engines, "V7d inList('n', [null])", (b) => ids(b, inList("n", [null])));
});

describe("V8 a date() computed natively past the Date range", () => {
  // Fails on SQLite and Mongo (they store an Invalid Date).
  onEveryEngine(engines, "V8 patchWhere inc(8.64e15) on a date", async (b) => {
    const { items } = await seed(b);
    const r = await attempt(() => items.patchWhere(eq("uuid", "i1"), { day: inc(8.64e15) } as any));
    const back = (await items.all().filter(eq("uuid", "i1")).list())[0] as any;
    return [typeof r === "string" ? "refused" : r, back.day instanceof Date && Number.isNaN(back.day.getTime()) ? "Invalid Date" : back.day];
  });
});

describe("V9 min/max over a large row set (Math.min(...nums))", () => {
  // Fails on the reference path (RangeError); the same function serves IndexedDB, the decorators and BackendAdapter.
  it("V9a reduceWithExpr max over 250k rows", () => {
    const rows = Array.from({ length: 250_000 }, (_, i) => ({ uuid: String(i), n: i }));
    expect(reduceWithExpr("max", field("n"), rows)).toBe(249_999);
    expect(reduceWithExpr("min", field("n"), rows)).toBe(0);
  });
  it("V9b repository max() over 250k rows on the reference", async () => {
    const orm = new RepositoryManager({ backend: new InMemoryBackend() });
    const rows = orm.define({ name: "rvvv_many", properties: { n: integer() } });
    await orm.ready();
    for (let i = 0; i < 250_000; i++) rows.save(rows.createInstance({ uuid: `r${i}`, n: i }));
    await rows.persist();
    expect(await rows.all().aggregate((a) => ({ mx: a.max("n") }))).toEqual({ mx: 249_999 });
  }, 300_000);
});

describe("V10 MySQL div() is DECIMAL with 4 extra digits", () => {
  // Fails on MySQL only.
  onEveryEngine(engines, "V10 groupByExpr(div(field(n), 3)) keys and sum(div)", async (b) => {
    const { items } = await seed(b);
    const keys = (await items.all().groupByExpr(div(field("n"), 3), (a: any) => ({ c: a.count() }))).map((r: any) => r.key).sort();
    const sum = await items.all().aggregate((a: any) => ({ s: a.sum(div(field("n"), 3)) }));
    return { keys, sum };
  });
});

describe("V11 notInList across a reference relation is not rewritten", () => {
  // Fails on every engine, reference included: i1 (owner Ann) is matched, and patchWhere writes it.
  expectEverywhere("V11a notInList('owner.name', ['Ann'])", (b) => ids(b, notInList("owner.name", ["Ann"])), ["i2", "i3"]);
  expectEverywhere(
    "V11b patchWhere(notInList('owner.name', ['Ann'])) leaves Ann's item alone",
    async (b) => {
      const { items } = await seed(b);
      await items.patchWhere(notInList("owner.name", ["Ann"]), { label: set("p") } as any);
      return ((await items.get("i1")) as any).label;
    },
    "x"
  );
});

describe("V12 groupByExpr over a dotted embedded boolean (C4 residual)", () => {
  // Fails on SQLite only (keys 0/1).
  onEveryEngine(engines, "V12 groupByExpr(field('doc.flag'))", (b) => groupKeys(b, field("doc.flag")));
});

describe("V13 groupByExpr's declared key type must admit the Date it returns for a date() field", () => {
  // A type bug: `tsc --noEmit` fails on the `admits` line today (Date is not assignable to JsonValue).
  it("V13 key is a Date at runtime and the declared type admits it", async () => {
    const { items } = await seed(new InMemoryBackend());
    const rows = await items.all().groupByExpr(field("day"), (a) => ({ c: a.count() }));
    const key = rows.find((r) => r.key !== null)!.key;
    type Admits<T, U> = [U] extends [T] ? true : false;
    const admits: Admits<typeof key, Date> = true;
    expect(admits).toBe(true);
    expect(key).toBeInstanceOf(Date);
    const _jsonValueStillFits: Admits<typeof key, JsonValue> = true;
    void _jsonValueStillFits;
  });
});
