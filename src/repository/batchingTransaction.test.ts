/**
 * `create`, `patch`, `patchWhere`, `upsert` and `removeWhere` inside `orm.transaction`, on every engine:
 * natively in a real transaction (Postgres/MySQL), as read-then-write queued into the transaction on the
 * write-batching ones — the same answers either way. Each call sees the transaction's earlier writes, the
 * lot commits together, and a throw drops all of it.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { eq, inList } from "../expressions/builders.js";
import { inc } from "./patch.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
import type { TransactionScope } from "./RepositoryManager.js";

const engines = useEngines("btx_");

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const accounts = orm.define({ name: "btx_accounts", properties: { name: text(), balance: integer() } });
  await orm.ready();
  accounts.save(accounts.createInstance({ uuid: "a", name: "A", balance: 100 }));
  accounts.save(accounts.createInstance({ uuid: "b", name: "B", balance: 50 }));
  await accounts.persist();
  const balances = async () => (await accounts.all().sort("uuid").list()).map((r) => [r.uuid, r.balance]);

  const body = async (tx: TransactionScope) => {
    const repo = tx.repository<typeof accounts>("btx_accounts");
    const first = (await repo.patch("a", { balance: inc(10) }))?.balance;
    const second = (await repo.patch("a", { balance: inc(5) }))?.balance; // sees the first
    const guarded = await repo.patch("a", { balance: inc(1) }, { where: eq("balance", 100) }); // no longer 100
    const many = await repo.patchWhere(inList("uuid", ["a", "b"]), { balance: inc(1) });
    const upserted = (await repo.upsert(eq("name", "C"), { set: { balance: 7 }, setOnInsert: { uuid: "c" } })).balance;
    const created = (await repo.create({ uuid: "d", name: "D", balance: 1 })).inserted;
    const again = (await repo.create({ uuid: "d", name: "D", balance: 2 }, { onConflict: "ignore" })).inserted; // sees the first
    const removed = await repo.removeWhere(eq("name", "B"));
    const upsertedAgain = (await repo.upsert(eq("name", "C"), { set: { balance: 8 } })).balance; // updates the one it inserted
    return { first, second, guarded: guarded === null, many, upserted, created, again, removed, upsertedAgain };
  };

  const rolledBack = await orm
    .transaction(async (tx) => {
      await body(tx);
      throw new Error("rollback");
    })
    .catch((error: Error) => error.message);
  const afterRollback = await balances();
  const inside = await orm.transaction((tx) => body(tx));
  return { rolledBack, afterRollback, inside, after: await balances() };
}

describe("native writes inside orm.transaction", () => {
  onEveryEngine(engines, "join the transaction: read their own writes, commit together, roll back together", scenario, undefined, {
    "Postgres (pg-mem)": "pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation)"
  });

  it("the reference's answers", async () => {
    expect(await scenario(engines.reference())).toEqual({
      rolledBack: "rollback",
      afterRollback: [
        ["a", 100],
        ["b", 50]
      ],
      inside: { first: 110, second: 115, guarded: true, many: 2, upserted: 7, created: true, again: false, removed: 1, upsertedAgain: 8 },
      after: [
        ["a", 116],
        ["c", 8],
        ["d", 1]
      ]
    });
  });
});
