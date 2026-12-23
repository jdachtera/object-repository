import { describe, it, expect, vi } from "vitest";
import { HooksBackend, type Hooks } from "./decorators/HooksBackend.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const ctx = SYSTEM_CONTEXT;

describe("HooksBackend", () => {
  it("beforeSave derives a field, afterSave fires once durable", async () => {
    const audit: string[] = [];
    const hooks: Hooks = {
      beforeSave(model, record) {
        if (model === "Order") record.total = Number(record.price) * Number(record.qty);
      },
      afterSave(model, record) {
        audit.push(`${model}:${record.uuid}:${record.total}`);
      }
    };
    const orm = new RepositoryManager({ backend: new HooksBackend(new InMemoryBackend(), hooks) });
    const orders = orm.define({ name: "Order", properties: { price: integer(), qty: integer(), total: integer() } });

    const order = orders.createInstance({ price: 10, qty: 3, total: 0 });
    orders.save(order);
    expect(audit).toHaveLength(0); // not yet persisted
    await orders.persist();

    const [stored] = await orders.all().list();
    expect(stored!.total).toBe(30); // derived by the hook
    expect(audit).toEqual([`Order:${order.uuid}:30`]);
  });

  it("beforeSave can reject a write by throwing (invariant)", async () => {
    const hooks: Hooks = {
      beforeSave(_model, record) {
        if (Number(record.qty) <= 0) throw new Error("qty must be positive");
      }
    };
    const orm = new RepositoryManager({ backend: new HooksBackend(new InMemoryBackend(), hooks) });
    const orders = orm.define({ name: "Order", properties: { qty: integer() } });

    expect(() => orders.save(orders.createInstance({ qty: 0 }))).toThrow("qty must be positive");
    await orders.persist();
    expect(await orders.all().count()).toBe(0); // nothing was queued
  });

  it("takes no write past a before hook that is async: what it refuses would be stored, and its error end the process", async () => {
    const heard: unknown[] = [];
    const listen = (error: unknown) => heard.push(error);
    process.on("unhandledRejection", listen);
    try {
      const store = new InMemoryBackend();
      const guard = async (_model: string, record: Record<string, unknown>) => {
        if (Number(record.qty) <= 0 || record.qty === undefined) throw new Error("qty must be positive");
      };
      const orders = (hooks: Hooks) => new RepositoryManager({ backend: new HooksBackend(store, hooks) }).define({ name: "Order", properties: { qty: integer() } });
      const plain = orders({});
      await plain.create({ uuid: "a", qty: 1 });

      const guarded = orders({ beforeSave: guard, beforeRemove: guard });
      const refused = /^Hooks\.before(Save|Remove) answered a promise for "Order"\. It has to be done when it returns/;
      expect(() => guarded.save(guarded.createInstance({ uuid: "b", qty: 0 }))).toThrow(refused);
      await expect(guarded.create({ uuid: "c", qty: 0 })).rejects.toThrow(refused);
      await expect(guarded.patch("a", { qty: 0 })).rejects.toThrow(refused);
      expect(() => guarded.remove({ uuid: "a", qty: 1 })).toThrow(refused);
      await guarded.persist();
      expect((await plain.all().list()).map(({ uuid, qty }) => [uuid, qty])).toEqual([["a", 1]]);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(heard).toEqual([]);
    } finally {
      process.off("unhandledRejection", listen);
    }
  });

  it("logs what an async after hook fails with: the write is stored, and the process goes on", async () => {
    const heard: unknown[] = [];
    const listen = (error: unknown) => heard.push(error);
    process.on("unhandledRejection", listen);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failing = async () => {
        await Promise.resolve();
        throw new Error("no mail server");
      };
      const orm = new RepositoryManager({ backend: new HooksBackend(new InMemoryBackend(), { afterSave: failing, afterRemove: failing }) });
      const orders = orm.define({ name: "Order", properties: { qty: integer() } });
      await orders.create({ uuid: "a", qty: 1 });
      await orders.remove((await orders.get("a"))!).persist();
      expect(await orders.all().count()).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(heard).toEqual([]);
      expect(logged.mock.calls.map(([text, error]) => [text, (error as Error).message])).toEqual([
        ['[object-repository] afterSave of "Order" failed', "no mail server"],
        ['[object-repository] afterRemove of "Order" failed', "no mail server"]
      ]);
    } finally {
      logged.mockRestore();
      process.off("unhandledRejection", listen);
    }
  });

  it("fires beforeRemove / afterRemove around deletes and leaves reads untouched", async () => {
    const beforeRemove = vi.fn();
    const afterRemove = vi.fn();
    const orm = new RepositoryManager({
      backend: new HooksBackend(new InMemoryBackend(), { beforeRemove, afterRemove })
    });
    const items = orm.define({ name: "Item", properties: { name: text() } });

    const item = items.createInstance({ name: "x" });
    items.save(item);
    await items.persist();

    items.remove(item);
    expect(beforeRemove).toHaveBeenCalledWith("Item", expect.objectContaining({ uuid: item.uuid }), ctx);
    expect(afterRemove).not.toHaveBeenCalled(); // not until persist
    await items.persist();
    expect(afterRemove).toHaveBeenCalledWith("Item", expect.objectContaining({ uuid: item.uuid }), ctx);
    expect(await items.all().count()).toBe(0);
  });
});
