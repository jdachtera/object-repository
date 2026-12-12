/**
 * A persist is held to its unique indexes as every store writes it: saves in the order they were queued,
 * each against the records as the saves before it left them, and removals after all of them. So a save
 * may take a value an earlier save gave up, but a swap, a shift in the wrong order, or a removal freeing a
 * value for a save in the same persist is refused — by the reference too, which used to check only the
 * batch's end state (MIG-2). Every engine is compared with the reference, and the reference's answers are
 * pinned.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
const engines = useEngines("rubo_");
type Step = ["set", string, string] | ["new", string, string] | ["del", string];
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
  takeThenMoveAway: [["set", "b", "1"], ["set", "a", "9"]]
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
      takeThenMoveAway: "refused"
    });
  });
});
