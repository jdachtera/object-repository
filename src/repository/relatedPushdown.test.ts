/**
 * A semi-join run inside the store (`RelatedPushdownBackend`): on SQL, `existsIn` / `notExistsIn` over two
 * columns become `EXISTS (…)` in the one statement, rather than a read of the other model followed by an
 * `IN` list. Results are held to the reference on every engine by existsIn.test.ts; this file pins the
 * path taken, and that a read rule on the other model keeps the two reads.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { and, eq, existsIn, gte, neq, notExistsIn } from "../expressions/builders.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { observe, type OperationEvent } from "../backends/decorators/ObservabilityBackend.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

async function setup(wrap: (backend: Backend) => Backend = (backend) => backend) {
  const events: OperationEvent[] = [];
  const backend = observe(wrap(new SQLiteBackend(new DatabaseSync(":memory:"))), { onOperation: (event) => events.push(event) });
  const orm = new RepositoryManager({ backend });
  const files = orm.define({ name: "files", properties: { fid: integer(), name: text() } });
  const links = orm.define({ name: "links", properties: { fileId: integer(), kind: text(), size: integer() }, softDelete: true });
  await orm.ready();
  for (const [uuid, fid] of [["f1", 1], ["f2", 2], ["f3", 3]] as const) files.save(files.createInstance({ uuid, fid, name: uuid }));
  await files.persist();
  for (const [uuid, fileId, kind, size] of [["l1", 1, "a", 10], ["l2", 1, "b", 5], ["l3", 2, "a", 1]] as const) links.save(links.createInstance({ uuid, fileId, kind, size }));
  await links.persist();
  await links.remove((await links.get("l3"))!); // soft-deleted: f2 has no live link
  await links.persist();
  events.length = 0;
  const reads = () => events.filter((event) => event.operation === "query" || event.operation === "count").map((event) => event.model);
  return { files, links, reads };
}

describe("semi-joins pushed into the store", () => {
  it("runs existsIn and notExistsIn as one statement, the other model's soft-delete applied", async () => {
    const { files, reads } = await setup();
    const linked = await files.all().filter(existsIn("links", { fid: "fileId" })).sort("fid").list();
    expect(linked.map((file) => file.uuid)).toEqual(["f1"]);
    expect(reads()).toEqual(["files"]);
    const orphans = await files.all().filter(notExistsIn("links", { fid: "fileId" }, eq("kind", "a"))).sort("fid").list();
    expect(orphans.map((file) => file.uuid)).toEqual(["f2", "f3"]);
    expect(await files.all().filter(and(existsIn("links", { fid: "fileId" }, gte("size", 6)), gte("fid", 1))).count()).toBe(1);
    expect(reads()).toEqual(["files", "files", "files"]);
  });

  it("keeps the two reads where the keys aren't columns of one type", async () => {
    const { files, reads } = await setup();
    const named = await files.all().filter(existsIn("links", { name: "fileId" })).list(); // text against integer
    expect(named).toEqual([]);
    expect(reads()).toEqual(["links", "files"]);
  });

  it("keeps the two reads behind a PolicyBackend, so the other model's read rule applies", async () => {
    const policy = (inner: Backend) => new PolicyBackend(inner, { read: (model) => (model === "links" ? neq("uuid", "l1") : null) });
    const { files, reads } = await setup(policy);
    const linked = await files.all().filter(existsIn("links", { fid: "fileId" }, eq("kind", "a"))).list();
    expect(linked).toEqual([]); // the one live link of kind a (l1) is hidden by the rule
    expect(reads()).toEqual(["links", "files"]);
  });
});
