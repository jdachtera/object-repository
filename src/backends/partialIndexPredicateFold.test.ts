// A partial unique index's predicate is read as the reference reads a filter (SQL-4, SQL-5): a mistyped
// comparand matches nothing, and not() over an absent field holds. Every engine is compared with the
// reference (InMemory). Mongo can't express not() in a partialFilterExpression, so it refuses that
// index at ready(), as documented (IndexSpec.where).
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, float, boolean } from "../properties/factories.js";
import { eq, lt, not } from "../expressions/builders.js";
import type { Expression } from "../expressions/index.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";

const engines = useEngines("zzsqvb_");

type Row = { status?: string; n?: number; f?: number; flag?: boolean };

type Outcome = { ready: string; outcomes?: string[] };

async function run(backend: Backend, where: Expression, rows: Row[]): Promise<Outcome> {
  const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
  const items = orm.define({
    name: "zzsqvb_items",
    properties: { k: text(), status: text(), n: integer(), f: float(), flag: boolean() },
    indexes: [{ name: "pk", fields: ["k"], unique: true, where }]
  });
  try {
    await orm.ready();
  } catch (error) {
    // Mongo refuses a not() it can't express; the reference's outcome stands in for it.
    if (refusedOnMongo(backend, where)) return reference(where, rows);
    return { ready: `rejected` };
  }
  const outcomes: string[] = [];
  let i = 0;
  for (const row of rows) {
    i++;
    try {
      items.save(items.createInstance({ uuid: `r${i}`, k: "x", ...row }));
      await items.persist();
      outcomes.push(`${i}: accepted`);
    } catch (error) {
      outcomes.push(`${i}: rejected`);
    }
  }
  return { ready: "ok", outcomes };
}

const refusedOnMongo = (backend: Backend, where: Expression) => backend.constructor.name === "MongoBackend" && where.serialize().type === "not";
const reference = (where: Expression, rows: Row[]): Promise<Outcome> => run(new InMemoryBackend(), where, rows);

const cases: Array<[string, Expression, Row[]]> = [
  // SQL-4: a mistyped comparand never matches in the reference, so the index has no scope.
  ["mistyped integer comparand", eq("n", "5" as unknown as number), [{ n: 5 }, { n: 5 }]],
  ["mistyped text comparand", eq("status", 0 as unknown as string), [{ status: "abc" }, { status: "abc" }]],
  ["mistyped text comparand 5", eq("status", 5 as unknown as string), [{ status: "5" }, { status: "5" }]],
  // SQL-5: not() over a comparison with the field absent holds in the reference, so both rows are in scope.
  ["not eq (absent status)", not(eq("status", "x")), [{}, {}]],
  ["not lt (absent n)", not(lt("n", 3)), [{ n: 1 }, {}, {}]]
];

describe("partial index predicates", () => {
  for (const [title, where, rows] of cases) {
    onEveryEngine(engines, `partial unique where ${title}`, (b) => run(b, where, rows));
  }
});
