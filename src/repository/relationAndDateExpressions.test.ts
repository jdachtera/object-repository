/**
 * Two expression behaviours that must agree on every engine:
 * - select() comparisons between two date() fields order and equate by time (two Date objects are not all equal);
 * - notInList and neq across a reference relation ("owner.name") exclude the rows whose related record
 *   matches, keeping the rows with none;
 * - a date expression in a timezone there is none of is refused, whatever the records hold.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text, date, relationToOne, relationToMany } from "../properties/factories.js";
import { eq, inList, notInList, neq } from "../expressions/builders.js";
import { field, cmp, dateToString, year } from "../expressions/values.js";
import { jsonEqual } from "../expressions/nodes.js";
import { set } from "./patch.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("rde_");
const day = (d: number): Date => new Date(Date.UTC(2026, 0, d));

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const owners = orm.define({ name: "rde_owners", properties: { name: text() } });
  const items = orm.define({
    name: "rde_items",
    properties: { day: date(), day2: date(), label: text(), owner: relationToOne<any>({ model: "rde_owners" }) }
  });
  await orm.ready();
  const o1 = owners.createInstance({ uuid: "o1", name: "Ann" });
  const o2 = owners.createInstance({ uuid: "o2", name: "Bob" });
  owners.save(o1);
  owners.save(o2);
  await owners.persist();
  items.save(items.createInstance({ uuid: "i1", day: day(6), day2: day(20), label: "x", owner: o1 } as any));
  items.save(items.createInstance({ uuid: "i2", day: day(15), day2: day(15), label: "y", owner: o2 } as any));
  items.save(items.createInstance({ uuid: "i3", label: "z" } as any)); // no owner
  await items.persist();
  return { items };
}

describe("jsonEqual on class instances", () => {
  it("equates Dates by time and other non-plain objects by identity", () => {
    expect(jsonEqual(day(1) as any, day(1) as any)).toBe(true);
    expect(jsonEqual(day(1) as any, day(2) as any)).toBe(false);
    expect(jsonEqual(new Map() as any, new Map() as any)).toBe(false);
  });
});

describe("select() comparing two date() fields", () => {
  const expected = [
    { eq: false, ne: true, ge: false, le: true, gt: false, lt: true }, // i1: Jan 6 vs Jan 20
    { eq: true, ne: false, ge: true, le: true, gt: false, lt: false } // i2: Jan 15 vs Jan 15
  ];
  const run = async (b: Backend) => {
    const { items } = await seed(b);
    return items.all().filter(inList("uuid", ["i1", "i2"])).sort("uuid").select({
      eq: cmp(field("day"), "=", field("day2")),
      ne: cmp(field("day"), "!=", field("day2")),
      ge: cmp(field("day"), ">=", field("day2")),
      le: cmp(field("day"), "<=", field("day2")),
      gt: cmp(field("day"), ">", field("day2")),
      lt: cmp(field("day"), "<", field("day2"))
    } as any);
  };
  it("orders and equates by time [reference]", async () => expect(await run(engines.reference())).toEqual(expected));
  onEveryEngine(engines, "date comparison in select()", run);
  const againstMs = async (b: Backend) => {
    const { items } = await seed(b);
    const ms = day(10).getTime();
    // i1 and i2 only: the rows that hold both dates (an absent date is covered by selectStoredForm.test.ts).
    return items.all().filter(inList("uuid", ["i1", "i2"])).sort("uuid").select({ lt: cmp(field("day"), "<", ms), eq: cmp(field("day"), "=", day(15).getTime()) } as any);
  };
  it("compares a date() field with epoch milliseconds, as a filter does [reference]", async () =>
    expect(await againstMs(engines.reference())).toEqual([
      { lt: true, eq: false },
      { lt: false, eq: true }
    ]));
  onEveryEngine(engines, "date against epoch ms in select()", againstMs);
});

describe("notInList across a reference relation", () => {
  const ids = async (b: Backend) => {
    const { items } = await seed(b);
    return (await items.all().filter(notInList("owner.name", ["Ann"])).listUuids()).sort();
  };
  it("excludes the rows whose owner matches, keeping rows with no owner [reference]", async () =>
    expect(await ids(engines.reference())).toEqual(["i2", "i3"]));
  onEveryEngine(engines, "notInList('owner.name')", ids);
  const neqIds = async (b: Backend) => {
    const { items } = await seed(b);
    return (await items.all().filter(neq("owner.name", "Ann")).listUuids()).sort();
  };
  it("neq across the relation is its complement too, keeping rows with no owner [reference]", async () =>
    expect(await neqIds(engines.reference())).toEqual(["i2", "i3"]));
  onEveryEngine(engines, "neq('owner.name')", neqIds);
  it("patchWhere leaves the excluded row alone [reference]", async () => {
    const { items } = await seed(engines.reference());
    await items.patchWhere(notInList("owner.name", ["Ann"]), { label: set("p") } as any);
    expect(((await items.get("i1")) as any).label).toBe("x");
    expect(((await items.get("i2")) as any).label).toBe("p");
  });
});

describe("notInList across a to-many reference relation", () => {
  const ids = async (b: Backend) => {
    const orm = new RepositoryManager({ backend: b });
    const tags = orm.define({ name: "rde_tags", properties: { name: text() } });
    const posts = orm.define({ name: "rde_posts", properties: { tags: relationToMany<any>({ model: "rde_tags" }) } });
    await orm.ready();
    const a = tags.createInstance({ uuid: "ta", name: "a" });
    const c = tags.createInstance({ uuid: "tc", name: "c" });
    tags.save(a);
    tags.save(c);
    await tags.persist();
    posts.save(posts.createInstance({ uuid: "p1", tags: [a, c] } as any));
    posts.save(posts.createInstance({ uuid: "p2", tags: [c] } as any));
    posts.save(posts.createInstance({ uuid: "p3", tags: [] } as any));
    await posts.persist();
    return {
      nin: (await posts.all().filter(notInList("tags.name", ["a"])).listUuids()).sort(),
      neq: (await posts.all().filter(neq("tags.name", "a")).listUuids()).sort()
    };
  };
  it("excludes the posts having a matching tag, for notInList and neq alike [reference]", async () =>
    expect(await ids(engines.reference())).toEqual({ nin: ["p2", "p3"], neq: ["p2", "p3"] }));
  onEveryEngine(engines, "notInList/neq('tags.name')", ids);
});

describe("the timezone of a date expression", () => {
  const nowhere = year(field("day"), "Mars/Olympus");

  onEveryEngine(engines, "one there is none of is refused by its name wherever the expression stands, with a date to read or without", async (b) => {
    const { items } = await seed(b);
    const none = () => items.all().filter(eq("label", "no such"));
    const uses: Record<string, () => Promise<unknown>> = {
      filter: () => items.all().filter(eq(nowhere, 2026)).list(),
      "filter of nothing": () => none().filter(eq(nowhere, 2026)).count(),
      sort: () => items.all().sort(nowhere).list(),
      "sort of nothing": () => none().sort(dateToString(field("day"), "%Y", "Mars/Olympus")).list(),
      group: () => none().groupByExpr(nowhere, (a) => ({ count: a.count() })),
      sum: () => none().aggregate((a) => ({ sum: a.sum(nowhere) })),
      select: () => none().select({ year: nowhere }),
      patch: () => items.patchWhere(eq("label", "no such"), { label: set(dateToString(field("day"), "%Y", "Mars/Olympus")) })
    };
    const answers: Record<string, string> = {};
    for (const [use, run] of Object.entries(uses)) answers[use] = await run().then(() => "answered", (error: Error) => `${error.name}: ${error.message}`);
    expect(new Set(Object.values(answers))).toEqual(new Set([`TypeError: Unknown timezone "Mars/Olympus": name one of the IANA database ("Europe/Berlin", "UTC").`]));
    return answers;
  });

  onEveryEngine(engines, "is found whatever its case", async (b) => {
    const { items } = await seed(b);
    const hours = async (zone: string) => (await items.all().groupByExpr(dateToString(field("day"), "%H", zone), (a) => ({ count: a.count() }))).map((group) => [group.key, group.count]).sort();
    expect(await hours("europe/berlin")).toEqual([[null, 1], ["01", 2]]);
    return [await hours("europe/berlin"), await hours("Europe/Berlin"), await hours("utc")];
  });
});

describe("groupByExpr key type", () => {
  it("admits the Date it returns for a bare date() field", async () => {
    const { items } = await seed(engines.reference());
    const rows = await items.all().groupByExpr(field("day"), (a) => ({ c: a.count() }));
    const key = rows.find((r) => r.key !== null)!.key;
    type Admits<T, U> = [U] extends [T] ? true : false;
    const admits: Admits<typeof key, Date> = true; // a compile-time check: tsc fails when the key type is JsonValue
    expect(admits).toBe(true);
    expect(key).toBeInstanceOf(Date);
    const many = await items.all().groupByMany([field("day")], (a) => ({ c: a.count() }));
    const manyKey: Array<Date | null | string | number | boolean | object> = many[0]!.key;
    expect(manyKey).toHaveLength(1);
  });
});
