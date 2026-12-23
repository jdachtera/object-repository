/**
 * `recurse` in one statement (`RecursingBackend`): on SQL a `WITH RECURSIVE` walk, rather than a read per
 * level. Results are held to the reference on every engine by joinRecurseSearch.test.ts; this file pins
 * the path taken, its answers against the level-by-level walk on deeper shapes, and that a read rule
 * keeps the level-by-level walk.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { all, eq, gt, neq } from "../expressions/builders.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { observe, type OperationEvent } from "../backends/decorators/ObservabilityBackend.js";
import type { Backend } from "../core/Backend.js";
import type { Expression } from "../expressions/Expression.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

async function setup(backend: Backend) {
  const events: OperationEvent[] = [];
  const orm = new RepositoryManager({ backend: observe(backend, { onOperation: (event) => events.push(event) }) });
  const nodes = orm.define({ name: "rp_nodes", properties: { parent: text(), rank: integer() }, softDelete: true });
  await orm.ready();
  // A tree under r, a diamond (x reached from both a and b), a cycle c → d → e → c, and a deleted node.
  for (const [uuid, parent, rank] of [
    ["r", null, 0], ["a", "r", 2], ["b", "r", 1], ["x", "a", 5], ["x2", "b", 4], ["y", "x", 1],
    ["c", "e", 0], ["d", "c", 1], ["e", "d", 2], ["gone", "r", 3]
  ] as const) nodes.save(nodes.createInstance({ uuid, ...(parent ? { parent } : {}), rank } as never));
  await nodes.persist();
  await nodes.remove((await nodes.get("gone"))!);
  await nodes.persist();
  events.length = 0;
  return { nodes, queries: () => events.filter((event) => event.operation === "query").length };
}

const walks: Array<[string, string, Record<string, string>, { maxDepth?: number; where?: Expression }]> = [
  ["descendants", "r", { uuid: "parent" }, {}],
  ["two levels", "r", { uuid: "parent" }, { maxDepth: 1 }],
  ["a narrowed step", "r", { uuid: "parent" }, { where: gt("rank", 1) }],
  ["ancestors", "y", { parent: "uuid" }, {}],
  ["a cycle", "c", { uuid: "parent" }, {}]
];

describe("recurse in one statement", () => {
  for (const [name, root, on, options] of walks) {
    it(`walks ${name} as the level-by-level walk does`, async () => {
      const sql = await setup(new SQLiteBackend(new DatabaseSync(":memory:")));
      const reference = await setup(new InMemoryBackend());
      const walk = async ({ nodes }: Awaited<ReturnType<typeof setup>>) =>
        (await nodes.all().filter(eq("uuid", root)).sort("rank").recurse(on, options)).map(({ record, depth }) => [record.uuid, depth]);
      expect(await walk(sql)).toEqual(await walk(reference));
      expect(sql.queries()).toBe(1);
    });
  }

  it("has those of one rank by uuid, on whatever way they are walked", async () => {
    for (const backend of [new SQLiteBackend(new DatabaseSync(":memory:")), new InMemoryBackend(), new PolicyBackend(new SQLiteBackend(new DatabaseSync(":memory:")), { read: () => all() })]) {
      const { nodes } = await setup(backend);
      for (const uuid of ["n3", "n1", "n2"]) nodes.save(nodes.createInstance({ uuid, parent: "y", rank: 1 } as never));
      await nodes.persist();
      expect((await nodes.all().filter(eq("uuid", "y")).sort("rank").recurse({ uuid: "parent" })).map(({ record }) => record.uuid)).toEqual(["y", "n1", "n2", "n3"]);
    }
  });

  it("goes round a cycle once, however large the table: a record that is its own parent is for anybody to write", async () => {
    const db = new DatabaseSync(":memory:");
    const walked: number[] = [];
    const prepare = db.prepare.bind(db);
    db.prepare = (sql: string) => {
      const statement = prepare(sql);
      const walk = /^(WITH RECURSIVE "__walk"\("__id", "__depth"\) AS \(.*\)) SELECT "rp_nodes"\.\*/s.exec(sql)?.[1];
      const all = statement.all.bind(statement) as (...params: never[]) => unknown[];
      // How many rows the walk itself goes over, for what it answers with. (Its parameters come before the order's.)
      if (walk) statement.all = ((...params: never[]) => (walked.push(Number((prepare(`${walk} SELECT COUNT(*) AS n FROM "__walk"`).get(...params) as { n: number }).n)), all(...params))) as never;
      return statement;
    };
    const { nodes } = await setup(new SQLiteBackend(db));
    for (let i = 0; i < 500; i++) nodes.save(nodes.createInstance({ uuid: `other${i}`, rank: i }));
    nodes.save(nodes.createInstance({ uuid: "loop", parent: "loop", rank: 0 } as never));
    for (let i = 0; i < 20; i++) nodes.save(nodes.createInstance({ uuid: `reply${i}`, parent: "loop", rank: i } as never));
    await nodes.persist();
    const walk = async (root: string, on: Record<string, string>) => {
      const found = await nodes.all().filter(eq("uuid", root)).recurse(on);
      return [found.length, Math.max(...found.map(({ depth }) => depth)), walked.pop()];
    };
    expect(await walk("loop", { uuid: "parent" })).toEqual([21, 1, 21]);
    expect(await walk("c", { uuid: "parent" })).toEqual([3, 2, 3]);
    expect((await walk("reply1", { parent: "uuid" })).slice(0, 2)).toEqual([2, 1]);
    expect(walked).toEqual([]);
  });

  it("walks level by level behind a PolicyBackend, so its read rule applies", async () => {
    const { nodes, queries } = await setup(new PolicyBackend(new SQLiteBackend(new DatabaseSync(":memory:")), { read: () => neq("uuid", "x") }));
    const walked = (await nodes.all().filter(eq("uuid", "r")).sort("rank").recurse({ uuid: "parent" }, { where: all() })).map(({ record }) => record.uuid);
    expect(walked).toEqual(["r", "b", "a", "x2"]); // x hidden, so y isn't reached
    expect(queries()).toBeGreaterThan(1);
  });
});
