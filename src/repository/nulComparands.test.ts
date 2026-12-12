/**
 * A comparand holding U+0000 (NUL) gets the reference's answer on every engine, also where Postgres
 * can't bind it: a uuid (refused with NUL when a record is created or saved, so `get` and an equality on
 * it are answered without the store), a relation, and a literal in a value expression compared with a
 * NUL-free field (folded as a plain comparison is). A NUL literal a value expression uses otherwise
 * (`concat(field, "\0")`) is refused, on every engine alike: SQLite cut a key at it, Postgres can't
 * bind it (V4).
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, boolean, date, embedded, relationToOne } from "../properties/factories.js";
import { eq, neq, gt, gte, lt, inList } from "../expressions/builders.js";
import { field, cmp, cond, concat } from "../expressions/values.js";

import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("rnul_");
const day = (d: number): Date => new Date(Date.UTC(2026, 0, d));

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const owners = orm.define({ name: "rnul_owners", properties: { name: text() } });
  const items = orm.define({
    name: "rnul_items",
    properties: {
      n: integer(),
      flag: boolean(),
      day: date(),
      day2: date(),
      label: text(),
      doc: embedded<{ s?: string; flag?: boolean }>(),
      owner: relationToOne<any>({ model: "rnul_owners" })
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

describe("V4 NUL comparands and literals", () => {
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

describe("V4 more NUL comparands", () => {
  onEveryEngine(engines, "lt/gt(field(label), 'y\\0') by the NUL-free prefix", async (b) => ({
    lt: await ids(b, lt(field("label"), "y\u0000")),
    gt: await ids(b, gt(field("label"), "y\u0000"))
  }));
  onEveryEngine(engines, "inList('owner', ['o1', 'o1\\0'])", (b) => attempt(() => ids(b, inList("owner", ["o1", "o1\u0000"]))));
  onEveryEngine(engines, "getMany(['i1', 'i2\\0'])", async (b) => {
    const { items } = await seed(b);
    return (await items.getMany(["i1", "i2\u0000"])).map((r) => r.uuid);
  });
});

describe("a uuid holding NUL is refused", () => {
  it("in createInstance", async () => {
    const { items } = await seed(engines.reference());
    expect(() => items.createInstance({ uuid: "bad\u0000" } as any)).toThrow(/U\+0000/);
  });
});

describe("V4 NUL orderings give the reference's answer, pinned", () => {
  it("an ordering against a NUL bound goes by its NUL-free prefix", async () => {
    const b = engines.reference();
    expect({
      ltLabel: await ids(b, lt(field("label"), "y\u0000")),
      gteUuid: await ids(b, gte(field("uuid"), "i2\u0000")),
      ltUuid: await ids(b, lt(field("uuid"), "i2\u0000")),
      ltOwner: await ids(b, lt(field("owner"), "o1\u0000"))
    }).toEqual({ ltLabel: ["i1", "i2"], gteUuid: ["i3"], ltUuid: ["i1", "i2"], ltOwner: ["i1"] });
  });
  onEveryEngine(engines, "lt/gte over uuid and owner against a NUL bound", async (b) => ({
    gteUuid: await ids(b, gte(field("uuid"), "i2\u0000")),
    ltOwner: await ids(b, lt(field("owner"), "o1\u0000"))
  }));
});
