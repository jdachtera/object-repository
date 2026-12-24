/**
 * The IndexedDB open/upgrade path. Three independent traps, all on the way to a usable database:
 *  - An index declared for an already-created store must trigger a version bump and be built; comparing
 *    store *names* only would leave every query that could use it on a full scan.
 *  - `save`/`remove` register with an empty index list to guarantee the store exists, so a write landing
 *    before `define()` must not freeze the model at zero indexes.
 *  - `open()` handles `onblocked`, so an upgrade held up by another connection settles instead of
 *    leaving every awaiting caller hung.
 */
import { describe, it, expect } from "vitest";
import { IndexedDBBackend, SchemaUpgradeBlockedError } from "./indexeddb/IndexedDBBackend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { all } from "../expressions/index.js";
import type { Backend, IndexSpec } from "../core/Backend.js";
import { text } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { withoutAsyncContext } from "../repository/txContext.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { forgetFlush } from "./util/keptFlush.js";
import { multiWriteBackend } from "./decorators/MultiWriteBackend.js";
import { PolicyBackend } from "./decorators/PolicyBackend.js";
import "fake-indexeddb/auto";

const ctx = SYSTEM_CONTEXT;
let seq = 0;
const dbName = () => `idb-open-${seq++}-${Date.now()}`;

const byName: IndexSpec = { name: "by_name", fields: [{ path: "name" }] };
const byAge: IndexSpec = { name: "by_age", fields: [{ path: "age" }] };

/** The index names IndexedDB actually built for a store. */
async function builtIndexes(backend: IndexedDBBackend, model: string): Promise<string[]> {
  // Any read forces the database open; then inspect through a fresh connection of our own.
  await backend.query({ model, where: all().serialize(), order: [], paging: { start: 0 } }, ctx);
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open((backend as unknown as { name: string }).name);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  const list = db.transaction(model, "readonly").objectStore(model).indexNames;
  const names: string[] = [];
  for (let i = 0; i < list.length; i++) names.push(list.item(i)!);
  db.close();
  return names.sort();
}

