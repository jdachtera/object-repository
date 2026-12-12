/**
 * A unique index holds for every value, also one IndexedDB can't use as a key — a boolean, or an array
 * holding a boolean, null or object — which IndexedDB leaves out of its index altogether. Such a key is
 * checked in the write transaction, in the batch's order, as every store writes it (L6). Every engine is
 * compared with the reference.
 */
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { array, boolean, embedded, text } from "../properties/factories.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("iun_");

async function outcome(write: () => Promise<unknown>): Promise<string> {
  try {
    await write();
    return "ok";
  } catch (error) {
    return /unique|duplicate|constraint/i.test(`${(error as Error).name} ${(error as Error).message}`) ? "refused" : String(error).slice(0, 80);
  }
}

const cases = [
  ["a boolean", "iun_bool", () => ({ v: boolean({ unique: true }), n: text() }), true, false],
  ["an array holding a boolean", "iun_arr", () => ({ v: array({ unique: true }), n: text() }), [1, true], [1, false]],
  ["an embedded object", "iun_emb", () => ({ v: embedded<{ a: number }>({ unique: true }), n: text() }), { a: 1 }, { a: 2 }]
] as const;

// Mongo refuses a unique index over an array() field by design (it indexes element by element).
const withoutMongo = { ...engines, list: engines.list.filter((engine) => engine.name !== "Mongo") };

describe("a unique index over values IndexedDB can't key", () => {
  for (const [label, model, props, value, other] of cases) {
    const on = model === "iun_arr" ? withoutMongo : engines;
    onEveryEngine(on, `${label}: a second record with the same value is refused, another value accepted`, async (backend: Backend) => {
      const orm = new RepositoryManager({ backend });
      const repo = orm.define({ name: model, properties: props() as never });
      await orm.ready();
      repo.save(repo.createInstance({ uuid: "1", v: value } as never));
      await repo.persist();
      repo.save(repo.createInstance({ uuid: "2", v: value } as never));
      const duplicate = await outcome(() => repo.persist());
      repo.save(repo.createInstance({ uuid: "3", v: other } as never));
      const distinct = await outcome(() => repo.persist());
      return { duplicate, distinct, count: await repo.all().count() };
    });
    onEveryEngine(on, `${label}: a value moved to a record after its holder gave it up in the same persist`, async (backend: Backend) => {
      const orm = new RepositoryManager({ backend });
      const repo = orm.define({ name: model, properties: props() as never });
      await orm.ready();
      repo.save(repo.createInstance({ uuid: "1", v: value } as never));
      repo.save(repo.createInstance({ uuid: "2", v: other } as never));
      await repo.persist();
      const one = (await repo.get("1"))!;
      const two = (await repo.get("2"))!;
      // In order: "1" gives `value` up, then "2" takes it — accepted; the reverse order is refused.
      (one as Record<string, unknown>).v = null;
      (two as Record<string, unknown>).v = value;
      repo.save(one).save(two);
      const inOrder = await outcome(() => repo.persist());
      const three = (await repo.get("1"))!;
      const four = (await repo.get("2"))!;
      (four as Record<string, unknown>).v = other;
      (three as Record<string, unknown>).v = value;
      repo.save(three).save(four);
      const reversed = await outcome(() => repo.persist());
      return { inOrder, reversed };
    });
  }
});
