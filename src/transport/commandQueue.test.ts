/**
 * What a client's command writes is that command's alone, with the manager it makes for its caller: a command that saves
 * and then refuses has stored nothing, whoever persists meanwhile or after it, and one user's refused writes don't fail
 * another's command that persists at the same moment.
 */
import { describe, expect, it, vi } from "vitest";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { observe } from "../backends/decorators/ObservabilityBackend.js";
import { PolicyBackend, type AccessPolicy } from "../backends/decorators/PolicyBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { CommandError, type CommandMap, type CommandReply } from "./command.js";
import { integer, relationToOne, text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT as system, type Context, type JsonObject } from "../core/types.js";

const engines = useEngines("cmq_");
withD1(engines);
withReplicaSet(engines);

const model = "cmq_account";
const properties = { tenant: text(), balance: integer() };
const as = (tenant: string): Context => ({ identity: { id: `user of ${tenant}` }, scope: { tenant } });
const policy: AccessPolicy = {
  read: (_model, ctx) => (ctx === system ? null : eq("tenant", String(ctx.scope?.tenant))),
  write: (_model, record, ctx) => ctx === system || record.tenant === ctx.scope?.tenant
};
const stacks: Record<string, (store: Backend) => Backend> = {
  "the policy over the store": (store) => new PolicyBackend(store, policy),
  "the policy over hooks": (store) => new PolicyBackend(new HooksBackend(store, { beforeSave() {} }), policy),
  "hooks over the policy": (store) => observe(new HooksBackend(new PolicyBackend(store, policy), { beforeSave() {} }))
};
const define = (backend: Backend, context: Context) => {
  const orm = new RepositoryManager({ backend, context });
  return { orm, accounts: orm.define({ name: model, properties }) };
};
/** A place where one command waits for another: `reached` once it is there, on by `go`. */
const gate = () => {
  let [there, go] = [() => {}, () => {}];
  const [reached, open] = [new Promise<void>((resolve) => (there = resolve)), new Promise<void>((resolve) => (go = resolve))];
  return { reached, go, wait: () => (there(), open) };
};

async function serve(store: Backend, stack: (store: Backend) => Backend) {
  const secured = stack(store);
  const server = define(secured, system);
  await server.orm.ready();
  for (const uuid of ["a1", "a2", "b1"]) store.save(model, { uuid, tenant: uuid[0]!, balance: 100 }, system);
  store.save(model, { uuid: "slow b", tenant: "b", balance: 100 }, system);
  await store.persist(system);
  let pause = async () => {};
  let widened: Promise<unknown> | undefined; // the table has the window's columns: not after the next test has begun
  const commands: CommandMap = {
    transfer: {
      handler: async ({ from, to, amount }: { from: string; to: string; amount: number }, ctx) => {
        const { accounts } = define(secured, ctx);
        const source = (await accounts.get(from))!;
        source.balance -= amount;
        accounts.save(source);
        const target = (await accounts.get(to))!;
        target.balance += amount;
        accounts.save(target);
        await pause();
        if (source.balance < 0) throw new CommandError("NO_FUNDS", "Not enough money.");
        await accounts.persist();
        return "done";
      }
    },
    // Its two halves at once: the one goes on when the other has refused.
    split: {
      handler: async ({ from, to, amount }: { from: string; to: string; amount: number }, ctx) => {
        const { accounts } = define(secured, ctx);
        const debit = async () => {
          const source = (await accounts.get(from))!;
          if (source.balance < amount) throw new CommandError("NO_FUNDS", "Not enough money.");
          source.balance -= amount;
          accounts.save(source);
        };
        const credit = async () => {
          const target = (await accounts.get(to))!;
          await pause();
          target.balance += amount;
          accounts.save(target);
        };
        await Promise.all([debit(), credit()]);
        await accounts.persist();
        return "done";
      }
    },
    // (The manager it makes holds its saves back until it has read the journal, for its model declares a window.)
    renamed: {
      handler: async ({ uuid }: { uuid: string }, ctx) => {
        const orm = new RepositoryManager({ backend: secured, context: ctx });
        const window = { name: text(), title: text({ mirrors: "name", deprecatedSince: 2 }) };
        const accounts = orm.define({ name: model, properties: { ...properties, ...window } });
        accounts.save(accounts.createInstance({ uuid, tenant: String(ctx.scope?.tenant), balance: 9000 }));
        widened = orm.ready();
        throw new CommandError("NO_FUNDS", "Not enough money.");
      }
    },
    open: {
      handler: async ({ uuid, tenant }: { uuid: string; tenant: string }, ctx) => {
        const { accounts } = define(secured, ctx);
        // (As the client says, which its rules may refuse.)
        accounts.save(accounts.createInstance({ uuid, tenant: tenant === "mine" ? String(ctx.scope?.tenant) : tenant, balance: 0 }));
        if (uuid.startsWith("slow")) await pause();
        await accounts.persist();
        return "opened";
      }
    }
  };
  const adapter = new BackendAdapter({ backend: secured, models: server.orm, commands });
  const call = async (name: string, input: object, tenant: string) => {
    const { ok, result, error } = await adapter.handle({ method: "command", params: { name, input } } as never, as(tenant));
    return ok ? (result as unknown as CommandReply).value : error!.code;
  };
  const stored = async () => {
    const rows = await store.query({ model, where: { type: "all" }, order: [], paging: { start: 0 } }, system);
    return Object.fromEntries(rows.map((row) => [row.uuid, row.balance]));
  };
  return { server, call, stored, widened: () => widened, pauseAt: (wait: () => Promise<void>) => void (pause = wait) };
}

