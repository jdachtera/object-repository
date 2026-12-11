/**
 * `timestamps` takes the names to store the two dates under (C47's leftover; DECISIONS.md §6): an
 * existing table's `created_at`/`updated_at` columns, as Ghost and most SQL applications name them. The
 * model type names them the same. Run on every engine.
 */
import { describe, it, expect, expectTypeOf } from "vitest";
import { RepositoryManager } from "./RepositoryManager.ts";
import { text } from "../properties/factories.ts";
import { set } from "./patch.ts";
import { useEngines, type Engine } from "../testing/engines.testutil.ts";
import type { Model } from "./Repository.ts";

const engines = useEngines("zztsn_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

describe("timestamps under names of the model's choosing", () => {
  for (const engine of every) {
    it(`stamps created_at once and updated_at on every save and patch [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      const orm = new RepositoryManager({ backend });
      const posts = orm.define({ name: "zztsn_posts", properties: { title: text() }, timestamps: { createdAt: "created_at", updatedAt: "updated_at" } });
      await orm.ready();
      const post = posts.createInstance({ uuid: "p", title: "T" });
      posts.save(post);
      await posts.persist();
      const created = post.created_at.getTime();
      expect(post.updated_at.getTime()).toBe(created);
      expect("createdAt" in post).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 5));
      await posts.patch("p", { title: set("T2") });
      const fresh = (await new RepositoryManager({ backend }).define({ name: "zztsn_posts", properties: { title: text() }, timestamps: { createdAt: "created_at", updatedAt: "updated_at" } }).get("p"))!;
      expect(fresh.created_at.getTime()).toBe(created);
      expect(fresh.updated_at.getTime()).toBeGreaterThan(created);
      (backend as Partial<{ close(): void }>).close?.();
    });
  }

  it("types the fields by their names, and defaults a name left out", () => {
    const orm = new RepositoryManager();
    const posts = orm.define({ name: "zztsn_typed", properties: { title: text() }, timestamps: { createdAt: "created_at" } });
    expectTypeOf<Model<typeof posts>["created_at"]>().toEqualTypeOf<Date>();
    expectTypeOf<Model<typeof posts>["updatedAt"]>().toEqualTypeOf<Date>();
    const both = orm.define({ name: "zztsn_both", properties: { title: text() }, timestamps: true, softDelete: true });
    expectTypeOf<Model<typeof both>["createdAt"]>().toEqualTypeOf<Date>();
    // A name only known as `string` adds no key, so an unknown property doesn't type-check.
    const names = { createdAt: "created_at", updatedAt: "updated_at" };
    const widened = orm.define({ name: "zztsn_wide", properties: { title: text() }, timestamps: names });
    // @ts-expect-error -- not a property of the model
    void ({} as Model<typeof widened>).nonexistent;
  });

  it("refuses a name that isn't a plain field name, one name for both, or the soft-delete marker's", () => {
    const orm = new RepositoryManager();
    expect(() => orm.define({ name: "zztsn_sd", properties: { title: text() }, timestamps: { updatedAt: "deletedAt" }, softDelete: true })).toThrow(/soft-delete marker/);
    expect(() => orm.define({ name: "zztsn_bad", properties: { title: text() }, timestamps: { createdAt: "a.b" } })).toThrow(/plain field name/);
    expect(() => orm.define({ name: "zztsn_same", properties: { title: text() }, timestamps: { createdAt: "at", updatedAt: "at" } })).toThrow(/can't share/);
  });
});
