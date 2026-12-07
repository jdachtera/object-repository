/**
 * A comparand of the wrong JSON type for its field matches the same rows on every engine.
 *
 * The reference compares type-exactly (`1 === "1"` is false, and values of different types are
 * unordered), as do IndexedDB and Mongo. The SQL engines didn't: Postgres and pg-mem cast the parameter
 * to the column's type (`"n" = '1'` matched 1), MySQL compared numerically (`'012' = 12`, `'abc' < 100`),
 * and SQLite ordered every TEXT after every INTEGER (`gt(text, 9)` matched every string). The repository
 * now folds such a comparison, for a declared scalar field, to the reference's answer before any engine
 * sees it — on every read path and in the guards of `patch`, `patchWhere` and `upsert`.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text, integer, boolean, date, json } from "../properties/factories.js";
import { and, between, eq, gt, gte, inList, lt, lte, neq, not, notInList, or } from "../expressions/builders.js";
import { parse } from "../expressions/parse.js";
import { set } from "./patch.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
import type { Expression } from "../expressions/Expression.js";

const engines = useEngines("mtc_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

function define(orm: RepositoryManager) {
  return orm.define({
    name: "mtc_rows",
    properties: { n: integer(), s: text(), b: boolean(), d: date(), j: json<{ k: number }>(), tag: text() }
  });
}

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = define(orm);
  await orm.ready();
  rows.save(rows.createInstance({ uuid: "a", n: 1, s: "12", b: true, d: new Date(5), j: { k: 1 }, tag: "t" }));
  rows.save(rows.createInstance({ uuid: "b", n: 2, s: "012", b: false, d: new Date(10), tag: "t" }));
  rows.save(rows.createInstance({ uuid: "c", n: 10, s: "abc", tag: "t" }));
  rows.save(rows.createInstance({ uuid: "d", tag: "u" })); // every typed field absent
  await rows.persist();
  return rows;
}

describe("a comparand of the wrong type matches as on the reference, on every engine", () => {
  for (const engine of every) {
    describe(engine.name, () => {
      const open = async (skip: () => void): Promise<Backend> => {
        const backend = await engine.open();
        if (!backend) skip();
        return backend!;
      };

      it("in filters: never equal, unordered, and != / not-in match everything", async (context) => {
        const rows = await seed(await open(() => context.skip()));
        const ids = async (where: Expression) => (await rows.all().filter(where).listUuids()).sort();
        const cases: Record<string, Expression> = {
          intEqString: eq("n", "1"),
          intNeqString: neq("n", "1"),
          intGtString: gt("n", "5"),
          intLtString: lt("n", "5"),
          intGteString: gte("n", "1"),
          intLteString: lte("n", "10"),
          intInStrings: inList("n", ["1", "2"]),
          intInMixed: inList("n", [1, "2"]),
          intNinStrings: notInList("n", ["1"]),
          intNinMixed: notInList("n", [1, "2"]),
          intBetweenStrings: between("n", "0", "5"),
          intBetweenMixed: between("n", 0, "5"),
          intEqBoolean: eq("n", true),
          textEqNumber: eq("s", 12),
          textGtNumber: gt("s", 9),
          textLtNumber: lt("s", 100),
          textInNumbers: inList("s", [12]),
          textNeqNumber: neq("s", 12),
          textBetweenNumbers: between("s", 1, 100),
          boolEqNumber: eq("b", 1),
          boolEqString: eq("b", "true"),
          boolNeqNumber: neq("b", 0),
          boolInNumbers: inList("b", [0, 1]),
          dateEqString: eq("d", "1970-01-01T00:00:00.005Z"),
          dateGtString: gt("d", "0"),
          jsonEqNumber: eq("j", 1),
          uuidEqNumber: eq("uuid", 1),
          // under a not / or / and, alongside a well-typed comparison
          notIntEqString: not(eq("n", "1")),
          orWellTyped: or(eq("n", "1"), eq("n", 2)),
          andWellTyped: and(neq("n", "1"), eq("tag", "t")),
          // well-typed controls
          intEq: eq("n", 1),
          textEq: eq("s", "12"),
          boolEq: eq("b", false),
          dateLt: lt("d", 8),
          intNin: notInList("n", [1])
        };
        const got: Record<string, string[]> = {};
        for (const [name, where] of Object.entries(cases)) got[name] = await ids(where);
        expect(got).toEqual({
          intEqString: [],
          intNeqString: ["a", "b", "c", "d"],
          intGtString: [],
          intLtString: [],
          intGteString: [],
          intLteString: [],
          intInStrings: [],
          intInMixed: ["a"],
          intNinStrings: ["a", "b", "c", "d"],
          intNinMixed: ["b", "c", "d"],
          intBetweenStrings: [],
          intBetweenMixed: [],
          intEqBoolean: [],
          textEqNumber: [],
          textGtNumber: [],
          textLtNumber: [],
          textInNumbers: [],
          textNeqNumber: ["a", "b", "c", "d"],
          textBetweenNumbers: [],
          boolEqNumber: [],
          boolEqString: [],
          boolNeqNumber: ["a", "b", "c", "d"],
          boolInNumbers: [],
          dateEqString: [],
          dateGtString: [],
          jsonEqNumber: [],
          uuidEqNumber: [],
          notIntEqString: ["a", "b", "c", "d"],
          orWellTyped: ["b"],
          andWellTyped: ["a", "b", "c"],
          intEq: ["a"],
          textEq: ["a"],
          boolEq: ["b"],
          dateLt: ["a"],
          intNin: ["b", "c", "d"]
        });
      });

      it("on every read path: list, count, uuids, aggregate, group, window, select, where(), a parsed filter", async (context) => {
        const rows = await seed(await open(() => context.skip()));
        const hit = rows.all().filter(eq("n", "1"));
        expect(await hit.list()).toEqual([]);
        expect(await hit.count()).toBe(0);
        expect(await hit.listUuids()).toEqual([]);
        expect(await hit.aggregate((a) => ({ n: a.count() }))).toEqual({ n: 0 });
        expect(await rows.all().filter(lt("s", 100)).groupBy("tag", (a) => ({ n: a.count() }))).toEqual([]);
        expect(await rows.all().filter(gt("n", "5")).select({ n: true })).toEqual([]);
        expect(await rows.all().where({ n: "1" as never }).count()).toBe(0);
        expect(await rows.all().filter(parse({ type: "compare", property: "s", comparator: "=", value: 12 })).count()).toBe(0);
        if (engine.name !== "Postgres (pg-mem)") {
          // pg-mem has no OVER (); every other engine ranks the (empty) filtered set
          expect(await rows.all().filter(lt("n", "5")).sort("n").windowed({}, (w) => ({ r: w.rowNumber() }))).toEqual([]);
        }
      });

      it("in the guards of patch, patchWhere and upsert", async (context) => {
        const backend = await open(() => context.skip());
        const rows = await seed(backend);
        expect(await rows.patchWhere(gt("n", "0"), { tag: set("patched") })).toBe(0);
        expect(await rows.patch("a", { tag: set("patched") }, { where: eq("n", "1") })).toBeNull();
        // nothing matches `n > "0"`, so the upsert inserts rather than updating a row
        await rows.upsert(gt("n", "0"), { set: { tag: "upserted" } });
        const fresh = define(new RepositoryManager({ backend }));
        const tags = (await fresh.all().list()).map((r) => r.tag).sort();
        expect(tags).toEqual(["t", "t", "t", "u", "upserted"]);
      });
    });
  }
});
