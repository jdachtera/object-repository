/**
 * A persist that fails leaves nothing persisted — held to the in-memory reference on every engine
 * (src/testing/engines.testutil.ts), through `orm.transaction` and through a plain multi-record persist.
 *
 * MongoBackend flushed one ordered `bulkWrite` per collection with nothing to undo them: when a unique
 * index refused a write, every write queued before it had already landed (earlier collections, and
 * earlier records of the same collection), and `orm.transaction` re-threw over a half-written unit. It now
 * runs a multi-record flush in a multi-document transaction where the deployment supports one (a replica
 * set or a sharded cluster), and elsewhere puts back what the flush wrote when it fails.
 *
 * pg-mem is left out: it doesn't roll back a failed transaction at all (the osTicket fixture's README), a
 * limitation of the test engine that live Postgres doesn't share.
 */
import { expect, it } from "vitest";
import { useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("pat_");

const models = (orm: RepositoryManager) => ({
  parents: orm.define({ name: "pat_parents", properties: { name: text(), n: integer() } }),
  items: orm.define({ name: "pat_items", properties: { code: text({ unique: true }), n: integer() } })
});

/** What the store holds, read through a manager with nothing cached. */
const snapshot = async (backend: Backend) => {
  const { parents, items } = models(new RepositoryManager({ backend }));
  return {
    parents: (await parents.all().list()).map((row) => `${row.uuid}:${row.name}:${row.n}`).sort(),
    items: (await items.all().list()).map((row) => `${row.uuid}:${row.code}:${row.n}`).sort()
  };
};

const failure = async (write: () => Promise<unknown>): Promise<string> => {
  try {
    await write();
    return "committed";
  } catch {
    return "refused";
  }
};

const scenario = async (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const { parents, items } = models(orm);
  await orm.ready();
  parents.save(parents.createInstance({ uuid: "p1", name: "before", n: 1 }));
  parents.save(parents.createInstance({ uuid: "p2", name: "kept", n: 2 }));
  items.save(items.createInstance({ uuid: "i1", code: "x", n: 1 }));
  await parents.persist();
  const steps: Record<string, unknown> = {};

  // Another collection first, then a duplicate key.
  steps.crossCollection = await failure(() =>
    orm.transaction(async (tx) => {
      const p = tx.repository<typeof parents>("pat_parents");
      const i = tx.repository<typeof items>("pat_items");
      p.save(p.createInstance({ uuid: "p3", name: "new", n: 3 }));
      i.save(i.createInstance({ uuid: "i2", code: "x", n: 2 }));
    })
  );
  steps.afterCrossCollection = await snapshot(backend);

  // The same collection: a valid insert, then a duplicate key, then another valid insert.
  steps.sameCollection = await failure(() =>
    orm.transaction(async () => {
      items.save(items.createInstance({ uuid: "i3", code: "y", n: 3 }));
      items.save(items.createInstance({ uuid: "i4", code: "x", n: 4 }));
      items.save(items.createInstance({ uuid: "i5", code: "z", n: 5 }));
    })
  );
  steps.afterSameCollection = await snapshot(backend);

  // An update and a removal before the duplicate: both are put back as they were.
  const fresh = models(new RepositoryManager({ backend }));
  const p1 = (await fresh.parents.get("p1"))!;
  const p2 = (await fresh.parents.get("p2"))!;
  const i1 = (await fresh.items.get("i1"))!;
  steps.updateAndRemove = await failure(async () => {
    p1.name = "after";
    p1.n = 10;
    fresh.parents.save(p1);
    fresh.parents.remove(p2);
    i1.n = 100;
    fresh.items.save(i1);
    fresh.items.save(fresh.items.createInstance({ uuid: "i6", code: "x", n: 6 }));
    // A plain persist, no transaction: one flush is all or nothing just the same.
    await fresh.parents.persist();
  });
  steps.afterUpdateAndRemove = await snapshot(backend);

  // And a unit that succeeds still commits all of it.
  steps.committed = await failure(() =>
    orm.transaction(async (tx) => {
      const p = tx.repository<typeof parents>("pat_parents");
      const i = tx.repository<typeof items>("pat_items");
      p.save(p.createInstance({ uuid: "p4", name: "ok", n: 4 }));
      i.save(i.createInstance({ uuid: "i7", code: "w", n: 7 }));
      i.save(i.createInstance({ uuid: "i8", code: "v", n: 8 }));
    })
  );
  steps.afterCommitted = await snapshot(backend);
  return steps;
};

for (const engine of engines.list.filter((candidate) => candidate.name !== "Postgres (pg-mem)")) {
  it(`a failed persist leaves nothing persisted [${engine.name}]`, async (context) => {
    const backend = await engine.open();
    if (!backend) return context.skip();
    const expected = await scenario(engines.reference());
    expect(expected).toMatchObject({ crossCollection: "refused", sameCollection: "refused", updateAndRemove: "refused", committed: "committed" });
    expect(await scenario(backend)).toEqual(expected);
  }, 120_000);
}
