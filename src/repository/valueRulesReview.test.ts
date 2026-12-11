/**
 * Edge cases of the value rules (DECISIONS.md §4) a review of the first version found:
 * - an ordering `cmp()` against a `Date` literal folded to false, a `Date` taken for an unordered object;
 * - SQLite's truth test read its operand twice at every nesting level, doubling the SQL and its bound
 *   parameters (D1 allows 100), until a nested `allOf` failed with "too many SQL variables";
 * - Mongo's null comparand matched an array holding a null element (Mongo looks inside arrays);
 * - a `cond` whose test folded to a constant reached the engines as `CASE WHEN FALSE …`.
 * Every engine is held to the explicit answer, the reference included.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.ts";
import { date, embedded, integer, text } from "../properties/factories.ts";
import { eq, gte, lte, neq, not } from "../expressions/builders.ts";
import { allOf, anyOf, cmp, cond, field, negate } from "../expressions/values.ts";
import { useEngines } from "../testing/engines.testutil.ts";
import type { Backend } from "../core/Backend.ts";

const engines = useEngines("zzvrr_");
const jan = (d: number) => new Date(Date.UTC(2026, 0, d));

function define(orm: RepositoryManager) {
  return orm.define({
    name: "zzvrr_items",
    properties: { day: date(), n: integer(), status: text(), doc: embedded<{ x: Array<number | null> | null }>() }
  });
}

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = define(orm);
  await orm.ready();
  items.save(items.createInstance({ uuid: "a", day: jan(6), n: 7, status: "s1", doc: { x: [1, null] } }));
  items.save(items.createInstance({ uuid: "b", day: jan(15), n: 8, status: "s2", doc: { x: null } }));
  items.save(items.createInstance({ uuid: "c", day: jan(20), n: 9, status: "s3", doc: { x: [2] } }));
  items.save(items.createInstance({ uuid: "d", day: jan(25), n: 10, status: "s4" }));
  await items.persist();
  return items;
}

/** Hold the reference and every engine to `expected`. */
function everywhere(title: string, scenario: (backend: Backend) => Promise<unknown>, expected: unknown): void {
  describe(title, () => {
    for (const engine of [{ name: "reference", open: async () => engines.reference() }, ...engines.list]) {
      it(engine.name, async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        try {
          expect(await scenario(backend)).toEqual(expected);
        } finally {
          (backend as Partial<{ close(): void }>).close?.();
        }
      }, 120_000);
    }
  });
}

const sorted = (uuids: string[]) => [...uuids].sort();

everywhere(
  "an ordering cmp() against a Date compares its time",
  async (backend) => {
    const items = await seed(backend);
    const { s } = await items.all().aggregate((a) => ({ s: a.sum(cond(cmp(field("day"), ">", jan(10)), 1, 0)) }));
    const listed = await items.all().filter(eq(cmp(field("day"), ">=", jan(15)), true)).listUuids();
    return { s, listed: sorted(listed) };
  },
  { s: 3, listed: ["b", "c", "d"] }
);

everywhere(
  "nested boolean tests stay small enough to run (14 levels of allOf, 26-way anyOf in a cond)",
  async (backend) => {
    const items = await seed(backend);
    let deep = cmp(field("n"), ">", 7);
    for (let i = 0; i < 14; i++) deep = allOf(deep, negate(negate(cmp(field("n"), "<", 100))));
    const wide = anyOf(...Array.from({ length: 26 }, (_, i) => cmp(field("status"), "=", `s${i}`)));
    return items.all().aggregate((a) => ({ deep: a.sum(cond(deep, 1, 0)), wide: a.sum(cond(wide, 1, 0)) }));
  },
  { deep: 3, wide: 4 }
);

everywhere(
  "a null comparand doesn't match an array holding a null",
  async (backend) => {
    const items = await seed(backend);
    const ids = async (where: Parameters<ReturnType<typeof items.all>["filter"]>[0]) => sorted(await items.all().filter(where).listUuids());
    return {
      eq: await ids(eq("doc.x", null)),
      gte: await ids(gte("doc.x", null)),
      neq: await ids(neq("doc.x", null)),
      notLte: await ids(not(lte("doc.x", null)))
    };
  },
  { eq: ["b"], gte: ["b"], neq: ["a", "c", "d"], notLte: ["a", "c", "d"] }
);

everywhere(
  "a cond whose test folds to a constant groups by its branch",
  async (backend) => {
    const items = await seed(backend);
    const groups = await items.all().groupByExpr(cond(cmp(field("n"), "=", "7"), "a", "b"), (a) => ({ c: a.count() }));
    return groups.map((group) => [group.key, group.c]);
  },
  [["b", 4]]
);
