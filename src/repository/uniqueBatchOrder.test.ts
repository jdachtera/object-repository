/**
 * A persist is held to its unique indexes as every store writes it: saves in the order they were queued,
 * each against the records as the saves before it left them, and removals after all of them. So a save
 * may take a value an earlier save gave up, but a swap, a shift in the wrong order, or a removal freeing a
 * value for a save in the same persist is refused, by the reference too, not only checked against the
 * batch's end state. Every engine is compared with the reference, and the reference's answers are
 * pinned.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { gt } from "../expressions/builders.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { useEngines, onEveryEngine, withD1 } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
const engines = useEngines("rubo_");
withD1(engines);
type Step = ["set", string, string] | ["new", string, string] | ["create", string, string] | ["del", string];
async function run(b: Backend, steps: Step[]) {
  const orm = new RepositoryManager({ backend: b });
  const r = orm.define({ name: "rubo_items", properties: { k: text() }, indexes: [{ name: "k", fields: ["k"], unique: true }] });
  await orm.ready();
  for (const u of await r.all().listUuids()) r.remove((await r.get(u))!);
  await r.persist();
  r.save(r.createInstance({ uuid: "a", k: "1" })); r.save(r.createInstance({ uuid: "b", k: "2" })); await r.persist();
  for (const s of steps) {
    if (s[0] === "set") { const x = (await r.get(s[1]))!; x.k = s[2]; r.save(x); }
    else if (s[0] === "new") r.save(r.createInstance({ uuid: s[1], k: s[2] }));
    else if (s[0] === "create") r.queueCreate({ uuid: s[1], k: s[2] });
    else r.remove((await r.get(s[1]))!);
  }
  try { await r.persist(); } catch (e) { return "refused"; }
  const fresh = new RepositoryManager({ backend: b }).define({ name: "rubo_items", properties: { k: text() } });
  return (await fresh.all().list()).map((x) => `${x.uuid}=${x.k}`).sort().join(",");
}
const cases: Record<string, Step[]> = {
  swap: [["set", "a", "2"], ["set", "b", "1"]],
  shiftForward: [["set", "a", "2"], ["set", "b", "3"]],
  shiftBackward: [["set", "b", "3"], ["set", "a", "2"]],
  removeThenReuse: [["del", "a"], ["new", "c", "1"]],
  reuseThenRemove: [["new", "c", "1"], ["del", "a"]],
  moveAwayThenReuse: [["set", "a", "9"], ["new", "c", "1"]],
  reuseThenMoveAway: [["new", "c", "1"], ["set", "a", "9"]],
  moveAwayThenTake: [["set", "a", "9"], ["set", "b", "1"]],
  takeThenMoveAway: [["set", "b", "1"], ["set", "a", "9"]],
  moveAwayThenCreate: [["set", "a", "9"], ["create", "c", "1"]],
  createThenMoveAway: [["create", "c", "1"], ["set", "a", "9"]],
  // One record saved more than once: each of its saves in its place, for what the others take in between.
  moveAwayAndOn: [["set", "a", "9"], ["new", "c", "1"], ["set", "a", "5"]],
  swapThroughAThird: [["set", "a", "9"], ["set", "b", "1"], ["set", "a", "2"]],
  moveAwayAndStay: [["set", "a", "9"], ["new", "c", "1"], ["set", "a", "9"]],
  moveAwayAndBack: [["set", "a", "9"], ["new", "c", "1"], ["set", "a", "1"]],
  passThroughATakenOne: [["set", "a", "2"], ["set", "a", "9"]],
  createAndMoveOn: [["create", "c", "8"], ["set", "c", "9"], ["create", "d", "8"]],
  round: [["set", "a", "9"], ["set", "b", "1"], ["set", "a", "2"], ["set", "b", "9"], ["set", "a", "1"], ["set", "b", "2"]]
};
describe("a persist that moves unique values", () => {
  for (const [name, steps] of Object.entries(cases)) onEveryEngine(engines, name, (b) => run(b, steps));

  it("the reference refuses what a store refuses", async () => {
    const outcomes: Record<string, string> = {};
    for (const [name, steps] of Object.entries(cases)) outcomes[name] = await run(engines.reference(), steps);
    expect(outcomes).toEqual({
      swap: "refused",
      shiftForward: "refused",
      shiftBackward: "a=2,b=3",
      removeThenReuse: "refused",
      reuseThenRemove: "refused",
      moveAwayThenReuse: "a=9,b=2,c=1",
      reuseThenMoveAway: "refused",
      moveAwayThenTake: "a=9,b=1",
      takeThenMoveAway: "refused",
      moveAwayThenCreate: "a=9,b=2,c=1",
      createThenMoveAway: "refused",
      moveAwayAndOn: "a=5,b=2,c=1",
      swapThroughAThird: "a=2,b=1",
      moveAwayAndStay: "a=9,b=2,c=1",
      moveAwayAndBack: "refused",
      passThroughATakenOne: "refused",
      createAndMoveOn: "a=1,b=2,c=9,d=8",
      round: "a=1,b=2"
    });
  });
});

describe("a persist that saves records again and again", () => {
  type Row = { uuid: string; k?: string; n?: number };
  onEveryEngine(engines, "stores the last of each, and reports it last", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const items = orm.define({ name: "rubo_items", properties: { k: text(), n: integer() }, indexes: [{ name: "k", fields: ["k"], unique: true, where: gt("n", 0) }] });
    await orm.ready();
    const rows = Array.from({ length: 6 }, (_, i) => items.createInstance({ uuid: `r${i}`, k: `k${i}`, n: i % 3 }));
    for (const row of rows) items.save(row);
    await items.persist();
    const told = new Map<string, unknown>();
    const stop = backend.changes((event) => void told.set(event.uuid, [event.record?.k, event.record?.n]), SYSTEM_CONTEXT);
    let seed = 11;
    const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    const outcomes: string[] = [];
    for (let round = 0; round < 40; round++) {
      const steps = 2 + random(9);
      for (let i = 0; i < steps; i++) {
        const row = (await items.get(`r${random(6)}`))!;
        if (random(3)) row.k = `k${random(8)}`;
        else row.n = random(3);
        items.save(row);
      }
      outcomes.push(await items.persist().then(() => "stored", () => "refused"));
    }
    stop();
    const stored = (await new RepositoryManager({ backend }).define({ name: "rubo_items", properties: { k: text(), n: integer() } }).all().sort("uuid").list()) as Row[];
    for (const row of stored) if (told.has(row.uuid)) expect([row.uuid, told.get(row.uuid)]).toEqual([row.uuid, [row.k, row.n]]);
    expect(new Set(outcomes)).toEqual(new Set(["stored", "refused"]));
    return { outcomes, stored: stored.map(({ uuid, k, n }) => [uuid, k, n]) };
  }, 120_000, { "Postgres (pg-mem)": "it keeps the writes of a transaction it rolls back" });
});

describe("the unique values a persist leaves behind", () => {
  const define = async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const items = orm.define({ name: "rubo_items", properties: { k: text() }, indexes: [{ name: "k", fields: ["k"], unique: true }] });
    await orm.ready();
    const put = (uuid: string, k: string) => void items.save(items.createInstance({ uuid, k }));
    const persist = (error = false) => items.persist().then(() => "stored", (failure: Error) => (error ? failure.name : "refused"));
    const stored = async () => {
      const fresh = new RepositoryManager({ backend }).define({ name: "rubo_items", properties: { k: text() } });
      return (await fresh.all().list()).map((x) => `${x.uuid}=${x.k}`).sort().join(",");
    };
    return { orm, items, put, persist, stored };
  };

  onEveryEngine(engines, "are those of its last save of a record, and none of a record it saved and removed", async (backend) => {
    const { items, put, persist, stored } = await define(backend);
    put("a", "1");
    put("a", "2");
    const saves = [await persist()];
    put("b", "1");
    saves.push(await persist());
    put("c", "3");
    await persist();
    const c = (await items.get("c"))!;
    c.k = "4";
    items.save(c);
    items.remove(c);
    saves.push(await persist());
    for (const [uuid, k] of [["d", "3"], ["e", "4"], ["f", "2"]] as const) {
      put(uuid, k);
      saves.push(await persist());
    }
    return { saves, stored: await stored() };
  });

  // Mongo without transactions undoes what of a refused persist it has written: one record's old value may be
  // held by another by then.
  const refused: Record<string, Array<[string, string]>> = {
    "a value given up and taken by a new record": [["a", "9"], ["n", "1"]],
    "values passed on from record to record": [["c", "9"], ["b", "3"], ["a", "2"], ["n", "1"]],
    "values passed on by a record written twice": [["a", "8"], ["b", "1"], ["a", "9"], ["n", "2"]],
    "a swap through a third value": [["a", "9"], ["b", "1"], ["a", "2"]]
  };
  for (const [name, writes] of Object.entries(refused)) {
    onEveryEngine(engines, `are the ones before it, where it is refused: ${name}`, async (backend) => {
      const { orm, items, put, persist, stored } = await define(backend);
      for (const [uuid, k] of [["a", "1"], ["b", "2"], ["c", "3"], ["z", "7"]] as const) put(uuid, k);
      await persist();
      const outcome = await orm
        .transaction(async (tx) => {
          const inside = tx.repository<typeof items>("rubo_items");
          for (const [uuid, k] of [...writes, ["y", "7"]]) {
            inside.save(inside.createInstance({ uuid, k }));
            await inside.persist();
          }
        })
        .then(() => "stored", (error: Error) => error.name);
      put("a", "1"); // and what each holds is known to be its own
      return { outcome, stored: await stored(), again: await persist(true) };
    }, 120_000, { "Postgres (pg-mem)": "it keeps the writes of a transaction it rolls back" });
  }
});
