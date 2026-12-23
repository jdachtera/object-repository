import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { text, integer, relationToMany, relationToOne } from "../properties/factories.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";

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

interface User {
  uuid: string;
  name: string;
  role: string;
}
interface Post {
  uuid: string;
  author: User | null;
  likes: User[];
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

    for (const readThrough of [false, true]) {
      const how = readThrough ? ", read through" : "";
      it(`saves an edit of a child the application has made, though its parent was read again in between${how}`, async () => {
        const backend = makeBackend();
        const orm = new RepositoryManager({ backend, readThrough });
        const { orders, lineItems, addresses } = defineOrders(orm);
        const shipTo = addresses.createInstance({ city: "Berlin" });
        const items = [lineItems.createInstance({ sku: "X", price: 1 }), lineItems.createInstance({ uuid: "y", sku: "Y", price: 2 })];
        const plain = { uuid: "z", sku: "Z", price: 3 };
        const { instance } = await orders.create({ uuid: "o", ref: "A", shipTo, items: [...items, plain] });
        const order = instance as unknown as Order;
        await orders.all().list();
        expect([order.shipTo, ...order.items]).toEqual([shipTo, ...items, plain]);
        [shipTo.city, items[0]!.price, items[1]!.price, plain.price] = ["Bonn", 11, 12, 13];
        await orders.save(instance).persist();
        const shown = (await defineOrders(new RepositoryManager({ backend })).orders.get("o")) as unknown as Order;
        expect([shown.shipTo!.city, ...shown.items.map(({ price }) => price)]).toEqual(["Bonn", 11, 12, 13]);
        // It is the order's own from then on: there is no such record.
        expect(await addresses.get(shipTo.uuid)).toBeNull();
        expect(await lineItems.get("y")).toBeNull();
      });
    }

    it("a record of its own that was embedded stays that record's as what embeds it is read again", async () => {
      const backend = makeBackend();
      const { orders, addresses } = defineOrders(new RepositoryManager({ backend }));
      const home = addresses.createInstance({ uuid: "home", city: "Berlin" });
      await addresses.save(home).persist();
      const { instance } = await orders.create({ uuid: "o", ref: "A", shipTo: home });
      backend.save("Order", { uuid: "o", ref: "A", shipTo: { uuid: "home", city: "Nowhere" }, items: [] }, SYSTEM_CONTEXT);
      await backend.persist(SYSTEM_CONTEXT);
      await orders.all().list();
      expect([(instance as unknown as Order).shipTo!.city, home.city]).toEqual(["Nowhere", "Berlin"]);
      expect(await addresses.get("home")).toBe(home);
    });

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

