/**
 * Equality with an array comparand is whole-value equality on every engine, as on the reference. Mongo's
 * `$eq` with an array also matches a stored array holding it as an element (`[[1, 2], 3]` for `[1, 2]`);
 * it is paired with an `$expr` that keeps only the whole match, in `eq`, `neq`, `inList` and `notInList`,
 * and `contains` with an array value matches an element equal to it, never the whole field.
 *
 * Any other comparison is with the array as one value too, which no scalar equals and none is less than, where
 * Mongo would try each element: in a field nobody declared, an `array()` one, and on the way of a dotted path.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { array, embedded, text } from "../properties/factories.js";
import { all, any, between, contains, eq, exists, gt, includesText, inList, isNotNull, isNull, lte, neq, not, notInList, size, startsWith } from "../expressions/builders.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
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

describe("a comparison with a stored array", () => {
  const STORED: Record<string, JsonValue> = {
    scalar: "a", number: 5, object: { k: "a" }, null: null, elements: ["a", "b"], one: ["a"], none: ["q"], empty: [], numbers: [1, 10],
    nulls: ["a", null], nested: [["a", "b"], "z"], objects: [{ k: "a" }, { k: "b" }], inside: { k: ["a", "b"] }, last: "z"
  };
  const comparisons = (path: string): Record<string, Expression> => ({
    eq: eq(path, "a"),
    neq: neq(path, "a"),
    "eq object": eq(path, { k: "a" }),
    "neq object": neq(path, { k: "a" }),
    "eq null": eq(path, null),
    "neq null": neq(path, null),
    inList: inList(path, ["a", "z"]),
    notInList: notInList(path, ["a", "z"]),
    "inList with null": inList(path, ["a", null]),
    "notInList with null": notInList(path, ["a", null]),
    "inList with an array": inList(path, [["a", "b"], "z"] as never),
    "notInList with an array": notInList(path, [["a", "b"], "z"] as never),
    "notInList of nothing": notInList(path, []),
    gt: gt(path, 4),
    lte: lte(path, "b"),
    between: between(path, 2, 6),
    startsWith: startsWith(path, "a"),
    "any text": includesText(path, ""),
    contains: contains(path, "a"),
    "contains null": contains(path, null)
  });
  const answers = async (backend: Backend, model: string, filters: Record<string, Expression>) => {
    const out: Record<string, string[]> = {};
    const plan = (where: Expression) => ({ model, where: where.serialize(), order: [], paging: { start: 0 } });
    for (const [name, filter] of Object.entries(filters)) {
      out[name] = (await backend.queryUuids(plan(filter), SYSTEM_CONTEXT)).sort();
      out[`not ${name}`] = (await backend.queryUuids(plan(not(filter)), SYSTEM_CONTEXT)).sort();
    }
    return out;
  };

  for (const path of ["x", "x.k"]) {
    onEveryEngine(engines, `is with the array itself, in the undeclared ${path}`, async (backend) => {
      const orm = new RepositoryManager({ backend });
      orm.define({ name: "mae_undeclared", properties: { name: text() } });
      await orm.ready();
      for (const [uuid, x] of Object.entries(STORED)) backend.save("mae_undeclared", { uuid, name: uuid, x }, SYSTEM_CONTEXT);
      backend.save("mae_undeclared", { uuid: "absent", name: "absent" }, SYSTEM_CONTEXT);
      await backend.persist(SYSTEM_CONTEXT);
      const nulls = { isNull: isNull(path), isNotNull: isNotNull(path), exists: exists(path), "exists not": exists(path, false) };
      return answers(backend, "mae_undeclared", { ...comparisons(path), ...(path === "x" ? {} : nulls) }); // see `nullsApartFromArrays`
    });
  }

  onEveryEngine(engines, "is with the array itself in an array() field, save that a scalar is looked for in it", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const rows = orm.define({ name: "mae_declared", properties: { x: array<JsonValue>() } });
    await orm.ready();
    for (const [uuid, x] of Object.entries(STORED)) if (Array.isArray(x)) rows.save(rows.createInstance({ uuid, x }));
    rows.save(rows.createInstance({ uuid: "absent" }));
    await rows.persist();
    const out: Record<string, string[]> = {};
    for (const [name, filter] of Object.entries({ ...comparisons("x"), isNull: isNull("x"), isNotNull: isNotNull("x"), exists: exists("x") })) {
      out[name] = (await rows.all().filter(filter).listUuids()).sort();
      out[`not ${name}`] = (await rows.all().filter(not(filter)).listUuids()).sort();
    }
    return out;
  });

  // Beside those: what holds of a value that isn't there, and an array's own conditions.
  for (const indexed of [false, true]) {
    onEveryEngine(engines, `is with the array itself in an embedded() field and on a path in one${indexed ? ", other fields of it indexed" : ""}`, async (backend) => {
      const orm = new RepositoryManager({ backend });
      const rows = orm.define({
        name: "mae_embedded",
        properties: { x: embedded<JsonValue>() },
        indexes: indexed ? [{ name: "by_other", fields: ["x.other"] }] : []
      });
      await orm.ready();
      const more: Record<string, JsonValue> = { deep: { k: { l: "a" } }, deepNull: { k: { l: null } }, deepList: { k: [{ l: "a" }, { l: [1, 2] }] }, lists: [{ k: ["a", null] }, { k: null }], list: { k: [null] } };
      for (const [uuid, x] of Object.entries({ ...STORED, ...more })) {
        if (typeof x === "object" && x !== null) rows.save(rows.createInstance({ uuid, x }));
      }
      rows.save(rows.createInstance({ uuid: "absent" }));
      await rows.persist();
      const out: Record<string, Record<string, string[]>> = {};
      for (const path of ["x", "x.k", "x.k.l"]) {
        out[path] = await answers(backend, "mae_embedded", {
          isNull: isNull(path),
          isNotNull: isNotNull(path),
          exists: exists(path),
          "exists not": exists(path, false),
          size: size(path, 2),
          any: any(path, eq("value", "a")),
          "any at all": any(path, all())
        });
      }
      return out;
    });
  }

  it("reads the index a test for null is declared for [Mongo]", async (context) => {
    await engines.exclusive("Mongo", async () => {
      const backend = await engines.list.find(({ name }) => name === "Mongo")!.open();
      if (!backend) return context.skip();
      const orm = new RepositoryManager({ backend });
      const rows = orm.define({ name: "mae_indexed", properties: { x: embedded<JsonValue>() }, indexes: [{ name: "by_k", fields: ["x.k"] }] });
      await orm.ready();
      for (let i = 0; i < 50; i++) rows.save(rows.createInstance({ uuid: `r${i}`, x: { k: i % 10 ? i : null } }));
      await rows.persist();
      const store = backend as unknown as {
        filter(model: string, where: ReturnType<Expression["serialize"]>): object;
        db: { command(command: object): Promise<{ executionStats: { totalDocsExamined: number; nReturned: number } }> };
      };
      for (const [where, found] of [[isNull("x.k"), 5], [isNotNull("x.k"), 45]] as const) {
        const explain = { find: "mae_indexed", filter: store.filter("mae_indexed", where.serialize()) };
        expect((await store.db.command({ explain, verbosity: "executionStats" })).executionStats).toMatchObject({ totalDocsExamined: found, nReturned: found });
      }
    });
  });
});
