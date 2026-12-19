/**
 * Increment-and-return and sequences on every engine: `patch(…, { returning: true })` gives each of
 * many concurrent writers its own value, and `orm.sequence(name)` never hands out a number twice —
 * across managers (processes) on one store, inside transactions and in blocks.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { lte } from "../expressions/builders.js";
import { inc } from "./patch.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("seq_");

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const counters = orm.define({ name: "seq_counters", properties: { label: text(), n: integer() } });
  await orm.ready();
  counters.save(counters.createInstance({ uuid: "c", label: "c", n: 0 }));
  await counters.persist();

  // Ten concurrent increments, from two "processes": every one sees its own result.
  const other = new RepositoryManager({ backend }).define({ name: "seq_counters", properties: { label: text(), n: integer() } });
  const bumps = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? other : counters).patch("c", { n: inc(1) }, { returning: true })));
  const afters = bumps.map((b) => b!.after.n).sort((x, y) => x - y);
  const consistent = bumps.every((b) => b!.after.n === b!.before.n + 1);
  // A guard that fails, and a missing record: null, nothing written.
  const refused = await counters.patch("c", { n: inc(1) }, { where: lte("n", 3), returning: true });
  const missing = await counters.patch("nope", { n: inc(1) }, { returning: true });

  // Sequences: two managers drawing at once, blocks, a custom start and step, a rollback that keeps its number.
  const posts = orm.sequence("posts");
  const posts2 = new RepositoryManager({ backend }).sequence("posts");
  const before = await posts.current();
  const drawn = await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? posts2 : posts).next()));
  const block = await posts.reserve(3);
  const invoices = orm.sequence("invoices", { start: 1000, step: 10 });
  const inv = [await invoices.next(), await invoices.next()];
  const inTx = await orm
    .transaction(async () => {
      await posts.next();
      throw new Error("rollback");
    })
    .catch(() => posts.current());
  return {
    afters,
    consistent,
    stored: (await counters.all().list())[0]!.n,
    refused,
    missing,
    before,
    drawn: drawn.sort((x, y) => x - y),
    block,
    inv,
    inTx
  };
}

describe("increment-and-return and sequences", () => {
  onEveryEngine(engines, "hand out every value once", scenario, undefined, {
    "Postgres (pg-mem)": "pg-mem has no row locks: concurrent guarded updates all see the old row and all win (real Postgres locks it)"
  });

  it("the reference's answers", async () => {
    expect(await scenario(engines.reference())).toEqual({
      afters: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      consistent: true,
      stored: 10,
      refused: null,
      missing: null,
      before: null,
      drawn: [1, 2, 3, 4, 5, 6, 7, 8],
      block: [9, 10, 11],
      inv: [1000, 1010],
      inTx: 12
    });
  });

  it("refuses a bad name, step or count", () => {
    const orm = new RepositoryManager({ backend: engines.reference() });
    expect(() => orm.sequence("")).toThrow(TypeError);
    expect(() => orm.sequence("x", { step: 0 })).toThrow(RangeError);
    return expect(orm.sequence("x").reserve(0)).rejects.toThrow(RangeError);
  });
});
