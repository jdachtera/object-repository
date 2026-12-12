/**
 * `orm.transaction` holds what its `tx` scope writes until it ends, and keeps it apart from every other
 * transaction in flight — on every engine.
 *
 * On a backend without interactive transactions (in-memory, IndexedDB, SQLite, Mongo) the manager used
 * to run the callback against the backend's one shared write queue, then flush or discard that whole
 * queue. So a `persist()` through `tx.repository()` mid-callback committed at once and survived the
 * throw that followed (Magento's submitQuote places the order, then payment fails); a transaction that
 * threw discarded a concurrent one's writes, which then resolved having stored nothing; and one that
 * committed stored another's half-done writes, kept although that one then threw (two Gitea requests at
 * once). Transactions ending out of order also left the manager stuck in transaction mode, refusing
 * every later `patch()`.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PolicyBackend, PolicyError } from "../backends/decorators/PolicyBackend.js";
import { text, integer } from "../properties/factories.js";
import { inc } from "./patch.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("ti_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];
/** pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation), so a rollback can't be checked on it. */
const rollsBack = (engine: Engine) => engine.name !== "Postgres (pg-mem)";

const defineOrders = (orm: RepositoryManager) => orm.define({ name: "ti_orders", properties: { ref: text(), qty: integer() } });

async function boot(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const orders = defineOrders(orm);
  await orm.ready();
  return { orm, orders };
}

/** What a fresh manager over the same store reads — the store itself, no caches. */
async function stored(backend: Backend): Promise<string[]> {
  return (await defineOrders(new RepositoryManager({ backend })).all().list()).map((o) => o.uuid).sort();
}

/**
 * Two transactions at once: A queues its write, then waits; B queues its own and ends (fails, or
 * commits) while A is still open; then A ends the other way. With `managers: 2`, each runs on a manager
 * of its own over the one backend (a manager per request).
 */
async function interleaved(backend: Backend, aFails: boolean, managers: 1 | 2): Promise<{ a: string; b: string; stored: string[] }> {
  const first = await boot(backend);
  const second = managers === 2 ? await boot(backend) : first;
  let releaseA!: () => void;
  const gateA = new Promise<void>((resolve) => (releaseA = resolve));
  const a = first.orm.transaction(async (tx) => {
    const orders = tx.repository<typeof first.orders>("ti_orders");
    orders.save(orders.createInstance({ uuid: "A", ref: "from A", qty: 1 }));
    await orders.persist(); // held with the transaction, not flushed
    await gateA;
    if (aFails) throw new Error("A fails");
  });
  const b = second.orm.transaction(async (tx) => {
    const orders = tx.repository<typeof second.orders>("ti_orders");
    orders.save(orders.createInstance({ uuid: "B", ref: "from B", qty: 1 }));
    if (!aFails) throw new Error("B fails");
  });
  const bOutcome = await b.then(
    () => "committed",
    () => "rolled back"
  );
  releaseA();
  const aOutcome = await a.then(
    () => "committed",
    () => "rolled back"
  );
  return { a: aOutcome, b: bOutcome, stored: await stored(backend) };
}

