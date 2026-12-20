/**
 * A dotted patch key under an `embedded()` field patches inside its value on every engine — set, unset,
 * inc, push and a value expression, creating the objects on the way — and concurrent increments of one
 * path all count (a compare-and-set on the path's value). Before, every engine but Mongo stored a
 * top-level property literally named "address.city".
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { embedded, integer, text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { field, concat } from "../expressions/values.js";
import { inc, set, unset, push } from "./patch.js";
import { ValidationError } from "../properties/schema.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
import type { StandardSchemaV1 } from "../core/standardSchema.js";

const engines = useEngines("emp_");

type Profile = { city?: string; zip?: string; stats?: { views?: number; tags?: string[] }; label?: string };
const smallViews: StandardSchemaV1<unknown, Profile> = {
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (v) => (((v as Profile)?.stats?.views ?? 0) <= 100 ? { value: v as Profile } : { issues: [{ message: "views ≤ 100" }] })
  }
};

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const people = orm.define({ name: "emp_people", properties: { name: text(), n: integer(), profile: embedded(smallViews) } });
  await orm.ready();
  await people.create({ uuid: "p", name: "Ann", n: 3, profile: { city: "Köln", zip: "50667" } });
  const repo = orm.repository("emp_people")!;
  await repo.patch("p", { "profile.city": set("Bonn"), "profile.zip": unset() });
  await repo.patch("p", { "profile.stats.views": inc(2), "profile.stats.tags": push("a") });
  await repo.patch("p", { "profile.label": concat(field("name"), "-", field("profile.city")) });
  // Ten writers at once, from two managers: every increment counts.
  const other = new RepositoryManager({ backend }).define({ name: "emp_people", properties: { name: text(), n: integer(), profile: embedded(smallViews) } });
  await Promise.all(Array.from({ length: 10 }, (_, i) => ((i % 2 ? other : people) as typeof repo).patch("p", { "profile.stats.views": inc(1) })));
  const refused = await repo.patch("p", { "profile.stats.views": inc(500) }).then(
    () => "written",
    (error) => (error instanceof ValidationError ? "refused" : String(error))
  );
  const fresh = new RepositoryManager({ backend }).define({ name: "emp_people", properties: { name: text(), n: integer(), profile: embedded(smallViews) } });
  const stored = structuredClone(await fresh.get("p"));
  const found = (await fresh.all().filter(eq("profile.city", "Bonn")).list()).length;
  return { stored, refused, found };
}

describe("patching inside an embedded() value", () => {
  it("the reference's answers", async () => {
    expect(await scenario(engines.reference())).toEqual({
      stored: { uuid: "p", name: "Ann", n: 3, profile: { city: "Bonn", stats: { views: 12, tags: ["a"] }, label: "Ann-Bonn" } },
      refused: "refused",
      found: 1
    });
  });
  onEveryEngine(engines, "the same on every engine", scenario, undefined, {
    "Postgres (pg-mem)": "pg-mem has no row locks: concurrent guarded updates all see the old row and all win (real Postgres locks it)"
  });
});
