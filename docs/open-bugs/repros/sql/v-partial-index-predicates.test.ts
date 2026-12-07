// SQL-4 (mistyped comparands in a partial unique index predicate) and SQL-5 (not() over an absent field
// in one). Every engine is compared with the reference (InMemory).
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, float, boolean } from "../properties/factories.js";
import { eq, lt, not } from "../expressions/builders.js";
import type { Expression } from "../expressions/index.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("zzsqvb_");

type Row = { status?: string; n?: number; f?: number; flag?: boolean };

async function run(backend: Backend, where: Expression, rows: Row[]) {
  const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
  const items = orm.define({
    name: "zzsqvb_items",
    properties: { k: text(), status: text(), n: integer(), f: float(), flag: boolean() },
    indexes: [{ name: "pk", fields: ["k"], unique: true, where }]
  });
  try {
    await orm.ready();
  } catch (error) {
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
      items.discard?.();
      outcomes.push(`${i}: rejected`);
    }
  }
  return { ready: "ok", outcomes };
}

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