for (const [name, stack] of Object.entries(stacks)) {
  onEveryEngine(engines, `a command that saves and then refuses has stored nothing: ${name}`, async (store) => {
    const { server, call, stored, pauseAt, widened } = await serve(store, stack);
    const seen = [await call("transfer", { from: "a1", to: "a2", amount: 5000 }, "a")];
    seen.push(await call("open", { uuid: "b2", tenant: "mine" }, "b"), await stored());
    // While it waits for something between its writes and its refusal, too, and whoever persists by then.
    const at = gate();
    pauseAt(at.wait);
    const refused = call("transfer", { from: "a1", to: "a2", amount: 5000 }, "a");
    await at.reached;
    pauseAt(async () => {});
    seen.push(await call("open", { uuid: "a3", tenant: "mine" }, "a"));
    server.accounts.save(server.accounts.createInstance({ uuid: "job", tenant: "a", balance: 1 }));
    await server.accounts.persist();
    at.go();
    seen.push(await refused);
    await server.accounts.persist();
    const half = gate();
    pauseAt(half.wait);
    const halved = call("split", { from: "a1", to: "a2", amount: 5000 }, "a");
    await half.reached;
    expect([await halved, await call("renamed", { uuid: "a2" }, "a")]).toEqual(["NO_FUNDS", "NO_FUNDS"]);
    half.go();
    await new Promise((resolve) => setTimeout(resolve, 5));
    pauseAt(async () => {});
    await server.accounts.persist();
    await widened();
    expect(await call("transfer", { from: "a1", to: "a2", amount: 20 }, "a")).toBe("done");
    expect(await call("split", { from: "a1", to: "a2", amount: 10 }, "a")).toBe("done");
    seen.push(await stored());
    const others = { b1: 100, b2: 0, "slow b": 100 };
    const [before, after] = [{ a1: 100, a2: 100, ...others }, { a1: 70, a2: 130, a3: 0, ...others, job: 1 }];
    expect(seen).toEqual(["NO_FUNDS", "opened", before, "opened", "NO_FUNDS", after]);
    return seen;
  });

  onEveryEngine(engines, `a command whose writes are refused doesn't take another's down: ${name}`, async (store) => {
    const { call, stored, pauseAt } = await serve(store, stack);
    const at = gate();
    pauseAt(at.wait);
    const waiting = [
      call("open", { uuid: "slow a", tenant: "b" }, "a"), // refused as it is saved
      call("open", { uuid: "slow b", tenant: "a" }, "a"), // by the record that is there, once it persists
      call("transfer", { from: "a1", to: "a2", amount: 10 }, "a")
    ];
    await at.reached;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const answers = await Promise.all(["b2", "a1", "b3"].map((uuid) => call("open", { uuid, tenant: "mine" }, "b")));
    at.go();
    const seen = [answers, await Promise.all(waiting), await stored()];
    const balances = { a1: 90, a2: 110, b1: 100, b2: 0, b3: 0, "slow b": 100 };
    expect(seen).toEqual([["opened", "FORBIDDEN", "opened"], ["FORBIDDEN", "FORBIDDEN", "done"], balances]);
    return seen;
  });
}

