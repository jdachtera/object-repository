/**
 * `bitAnd` / `bitOr` / `bitXor` and `hasFlags`: flags packed into an integer, over signed 64-bit
 * integers (truncated toward zero, null as 0), in filters, sorts and aggregates on every engine.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { float, integer, nullable } from "../properties/factories.js";
import { eq, hasFlags, not } from "./builders.js";
import { bitAnd, bitOr, bitXor, field } from "./values.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("bit_");
const ACTIVE = 1;
const PUBLIC = 2;
const ARCHIVED = 4;

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const topics = orm.define({ name: "bit_topics", properties: { flags: nullable(integer()), weight: float() } });
  await orm.ready();
  const rows: Array<[string, number | null, number]> = [
    ["a", ACTIVE | PUBLIC, 2.9],
    ["b", ACTIVE, -2.9],
    ["c", PUBLIC | ARCHIVED, 0],
    ["d", null, 7],
    ["e", 2 ** 40 + ACTIVE, 1] // past 32 bits
  ];
  for (const [uuid, flags, weight] of rows) topics.save(topics.createInstance({ uuid, flags, weight }));
  await topics.persist();
  const ids = async (q: ReturnType<typeof topics.all>) => (await q.sort("uuid").list()).map((t) => t.uuid);
  return {
    active: await ids(topics.all().filter(hasFlags("flags", ACTIVE))),
    activePublic: await ids(topics.all().filter(hasFlags("flags", ACTIVE | PUBLIC))),
    notArchived: await ids(topics.all().filter(not(hasFlags("flags", ARCHIVED)))),
    anyOf: await ids(topics.all().filter(eq(bitOr(bitAnd(field("flags"), PUBLIC | ARCHIVED), 0), PUBLIC | ARCHIVED))),
    xor: await ids(topics.all().filter(eq(bitXor(field("flags"), ACTIVE), PUBLIC))),
    // Truncated toward zero: 2.9 → 2, -2.9 → -2 (two's complement: -2 & 3 = 2).
    truncated: await ids(topics.all().filter(eq(bitAnd(field("weight"), 3), 2))),
    high: await ids(topics.all().filter(eq(bitAnd(field("flags"), 2 ** 40), 2 ** 40))),
    sorted: (await topics.all().sort(bitAnd(field("flags"), PUBLIC), { descending: true }).sort("uuid").list()).map((t) => t.uuid),
    total: (await topics.all().aggregate((a) => ({ n: a.sum(bitAnd(field("flags"), ACTIVE)) }))).n
  };
}

describe("bitwise flags", () => {
  onEveryEngine(engines, "filter, sort and reduce by bits", scenario);

  it("the reference's answers", async () => {
    expect(await scenario(engines.reference())).toEqual({
      active: ["a", "b", "e"],
      activePublic: ["a"],
      notArchived: ["a", "b", "d", "e"],
      anyOf: ["c"],
      xor: ["a"],
      truncated: ["a", "b"],
      high: ["e"],
      sorted: ["a", "c", "b", "d", "e"],
      total: 3
    });
  });
});
