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

  it("walks level by level behind a PolicyBackend, so its read rule applies", async () => {
    const { nodes, queries } = await setup(new PolicyBackend(new SQLiteBackend(new DatabaseSync(":memory:")), { read: () => neq("uuid", "x") }));
    const walked = (await nodes.all().filter(eq("uuid", "r")).sort("rank").recurse({ uuid: "parent" }, { where: all() })).map(({ record }) => record.uuid);
    expect(walked).toEqual(["r", "b", "a", "x2"]); // x hidden, so y isn't reached
    expect(queries()).toBeGreaterThan(1);
  });
});
