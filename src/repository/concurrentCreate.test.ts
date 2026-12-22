/**
 * `create()` and `persist()` called at once on one manager. Each flush takes the whole write queue, so
 * the second of two used to find nothing left: a `create()` whose record another flush carried
 * resolved `{ inserted: false }` though it was stored, one whose batch another create's conflict
 * refused resolved the same without being stored, and a `persist()` resolved before its writes were.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text } from "../properties/factories.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { useEngines, onEveryEngine, withReplicaSet } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("ccr_");
withReplicaSet(engines);

const outcome = (settled: PromiseSettledResult<{ inserted: boolean }>) =>
  settled.status === "fulfilled" ? settled.value.inserted : settled.reason instanceof UniqueConstraintError ? "unique" : String(settled.reason);

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "ccr_items", properties: { label: text() } });
  await orm.ready();
  const stored = async () => {
    const fresh = new RepositoryManager({ backend }).define({ name: "ccr_items", properties: { label: text() } });
    return (await fresh.all().sort("uuid").list()).map((item) => [item.uuid, item.label]);
  };

  const distinct = (await Promise.allSettled([items.create({ uuid: "a1", label: "a" }), items.create({ uuid: "a2", label: "b" })])).map(outcome);
  const sameFail = (await Promise.allSettled([items.create({ uuid: "b1", label: "first" }), items.create({ uuid: "b1", label: "second" })])).map(outcome);
  const sameIgnore = (
    await Promise.allSettled([
      items.create({ uuid: "c1", label: "first" }, { onConflict: "ignore" }),
      items.create({ uuid: "c1", label: "second" }, { onConflict: "ignore" })
    ])
  ).map(outcome);
  // One create's conflict doesn't take another's insert with it.
  const beside = (await Promise.allSettled([items.create({ uuid: "a1", label: "dup" }), items.create({ uuid: "d1", label: "ok" })])).map(outcome);
  const inMap = [items.get("a2") !== undefined, items.get("d1") !== undefined];

  // Two persists at once: each resolves once what it was asked to write is stored.
  items.save(items.createInstance({ uuid: "e1", label: "one" }));
  const first = items.persist();
  items.save(items.createInstance({ uuid: "e2", label: "two" }));
  const second = items.persist().then(stored);
  await first;
  const afterSecond = (await second).some(([uuid]) => uuid === "e2");

  return { distinct, sameFail, sameIgnore, beside, inMap, afterSecond, stored: await stored() };
}

describe("concurrent create() and persist() on one manager", () => {
  it("each create gets its own outcome, and persist waits for its writes (reference)", async () => {
    expect(await scenario(new InMemoryBackend())).toEqual({
      distinct: [true, true],
      sameFail: [true, "unique"],
      sameIgnore: [true, false],
      beside: ["unique", true],
      inMap: [true, true],
      afterSecond: true,
      stored: [
        ["a1", "a"],
        ["a2", "b"],
        ["b1", "first"],
        ["c1", "first"],
        ["d1", "ok"],
        ["e1", "one"],
        ["e2", "two"]
      ]
    });
  });
  onEveryEngine(engines, "the same on every engine", scenario);
});

/** Two managers create a record of the same uuid at once, as two processes do: who is told that it was stored, and what is. */
async function race(backend: Backend, onConflict: "fail" | "ignore") {
  const properties = { label: text() };
  const [one, two] = [0, 1].map(() => new RepositoryManager({ backend }).define({ name: "ccr_race", properties }));
  await one!.all().list();
  const seen = new Set<string>();
  for (let i = 0; i < 20; i++) {
    const uuid = `r${i}`;
    // Each has another write beside it, which stands or falls with it.
    const create = async (items: NonNullable<typeof one>, label: string) => {
      const beside = i % 2 ? [items.queueCreate({ uuid: `${uuid}-${label}`, label })] : [];
      if (!beside.length) return items.create({ uuid, label }, { onConflict });
      items.queueCreate({ uuid, label }, { onConflict });
      await items.persist();
      return { inserted: (await items.get(uuid))?.label === label };
    };
    const told = (await Promise.allSettled([create(one!, "one"), create(two!, "two")])).map(outcome);
    const rows = await new RepositoryManager({ backend }).define({ name: "ccr_race", properties }).all().list();
    const winner = rows.find((row) => row.uuid === uuid)?.label;
    const besides = rows.filter((row) => row.uuid.startsWith(`${uuid}-`)).length;
    const right = winner === "one" ? told[0] === true && told[1] !== true : told[1] === true && told[0] !== true;
    const loser = told.find((answer) => answer !== true);
    seen.add(`${right ? "the one stored" : `${winner} of ${told.join()}`}, the other ${loser}, ${i % 2 ? besides : "-"} beside`);
  }
  return [...seen].sort();
}

describe("create() of one uuid by two managers at once", () => {
  onEveryEngine(engines, "stores one and refuses the other", (backend) => race(backend, "fail"));
  onEveryEngine(engines, "stores one and tells the other it gave way", (backend) => race(backend, "ignore"), 120_000, {
    "Postgres (pg-mem)": "pg-mem's RETURNING answers for a row that ON CONFLICT DO NOTHING left out"
  });
});
