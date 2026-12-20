/**
 * `join` (pairs of two models' records), `recurse` (trees and threads) and `search` (a portable search
 * box), held to the in-memory reference on every engine (src/testing/engines.testutil.ts).
 */
import { describe, expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { array, integer, relationToOne, text } from "../properties/factories.js";
import { eq, gt, parseTextQuery, textScore } from "../expressions/index.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("jrs_");

async function setup(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const users = orm.define({ name: "jrs_users", properties: { name: text(), n: integer(), tags: array<string>() } });
  const orders = orm.define({ name: "jrs_orders", properties: { buyer: relationToOne({ model: "jrs_users" }), total: integer(), label: text() } });
  const nodes = orm.define({ name: "jrs_nodes", properties: { title: text(), parent: text(), rank: integer() } });
  const posts = orm.define({ name: "jrs_posts", properties: { title: text(), body: text() } });
  await orm.ready();
  for (const [uuid, name, n, tags] of [
    ["u1", "Ann", 1, ["a", "b"]],
    ["u2", "Bob", 2, ["b"]],
    ["u3", "Cyd", 3, []]
  ] as const) users.save(users.createInstance({ uuid, name, n, tags: [...tags] }));
  await users.persist();
  for (const [uuid, buyer, total, label] of [
    ["o1", "u1", 10, "a"],
    ["o2", "u1", 30, "b"],
    ["o3", "u2", 20, "b"],
    ["o4", null, 5, "x"]
  ] as const) orders.save(orders.createInstance({ uuid, buyer: buyer ? await users.get(buyer) : null, total, label } as never));
  await orders.persist();
  // r → a → (a1, a2 → a21); r → b; c ↔ d a cycle
  for (const [uuid, parent, rank] of [
    ["r", null, 0],
    ["a", "r", 2],
    ["b", "r", 1],
    ["a1", "a", 1],
    ["a2", "a", 0],
    ["a21", "a2", 0],
    ["c", "d", 0],
    ["d", "c", 0]
  ] as const) nodes.save(nodes.createInstance({ uuid, title: uuid.toUpperCase(), ...(parent ? { parent } : {}), rank } as never));
  await nodes.persist();
  for (const [uuid, title, body] of [
    ["p1", "Crème brûlée", "A dessert. Creme is cream."],
    ["p2", "Bread", "Crusty bread with cream cheese"],
    ["p3", "Cream soup", "Soup of the day, no bread"],
    ["p4", "Notes", "creamery visit"]
  ] as const) posts.save(posts.createInstance({ uuid, title, body }));
  await posts.persist();
  return { users, orders, nodes, posts };
}

const ids = (rows: Array<{ uuid: string } | null>) => rows.map((row) => row?.uuid ?? null);

onEveryEngine(engines, "join: pairs, left join, relation and array keys, filters on both sides", async (backend) => {
  const { users, orders } = await setup(backend);
  const byUser = await users.all().sort("n").join(orders.all().sort("total"), { uuid: "buyer" });
  const left = await users.all().sort("n").join(orders.all().filter(gt("total", 15)).sort("total"), { uuid: "buyer" }, { left: true });
  const fromOrders = await orders.all().sort("total").join(users.all(), { buyer: "uuid" }, { left: true });
  const byTag = await orders.all().sort("total").join(users.all().sort("n"), { label: "tags" });
  return {
    byUser: byUser.map(([u, o]) => [u.uuid, o.uuid]),
    left: left.map(([u, o]) => [u.uuid, o?.uuid ?? null]),
    fromOrders: fromOrders.map(([o, u]) => [o.uuid, u?.uuid ?? null]),
    byTag: byTag.map(([o, u]) => [o.uuid, u.uuid]),
    names: byUser.map(([u]) => u.name)
  };
});

onEveryEngine(engines, "recurse: descendants, ancestors, depth bound, cycles, a narrowed step", async (backend) => {
  const { nodes } = await setup(backend);
  const walk = async (...args: Parameters<ReturnType<typeof nodes.all>["recurse"]>) => (await nodes.all().filter(eq("uuid", "r")).sort("rank").recurse(...args)).map(({ record, depth }) => [record.uuid, depth]);
  return {
    down: await walk({ uuid: "parent" }),
    shallow: await walk({ uuid: "parent" }, { maxDepth: 1 }),
    narrowed: await walk({ uuid: "parent" }, { where: gt("rank", 0) }),
    up: (await nodes.all().filter(eq("uuid", "a21")).recurse({ parent: "uuid" })).map(({ record, depth }) => [record.uuid, depth]),
    cycle: (await nodes.all().filter(eq("uuid", "c")).recurse({ uuid: "parent" })).map(({ record, depth }) => [record.uuid, depth])
  };
});

onEveryEngine(engines, "search: folded terms, phrases, exclusions, field weights, best first", async (backend) => {
  const { posts } = await setup(backend);
  const run = async (query: string, fields: Parameters<typeof textScore>[1] = ["title", "body"], limit?: number) =>
    (await posts.all().sort("uuid").search(query, { fields, limit })).map(({ record, score }) => [record.uuid, score]);
  return {
    cream: await run("cream"),
    folded: await run("CREME"),
    phrase: await run('"cream cheese"'),
    both: await run("cream bread"),
    excluded: await run("cream -bread"),
    weighted: await run("cream", { title: 3, body: 1 }),
    limited: await run("cream", ["title", "body"], 2),
    empty: await run("  ")
  };
});

describe("the search query", () => {
  it("parses words, phrases and exclusions, folded", () => {
    expect(parseTextQuery(' Crème  "Brûlée  Day" -soup -"no bread" - ')).toEqual({ include: ["creme", "brulee day"], exclude: ["soup", "no bread"] });
  });
  it("scores whole words above parts and drops an excluded record", () => {
    expect(textScore({ t: "cream creamery" }, ["t"], "cream")).toBe(3);
    expect(textScore({ t: "cream" }, ["t"], "cream -cre")).toBe(0);
    expect(textScore({ t: "cream" }, ["t"], "cream milk")).toBe(0);
  });
  it("refuses a sliced other side", async () => {
    const { users, orders } = await setup(new InMemoryBackend());
    await expect(users.all().join(orders.all().slice(0, 1), { uuid: "buyer" })).rejects.toThrow(/takes no slice/);
  });
});