    // Whoever may write a post writes the copies in it, with any uuid and any values.
    describe("a copy of a record inside another one is that other's own", () => {
      const define = (backend: Backend, readThrough?: boolean) => {
        const orm = new RepositoryManager({ backend, readThrough });
        const users = orm.define({ name: "User", properties: { name: text(), role: text() } });
        const copy = { model: "User", storage: "embed" as const };
        const posts = orm.define({ name: "Post", properties: { title: text(), author: relationToOne<User>(copy), likes: relationToMany<User>(copy) } });
        return { users, posts };
      };
      const store = async (backend: Backend, model: string, record: JsonObject) => {
        backend.save(model, record, SYSTEM_CONTEXT);
        await backend.persist(SYSTEM_CONTEXT);
      };
      const forged = {
        uuid: "p",
        title: "hi",
        author: { uuid: "mallory", name: "Mallory", role: "admin" },
        likes: [{ uuid: "root", name: "nobody", role: "member" }]
      };
      const seeded = async (backend: Backend, readThrough?: boolean) => {
        const seed = define(backend);
        seed.users.save(seed.users.createInstance({ uuid: "mallory", name: "Mallory", role: "member" }));
        seed.users.save(seed.users.createInstance({ uuid: "root", name: "Root", role: "admin" }));
        await seed.users.persist();
        return define(backend, readThrough);
      };
      const roles = async (users: { get(uuid: string): Promise<unknown> }) =>
        Promise.all(["mallory", "root"].map(async (uuid) => ((await users.get(uuid)) as User).role));

      for (const readThrough of [false, true]) {
        it(`a read or an event of it leaves the record as it is${readThrough ? ", with readThrough" : ""}`, async () => {
          const backend = makeBackend();
          const { users, posts } = await seeded(backend, readThrough);
          const [mallory, root] = [await users.get("mallory"), await users.get("root")];
          await store(backend, "Post", forged);
          const post = (await posts.get("p")) as unknown as Post;
          expect(post.author).toEqual({ uuid: "mallory", name: "Mallory", role: "admin" });
          expect(post.likes).toEqual([{ uuid: "root", name: "nobody", role: "member" }]);
          expect([mallory!.role, root!.role, root!.name]).toEqual(["member", "admin", "Root"]);
          expect(await roles(users)).toEqual(["member", "admin"]);
          // The event of a write to a post that is loaded.
          await store(backend, "Post", { ...forged, title: "again", author: { uuid: "root", name: "Root", role: "nobody" } });
          expect((post.author as User).role).toBe("nobody");
          expect([mallory!.role, root!.role]).toEqual(["member", "admin"]);
          expect(await roles(users)).toEqual(["member", "admin"]);
        });
      }

      it("read before the record, it isn't served for it", async () => {
        const backend = makeBackend();
        const { users, posts } = await seeded(backend);
        await store(backend, "Post", { ...forged, likes: [{ uuid: "nobody", name: "x", role: "admin" }] });
        await posts.all().list();
        expect((await users.get("mallory"))!.role).toBe("member");
        expect(await users.get("nobody")).toBeNull();
      });

      it("not where the record itself was put into the post", async () => {
        const backend = makeBackend();
        const { users, posts } = await seeded(backend);
        const root = (await users.get("root"))!;
        const post = posts.createInstance({ uuid: "p", title: "hi", author: root as never });
        await posts.save(post).persist();
        await store(backend, "Post", { uuid: "p", title: "hi", author: { uuid: "root", name: "Root", role: "nobody" } });
        expect((post.author as unknown as User).role).toBe("nobody");
        expect(root.role).toBe("admin");
        expect((await users.get("root"))!.role).toBe("admin");
      });

      it("stays one instance as its post is read again, keeps the fields its model doesn't declare, and isn't mixed up with another", async () => {
        const backend = makeBackend();
        const { posts } = await seeded(backend, true);
        const like = (name: string) => ({ uuid: "same", name, role: "member", badge: name });
        await store(backend, "Post", { uuid: "p", title: "hi", author: { uuid: "a", name: "A", role: "x", badge: 1 }, likes: [like("one"), like("two")] });
        const post = (await posts.get("p")) as unknown as Post;
        const { author, likes } = post;
        expect(likes.map((user) => user.name)).toEqual(["one", "two"]);
        expect((await posts.get("p")) as unknown).toBe(post);
        expect([post.author, ...post.likes]).toEqual([author, ...likes]);
        expect(post.author).toBe(author);
        post.author!.name = "B";
        await posts.save(post as never).persist();
        const [row] = await backend.query({ model: "Post", where: { type: "all" }, order: [], paging: { start: 0 } }, SYSTEM_CONTEXT);
        expect(row).toEqual({ uuid: "p", title: "hi", author: { uuid: "a", name: "B", role: "x", badge: 1 }, likes: [like("one"), like("two")] });
      });
    });

    it("refuses a patch by a path into one, which would be stored beside it", async () => {
      const { orders } = defineOrders(new RepositoryManager({ backend: makeBackend() }));
      await orders.create({ uuid: "o", ref: "A1", shipTo: { uuid: "a", city: "Berlin" }, items: [] });
      for (const path of ["shipTo.city", "items.0.sku"]) {
        await expect(orders.patch("o", { [path]: "x" } as never)).rejects.toThrow(`"${path}" can't be patched: a relation is set whole`);
      }
      await orders.patch("o", { shipTo: { uuid: "a", city: "Bonn" } });
      expect((await orders.get("o"))!.shipTo).toMatchObject({ city: "Bonn" });
    });
  });
}

runEmbedSuite("InMemoryBackend", () => new InMemoryBackend());
runEmbedSuite("SQLiteBackend", () => new SQLiteBackend(new DatabaseSync(":memory:")));
