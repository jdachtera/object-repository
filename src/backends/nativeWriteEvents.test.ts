/**
 * Every write announces itself on the backend's change feed, held to the in-memory reference on every
 * engine (src/testing/engines.testutil.ts): a `saved` event per record written, carrying the record as
 * stored, so a live query re-runs and any other manager on the same backend stops serving its cache.
 *
 * SQLite's and Mongo's native `patch`, `patchMany` (`patchWhere`, a conditional `patch`) and `upsert`
 * emit the record each wrote, read back after the write (SQLite `RETURNING`, Mongo by key); the engines
 * without native writes emit through `persist()`.
 */
import { expect, vi } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { liveQuery } from "../repository/liveQuery.js";
import { integer, text } from "../properties/factories.js";
import { eq, gt } from "../expressions/index.js";
import { inc } from "../repository/patch.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("nwe_");

const define = (orm: RepositoryManager) => orm.define({ name: "nwe_items", properties: { tag: text(), n: integer() } });

onEveryEngine(engines, "patch, patchWhere, a conditional patch and upsert notify live queries and other managers", async (backend: Backend) => {
  const a = new RepositoryManager({ backend });
  const items = define(a);
  await a.ready();
  for (const [uuid, tag] of [["a", "x"], ["b", "x"], ["c", "z"]]) items.save(items.createInstance({ uuid, tag, n: 0 }));
  await items.persist();

  // A second manager on the same store, its result cache primed; and a live query over it.
  const b = new RepositoryManager({ backend });
  const other = define(b);
  await other.all().list();
  const live = liveQuery(other.all().filter(gt("n", 0)));
  const stop = live.subscribe(() => {});

  // What each write announced: the tag and value of every record it reported, in order of the tags.
  let events: string[] = [];
  const unsubscribe = backend.changes((event) => {
    if (event.model === "nwe_items") events.push(`${event.kind}:${event.record?.tag}:${event.record?.n}`);
  }, SYSTEM_CONTEXT);
  // The store's truth, through a manager with nothing cached.
  const truth = async () => (await define(new RepositoryManager({ backend })).all().list()).map((row) => `${row.tag}:${row.n}`).sort();
  const seen = async () => {
    const expected = await truth();
    const positive = expected.filter((row) => !row.endsWith(":0"));
    await vi.waitFor(() => expect((live.getSnapshot().data ?? []).map((row) => `${row.tag}:${row.n}`).sort()).toEqual(positive), { timeout: 5000 });
    const step = { events: events.sort(), cached: (await other.all().list()).map((row) => `${row.tag}:${row.n}`).sort(), count: await other.all().filter(gt("n", 0)).count() };
    expect(step.cached).toEqual(expected);
    events = [];
    return step;
  };

  try {
    await vi.waitFor(() => expect(live.getSnapshot().loading).toBe(false));
    const steps: Record<string, unknown> = {};
    await items.patch("a", { n: 5 });
    steps.patch = await seen();
    await items.patch("a", { n: inc(1) });
    steps.inc = await seen();
    steps.patchWhereCount = await items.patchWhere(eq("tag", "x"), { n: 7 });
    steps.patchWhere = await seen();
    steps.guarded = (await items.patch("c", { n: 9 }, { where: eq("n", 0) }))?.n;
    steps.guardedStep = await seen();
    steps.refused = await items.patch("c", { n: 1 }, { where: eq("n", 0) }); // c is 9 now: nothing written, nothing announced
    steps.refusedStep = await seen();
    steps.upsertInsert = (await items.upsert(eq("tag", "y"), { set: { n: 11 }, setOnInsert: { tag: "y" } })).n;
    steps.upsertInsertStep = await seen();
    steps.upsertUpdate = (await items.upsert(eq("tag", "y"), { set: { n: 12 } })).n;
    steps.upsertUpdateStep = await seen();
    // A write that moves a record out of the filter it was matched by is announced too.
    steps.patchWhereOut = await items.patchWhere(eq("tag", "x"), { tag: "w", n: 0 });
    steps.patchWhereOutStep = await seen();
    return steps;
  } finally {
    stop();
    unsubscribe();
  }
});

onEveryEngine(engines, "a flush, and a transaction that is stored, tell of each record once, as they have left it", async (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const items = define(orm);
  await orm.ready();
  for (const uuid of ["a", "b", "c", "d"]) items.save(items.createInstance({ uuid, tag: uuid, n: 0 }));
  await items.persist();
  let events: string[] = [];
  const unsubscribe = backend.changes(({ kind, uuid, record }) => void events.push(`${kind} ${uuid} ${record?.tag} ${record?.n}`), SYSTEM_CONTEXT);
  const told = () => events.splice(0).sort();
  try {
    // Of two callers, each with the other field as it was when it read the record.
    backend.save("nwe_items", { uuid: "a", tag: "new", n: 0 }, SYSTEM_CONTEXT, ["tag"]);
    backend.save("nwe_items", { uuid: "b", tag: "in between", n: 0 }, SYSTEM_CONTEXT, ["tag"]);
    backend.save("nwe_items", { uuid: "a", tag: "a", n: 1 }, SYSTEM_CONTEXT, ["n"]);
    backend.remove("nwe_items", { uuid: "b" }, SYSTEM_CONTEXT);
    await backend.persist(SYSTEM_CONTEXT);
    expect(told()).toEqual(["removed b undefined undefined", "saved a new 1"]);
    await orm.transaction(async (tx) => {
      const own = tx.repository<typeof items>("nwe_items");
      const [a, d] = [(await own.get("a"))!, (await own.get("d"))!];
      a.tag = "saved";
      await own.save(a).persist();
      await own.patch("a", { n: inc(1) });
      a.tag = "saved again";
      await own.save(a).persist();
      await own.patch("d", { n: 5 });
      await own.remove(d).persist();
      await own.patch("c", { n: 6 });
      await own.removeWhere(eq("uuid", "c"));
      await own.create({ uuid: "c", tag: "made again", n: 7 });
    });
    expect(told()).toEqual(["removed d undefined undefined", "saved a saved again 2", "saved c made again 7"]);
  } finally {
    unsubscribe();
    orm.dispose();
  }
});
