/**
 * `RewritingBackend`: a write computed from the record as it stands when it is written, queued and flushed like any
 * other. That nothing gets in between is held in migrations/liveEdits.test.ts, by the passes that use it.
 */
import { expect } from "vitest";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { isRewriting, isSchemaAware, type Backend, type ChangeEvent, type Rewritten } from "../core/Backend.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";

const ctx = SYSTEM_CONTEXT;
const MODEL = "rw_items";
const engines = useEngines("rw_");

async function open(backend: Backend) {
  if (!isRewriting(backend) || !isSchemaAware(backend)) throw new Error("not a rewriting backend");
  await backend.registerModel(MODEL, [], [{ name: "n", type: "integer" }, { name: "name", type: "text" }]);
  for (const [i, uuid] of ["a", "b", "c", "d"].entries()) backend.save(MODEL, { uuid, n: i, name: "x", tags: [i] }, ctx);
  await backend.persist(ctx);
  const called: JsonObject[] = [];
  const queue = (uuid: string, change: (stored: JsonObject) => Rewritten) =>
    backend.queueRewrite(MODEL, uuid, (stored) => {
      called.push(structuredClone(stored));
      return change(stored);
    }, ctx);
  const rows = async () => (await backend.query({ model: MODEL, where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx));
  return { queue, called, rows };
}

onEveryEngine(engines, "a rewrite saves, removes or leaves the record it is handed, and is reported as the write it was", async (backend) => {
  const { queue, called, rows } = await open(backend);
  const events: ChangeEvent[] = [];
  backend.changes((event) => events.push(event), ctx);
  queue("a", (stored) => ({ save: { ...stored, n: 10 }, dirty: ["n"] }));
  queue("b", () => ({ remove: true }));
  queue("c", () => null);
  queue("d", ({ name: _name, ...stored }) => ({ save: { ...stored, tags: [...(stored.tags as number[]), 9] } })); // no hint: the whole record
  queue("missing", () => ({ save: { uuid: "missing" } }));
  backend.save(MODEL, { uuid: "e", n: 5 }, ctx);
  expect(called).toEqual([]); // not before the persist
  const { saved, removed } = await backend.persist(ctx);
  return {
    called,
    saved: saved.map(({ record }) => record),
    removed: removed.map(({ record }) => record.uuid),
    events: events.map(({ kind, uuid, record }) => [kind, uuid, record?.n ?? null]).sort(), // (Mongo flushes the rewrites first, in a step of their own)
    rows: await rows()
  };
});

onEveryEngine(engines, "a rewrite is dropped, taken and put back with the rest of the queue", async (backend) => {
  const { queue, called, rows } = await open(backend);
  const raise = (stored: JsonObject): Rewritten => ({ save: { ...stored, n: Number(stored.n) + 100 }, dirty: ["n"] });
  queue("a", raise);
  backend.discardPending!();
  await backend.persist(ctx);
  queue("b", raise);
  const taken = backend.takePending!()!;
  await backend.persist(ctx);
  expect(called).toEqual([]);
  backend.restorePending!(taken);
  await backend.persist(ctx);
  return (await rows()).map(({ uuid, n }) => [uuid, n]);
});

onEveryEngine(engines, "a rewrite that throws fails the persist, and nothing of it is written", async (backend) => {
  const { queue, rows } = await open(backend);
  queue("a", (stored) => ({ save: { ...stored, n: 10 }, dirty: ["n"] }));
  queue("b", () => {
    throw new Error("no such value");
  });
  await expect(backend.persist(ctx)).rejects.toThrow("no such value");
  await backend.persist(ctx);
  return (await rows()).map(({ uuid, n }) => [uuid, n]);
});