const nobodys = "a removal that a refused command has made takes nothing with it, whoever writes with its manager next";
onEveryEngine(engines, nobodys, async (store) => {
  const secured = new PolicyBackend(store, policy);
  const all = (backend: Backend) => {
    const { orm, accounts } = define(backend, system);
    const account = relationToOne({ model, onDelete: "cascade" });
    return { orm, accounts, cards: orm.define({ name: "cmq_card", properties: { name: text(), account } }) };
  };
  const server = all(secured);
  await server.orm.ready();
  await server.accounts.create({ uuid: "a1", tenant: "a", balance: 0 });
  await server.cards.create({ uuid: "a1's", name: "a1's", account: (await server.accounts.get("a1"))! });
  let kept: ReturnType<typeof all> | undefined; // by the application: made for the first command that needs it
  const commands: CommandMap = {
    close: {
      handler: async (uuid: string) => {
        const { accounts } = (kept ??= all(secured));
        accounts.remove((await accounts.get(uuid))!);
        throw new CommandError("IN_USE", "There are cards for it.");
      }
    },
    order: {
      handler: async (name: string) => {
        const { cards } = (kept ??= all(secured));
        await cards.save(cards.createInstance({ uuid: name, name })).persist();
      }
    }
  };
  const adapter = new BackendAdapter({ backend: secured, models: server.orm, commands });
  const call = (name: string, input: string) => adapter.handle({ method: "command", params: { name, input } } as never, system);
  expect([(await call("close", "a1")).error?.code, (await call("order", "new")).ok]).toEqual(["IN_USE", true]);
  const every = (name: string) => ({ model: name, where: { type: "all" as const }, order: [], paging: { start: 0 } });
  const uuids = async (name: string) => (await store.queryUuids(every(name), system)).sort();
  const left = [await uuids(model), await uuids("cmq_card")];
  expect(left).toEqual([["a1"], ["a1's", "new"]]);
  return left;
});

