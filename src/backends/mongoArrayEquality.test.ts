/**
 * Equality with an array comparand is whole-value equality on every engine, as on the reference. Mongo's
 * `$eq` with an array also matches a stored array holding it as an element (`[[1, 2], 3]` for `[1, 2]`);
 * it is paired with an `$expr` that keeps only the whole match, in `eq`, `neq`, `inList` and `notInList`,
 * and `contains` with an array value matches an element equal to it, never the whole field (M5).
 */
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { array, text } from "../properties/factories.js";
import { any, contains, eq, inList, neq, notInList } from "../expressions/builders.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
import type { Expression } from "../expressions/Expression.js";
import type { JsonValue } from "../core/types.js";

const engines = useEngines("mae_");

const q = (where: Expression) => async (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({ name: "mae_rows", properties: { name: text(), xs: array<JsonValue>() } });
  await orm.ready();
  rows.save(rows.createInstance({ uuid: "nested", name: "nested", xs: [[1, 2], 3] }));
  rows.save(rows.createInstance({ uuid: "flat", name: "flat", xs: [1, 2] }));
  rows.save(rows.createInstance({ uuid: "other", name: "other", xs: [3, 4] }));
  rows.save(rows.createInstance({ uuid: "empty", name: "empty", xs: [] }));
  await rows.persist();
  return (await rows.all().filter(where).listUuids()).sort();
};

describe("equality with an array comparand", () => {
  onEveryEngine(engines, "eq(xs, [1, 2])", q(eq("xs", [1, 2])));
  onEveryEngine(engines, "neq(xs, [1, 2])", q(neq("xs", [1, 2])));
  onEveryEngine(engines, "eq(xs, [])", q(eq("xs", [])));
  onEveryEngine(engines, "inList(xs, [[1, 2], [3, 4]])", q(inList("xs", [[1, 2], [3, 4]] as never)));
  onEveryEngine(engines, "notInList(xs, [[1, 2]])", q(notInList("xs", [[1, 2]] as never)));
  onEveryEngine(engines, "contains(xs, [1, 2])", q(contains("xs", [1, 2] as never)));
  onEveryEngine(engines, "contains(xs, 3)", q(contains("xs", 3 as never)));
});

describe("an array comparand where Mongo takes no $expr", () => {
  onEveryEngine(engines, "any(items, eq(value, [1, 2])) over arrays of arrays", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const rows = orm.define({ name: "mae_any", properties: { items: array<JsonValue>() } });
    await orm.ready();
    rows.save(rows.createInstance({ uuid: "hit", items: [[1, 2], 3] }));
    rows.save(rows.createInstance({ uuid: "miss", items: [4] }));
    await rows.persist();
    return (await rows.all().filter(any("items", eq("value", [1, 2]))).listUuids()).sort();
  });
  // Built (the reference, SQLite, IndexedDB, Mongo) or refused by name (Postgres and MySQL have no SQL
  // form for an array comparison) — never a server error from an `$expr` in the partial filter.
  onEveryEngine(engines, "a partial unique index whose predicate compares an array builds or is refused by name", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const rows = orm.define({
      name: "mae_partial",
      properties: { code: text(), xs: array<JsonValue>() },
      indexes: [{ name: "code", fields: ["code"], unique: true, where: eq("xs", [1, 2]) }]
    });
    try {
      await orm.ready();
      rows.save(rows.createInstance({ uuid: "a", code: "c", xs: [9] }));
      rows.save(rows.createInstance({ uuid: "b", code: "c", xs: [8] }));
      await rows.persist();
      return "ok";
    } catch (error) {
      return /Can't build the partial unique index/.test(String(error)) ? "ok" : String(error).slice(0, 80);
    }
  });
});
