/**
 * `removeWhere(filter)` removes every matching record on every engine and resolves how many; on a
 * soft-delete model it stamps the marker unless `{ hard: true }`.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text, integer, relationToOne } from "../properties/factories.js";
import { and, eq, lt, gte } from "../expressions/builders.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("rmw_");

function define(orm: RepositoryManager) {
  const owners = orm.define({ name: "rmw_owner", properties: { name: text() } });
  const items = orm.define({ name: "rmw_item", properties: { n: integer(), tag: text(), owner: relationToOne({ model: "rmw_owner" }) } });
  const notes = orm.define({ name: "rmw_note", properties: { n: integer() }, softDelete: true });
  return { owners, items, notes };
}

async function seed(m: ReturnType<typeof define>) {
  const ann = m.owners.createInstance({ uuid: "ann", name: "Ann" });
  const bob = m.owners.createInstance({ uuid: "bob", name: "Bob" });
  m.owners.save(ann).save(bob);
  for (let i = 0; i < 6; i++) m.items.save(m.items.createInstance({ uuid: `i${i}`, n: i, tag: i % 2 ? "odd" : "even", owner: i < 3 ? ann : bob }));
  for (let i = 0; i < 4; i++) m.notes.save(m.notes.createInstance({ uuid: `n${i}`, n: i }));
  await m.items.persist();
}

describe("removeWhere()", () => {
  it("evicts the removed records from the cache", async () => {
    const m = define(new RepositoryManager());
    await seed(m);
    const held = (await m.items.get("i0"))!;
    expect(await m.items.removeWhere(lt("n", 2))).toBe(2);
    expect(await m.items.get(held.uuid)).toBeNull();
    expect(await m.items.removeWhere(eq("tag", "nothing"))).toBe(0);
  });

  it("counts only its own removals, not removes queued earlier", async () => {
    const m = define(new RepositoryManager());
    await seed(m);
    m.items.remove((await m.items.get("i5"))!); // queued, not persisted
    expect(await m.items.removeWhere(eq("n", 4))).toBe(1);
    expect((await m.items.all().list()).map((i) => i.uuid).sort()).toEqual(["i0", "i1", "i2", "i3"]);
  });

  onEveryEngine(engines, "removes what matches, through relation filters, and soft-deletes on a soft-delete model", async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const m = define(orm);
    await orm.ready();
    await seed(m);
    const plain = await m.items.removeWhere(and(eq("tag", "odd"), gte("n", 2)));
    const byRelation = await m.items.removeWhere(eq("owner.name", "Ann"));
    const left = (await m.items.all().sort("n").list()).map((i) => i.uuid);
    const soft = await m.notes.removeWhere(lt("n", 2));
    const again = await m.notes.removeWhere(lt("n", 2)); // already soft-deleted: nothing more to stamp
    const live = (await m.notes.all().sort("n").list()).map((n) => n.uuid);
    const withDeleted = (await m.notes.all().includeDeleted().sort("n").list()).map((n) => n.uuid);
    const hard = await m.notes.removeWhere(lt("n", 3), { hard: true });
    const afterHard = (await m.notes.all().includeDeleted().sort("n").list()).map((n) => n.uuid);
    return { plain, byRelation, left, soft, again, live, withDeleted, hard, afterHard };
  });

  it("on the reference: what every engine is held to", async () => {
    const m = define(new RepositoryManager());
    await seed(m);
    expect(await m.items.removeWhere(and(eq("tag", "odd"), gte("n", 2)))).toBe(2); // i3, i5
    expect(await m.items.removeWhere(eq("owner.name", "Ann"))).toBe(3); // i0, i1, i2
    expect((await m.items.all().list()).map((i) => i.uuid)).toEqual(["i4"]);
    expect(await m.notes.removeWhere(lt("n", 2))).toBe(2);
    expect(await m.notes.removeWhere(lt("n", 2))).toBe(0);
    expect(await m.notes.removeWhere(lt("n", 3), { hard: true })).toBe(3);
    expect((await m.notes.all().includeDeleted().list()).map((n) => n.uuid)).toEqual(["n3"]);
  });
});