describe("IndexedDB schema provisioning", () => {
  it("creates an index declared for a store that already exists", async () => {
    const name = dbName();
    const first = new IndexedDBBackend({ name });
    first.registerModel("User", [byName]);
    expect(await builtIndexes(first, "User")).toEqual(["by_name"]);

    // A later build declares one more index on the same model.
    const second = new IndexedDBBackend({ name });
    second.registerModel("User", [byName, byAge]);
    expect(await builtIndexes(second, "User")).toEqual(["by_age", "by_name"]);
  });

  it("a write before define() does not freeze the model at zero indexes", async () => {
    const name = dbName();
    const backend = new IndexedDBBackend({ name });

    // `save` registers the model with an empty index list to guarantee the store exists...
    backend.save("User", { uuid: "u1", name: "Ann" }, ctx);
    await backend.persist(ctx);
    // ...and `define()` follows with the real specs, which must not be discarded.
    backend.registerModel("User", [byName]);

    expect(await builtIndexes(backend, "User")).toEqual(["by_name"]);
  });

  it("an empty registration never removes indexes already declared", async () => {
    const name = dbName();
    const backend = new IndexedDBBackend({ name });
    backend.registerModel("User", [byName]);
    backend.registerModel("User", []); // e.g. a subsequent save()

    expect(await builtIndexes(backend, "User")).toEqual(["by_name"]);
  });

  it("an upgrade blocked by another open connection rejects instead of hanging", async () => {
    const name = dbName();

    // Hold a connection open at version 1 that refuses to yield: no `versionchange` self-close.
    const holder = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("Held", { keyPath: "uuid" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    const backend = new IndexedDBBackend({ name });
    backend.registerModel("User", [byName]); // needs a new store ⇒ a version bump ⇒ blocked

    await expect(
      backend.query({ model: "User", where: all().serialize(), order: [], paging: { start: 0 } }, ctx)
    ).rejects.toThrow(SchemaUpgradeBlockedError);

    holder.close();
  });

  it("a backend that opened the database yields to a peer's upgrade", async () => {
    const name = dbName();
    const first = new IndexedDBBackend({ name });
    first.registerModel("User", [byName]);
    await builtIndexes(first, "User"); // first holds an open connection

    // A peer needing a new store must not be blocked: `first`'s connection self-closes.
    const second = new IndexedDBBackend({ name });
    second.registerModel("Post", []);
    await expect(
      second.query({ model: "Post", where: all().serialize(), order: [], paging: { start: 0 } }, ctx)
    ).resolves.toEqual([]);
  });
});

describe("IndexedDB connection lifecycle", () => {
  const readAll = (backend: IndexedDBBackend, model: string) =>
    backend.query({ model, where: all().serialize(), order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx);

  it("keeps working after yielding to a peer's upgrade, instead of failing on the closed connection", async () => {
    const name = dbName();
    const first = new IndexedDBBackend({ name });
    first.save("User", { uuid: "u1", name: "Ann" }, ctx);
    await first.persist(ctx);

    const peer = new IndexedDBBackend({ name });
    peer.registerModel("Post", []);
    await readAll(peer, "Post"); // bumps the version; `first` closes its connection

    first.save("User", { uuid: "u2", name: "Bo" }, ctx);
    await first.persist(ctx);
    expect((await readAll(first, "User")).map((row) => row.uuid)).toEqual(["u1", "u2"]);
  });

  const policed = (store: Backend) => new PolicyBackend(store, { write: () => true });
  it.each<[string, (store: Backend) => Backend, boolean]>([
    ["once the retry succeeds", (store) => store, false],
    ["once the retry succeeds, through a policy", policed, false],
    ["unless the failure was final, through a policy", policed, true]
  ])("writes a batch whose persist was blocked, %s", async (_when, wrap, final) => {
    const name = dbName();
    const holder = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("Held", { keyPath: "uuid" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

    const store = new IndexedDBBackend({ name });
    const backend = wrap(store);
    backend.save("User", { uuid: "u1", name: "Ann" }, ctx);
    const blocked = await backend.persist(ctx).catch((error: unknown) => error);
    expect(blocked).toBeInstanceOf(SchemaUpgradeBlockedError);
    backend.save("User", { uuid: "u2", name: "Bob" }, ctx);
    if (final) forgetFlush(blocked); // as a transaction does that has rolled back for it

    holder.close();
    await new Promise((resolve) => setTimeout(resolve, 10)); // the orphaned open request settles and closes
    await backend.persist(ctx); // the retry the error asks for
    expect((await readAll(store, "User")).map((row) => row.uuid)).toEqual(final ? ["u2"] : ["u1", "u2"]);
  });

  it("rebuilds an index redefined under the same name", async () => {
    const name = dbName();
    const backend = new IndexedDBBackend({ name });
    backend.registerModel("User", [{ name: "by_email", fields: [{ path: "email" }] }]);
    await readAll(backend, "User");

    const later = new IndexedDBBackend({ name });
    later.registerModel("User", [{ name: "by_email", fields: [{ path: "email" }], unique: true }]);
    later.save("User", { uuid: "u1", email: "a@x" }, ctx);
    later.save("User", { uuid: "u2", email: "a@x" }, ctx);
    await expect(later.persist(ctx)).rejects.toThrow(); // the unique definition is in force
  });
});

describe("a persist that fails for good", () => {
  it("doesn't poison every later persist with the failed batch", async () => {
    const name = dbName();
    const backend = new IndexedDBBackend({ name });
    backend.registerModel("User", [{ name: "by_email", fields: [{ path: "email" }], unique: true }]);
    backend.save("User", { uuid: "u1", email: "a@x" }, ctx);
    await backend.persist(ctx);

    backend.save("User", { uuid: "u2", email: "a@x" }, ctx); // violates the unique index
    await expect(backend.persist(ctx)).rejects.toThrow();

    backend.save("User", { uuid: "u3", email: "b@x" }, ctx);
    await backend.persist(ctx); // must not carry u2 along and fail again
    const rows = await backend.query({ model: "User", where: all().serialize(), order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx);
    expect(rows.map((row) => row.uuid)).toEqual(["u1", "u3"]);
  });
});

describe("a unique index that can't be built", () => {
  it("fails once, then lets every other operation through instead of failing them all", async () => {
    const name = dbName();
    const first = new IndexedDBBackend({ name });
    first.save("User", { uuid: "u1", email: "dup@x" }, ctx);
    first.save("User", { uuid: "u2", email: "dup@x" }, ctx);
    first.save("Post", { uuid: "p1" }, ctx);
    await first.persist(ctx);

    // A later release declares email unique, over data that already has duplicates.
    const later = new IndexedDBBackend({ name });
    later.registerModel("User", [{ name: "by_email", fields: [{ path: "email" }], unique: true }]);
    const read = (model: string) => later.query({ model, where: all().serialize(), order: [], paging: { start: 0 } }, ctx);
    await expect(read("User")).rejects.toThrow(/by_email/);

    expect(await read("Post")).toHaveLength(1); // every other model still works
    expect(await read("User")).toHaveLength(2);
    later.save("Post", { uuid: "p2" }, ctx);
    await later.persist(ctx);
  });
});

describe("a persist that fails only because the database couldn't open", () => {
  it("keeps its batch for the next attempt when the upgrade failed building an index", async () => {
    const name = dbName();
    const first = new IndexedDBBackend({ name });
    first.save("User", { uuid: "u1", email: "dup@x" }, ctx);
    first.save("User", { uuid: "u2", email: "dup@x" }, ctx);
    await first.persist(ctx);

    const later = new IndexedDBBackend({ name });
    later.registerModel("User", [{ name: "by_email", fields: [{ path: "email" }], unique: true }]);
    later.save("Post", { uuid: "p1" }, ctx);
    await expect(later.persist(ctx)).rejects.toThrow(/by_email/);
    await later.persist(ctx); // the next attempt opens without the unbuildable index…
    const posts = await later.query({ model: "Post", where: all().serialize(), order: [], paging: { start: 0 } }, ctx);
    expect(posts.map((row) => row.uuid)).toEqual(["p1"]); // …and writes the batch that was waiting
  });
});

describe("a transaction whose commit fails because the database couldn't open", () => {
  const define = (backend: Backend) => new RepositoryManager({ backend }).define({ name: "User", properties: { name: text() } });
  const names = async (backend: Backend) => (await define(backend).all().sort("name").list()).map((user) => user.name);
  /** The database at a version that keeps a backend of another store from opening it, until it is let go. */
  async function blocked() {
    const name = dbName();
    const holder = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore("Held", { keyPath: "uuid" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const release = async () => {
      holder.close();
      await new Promise((resolve) => setTimeout(resolve, 10));
    };
    return { release, store: new IndexedDBBackend({ name }) };
  }

  for (const context of [true, false]) {
    for (const [what, over] of [["", (store: Backend) => store], [" over a SyncBackend", (store: Backend) => new SyncBackend({ local: store, remote: new InMemorySyncTarget() })]] as const) {
      it(`is rolled back for good${what}${context ? "" : ", where nothing tells a transaction's code from others'"}`, async () => {
        const { store, release } = await blocked();
        const backend = over(store);
        const orm = new RepositoryManager({ backend });
        const users = orm.define({ name: "User", properties: { name: text() } });
        await (context ? (run: () => Promise<void>) => run() : withoutAsyncContext)(async () => {
          const failed = await orm.transaction(async (tx) => {
            const inside = tx.repository<typeof users>("User");
            inside.save(inside.createInstance({ name: "from the transaction" }));
          }).then(() => null, (error: unknown) => error);
          expect(failed).toBeInstanceOf(SchemaUpgradeBlockedError);
          await release();
          users.save(users.createInstance({ name: "saved later" }));
          await users.persist();
          expect(await names(backend)).toEqual(["saved later"]);
        });
      });
    }
  }

  it("a persist over a SyncBackend that fails so is written by the next one, and synced", async () => {
    const { store, release } = await blocked();
    const remote = new InMemorySyncTarget();
    const backend = new SyncBackend({ local: store, remote });
    const users = define(backend);
    users.save(users.createInstance({ name: "Ann" }));
    await expect(users.persist()).rejects.toThrow(SchemaUpgradeBlockedError);
    await release();
    await users.persist();
    expect(await names(backend)).toEqual(["Ann"]);
    await backend.reconcile(ctx);
    expect((await remote.pull(null, ctx)).changes.map((change) => change.record?.name)).toEqual(["Ann"]);
  });

  describe("over a multi-write backend", () => {
    /** Two stores, of which the first can't be opened until it is let go. */
    async function both() {
      const { store, release } = await blocked();
      const second = new InMemoryBackend();
      const orm = new RepositoryManager({ backend: multiWriteBackend({ primary: store, secondaries: [second] }) });
      const users = orm.define({ name: "User", properties: { name: text() } });
      const save = (name: string) => void users.save(users.createInstance({ uuid: name, name }));
      return { orm, users, save, release, stored: async () => [await names(store), await names(second)] };
    }

    it("a persist that fails so is written by the next one, to every store", async () => {
      const { orm, users, save, release, stored } = await both();
      save("a");
      await expect(users.persist()).rejects.toThrow(SchemaUpgradeBlockedError);
      await release();
      save("b");
      await orm.transaction(async () => save("c")); // takes what others have queued aside, and puts it back
      expect(await stored()).toEqual([["c"], ["c"]]);
      await users.persist();
      expect(await stored()).toEqual([["a", "b", "c"], ["a", "b", "c"]]);
      save("d");
      await users.persist();
      expect(await stored()).toEqual([["a", "b", "c", "d"], ["a", "b", "c", "d"]]);
    });

    it("a transaction that fails so is rolled back in every store", async () => {
      const { orm, users, save, release, stored } = await both();
      await expect(orm.transaction(async () => save("a"))).rejects.toThrow(SchemaUpgradeBlockedError);
      await release();
      save("b");
      await users.persist();
      expect(await stored()).toEqual([["b"], ["b"]]);
    });

    it("what is dropped before the next persist is dropped for every store", async () => {
      const { store, release } = await blocked();
      const second = new InMemoryBackend();
      const backend = multiWriteBackend({ primary: store, secondaries: [second] });
      backend.save("User", { uuid: "a", name: "a" }, ctx);
      await expect(backend.persist(ctx)).rejects.toThrow(SchemaUpgradeBlockedError);
      await release();
      backend.discardPending!();
      backend.save("User", { uuid: "b", name: "b" }, ctx);
      await backend.persist(ctx);
      expect([await names(store), await names(second)]).toEqual([["b"], ["b"]]);
    });
  });

  it("leaves the writes of a persist that waited for the same open", async () => {
    const { store, release } = await blocked();
    const orm = new RepositoryManager({ backend: store });
    const users = orm.define({ name: "User", properties: { name: text() } });
    store.save("User", { uuid: "u1", name: "persisted beside it" }, ctx);
    const persisting = store.persist(ctx);
    const transaction = orm.transaction(async (tx) => {
      const inside = tx.repository<typeof users>("User");
      inside.save(inside.createInstance({ name: "from the transaction" }));
    });
    await expect(transaction).rejects.toThrow(SchemaUpgradeBlockedError);
    await expect(persisting).rejects.toThrow(SchemaUpgradeBlockedError);
    await release();
    await store.persist(ctx);
    expect(await names(store)).toEqual(["persisted beside it"]);
  });
});

describe("blaming the right index when an upgrade fails", () => {
  it("stops requiring only the index over duplicate data; a clean one added alongside is still enforced", async () => {
    const name = dbName();
    const first = new IndexedDBBackend({ name });
    first.save("User", { uuid: "u1", email: "dup@x" }, ctx);
    first.save("User", { uuid: "u2", email: "dup@x" }, ctx);
    first.save("Product", { uuid: "p1", sku: "A" }, ctx);
    await first.persist(ctx);

    const later = new IndexedDBBackend({ name });
    later.registerModel("User", [{ name: "by_email", fields: [{ path: "email" }], unique: true }]);
    later.registerModel("Product", [{ name: "by_sku", fields: [{ path: "sku" }], unique: true }]);
    const read = (model: string) => later.query({ model, where: all().serialize(), order: [], paging: { start: 0 } }, ctx);
    const failure = (await read("User").catch((error: Error) => error)) as Error;
    expect(failure.message).toMatch(/User\.by_email/);
    expect(failure.message).not.toMatch(/Product/);

    expect(await read("Product")).toHaveLength(1);
    later.save("Product", { uuid: "p2", sku: "A" }, ctx);
    await expect(later.persist(ctx)).rejects.toThrow(); // by_sku was built and is enforced
  });
});
