import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { text, integer, relationToMany, relationToOne } from "../properties/factories.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

interface LineItem {
  uuid: string;
  sku: string;
  price: number;
}
interface Address {
  uuid: string;
  city: string;
}
interface Order {
  uuid: string;
  ref: string;
  shipTo: Address | null;
  items: LineItem[];
}

function defineOrders(orm: RepositoryManager) {
  const lineItems = orm.define({ name: "LineItem", properties: { sku: text(), price: integer() } });
  const addresses = orm.define({ name: "Address", properties: { city: text() } });
  const orders = orm.define({
    name: "Order",
    properties: {
      ref: text(),
      shipTo: relationToOne<Address>({ model: "Address", storage: "embed" }),
      items: relationToMany<LineItem>({ model: "LineItem", storage: "embed" })
    }
  });
  return { lineItems, addresses, orders };
}

function runEmbedSuite(name: string, makeBackend: () => Backend) {
  describe(`embedded relations on ${name}`, () => {
    it("stores owned children inline and rebuilds them on a cold read", async () => {
      const backend = makeBackend();

      const writer = new RepositoryManager({ backend });
      const w = defineOrders(writer);
      const order = w.orders.createInstance({
        ref: "A1",
        shipTo: w.addresses.createInstance({ city: "Berlin" }),
        items: [
          w.lineItems.createInstance({ sku: "X", price: 10 }),
          w.lineItems.createInstance({ sku: "Y", price: 20 })
        ]
      });
      w.orders.save(order);
      await w.orders.persist();

      // Owned children are NOT independently stored — they live inside the order document.
      expect(await w.lineItems.all().list()).toHaveLength(0);
      expect(await w.addresses.all().list()).toHaveLength(0);

      // Cold read through a fresh manager over the same backend.
      const reader = new RepositoryManager({ backend });
      const r = defineOrders(reader);
      const [loaded] = (await r.orders.all().list()) as unknown as Order[];

      expect(loaded!.ref).toBe("A1");
      expect(loaded!.shipTo?.city).toBe("Berlin");
      expect(loaded!.items.map((i) => i.sku)).toEqual(["X", "Y"]);
      expect(loaded!.items[1]!.price).toBe(20);
    });

    for (const readThrough of [false, true]) {
      it(`shows, and saves, no embedded record with what another holds under its uuid${readThrough ? ", read through" : ""}`, async () => {
        const backend = makeBackend();
        const orm = new RepositoryManager({ backend, readThrough });
        const { orders, addresses } = defineOrders(orm);
        await addresses.create({ uuid: "home", city: "Berlin" });
        // As two clients store them: the uuids in a record are for whoever writes it to choose.
        backend.save("Order", { uuid: "anns", ref: "A", shipTo: { uuid: "home", city: "Berlin" }, items: [{ uuid: "i1", sku: "X", price: 10 }] }, SYSTEM_CONTEXT);
        backend.save("Order", { uuid: "eves", ref: "E", shipTo: { uuid: "home", city: "Nowhere" }, items: [{ uuid: "i1", sku: "X", price: 0 }] }, SYSTEM_CONTEXT);
        await backend.persist(SYSTEM_CONTEXT);
        const get = async (uuid: string) => (await orders.get(uuid)) as unknown as Order;
        const show = (order: Order) => [order.shipTo?.city, order.items.map(({ price }) => price)];

        const anns = await get("anns");
        const eves = await get("eves");
        expect([show(anns), show(eves)]).toEqual([["Berlin", [10]], ["Nowhere", [0]]]);
        expect((await addresses.get("home"))?.city).toBe("Berlin");
        expect((await addresses.all().list()).map(({ city }) => city)).toEqual(["Berlin"]);
        anns.ref = "A, paid";
        orders.save(anns as never);
        await orders.persist();
        const reader = defineOrders(new RepositoryManager({ backend })).orders;
        expect(show((await reader.get("anns")) as unknown as Order)).toEqual(["Berlin", [10]]);

        // They stay the order's own objects, read again or changed by another process, and an edit of one is saved.
        const [shipTo, item] = [anns.shipTo!, anns.items[0]!];
        await orders.all().list();
        backend.save("Order", { uuid: "anns", ref: "A, paid", shipTo: { uuid: "home", city: "Bonn" }, items: [{ uuid: "i1", sku: "X", price: 11 }] }, SYSTEM_CONTEXT);
        await backend.persist(SYSTEM_CONTEXT);
        const again = await get("anns");
        expect([again, show(again)]).toEqual([anns, ["Bonn", [11]]]);
        expect(item.price === 11 || again.items[0] !== item).toBe(true);
        again.items[0]!.price = 12;
        orders.save(again as never);
        await orders.persist();
        expect(show((await reader.get("anns")) as unknown as Order)).toEqual(["Bonn", [12]]);
        expect(shipTo.uuid).toBe("home");
      });
    }

    it("removing the parent removes the embedded children with it", async () => {
      const backend = makeBackend();
      const orm = new RepositoryManager({ backend });
      const { orders, lineItems } = defineOrders(orm);

      const order = orders.createInstance({ ref: "A1", items: [lineItems.createInstance({ sku: "X", price: 1 })] });
      orders.save(order);
      await orders.persist();
      orders.remove(order);
      await orders.persist();

      expect(await orders.all().list()).toHaveLength(0);
      expect(await lineItems.all().list()).toHaveLength(0);
    });
  });
}

runEmbedSuite("InMemoryBackend", () => new InMemoryBackend());
runEmbedSuite("SQLiteBackend", () => new SQLiteBackend(new DatabaseSync(":memory:")));