describe("orm.transaction: held writes and isolation between transactions", () => {
  for (const engine of every) {
    describe(engine.name, () => {
      const open = async (skip: () => void): Promise<Backend> => {
        const backend = await engine.open();
        if (!backend) skip();
        return backend!;
      };

      it.skipIf(!rollsBack(engine))("a persist() through the tx scope is rolled back when the callback then throws", async (context) => {
        const backend = await open(() => context.skip());
        const { orm, orders } = await boot(backend);
        await expect(
          orm.transaction(async (tx) => {
            const scoped = tx.repository<typeof orders>("ti_orders");
            scoped.save(scoped.createInstance({ uuid: "o1", ref: "000000001", qty: 1 }));
            await scoped.persist();
            throw new Error("payment declined");
          })
        ).rejects.toThrow("payment declined");
        expect(await stored(backend)).toEqual([]);
        expect(await orders.all().count()).toBe(0);
        await orders.persist(); // nothing left queued for a later flush to commit
        expect(await stored(backend)).toEqual([]);
      });

      it("a persist() through the tx scope commits with the transaction", async (context) => {
        const backend = await open(() => context.skip());
        const { orm, orders } = await boot(backend);
        const result = await orm.transaction(async (tx) => {
          const scoped = tx.repository<typeof orders>("ti_orders");
          scoped.save(scoped.createInstance({ uuid: "o1", ref: "000000001", qty: 1 }));
          await scoped.persist();
          scoped.save(scoped.createInstance({ uuid: "o2", ref: "000000002", qty: 2 }));
          return "placed";
        });
        expect(result).toBe("placed");
        expect(await stored(backend)).toEqual(["o1", "o2"]);
        expect(await orders.all().count()).toBe(2);
      });

      for (const managers of [1, 2] as const) {
        it(`a failing transaction leaves a concurrent one's writes alone (${managers} manager${managers === 2 ? "s" : ""})`, async (context) => {
          const backend = await open(() => context.skip());
          expect(await interleaved(backend, false, managers)).toEqual({ a: "committed", b: "rolled back", stored: ["A"] });
        });

        it.skipIf(!rollsBack(engine))(`a committing transaction doesn't store a concurrent one's writes (${managers} manager${managers === 2 ? "s" : ""})`, async (context) => {
          const backend = await open(() => context.skip());
          expect(await interleaved(backend, true, managers)).toEqual({ a: "rolled back", b: "committed", stored: ["B"] });
        });
      }

      it("transactions that end out of order leave the manager out of transaction mode", async (context) => {
        const backend = await open(() => context.skip());
        const { orm, orders } = await boot(backend);
        orders.save(orders.createInstance({ uuid: "o1", ref: "x", qty: 0 }));
        await orders.persist();
        let releaseA: (() => void) | undefined;
        let releaseB: (() => void) | undefined;
        const a = orm.transaction(() => new Promise<void>((resolve) => (releaseA = resolve)));
        const b = orm.transaction(() => new Promise<void>((resolve) => (releaseB = resolve)));
        while (!releaseA || !releaseB) await new Promise((resolve) => setTimeout(resolve, 5)); // both callbacks running
        releaseA!();
        await a; // the first to start ends first
        releaseB!();
        await b;
        await orders.patch("o1", { qty: inc(1) }); // outside any transaction: not refused
        expect((await orders.get("o1"))!.qty).toBe(1);
      });
    });
  }
});

describe("orm.transaction on a write-batching backend", () => {
  it("the outer repositories' writes inside the callback commit with it, or are discarded with it", async () => {
    const backend = new InMemoryBackend();
    const { orm, orders } = await boot(backend);
    await orm.transaction(async (tx) => {
      orders.save(orders.createInstance({ uuid: "outer", ref: "o", qty: 1 }));
      const scoped = tx.repository<typeof orders>("ti_orders");
      scoped.save(scoped.createInstance({ uuid: "inner", ref: "i", qty: 1 }));
    });
    expect(await stored(backend)).toEqual(["inner", "outer"]);

    await expect(
      orm.transaction(async (tx) => {
        orders.save(orders.createInstance({ uuid: "outer2", ref: "o", qty: 1 }));
        tx.repository<typeof orders>("ti_orders").save(orders.createInstance({ uuid: "inner2", ref: "i", qty: 1 }));
        throw new Error("rolled back");
      })
    ).rejects.toThrow("rolled back");
    await orders.persist();
    expect(await stored(backend)).toEqual(["inner", "outer"]);
  });

  it("a write a layer refuses as it is queued fails the transaction at commit, and nothing of it stays queued", async () => {
    const inner = new InMemoryBackend();
    const backend = new PolicyBackend(inner, { read: () => null, write: (_model, record) => record.ref !== "forbidden" });
    const { orm, orders } = await boot(backend);
    await expect(
      orm.transaction(async (tx) => {
        orders.save(orders.createInstance({ uuid: "outer", ref: "fine", qty: 1 }));
        const scoped = tx.repository<typeof orders>("ti_orders");
        scoped.save(scoped.createInstance({ uuid: "ok", ref: "fine", qty: 1 }));
        scoped.save(scoped.createInstance({ uuid: "no", ref: "forbidden", qty: 1 }));
      })
    ).rejects.toThrow(PolicyError);
    expect(await orders.get("outer")).toBeNull();
    await orders.persist();
    expect(await stored(inner)).toEqual([]);
  });

  it("a commit the store refuses stores nothing of the transaction, and its instances are dropped", async () => {
    const backend = new InMemoryBackend();
    const orm = new RepositoryManager({ backend });
    const tags = orm.define({ name: "ti_tags", properties: { name: text() }, indexes: [{ fields: ["name"], unique: true }] });
    tags.save(tags.createInstance({ uuid: "t1", name: "rails" }));
    await tags.persist();
    await expect(
      orm.transaction(async (tx) => {
        tags.save(tags.createInstance({ uuid: "t2", name: "ruby" }));
        const scoped = tx.repository<typeof tags>("ti_tags");
        scoped.save(scoped.createInstance({ uuid: "t3", name: "rails" }));
      })
    ).rejects.toThrow();
    expect(await tags.get("t2")).toBeNull();
    expect((await tags.all().list()).map((t) => t.uuid)).toEqual(["t1"]);
  });
});
