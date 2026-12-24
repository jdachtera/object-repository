/**
 * Unicode- and accent-insensitive matching on every engine: `fold()` and `{ fold: true }` drop case,
 * accents and compatibility forms across Unicode (NFKD, combining marks removed, lowercased). No engine
 * computes that alike, so it runs in memory over the rows the rest of the filter reads — on SQL through
 * the partial push-down, on Mongo by answering the residual condition in memory.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { eq, gt, includesText, startsWith, and } from "./builders.js";
import { field, fold, foldText } from "./index.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("fold_");

const PEOPLE = [
  { uuid: "a", name: "Zoë Müller", n: 1 },
  { uuid: "b", name: "ZOE MULLER", n: 2 },
  { uuid: "c", name: "Ｚｏｅ", n: 3 },
  { uuid: "d", name: "José Ñúñez", n: 4 },
  { uuid: "e", name: "Ångström", n: 5 },
  { uuid: "f", n: 6 },
  { uuid: "g", name: "zoey", n: 7 }
];

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const people = orm.define({ name: "fold_people", properties: { name: text(), n: integer() } });
  await orm.ready();
  for (const person of PEOPLE) people.save(people.createInstance(person as never));
  await people.persist();
  return people;
}

const uuids = (list: Array<{ uuid: string }>) => list.map((row) => row.uuid).sort();

describe("the reference", () => {
  it("folds case, accents and compatibility forms", () => {
    expect(["Zoë", "ＺＯＥ", "Ñúñez", "Ångström", "ﬁ", "straße"].map(foldText)).toEqual(["zoe", "zoe", "nunez", "angstrom", "fi", "straße"]);
  });

  it("takes a long run of marks out of order as fast as any other text", () => {
    const start = performance.now();
    expect(foldText(`Zo${"\u0301\u0327".repeat(50_000)}\u0308e`)).toBe("zoe");
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it("folds the text to look for once, not for each record", () => {
    const start = performance.now();
    for (const option of [{ fold: true }, { caseInsensitive: true }]) {
      const filter = includesText("name", "Aa".repeat(200_000), option);
      for (let i = 0; i < 500; i++) expect(filter.match({ name: "Ann" })).toBe(false);
    }
    expect(performance.now() - start).toBeLessThan(1_500);
  });
});

describe("folded matching on every engine", () => {
  onEveryEngine(engines, "in filters, sorts, counts, aggregates and patches", async (backend) => {
    const people = await seed(backend);
    const zoe = uuids(await people.all().filter(includesText("name", "zoe", { fold: true })).list());
    const muller = uuids(await people.all().filter(includesText("name", "MULLER", { fold: true })).list());
    const prefix = uuids(await people.all().filter(startsWith("name", "jose", { fold: true })).list());
    const exact = uuids(await people.all().filter(eq(fold(field("name")), fold("ZOË"))).list());
    // The rest of the filter still narrows in the store; paging and order apply after the folded match.
    const narrowed = await people.all().filter(and(gt("n", 1), includesText("name", "zoe", { fold: true }))).sort("n", true).slice(0, 2).list();
    const counted = await people.all().filter(includesText("name", "zoe", { fold: true })).count();
    const sorted = (await people.all().filter(gt("n", 3)).sort(fold(field("name"))).list()).map((row) => row.uuid);
    const grouped = await people.all().filter(includesText("name", "zoe", { fold: true })).aggregate((a) => ({ total: a.sum("n") }));
    await people.patchWhere(includesText("name", "angstrom", { fold: true }), { n: 50 });
    await people.patch("d", { name: fold(field("name")) });
    return {
      zoe,
      muller,
      prefix,
      exact,
      narrowed: narrowed.map((row) => row.uuid),
      counted,
      sorted,
      grouped,
      patched: [(await people.get("e"))!.n, (await people.get("d"))!.name]
    };
  });

  it("the reference's answers", async () => {
    const people = await seed(engines.reference());
    expect(uuids(await people.all().filter(includesText("name", "zoe", { fold: true })).list())).toEqual(["a", "b", "c", "g"]);
    expect(uuids(await people.all().filter(eq(fold(field("name")), "zoe")).list())).toEqual(["c"]);
  });
});
