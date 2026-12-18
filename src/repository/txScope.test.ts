/**
 * A transaction covers the code running inside its callback, not the whole manager.
 *
 * On a server where one manager handles many requests, one request's open transaction must not make
 * another request's `patch()`, `upsert()` or `create()` throw, and a transaction that throws must not
 * discard writes queued outside it (by another request, or by the same caller before it began).
 *
 * The callback runs in an async context (`AsyncLocalStorage`). Writes made through the outer
 * repositories inside it join the transaction; writes from anywhere else are left alone; a commit on a
 * write-batching backend flushes the transaction's writes alone. Run on every engine.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.ts";
import { HooksBackend } from "../backends/decorators/HooksBackend.ts";
import { multiWriteBackend } from "../backends/decorators/MultiWriteBackend.ts";
import { SYSTEM_CONTEXT } from "../core/types.ts";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.ts";
import { integer, text } from "../properties/factories.ts";
import { eq } from "../expressions/builders.ts";
import { useEngines, type Engine } from "../testing/engines.testutil.ts";
import { withoutAsyncContext } from "./txContext.ts";
import type { Backend } from "../core/Backend.ts";

const engines = useEngines("zztxs_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

const define = (orm: RepositoryManager) =>
  orm.define({ name: "zztxs_items", properties: { tag: text(), n: integer() }, indexes: [{ fields: ["tag"], unique: true }] });

async function boot(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = define(orm);
  await orm.ready();
  return { orm, items };
}

/** What the store holds for `uuid`, read through a manager of its own (no cache in between). */
async function stored(backend: Backend, uuid: string) {
  const items = define(new RepositoryManager({ backend }));
  const row = await items.get(uuid);
  return row ? { tag: row.tag, n: row.n } : null;
}

