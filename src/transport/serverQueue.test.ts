/**
 * A server's own code and its clients write to one store. What the server has queued and not persisted yet is no
 * part of a client's request: not stored with it, not dropped with one that is refused, and not told of in the answer.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { boolean, integer, text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { observe } from "../backends/decorators/ObservabilityBackend.js";
import { HooksBackend, type Hooks } from "../backends/decorators/HooksBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import { SYSTEM_CONTEXT as ctx, type Context } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { RemoteBackend } from "./RemoteBackend.js";

/** A store a little way off: a flush takes the queue at once, and is stored later. */
class Distant extends InMemoryBackend {
  override async persist(context: typeof ctx) {
    const taken = this.takePending();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const since = this.takePending();
    this.restorePending(taken);
    const flushing = super.persist(context);
    this.restorePending(since);
    return flushing;
  }
}

const define = (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  return { orm, items: orm.define({ name: "Item", properties: { key: text({ unique: true }), n: integer() } }) };
};

/** What the clients are served through, over what, and whether the server's own code goes by that too. */
const policy = (store: Backend) => new PolicyBackend(store, {});
const layers: Record<string, { over: (store: Backend) => Backend; beneath?: boolean }> = {
  "a store": { over: (store) => store },
  "a PolicyBackend": { over: policy },
  "a store, whose clients are served through a PolicyBackend": { over: policy, beneath: true },
  "a store, whose clients are served through several layers": {
    over: (store) => observe(policy(observe(policy(store)))),
    beneath: true
  }
};

for (const [name, { over, beneath }] of Object.entries(layers)) {
  describe(`what a server has queued on ${name} while a client writes`, () => {
    const open = async () => {
      const store = new Distant();
      const backend = over(store);
      const { orm, items } = define(beneath ? store : backend);
      await items.save(items.createInstance({ uuid: "0", key: "taken", n: 0 })).persist();
      const answers: unknown[] = [];
      const adapter = new BackendAdapter({ backend, models: orm });
      const handle = adapter.handle.bind(adapter);
      adapter.handle = async (...args) => {
        const answer = await handle(...args);
        answers.push(answer);
        return answer;
      };
      const remote = new RemoteBackend(new InProcessTransport(adapter), backend.capabilities);
      await remote.handshake(orm.fingerprint(), ctx);
      const all = { model: "Item", where: { type: "all" as const }, order: [], paging: { start: 0 } };
      const stored = async () => (await store.query(all, ctx)).map((row) => row.key);
      const save = (key: string) => void items.save(items.createInstance({ uuid: key, key, n: 0 }));
      return { items, client: define(remote).items, answers, stored, save };
    };

    it("stays queued beside a persist(), refused or not", async () => {
      const { items, client, answers, stored, save } = await open();
      save("mine");
      const refused = client.save(client.createInstance({ uuid: "c", key: "taken", n: 0 })).persist();
      refused.catch(() => {}); // (asked for below)
      const { instance } = await client.create({ uuid: "e", key: "their first", n: 0 });
      await expect(refused).rejects.toBeInstanceOf(UniqueConstraintError);
      await client.remove(instance).persist();
      await client.save(client.createInstance({ uuid: "d", key: "theirs", n: 0 })).persist();
      expect(await stored()).toEqual(["taken", "theirs"]);
      expect(JSON.stringify(answers)).not.toContain("mine");
      await items.persist();
      expect(await stored()).toEqual(["taken", "theirs", "mine"]);
    });

    it("stays queued beside an upsert() that another one beats", async () => {
      const { items, client, stored, save } = await open();
      const upserts = [1, 2].map((n) => client.upsert(eq("key", "k"), { set: { n } }));
      await new Promise((resolve) => setTimeout(resolve, 3)); // both are being inserted
      save("mine");
      await Promise.all(upserts);
      await items.persist();
      expect((await stored()).sort()).toEqual(["k", "mine", "taken"]);
    });
  });
}

describe("what a hook writes along with a client's request", () => {
  const policed = (store: Backend) => {
    const read = (model: string, { identity }: Context) => (model === "Log" && identity?.id === "client" ? eq("open", true) : null);
    return new PolicyBackend(store, { read });
  };
  const stacks: Record<string, (store: Backend, hooks: Hooks) => { served: Backend; own: Backend }> = {
    "a hook over the policy": (store, hooks) => {
      const served = new HooksBackend(policed(store), hooks);
      return { served, own: served };
    },
    "a hook beneath it": (store, hooks) => ({ served: policed(new HooksBackend(store, hooks)), own: store })
  };
  for (const [name, stack] of Object.entries(stacks)) {
    it(`is stored with it, and told of only where the client may read it (${name})`, async () => {
      const store = new InMemoryBackend();
      const line = (uuid: string, open: boolean) => logs.save(logs.createInstance({ uuid, open }));
      const hooks: Hooks = {
        beforeSave: (model, record) => {
          if (model === "Item") line(`open ${String(record.uuid)}`, true), line(`secret ${String(record.uuid)}`, false);
        },
        beforeRemove: (model, record) => void (model === "Item" && line(`secret end of ${String(record.uuid)}`, false))
      };
      const { served, own } = stack(store, hooks);
      const orm = new RepositoryManager({ backend: own });
      orm.define({ name: "Item", properties: { n: integer() } });
      const logs = orm.define({ name: "Log", properties: { open: boolean() } });
      const adapter = new BackendAdapter({ backend: served, models: orm });
      const answers: string[] = [];
      const client = { request: async (method: string, params: unknown) => {
        const answer = await adapter.handle({ v: 1, id: "1", method, params } as never, { identity: { id: "client" } });
        answers.push(JSON.stringify(answer));
      } };
      await client.request("persist", { saves: [{ model: "Item", record: { uuid: "a", n: 1 } }], removes: [] });
      await client.request("persist", { saves: [], removes: [{ model: "Item", record: { uuid: "a" } }] });
      expect(answers.join()).toContain('"uuid":"a"');
      expect(answers.join()).toContain("open a");
      expect(answers.join()).not.toContain("secret");
      const all = { model: "Log", where: { type: "all" as const }, order: [], paging: { start: 0 } };
      expect((await store.query(all, ctx)).map((row) => row.uuid).sort()).toEqual(["open a", "secret a", "secret end of a"]);
    });
  }
});
