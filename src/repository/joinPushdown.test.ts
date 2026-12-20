/**
 * `join` in one statement (`JoiningBackend`): on SQL a `JOIN` of the two sides, each numbered by its own
 * order, rather than a read of each side. Results are held to the reference on every engine by
 * joinRecurseSearch.test.ts; this file pins the path taken, its answers against the two-read join on a
 * page, a left join and the other side's soft-delete, and that a read rule keeps the two reads.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { gt, neq } from "../expressions/builders.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { observe, type OperationEvent } from "../backends/decorators/ObservabilityBackend.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

async function setup(backend: Backend) {
  const events: OperationEvent[] = [];
  const orm = new RepositoryManager({ backend: observe(backend, { onOperation: (event) => events.push(event) }) });
  const users = orm.define({ name: "jp_users", properties: { uid: integer(), name: text() } });
  const orders = orm.define({ name: "jp_orders", properties: { buyer: integer(), total: integer() }, softDelete: true });
  await orm.ready();
  for (const [uuid, uid] of [["u1", 1], ["u2", 2], ["u3", 3], ["u4", 4]] as const) users.save(users.createInstance({ uuid, uid, name: uuid }));
  await users.persist();
  for (const [uuid, buyer, total] of [["o1", 1, 30], ["o2", 1, 10], ["o3", 2, 20], ["o4", 3, 5], ["o5", 9, 1]] as const) orders.save(orders.createInstance({ uuid, buyer, total }));
  await orders.persist();
  await orders.remove((await orders.get("o4"))!); // soft-deleted: u3 has no live order
  await orders.persist();
  events.length = 0;
  return { users, orders, queries: () => events.filter((event) => event.operation === "query").length };
}

type Setup = Awaited<ReturnType<typeof setup>>;
const cases: Array<[string, (s: Setup) => Promise<Array<[{ uuid: string }, { uuid: string } | null]>>]> = [
  ["an inner join, both sides ordered", (s) => s.users.all().sort("uid").join(s.orders.all().sort("total"), { uid: "buyer" })],
  ["a left join", (s) => s.users.all().sort("uid", true).join(s.orders.all().sort("total"), { uid: "buyer" }, { left: true })],
  ["a page of the left side", (s) => s.users.all().sort("uid").slice(1, 3).join(s.orders.all().sort("total"), { uid: "buyer" }, { left: true })],
  ["filters on both sides", (s) => s.users.all().filter(gt("uid", 1)).sort("uid").join(s.orders.all().filter(gt("total", 15)).sort("total"), { uid: "buyer" }, { left: true })]
];

describe("join in one statement", () => {
  for (const [name, run] of cases) {
    it(`runs ${name} as the two-read join does`, async () => {
      const sql = await setup(new SQLiteBackend(new DatabaseSync(":memory:")));
      const reference = await setup(new InMemoryBackend());
      const pairs = async (s: Setup) => (await run(s)).map(([user, order]) => [user.uuid, order?.uuid ?? null]);
      expect(await pairs(sql)).toEqual(await pairs(reference));
      expect(sql.queries()).toBe(1);
    });
  }

  it("keeps the two reads behind a PolicyBackend, so its read rule applies", async () => {
    const s = await setup(new PolicyBackend(new SQLiteBackend(new DatabaseSync(":memory:")), { read: (model) => (model === "jp_orders" ? neq("uuid", "o1") : null) }));
    const pairs = (await s.users.all().sort("uid").join(s.orders.all().sort("total"), { uid: "buyer" })).map(([user, order]) => [user.uuid, order.uuid]);
    expect(pairs).toEqual([["u1", "o2"], ["u2", "o3"]]);
    expect(s.queries()).toBe(2);
  });
});