/** A promise and the function that settles it: one request waiting for another to reach a point. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { opened, open };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("a transaction covers its callback, not the manager", () => {
  for (const engine of every) {
    describe(engine.name, () => {
      it("an unrelated request's patch() and upsert() run while another request's transaction is open", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { orm, items } = await boot(backend);
        items.save(items.createInstance({ uuid: "x", tag: "a", n: 1 }));
        await items.persist();

        const held = gate();
        const open = orm.transaction(async () => held.opened);
        await tick();
        // Request B: not inside any transaction.
        await expect(items.patch("x", { n: 2 })).resolves.not.toBeNull();
        await expect(items.upsert(eq("tag", "b"), { set: { n: 3 } })).resolves.toBeDefined();
        held.open();
        await open;
        expect(await stored(backend, "x")).toEqual({ tag: "a", n: 2 });
        const upserted = await define(new RepositoryManager({ backend })).all().filter(eq("tag", "b")).list();
        expect(upserted.map((row) => row.n)).toEqual([3]);
      });

      it("inside the callback, patch() on an outer repository joins a write-batching transaction, and is refused in a database one", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { orm, items } = await boot(backend);
        items.save(items.createInstance({ uuid: "x", tag: "a", n: 1 }));
        await items.persist();
        const interactive = typeof (backend as { transaction?: unknown }).transaction === "function" && backend.capabilities.transactions;
        if (interactive) {
          // It would run on another connection, outside the transaction: `tx.repository(…)` is the way in.
          await expect(orm.transaction(async () => items.patch("x", { n: 2 }))).rejects.toThrow(/transaction/);
          expect(await stored(backend, "x")).toEqual({ tag: "a", n: 1 });
        } else {
          const undone = orm.transaction(async () => {
            await items.patch("x", { n: 2 });
            throw new Error("undo");
          });
          await expect(undone).rejects.toThrow("undo");
          expect(await stored(backend, "x")).toEqual({ tag: "a", n: 1 });
          await orm.transaction(async () => void (await items.patch("x", { n: 2 })));
          expect(await stored(backend, "x")).toEqual({ tag: "a", n: 2 });
        }
      });

      it("a throwing transaction leaves an unrelated request's queued save alone", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { orm, items } = await boot(backend);

        // Request B queues a save, waits, then persists, never inside a transaction.
        const held = gate();
        const b = (async () => {
          items.save(items.createInstance({ uuid: "y", tag: "b", n: 5 }));
          await held.opened;
          await items.persist();
        })();
        await tick();
        // Request A's transaction fails meanwhile.
        await expect(orm.transaction(async () => Promise.reject(new Error("A failed")))).rejects.toThrow("A failed");
        held.open();
        await b;
        expect(await stored(backend, "y")).toEqual({ tag: "b", n: 5 });
        expect((await items.get("y"))?.n).toBe(5);
      });

      it("a save queued before a transaction survives the transaction's throw", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { orm, items } = await boot(backend);
        items.save(items.createInstance({ uuid: "z", tag: "before", n: 1 }));
        await expect(orm.transaction(async () => Promise.reject(new Error("fail")))).rejects.toThrow("fail");
        await items.persist();
        expect(await stored(backend, "z")).toEqual({ tag: "before", n: 1 });
      });

      it("writes through the outer repositories inside the callback commit with the transaction", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { orm, items } = await boot(backend);
        await orm.transaction(async (tx) => {
          items.save(items.createInstance({ uuid: "o", tag: "outer", n: 1 }));
          tx.repository<typeof items>("zztxs_items").save(items.createInstance({ uuid: "t", tag: "scoped", n: 2 }));
        });
        expect(await stored(backend, "o")).toEqual({ tag: "outer", n: 1 });
        expect(await stored(backend, "t")).toEqual({ tag: "scoped", n: 2 });
      });

      // pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation), so a rollback can't be checked on it.
      it.skipIf(engine.name === "Postgres (pg-mem)")("writes through the outer repositories inside the callback roll back with it, and leave the identity map", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { orm, items } = await boot(backend);
        items.save(items.createInstance({ uuid: "k", tag: "kept", n: 1 }));
        await items.persist();
        const kept = (await items.get("k"))!;
        await expect(
          orm.transaction(async () => {
            items.save(items.createInstance({ uuid: "o", tag: "outer", n: 1 }));
            await items.persist(); // inside the transaction: the transaction's to commit or drop
            items.remove(kept, { hard: true });
            throw new Error("rolled back");
          })
        ).rejects.toThrow("rolled back");
        expect(await stored(backend, "o")).toBeNull();
        expect(await items.get("o")).toBeNull();
        expect(await stored(backend, "k")).toEqual({ tag: "kept", n: 1 });
        // A later persist() outside commits nothing the transaction made.
        await items.persist();
        expect(await stored(backend, "o")).toBeNull();
        expect(await stored(backend, "k")).toEqual({ tag: "kept", n: 1 });
      });

      it("a transaction's commit leaves an unrelated request's queued save for that request's persist()", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { orm, items } = await boot(backend);
        const held = gate();
        const b = (async () => {
          items.save(items.createInstance({ uuid: "b1", tag: "b1", n: 1 }));
          await held.opened;
          items.save(items.createInstance({ uuid: "b2", tag: "b2", n: 2 }));
          await items.persist();
        })();
        await tick();
        await orm.transaction(async (tx) => tx.repository<typeof items>("zztxs_items").save(items.createInstance({ uuid: "a", tag: "a", n: 0 })));
        expect(await stored(backend, "a")).toEqual({ tag: "a", n: 0 });
        // B's first save isn't committed ahead of its own persist().
        expect(await stored(backend, "b1")).toBeNull();
        held.open();
        await b;
        expect(await stored(backend, "b1")).toEqual({ tag: "b1", n: 1 });
        expect(await stored(backend, "b2")).toEqual({ tag: "b2", n: 2 });
      });

      it("a transaction whose commit fails leaves an unrelated request's queued save in place", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { orm, items } = await boot(backend);
        items.save(items.createInstance({ uuid: "taken", tag: "dup", n: 0 }));
        await items.persist();
        const held = gate();
        const b = (async () => {
          items.save(items.createInstance({ uuid: "b", tag: "b", n: 1 }));
          await held.opened;
          await items.persist();
        })();
        await tick();
        // The commit violates the unique tag.
        await expect(
          orm.transaction(async (tx) => tx.repository<typeof items>("zztxs_items").save(items.createInstance({ uuid: "c", tag: "dup", n: 9 })))
        ).rejects.toThrow();
        expect(await stored(backend, "c")).toBeNull();
        held.open();
        await b;
        expect(await stored(backend, "b")).toEqual({ tag: "b", n: 1 });
      });
    });
  }
});

describe("after the transaction ends", () => {
  for (const engine of every) {
    describe(engine.name, () => {
      it("work the callback started and left running is no longer inside it", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { orm, items } = await boot(backend);
        items.save(items.createInstance({ uuid: "x", tag: "x", n: 1 }));
        await items.persist();
        const held = gate();
        let background!: Promise<void>;
        await orm.transaction(async () => {
          // A fire-and-forget write: it carries the callback's async context past its end.
          background = (async () => {
            await held.opened;
            items.save(items.createInstance({ uuid: "late", tag: "late", n: 1 }));
            await items.persist();
            await items.patch("x", { n: 2 });
          })();
        });
        held.open();
        await background;
        expect(await stored(backend, "late")).toEqual({ tag: "late", n: 1 });
        expect(await stored(backend, "x")).toEqual({ tag: "x", n: 2 });
      });

      it("a transaction's own repository refuses use once it has ended", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { orm, items } = await boot(backend);
        let scoped!: typeof items;
        await orm.transaction(async (tx) => {
          scoped = tx.repository<typeof items>("zztxs_items");
        });
        expect(() => scoped.save(items.createInstance({ uuid: "s", tag: "s", n: 1 }))).toThrow(/after the transaction ended/);
        await expect(scoped.get("never-loaded")).rejects.toThrow(/after the transaction ended/);
      });
    });
  }
});

describe("a commit's flush on a write-batching backend", () => {
  it("keeps writes queued on the backend directly, and through another manager over a decorator", async () => {
    const store = new InMemoryBackend();
    const { orm, items } = await boot(store);
    const other = define(new RepositoryManager({ backend: new HooksBackend(store, {}) }));
    store.save("zztxs_items", { uuid: "d", tag: "direct", n: 1 }, SYSTEM_CONTEXT);
    other.save(other.createInstance({ uuid: "o", tag: "other", n: 1 }));
    items.save(items.createInstance({ uuid: "b", tag: "b", n: 1 }));
    await orm.transaction(async (tx) => tx.repository<typeof items>("zztxs_items").save(items.createInstance({ uuid: "t", tag: "t", n: 0 })));
    expect(await stored(store, "t")).toEqual({ tag: "t", n: 0 });
    expect(await stored(store, "d")).toBeNull(); // not committed ahead of its own persist
    await store.persist(SYSTEM_CONTEXT);
    for (const uuid of ["d", "o", "b"]) expect(await stored(store, uuid)).not.toBeNull();
  });

  it("doesn't run a hook again on other callers' writes, so it can't fail a commit or stamp twice", async () => {
    const seen = new Map<string, number>();
    const backend = new HooksBackend(new InMemoryBackend(), {
      beforeSave: (_model, record) => {
        const uuid = String(record.uuid);
        if (seen.has(uuid)) throw new Error(`already queued: ${uuid}`);
        seen.set(uuid, 1);
        record.n = Number(record.n) + 1;
      }
    });
    const { orm, items } = await boot(backend);
    items.save(items.createInstance({ uuid: "b1", tag: "b1", n: 0 }));
    items.save(items.createInstance({ uuid: "b2", tag: "b2", n: 0 }));
    await orm.transaction(async (tx) => tx.repository<typeof items>("zztxs_items").save(items.createInstance({ uuid: "t", tag: "t", n: 0 })));
    await items.persist();
    expect(await stored(backend, "t")).toEqual({ tag: "t", n: 1 });
    expect(await stored(backend, "b1")).toEqual({ tag: "b1", n: 1 });
    expect(await stored(backend, "b2")).toEqual({ tag: "b2", n: 1 });
  });

  it("doesn't send another caller's queued write to a multi-write secondary ahead of the primary", async () => {
    const primary = new InMemoryBackend();
    const secondary = new InMemoryBackend();
    const backend = multiWriteBackend({ primary, secondaries: [secondary] });
    const { orm, items } = await boot(backend);
    define(new RepositoryManager({ backend: secondary }));
    items.save(items.createInstance({ uuid: "b", tag: "b", n: 1 }));
    await orm.transaction(async (tx) => tx.repository<typeof items>("zztxs_items").save(items.createInstance({ uuid: "t", tag: "t", n: 0 })));
    expect([await stored(primary, "b"), await stored(secondary, "b")]).toEqual([null, null]);
    expect([await stored(primary, "t"), await stored(secondary, "t")]).toEqual([{ tag: "t", n: 0 }, { tag: "t", n: 0 }]);
    await items.persist();
    expect([await stored(primary, "b"), await stored(secondary, "b")]).toEqual([{ tag: "b", n: 1 }, { tag: "b", n: 1 }]);
  });

  it("puts other callers' writes back in their order, ahead of writes queued after", async () => {
    const backend = new InMemoryBackend();
    const { orm, items } = await boot(backend);
    items.save(items.createInstance({ uuid: "s", tag: "first", n: 1 }));
    const committing = orm.transaction(async (tx) => tx.repository<typeof items>("zztxs_items").save(items.createInstance({ uuid: "t", tag: "t", n: 0 })));
    await committing;
    const same = (await items.get("s"))!;
    same.n = 2;
    items.save(same);
    await items.persist();
    expect(await stored(backend, "s")).toEqual({ tag: "first", n: 2 });
  });

  it("puts other callers' writes back when a layer refuses the transaction's writes at commit", async () => {
    const backend = new HooksBackend(new InMemoryBackend(), {
      beforeSave: (_model, record) => {
        if (record.tag === "refused") throw new Error("refused by a hook");
      }
    });
    const { orm, items } = await boot(backend);
    items.save(items.createInstance({ uuid: "b", tag: "b", n: 1 }));
    await expect(
      orm.transaction(async (tx) => tx.repository<typeof items>("zztxs_items").save(items.createInstance({ uuid: "r", tag: "refused", n: 0 })))
    ).rejects.toThrow("refused by a hook");
    await items.persist();
    expect(await stored(backend, "b")).toEqual({ tag: "b", n: 1 });
    expect(await stored(backend, "r")).toBeNull();
  });
});

describe("without AsyncLocalStorage (a browser)", () => {
  it("the whole manager is inside while a transaction is open, as before", async () => {
    await withoutAsyncContext(async () => {
      const backend = new InMemoryBackend();
      const { orm, items } = await boot(backend);
      items.save(items.createInstance({ uuid: "x", tag: "a", n: 1 }));
      await items.persist();
      const held = gate();
      const open = orm.transaction(async () => held.opened);
      await tick();
      await expect(items.patch("x", { n: 2 })).rejects.toThrow(/transaction/);
      held.open();
      await open;
    });
  });

  it("outer writes inside the callback commit with it, and a throw discards the backend's queue", async () => {
    await withoutAsyncContext(async () => {
      const backend = new InMemoryBackend();
      const { orm, items } = await boot(backend);
      await orm.transaction(async () => {
        items.save(items.createInstance({ uuid: "o", tag: "outer", n: 1 }));
      });
      expect(await stored(backend, "o")).toEqual({ tag: "outer", n: 1 });
      items.save(items.createInstance({ uuid: "q", tag: "queued", n: 1 }));
      await expect(orm.transaction(async () => Promise.reject(new Error("fail")))).rejects.toThrow("fail");
      await items.persist();
      expect(await stored(backend, "q")).toBeNull();
      expect(await items.get("q")).toBeNull();
    });
  });
});