describe("what a refused command has saved", () => {
  it("is dropped from another policy than the one that clients go through, too", async () => {
    const store = new InMemoryBackend();
    const [secured, admin] = [new PolicyBackend(store, policy), new PolicyBackend(store, {})];
    const commands: CommandMap = {
      open: {
        handler: async (uuid: string) => {
          const { accounts } = define(admin, system);
          accounts.save(accounts.createInstance({ uuid, tenant: "a", balance: 0 }));
          if (uuid === "refused") throw new CommandError("NO", "No.");
          await accounts.persist();
        }
      }
    };
    const adapter = new BackendAdapter({ backend: secured, models: define(secured, system).orm, commands });
    const call = (input: string) => adapter.handle({ method: "command", params: { name: "open", input } } as never, as("a"));
    expect([(await call("refused")).ok, (await call("opened")).ok]).toEqual([false, true]);
    expect(admin.takePending()).toEqual([]);
    expect(await store.queryUuids({ model, where: { type: "all" }, order: [], paging: { start: 0 } }, system)).toEqual(["opened"]);
  });

  it("isn't said to be stored to what still runs of it, nor held against who uses its manager next", async () => {
    const store = new InMemoryBackend();
    const secured = new PolicyBackend(store, policy);
    let kept: ReturnType<typeof define> | undefined;
    let late: Promise<string> | undefined;
    const refuse = gate();
    const commands: CommandMap = {
      half: {
        handler: async () => {
          const { accounts } = define(secured, system);
          accounts.save(accounts.createInstance({ uuid: "half", tenant: "a", balance: 0 }));
          late = refuse.wait().then(() => accounts.persist()).then(() => "stored", (error: Error) => error.message);
          throw new CommandError("NO", "No.");
        }
      },
      open: {
        handler: async (uuid: string) => {
          const { accounts } = (kept ??= define(secured, system));
          accounts.save(accounts.createInstance({ uuid, tenant: "a", balance: 0 }));
          if (uuid === "refused") throw new CommandError("NO", "No.");
          await accounts.persist();
        }
      }
    };
    const adapter = new BackendAdapter({ backend: secured, models: define(secured, system).orm, commands });
    const call = (name: string, input = "") => adapter.handle({ method: "command", params: { name, input } } as never, as("a"));
    expect((await call("half")).ok).toBe(false);
    refuse.go();
    expect(await late).toBe("No.");
    expect([(await call("open", "refused")).ok, (await call("open", "opened")).ok]).toEqual([false, true]);
    expect(await store.queryUuids({ model, where: { type: "all" }, order: [], paging: { start: 0 } }, system)).toEqual(["opened"]);
  });

  it("is its worker's to store that runs on for long, though another command fails meanwhile", async () => {
    const store = new InMemoryBackend();
    const secured = new PolicyBackend(store, policy);
    let work = () => Promise.resolve();
    const [begin, saved] = [gate(), gate()];
    const commands: CommandMap = {
      first: {
        handler: async () => {
          const worker = begin.wait().then(async () => {
            const { accounts } = define(secured, system);
            accounts.save(accounts.createInstance({ uuid: "job", tenant: "a", balance: 0 }));
            await saved.wait();
            await accounts.persist();
          });
          work = () => worker;
          throw new CommandError("NO", "Sign in first.");
        }
      },
      other: { handler: () => Promise.reject(new CommandError("NO_FUNDS", "Not enough money.")) }
    };
    const adapter = new BackendAdapter({ backend: secured, models: define(secured, system).orm, commands });
    const call = (name: string) => adapter.handle({ method: "command", params: { name, input: null } } as never, as("a"));
    expect((await call("first")).ok).toBe(false);
    const { now } = Date;
    const later = vi.spyOn(Date, "now").mockImplementation(() => now() + 3_600_000);
    try {
      begin.go();
      await saved.reached;
      expect((await call("other")).ok).toBe(false);
      saved.go();
      await work();
    } finally {
      later.mockRestore();
    }
    expect(await store.queryUuids({ model, where: { type: "all" }, order: [], paging: { start: 0 } }, system)).toEqual(["job"]);
  });

  it("takes along what a hook has written for it, but not what the hook was told is stored", async () => {
    const store = new InMemoryBackend();
    const secured = new PolicyBackend(store, policy);
    const log = new RepositoryManager({ backend: secured }).define({ name: "cmq_line", properties: { text: text() } });
    const told: Array<Promise<string>> = [];
    const beforeSave = (_model: string, { uuid, balance }: JsonObject) => {
      if (_model !== model) return;
      const line = `${String(uuid)}, ${balance ? "and stored" : "for this alone"}`;
      log.save(log.createInstance({ uuid: line, text: "" }));
      if (balance) told.push(log.persist().then(() => line));
    };
    const top = new HooksBackend(secured, { beforeSave });
    const commands: CommandMap = {
      open: {
        handler: async ({ uuid, balance }: { uuid: string; balance: number }) => {
          const { accounts } = define(top, system);
          accounts.save(accounts.createInstance({ uuid, tenant: "a", balance }));
          if (uuid.startsWith("no")) throw new CommandError("NO", "No.");
          await accounts.persist();
        }
      }
    };
    const adapter = new BackendAdapter({ backend: top, models: define(top, system).orm, commands });
    const call = (uuid: string, balance: number) =>
      adapter.handle({ method: "command", params: { name: "open", input: { uuid, balance } } } as never, as("a"));
    await Promise.all([call("no 1", 0), call("no 2", 1), call("a", 0), call("b", 1)]);
    await log.persist(); // has nothing left
    const stored = async (name: string) =>
      (await store.queryUuids({ model: name, where: { type: "all" }, order: [], paging: { start: 0 } }, system)).sort();
    expect(await Promise.all(told)).toEqual(["no 2, and stored", "b, and stored"]);
    expect(await stored(model)).toEqual(["a", "b"]);
    expect(await stored("cmq_line")).toEqual(["a, for this alone", "b, and stored", "no 2, and stored"]);
  });
});
