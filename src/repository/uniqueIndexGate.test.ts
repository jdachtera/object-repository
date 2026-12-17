/**
 * A unique index declared at `define()` waits for the migration gate: on a versioned manager, while a
 * pending contract still owes it (`addIndex` with `unique`, withheld until released), provisioning
 * leaves it out, so the older build still running isn't refused writes it may legitimately make. Once
 * the contract runs, the index holds.
 */
import { describe, it, expect } from "vitest";
import { newDb } from "pg-mem";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { text } from "../properties/factories.js";
import type { Backend } from "../core/Backend.js";
import type { Migration } from "../migrations/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const STORES: Array<[string, () => Backend]> = [
  ["InMemory", () => new InMemoryBackend()],
  ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))],
  ["Postgres (pg-mem)", () => new PostgresBackend(new (newDb().adapters.createPg().Pool)())]
];

const uniqueEmail: Migration = {
  name: "0003_unique_email",
  schemaVersion: 3,
  up: (m) => m.addIndex("User", { name: "email", fields: [{ path: "email" }], unique: true })
};

/** This build: version 3 declares the unique index; `floor` is the oldest build still running. */
function build(backend: Backend, floor: number) {
  const orm = new RepositoryManager({ backend, schema: { schemaVersion: 3, minSupportedSchemaVersion: floor } });
  const users = orm.define({ name: "User", properties: { email: text() }, indexes: [{ name: "email", fields: ["email"], unique: true }] });
  return { orm, users };
}

describe("a unique index declared at define() waits for its contract", () => {
  it.each(STORES)("isn't built until the contract is released, then holds (%s)", async (_name, make) => {
    const backend = make();
    // The version-2 build's data, without the index.
    const v2 = new RepositoryManager({ backend, schema: { schemaVersion: 2 } }).define({ name: "User", properties: { email: text() } });
    await v2.save(v2.createInstance({ email: "a@x" })).persist();

    // Ship version 3: the contract is withheld while version 2 still runs.
    const v3 = build(backend, 2);
    const report = await v3.orm.migrate([uniqueEmail]);
    expect(report.deferred.map((entry) => entry.migration)).toEqual(["0003_unique_email"]);

    // A fresh process of version 3 defines the model: provisioning must not build the index yet, or
    // the version-2 build (still supported) is refused a write it may make.
    const fresh = build(backend, 2);
    await fresh.orm.ready();
    await v2.save(v2.createInstance({ email: "a@x" })).persist();
    expect(await fresh.users.all().count()).toBe(2);

    // Version 2 is retired: the duplicate is cleaned up and the contract released.
    const [, duplicate] = await fresh.users.all().list();
    await fresh.users.remove(duplicate!).persist();
    const release = build(backend, 3);
    const released = await release.orm.migrate([uniqueEmail], { applyContracts: true });
    expect(released.contracted).toEqual(["0003_unique_email"]);

    // Now it holds, for the release's process and for one started afterwards.
    const later = build(backend, 3);
    await later.orm.ready();
    for (const { users } of [release, later]) {
      await expect(users.save(users.createInstance({ email: "a@x" })).persist()).rejects.toThrow();
    }
  });

  it.each(STORES)("is built at once on a manager without versioning (%s)", async (_name, make) => {
    const backend = make();
    const orm = new RepositoryManager({ backend });
    const users = orm.define({ name: "User", properties: { email: text() }, indexes: [{ name: "email", fields: ["email"], unique: true }] });
    await orm.ready();
    await users.save(users.createInstance({ email: "a@x" })).persist();
    await expect(users.save(users.createInstance({ email: "a@x" })).persist()).rejects.toThrow();
  });

  it.each(STORES)("is built at once on a versioned manager when no contract owes it (%s)", async (_name, make) => {
    const backend = make();
    const { orm, users } = build(backend, 2);
    await orm.ready();
    await users.save(users.createInstance({ email: "a@x" })).persist();
    await expect(users.save(users.createInstance({ email: "a@x" })).persist()).rejects.toThrow();
  });
});
