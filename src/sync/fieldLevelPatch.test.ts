/**
 * `Repository.patch` / `patchWhere` over a field-level `SyncBackend`, which has no native patch: the
 * read-modify-write fallback must name the fields it wrote, or no field version moves and the edit
 * never reaches the other replicas.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SyncBackend } from "./SyncBackend.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { unset } from "../repository/patch.js";
import { embedded, text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { JsonObject } from "../core/types.js";

const ctx = SYSTEM_CONTEXT;

function device(server: InMemorySyncTarget, nodeId: string) {
  const backend = new SyncBackend({ local: new InMemoryBackend(), remote: server, nodeId, fieldLevel: true });
  const orm = new RepositoryManager({ backend });
  const notes = orm.define({ name: "Note", timestamps: true, properties: { title: text(), body: text(), meta: embedded<{ color?: string; size?: string }>() } });
  const row = async (): Promise<JsonObject> =>
    (await backend.query({ model: "Note", where: eq("uuid", "n1").serialize(), order: [], paging: { start: 0 } }, ctx))[0]!;
  const versions = async () => (await row())._fieldVersions as Record<string, string>;
  return { backend, orm, notes, row, versions };
}

/** Two replicas holding the same record, created on A. */
async function replicas() {
  const server = new InMemorySyncTarget();
  const a = device(server, "A");
  const b = device(server, "B");
  await a.notes.create({ uuid: "n1", title: "t0", body: "b0", meta: { color: "red" } });
  await a.backend.reconcile(ctx);
  await b.backend.reconcile(ctx);
  const sync = async () => {
    for (const { backend } of [a, b, a, b]) await backend.reconcile(ctx);
  };
  return { a, b, sync };
}

/** The fields whose version differs between two reads of a record's versions. */
const moved = (before: Record<string, string>, after: Record<string, string>) =>
  Object.keys(after).filter((name) => before[name] !== after[name]).sort();

describe("Repository patches over a field-level SyncBackend", () => {
  it("patch: concurrent patches of different fields both survive on both replicas", async () => {
    const { a, b, sync } = await replicas();
    const before = await a.versions();
    await a.notes.patch("n1", { title: "x" });
    await b.notes.patch("n1", { body: "y" });
    expect(moved(before, await a.versions())).toEqual(["title", "updatedAt"]);
    await sync();
    for (const replica of [a, b]) {
      expect(await replica.row()).toMatchObject({ title: "x", body: "y" });
      expect(await replica.notes.get("n1")).toMatchObject({ title: "x", body: "y" });
    }
  });

  it("patchWhere: concurrent patches of different fields both survive on both replicas", async () => {
    const { a, b, sync } = await replicas();
    const before = await a.versions();
    expect(await a.notes.patchWhere(eq("title", "t0"), { title: "x" })).toBe(1);
    expect(await b.notes.patchWhere(eq("title", "t0"), { body: "y" })).toBe(1);
    expect(moved(before, await a.versions())).toEqual(["title", "updatedAt"]);
    await sync();
    for (const { row } of [a, b]) expect(await row()).toMatchObject({ title: "x", body: "y" });
  });

  it("patch and patchWhere inside a transaction replicate too", async () => {
    const { a, b, sync } = await replicas();
    await a.orm.transaction((tx) => tx.repository<typeof a.notes>("Note").patch("n1", { title: "x" }));
    await b.orm.transaction((tx) => tx.repository<typeof b.notes>("Note").patchWhere(eq("title", "t0"), { body: "y" }));
    await sync();
    for (const { row } of [a, b]) expect(await row()).toMatchObject({ title: "x", body: "y" });
  });

  it("an unset field and a key inside an embedded field replicate, the latter as its whole field", async () => {
    const { a, b, sync } = await replicas();
    const before = await a.versions();
    await a.notes.patch("n1", { title: unset(), "meta.size": "big" } as never);
    expect(moved(before, await a.versions())).toEqual(["meta", "title", "updatedAt"]);
    await sync();
    for (const { row } of [a, b]) {
      expect((await row()).meta).toEqual({ color: "red", size: "big" });
      expect(await row()).not.toHaveProperty("title");
    }
  });

  it("a renamed field's mirrored legacy half replicates with it", async () => {
    const server = new InMemorySyncTarget();
    const open = (nodeId: string) => {
      const backend = new SyncBackend({ local: new InMemoryBackend(), remote: server, nodeId, fieldLevel: true });
      const people = new RepositoryManager({ backend }).define({
        name: "Person",
        properties: { fullName: text(), name: text({ deprecatedSince: 7, mirrors: "fullName" }) }
      });
      return { backend, people };
    };
    const a = open("A");
    const b = open("B");
    await a.people.create({ uuid: "p1", fullName: "Ann" });
    await a.backend.reconcile(ctx);
    await b.backend.reconcile(ctx);
    await a.people.patch("p1", { fullName: "Bea" });
    await a.backend.reconcile(ctx);
    await b.backend.reconcile(ctx);
    const [row] = await b.backend.query({ model: "Person", where: eq("uuid", "p1").serialize(), order: [], paging: { start: 0 } }, ctx);
    expect(row).toMatchObject({ fullName: "Bea", name: "Bea" });
  });
});
