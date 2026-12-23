/**
 * What a client's command writes is that command's alone, with the manager it makes for its caller: a command that saves
 * and then refuses has stored nothing, whoever persists meanwhile or after it, and one user's refused writes don't fail
 * another's command that persists at the same moment.
 */
import { expect } from "vitest";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { observe } from "../backends/decorators/ObservabilityBackend.js";
import { PolicyBackend, type AccessPolicy } from "../backends/decorators/PolicyBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { CommandError, type CommandMap, type CommandReply } from "./command.js";
import { integer, text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT as system, type Context } from "../core/types.js";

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
