/**
 * The version gate: what runs, what is withheld, and what survives the migration list being edited.
 *
 * The headline guarantee under test — **a bare `migrate()` never destroys anything.** Expands apply,
 * contracts are reported, and releasing one takes both a raised floor and an explicit `applyContracts`.
 */
import { describe, it, expect, vi } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { newDb } from "pg-mem";
import { runMigrations, rollbackMigrations, gateOpen, MigrationLockedError } from "./run.js";
import { BackendJournal, MIGRATION_LOG_MODEL, acquireLock, LOCK_LEASE_MS, LOCK_RENEW_MS } from "./journal.js";
import { SchemaVersionError, MigrationBlockedError } from "./errors.js";
import { everything } from "./paging.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { JsonObject } from "../core/types.js";
import type { Migration } from "./types.js";

const ctx = SYSTEM_CONTEXT;
let clock = 1000;
const now = () => clock++;

const models = { User: { fields: [], indexes: [] } };
const run = (backend: Backend, migrations: Migration[], over: Record<string, unknown> = {}) =>
  runMigrations(backend, migrations, { models, now, ...over });

async function seeded(): Promise<InMemoryBackend> {
  const backend = new InMemoryBackend();
  backend.save("User", { uuid: "u1", name: "Ann" }, ctx);
  backend.save("User", { uuid: "u2", name: "Bo" }, ctx);
  await backend.persist(ctx);
  return backend;
}

const readUsers = (backend: Backend): Promise<JsonObject[]> =>
  backend.query({ model: "User", where: everything(), order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx);

/** The canonical case: rename `name` → `fullName`, introduced at schema version 7. */
const rename = (): Migration => ({
  name: "0012_fullname",
  schemaVersion: 7,
  up: (m) => m.renameField("User", "name", "fullName", "text")
});

describe("gateOpen", () => {
  it("is always open for an unversioned migration", () => {
    expect(gateOpen({ name: "m", up: () => undefined }, 0)).toBe(true);
  });

  it("opens only once the floor reaches the migration's version", () => {
    const migration = { name: "m", schemaVersion: 7, up: () => undefined };
    expect(gateOpen(migration, 6)).toBe(false);
    expect(gateOpen(migration, 7)).toBe(true);
    expect(gateOpen(migration, 8)).toBe(true);
  });
});

describe("a closed gate withholds the destructive half", () => {
  it("expands now, defers the drop, and reports it", async () => {
    const backend = await seeded();
    const report = await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 5 });

    expect(report.expanded).toEqual(["0012_fullname"]);
    expect(report.contracted).toEqual([]);
    expect(report.deferred).toHaveLength(1);
    expect(report.deferred[0]).toMatchObject({ migration: "0012_fullname", gate: 7, minSupported: 5 });
    expect(report.deferred[0]!.reason).toContain("drops User.name");

    // Both fields present: the new one back-filled, the old one still authoritative for old readers.
    expect(await readUsers(backend)).toEqual([
      { uuid: "u1", name: "Ann", fullName: "Ann" },
      { uuid: "u2", name: "Bo", fullName: "Bo" }
    ]);
  });

  it("is idempotent — re-running changes nothing and keeps reporting the debt", async () => {
    const backend = await seeded();
    const migrations = [rename()];
    await run(backend, migrations, { schemaVersion: 7, minSupportedSchemaVersion: 5 });
    const second = await run(backend, migrations, { schemaVersion: 7, minSupportedSchemaVersion: 5 });

    expect(second.expanded).toEqual([]);
    expect(second.deferred).toHaveLength(1);
    expect(await readUsers(backend)).toEqual([
      { uuid: "u1", name: "Ann", fullName: "Ann" },
      { uuid: "u2", name: "Bo", fullName: "Bo" }
    ]);
  });
});

describe("an open gate still needs an explicit release", () => {
  it("reports the contract as releasable but does NOT run it", async () => {
    const backend = await seeded();
    const migrations = [rename()];
    await run(backend, migrations, { schemaVersion: 7, minSupportedSchemaVersion: 5 });

    const raised = await run(backend, migrations, { schemaVersion: 7, minSupportedSchemaVersion: 7 });
    expect(raised.releasable).toHaveLength(1);
    expect(raised.contracted).toEqual([]);
    expect((await readUsers(backend))[0]).toHaveProperty("name"); // still there

    const released = await run(backend, migrations, {
      schemaVersion: 7,
      minSupportedSchemaVersion: 7,
      applyContracts: true
    });
    expect(released.contracted).toEqual(["0012_fullname"]);
    expect(await readUsers(backend)).toEqual([
      { uuid: "u1", fullName: "Ann" },
      { uuid: "u2", fullName: "Bo" }
    ]);
  });

  it("adopts what an old writer wrote during the window before dropping", async () => {
    const backend = await seeded();
    const migrations = [rename()];
    await run(backend, migrations, { schemaVersion: 7, minSupportedSchemaVersion: 5 });

    // An old build, still running, updates the legacy field it knows about.
    backend.save("User", { uuid: "u1", name: "Ann-updated", fullName: "Ann" }, ctx, ["name"]);
    await backend.persist(ctx);

    await run(backend, migrations, { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true });

    // The contract-side re-copy is what saves this write from being thrown away by the drop.
    expect((await readUsers(backend))[0]).toEqual({ uuid: "u1", fullName: "Ann-updated" });
  });

  it.each([
    ["in memory", async () => seeded()],
    [
      "Postgres (lowered)",
      async () => {
        const { Pool } = newDb().adapters.createPg();
        const backend = new PostgresBackend(new Pool());
        await backend.registerModel("User", [], [{ name: "name", type: "text" }, { name: "fullName", type: "text" }]);
        const source = await seeded();
        for (const row of await readUsers(source)) backend.save("User", row, ctx);
        await backend.persist(ctx);
        return backend;
      }
    ]
  ] as const)("adopts an old writer clearing the field, rather than undoing it (%s)", async (_name, make) => {
    const backend = await make();
    const migrations = [rename()];
    const sqlModels = { User: { fields: [{ name: "name", type: "text" as const }, { name: "fullName", type: "text" as const }], indexes: [] } };
    await run(backend, migrations, { schemaVersion: 7, minSupportedSchemaVersion: 5, models: sqlModels });

    // An old build, still running, clears the legacy field it knows about.
    backend.save("User", { uuid: "u1", fullName: "Ann" }, ctx, ["name"]);
    await backend.persist(ctx);

    await run(backend, migrations, { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true, models: sqlModels });
    expect((await readUsers(backend))[0]).toEqual({ uuid: "u1" });
  });

  it("marks the migration complete afterwards", async () => {
    const backend = await seeded();
    const migrations = [rename()];
    const opts = { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true };
    await run(backend, migrations, opts);
    const again = await run(backend, migrations, opts);

    expect(again.skipped).toEqual(["0012_fullname"]);
    expect(again.contracted).toEqual([]);
  });
});

describe("the journal owns the debt, not the source file", () => {
  it("releases a contract after the migration was deleted from the array", async () => {
    const backend = await seeded();
    await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 5 });

    // Months later the migration is tidied out of the codebase — the store still owes the drop.
    const floorOnly = await run(backend, [], { schemaVersion: 7, minSupportedSchemaVersion: 7 });
    // Reported, not forgotten: the journal's record is what's owed.
    expect(floorOnly.releasable).toMatchObject([{ migration: "0012_fullname", orphaned: true }]);
    expect(floorOnly.releasable[0]!.ops.map((op) => op.kind)).toEqual(["copyField", "dropField"]);

    const report = await run(backend, [], { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true });
    expect(report.contracted).toEqual(["0012_fullname"]);
    expect(await readUsers(backend)).toEqual([
      { uuid: "u1", fullName: "Ann" },
      { uuid: "u2", fullName: "Bo" }
    ]);
    const journal = new BackendJournal(backend, ctx);
    expect((await journal.load()).some((row) => row.status === "pending")).toBe(false);
  });

  it("reports a deleted migration's debt as deferred while its gate is closed", async () => {
    const backend = await seeded();
    await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 5 });
    const report = await run(backend, [], { schemaVersion: 7, minSupportedSchemaVersion: 6 });
    expect(report.deferred).toMatchObject([{ migration: "0012_fullname", gate: 7, orphaned: true }]);
  });

  it("refuses to release a deleted migration's transform, whose code is gone", async () => {
    const backend = await seeded();
    const prune: Migration = {
      name: "0013_prune",
      schemaVersion: 7,
      transforms: { drop: () => null },
      up: (m) => m.transform("User", "drop", [])
    };
    await run(backend, [prune], { schemaVersion: 7, minSupportedSchemaVersion: 5 });

    await expect(
      run(backend, [], { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true })
    ).rejects.toMatchObject({ blockers: [{ code: "UNRECOVERABLE_CONTRACT", migration: "0013_prune" }] });
    expect(await readUsers(backend)).toHaveLength(2);

    // Restoring the migration makes the debt payable again.
    const report = await run(backend, [prune], { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true });
    expect(report.contracted).toEqual(["0013_prune"]);
    expect(await readUsers(backend)).toEqual([]);
  });

  it("re-derives the debt from an unchanged source when the contract row is missing", async () => {
    const backend = await seeded();
    await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 5 });
    // A crash between the expand-row and contract-row writes leaves no contract row at all.
    const journal = new BackendJournal(backend, ctx);
    await journal.remove("0012_fullname", "contract");

    const report = await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 7 });
    expect(report.releasable).toMatchObject([{ migration: "0012_fullname" }]);
  });

  it("prefers the recorded ops over an edited migration body when releasing", async () => {
    const backend = await seeded();
    await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 5 });

    // The author rewrites the migration's contract half after the expand already ran.
    const edited: Migration = {
      name: "0012_fullname",
      schemaVersion: 7,
      up: (m) => m.dropField("User", "somethingElse")
    };

    await expect(
      run(backend, [edited], { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true })
    ).rejects.toThrow(MigrationBlockedError);
  });
});

describe("unversioned migrations behave exactly as before", () => {
  it("runs the whole thing in one pass", async () => {
    const backend = await seeded();
    const report = await run(backend, [
      { name: "m1", up: (m) => m.renameField("User", "name", "fullName", "text") }
    ]);

    expect(report.applied).toEqual(["m1"]);
    expect(report.deferred).toEqual([]);
    expect(report.releasable).toEqual([]);
    expect(await readUsers(backend)).toEqual([
      { uuid: "u1", fullName: "Ann" },
      { uuid: "u2", fullName: "Bo" }
    ]);
  });
});

describe("version invariants", () => {
  it("rejects a floor above the declared version", async () => {
    await expect(
      run(await seeded(), [], { schemaVersion: 3, minSupportedSchemaVersion: 5 })
    ).rejects.toThrow(SchemaVersionError);
  });

  it("rejects an older build run against a newer store", async () => {
    const backend = await seeded();
    await run(backend, [], { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true });
    await expect(run(backend, [], { schemaVersion: 5 })).rejects.toThrow(/already at 7/);
  });

  it("defaults the floor to one version back, so a bump alone destroys nothing", async () => {
    const backend = await seeded();
    const report = await run(backend, [rename()], { schemaVersion: 7 }); // no explicit floor
    expect(report.deferred).toHaveLength(1);
    expect(report.deferred[0]!.minSupported).toBe(6);
  });

  it("does not record a raised floor that released nothing", async () => {
    const backend = await seeded();
    await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 5 });
    // An operator raises the floor by mistake but passes no applyContracts: nothing ran, so nothing
    // about that mistake should become permanent.
    await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 7 });

    const state = await new BackendJournal(backend, ctx).readSchemaState();
    expect(state?.minSupportedSchemaVersion).toBe(0);
  });

  it("rejects duplicate migration names", async () => {
    const dup = { name: "same", up: () => undefined };
    await expect(run(await seeded(), [dup, { ...dup }])).rejects.toThrow(/Duplicate migration name/);
  });
});

describe("rollback", () => {
  it("reverts the most recent migration via its down()", async () => {
    const backend = await seeded();
    const migration: Migration = {
      name: "m1",
      up: (m) => m.addField("User", "tier", "text", { fill: "free" }),
      down: (m) => m.dropField("User", "tier")
    };
    await run(backend, [migration]);
    expect((await readUsers(backend))[0]).toHaveProperty("tier", "free");

    const report = await rollbackMigrations(backend, [migration], 1, { models, now });
    expect(report.applied).toEqual(["m1"]);
    expect((await readUsers(backend))[0]).not.toHaveProperty("tier");

    // ...and the journal forgot it, so a later migrate re-applies rather than skipping.
    const rerun = await run(backend, [migration]);
    expect(rerun.expanded).toEqual(["m1"]);
  });

  it("refuses a migration with no down() — rather than reverting an older one in its place", async () => {
    const backend = await seeded();
    const older: Migration = { name: "m0", up: (m) => m.addField("User", "a", "text"), down: (m) => m.dropField("User", "a") };
    const migration: Migration = { name: "m1", up: (m) => m.addField("User", "tier", "text", { fill: "x" }) };
    await run(backend, [older, migration]);

    await expect(rollbackMigrations(backend, [older, migration], 1, { models, now })).rejects.toMatchObject({
      blockers: [{ code: "ROLLBACK_REFUSED", migration: "m1" }]
    });
    const log = await new BackendJournal(backend, ctx).load();
    expect(log.some((row) => row.name === "m0")).toBe(true); // the older one was not reverted instead
  });

  it("refuses once a released contract has destroyed data down() cannot restore", async () => {
    const backend = await seeded();
    const migration: Migration = {
      name: "0009_drop_name",
      schemaVersion: 7,
      up: (m) => m.dropField("User", "name"),
      // `down` can re-declare the field, but the values are gone — which is exactly why this is refused.
      down: (m) => m.addField("User", "name", "text")
    };
    await run(backend, [migration], { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true });

    await expect(rollbackMigrations(backend, [migration], 1, { models, now })).rejects.toMatchObject({
      blockers: [{ code: "ROLLBACK_REFUSED", migration: "0009_drop_name" }]
    });
  });

  it("reverts the later of two migrations applied in the same millisecond", async () => {
    const backend = await seeded();
    const frozen = () => 5000;
    const first: Migration = { name: "m1", up: (m) => m.addField("User", "a", "text", { fill: "1" }), down: (m) => m.dropField("User", "a") };
    const second: Migration = { name: "m2", up: (m) => m.addField("User", "b", "text", { fill: "2" }), down: (m) => m.dropField("User", "b") };
    await runMigrations(backend, [first, second], { models, now: frozen });

    const report = await rollbackMigrations(backend, [first, second], 1, { models, now: frozen });
    expect(report.applied).toEqual(["m2"]);
    expect((await readUsers(backend))[0]).toMatchObject({ a: "1" });
  });

  it("refuses to roll back mid-window, where the legacy field is authoritative", async () => {
    const backend = await seeded();
    const migration: Migration = { ...rename(), down: (m) => m.renameField("User", "fullName", "name", "text") };
    await run(backend, [migration], { schemaVersion: 7, minSupportedSchemaVersion: 5 });
    await expect(rollbackMigrations(backend, [migration], 1, { models, now })).rejects.toThrow(/mid-window/);
  });

  it("refuses a migration that isn't declared any more rather than reach past it", async () => {
    const backend = await seeded();
    const older: Migration = { name: "m0", up: (m) => m.addField("User", "a", "text"), down: (m) => m.dropField("User", "a") };
    const newer: Migration = { name: "m1", up: (m) => m.addField("User", "b", "text"), down: (m) => m.dropField("User", "b") };
    await run(backend, [older, newer]);
    await expect(rollbackMigrations(backend, [older], 1, { models, now })).rejects.toThrow(/not declared/);
  });

  it("does roll back a released rename, whose values live on under the new name", async () => {
    const backend = await seeded();
    const migration: Migration = {
      name: "0012_fullname",
      schemaVersion: 7,
      up: (m) => m.renameField("User", "name", "fullName", "text"),
      down: (m) => m.renameField("User", "fullName", "name", "text")
    };
    await run(backend, [migration], { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true });

    const report = await rollbackMigrations(backend, [migration], 1, { models, now });
    expect(report.applied).toEqual(["0012_fullname"]);
    expect(await readUsers(backend)).toEqual([
      { uuid: "u1", name: "Ann" },
      { uuid: "u2", name: "Bo" }
    ]);
  });
});

describe("the journal is stored through the plain Backend seam", () => {
  it("keeps one row per (migration, phase)", async () => {
    const backend = await seeded();
    await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 5 });

    const rows = await backend.query(
      { model: MIGRATION_LOG_MODEL, where: everything(), order: [], paging: { start: 0 } },
      ctx
    );
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => `${String(row.phase)}:${String(row.status)}`).sort()).toEqual([
      "contract:pending",
      "expand:applied"
    ]);
  });
});

describe("the deploy timeline documented in docs/MIGRATIONS.md", () => {
  const migrations: Migration[] = [
    { name: "0012_fullname", schemaVersion: 7, up: (m) => m.renameField("User", "name", "fullName", "text") }
  ];

  it("behaves exactly as the guide describes, step by step", async () => {
    const backend = await seeded();

    // 1. Ship the migration: only the expand runs, and the drop is reported as deferred.
    const shipped = await run(backend, migrations, { schemaVersion: 7, minSupportedSchemaVersion: 5 });
    expect(shipped.expanded).toEqual(["0012_fullname"]);
    expect(shipped.deferred).toHaveLength(1);
    expect(shipped.deferred[0]).toMatchObject({ migration: "0012_fullname", gate: 7, minSupported: 5 });
    expect(shipped.deferred[0]!.reason).toContain("drops User.name");
    expect(shipped.contracted).toEqual([]);

    // 2. Both fields are in the store, so either generation can read.
    expect(await readUsers(backend)).toEqual([
      { uuid: "u1", name: "Ann", fullName: "Ann" },
      { uuid: "u2", name: "Bo", fullName: "Bo" }
    ]);

    // 3. Raise the floor: permitted, still not run.
    const raised = await run(backend, migrations, { schemaVersion: 7, minSupportedSchemaVersion: 7 });
    expect(raised.releasable).toHaveLength(1);
    expect(raised.contracted).toEqual([]);
    expect((await readUsers(backend))[0]).toHaveProperty("name");

    // 4. Release it deliberately.
    const released = await run(backend, migrations, {
      schemaVersion: 7,
      minSupportedSchemaVersion: 7,
      applyContracts: true
    });
    expect(released.contracted).toEqual(["0012_fullname"]);
    expect(await readUsers(backend)).toEqual([
      { uuid: "u1", fullName: "Ann" },
      { uuid: "u2", fullName: "Bo" }
    ]);
  });
});

describe("the migration lease", () => {
  it("refuses a second runner while the first holds it", async () => {
    const backend = await seeded();
    const held = await acquireLock(backend, ctx, now, "replica-a");
    expect(held).not.toBeNull();

    // The accident this exists for: two replicas booting together, both seeing the same pending set.
    await expect(
      runMigrations(backend, [rename()], { models, now, schemaVersion: 7, minSupportedSchemaVersion: 5 })
    ).rejects.toThrow(MigrationLockedError);

    await held!.release();
  });

  it("releases the lease afterwards, so the next deploy is not blocked", async () => {
    const backend = await seeded();
    await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 5 });

    // A second run proceeds normally — the lease from the first was released.
    const second = await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 5 });
    expect(second.deferred).toHaveLength(1);
  });

  it("releases the lease even when a migration throws", async () => {
    const backend = await seeded();
    const exploding: Migration[] = [
      { name: "boom", up: () => { throw new Error("migration failed"); } }
    ];
    await expect(run(backend, exploding)).rejects.toThrow("migration failed");

    // A failed deploy must not wedge every future one.
    await expect(run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 5 })).resolves.toBeDefined();
  });

  it("lets a later runner take over an expired lease, so a dead process does not wedge deploys", async () => {
    const backend = await seeded();
    await acquireLock(backend, ctx, () => 0, "dead-replica"); // leased at t=0, expiring at the lease length

    const afterExpiry = () => LOCK_LEASE_MS + 1;
    const taken = await acquireLock(backend, ctx, afterExpiry, "replica-b");
    expect(taken).not.toBeNull();
  });

  it("is renewed on a timer through one long statement, so a successor can't start alongside", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      // A store whose page read hangs until released: a native index build or a huge UPDATE.
      let release!: () => void;
      let stalled!: () => void;
      const reached = new Promise<void>((resolve) => (stalled = resolve));
      class SlowStore extends InMemoryBackend {
        hang = false;
        override async query(...args: Parameters<InMemoryBackend["query"]>) {
          if (this.hang && args[0].model === "User") {
            this.hang = false;
            stalled();
            await new Promise<void>((resolve) => (release = resolve));
          }
          return super.query(...args);
        }
      }
      const backend = new SlowStore();
      backend.save("User", { uuid: "u1", n: 1 }, ctx);
      await backend.persist(ctx);
      let t = 0;
      const clock = () => t;
      backend.hang = true;
      const first = runMigrations(
        backend,
        [{ name: "0001_double", transforms: { double: (row) => ({ ...row, n: Number(row.n) * 2 }) }, up: (m) => m.transform("User", "double", ["n"]) }],
        { models, now: clock }
      );
      await reached;

      // Four minutes into the statement the timer renews; at six, past the lease the run started
      // with, a second runner must still find it held.
      t = 4 * 60_000;
      vi.advanceTimersByTime(LOCK_RENEW_MS);
      await new Promise((resolve) => setTimeout(resolve, 20));
      t = 6 * 60_000;
      await expect(runMigrations(backend, [], { models, now: clock, lockOwner: "successor" })).rejects.toThrow(MigrationLockedError);

      release();
      await expect(first).resolves.toMatchObject({ applied: ["0001_double"] });
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops a runner whose timer finds the lease taken, at its next renewal", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const backend = await seeded();
      let t = 0;
      const lease = (await acquireLock(backend, ctx, () => t, "stalled"))!;
      const stop = lease.keepAlive();
      // It stalled past its lease (its timer, too, was starved), and a successor took over.
      t = LOCK_LEASE_MS + 1;
      expect(await acquireLock(backend, ctx, () => t, "successor")).not.toBeNull();
      vi.advanceTimersByTime(LOCK_RENEW_MS);
      await new Promise((resolve) => setTimeout(resolve, 20));
      stop();
      // Not due for a renewal by the clock, but the timer saw it lost: the runner stops at once.
      await expect(lease.renew()).rejects.toThrow(MigrationLockedError);
    } finally {
      vi.useRealTimers();
    }
  });

  it("can be skipped by a caller that already guarantees a single runner", async () => {
    const backend = await seeded();
    await acquireLock(backend, ctx, now, "someone-else");
    await expect(run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 5, skipLock: true })).resolves.toBeDefined();
  });
});

describe("a bare migrate() never destroys, even with the gate already open", () => {
  // The realistic trigger: the floor is already 7 to release an earlier contract, and a developer
  // adds another v7 migration. Its gate is open the moment it is first seen.
  it("withholds a gated drop whose gate is open on first sight", async () => {
    const backend = await seeded();
    const report = await run(
      backend,
      [{ name: "0014_drop", schemaVersion: 7, up: (m) => m.dropField("User", "name") }],
      { schemaVersion: 7, minSupportedSchemaVersion: 7 }
    );
    expect(report.releasable).toMatchObject([{ migration: "0014_drop" }]);
    expect(report.contracted).toEqual([]);
    expect((await readUsers(backend)).map((user) => user.name)).toEqual(["Ann", "Bo"]);
  });

  it("splits a gated rename whose gate is open on first sight", async () => {
    const backend = await seeded();
    const report = await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 7 });
    expect(report.releasable).toMatchObject([{ migration: "0012_fullname" }]);
    expect(await readUsers(backend)).toEqual([
      { uuid: "u1", name: "Ann", fullName: "Ann" },
      { uuid: "u2", name: "Bo", fullName: "Bo" }
    ]);
  });

  it("runs it whole, in one pass, once applyContracts is given — and reports the contract", async () => {
    const backend = await seeded();
    const report = await run(backend, [rename()], {
      schemaVersion: 7,
      minSupportedSchemaVersion: 7,
      applyContracts: true
    });
    expect(report.contracted).toEqual(["0012_fullname"]);
    expect(await readUsers(backend)).toEqual([
      { uuid: "u1", fullName: "Ann" },
      { uuid: "u2", fullName: "Bo" }
    ]);
    // Nothing left owing, and a re-run is a no-op.
    const again = await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true });
    expect(again.skipped).toEqual(["0012_fullname"]);
  });

  it("withholds a transform unless it is declared expand", async () => {
    const backend = await seeded();
    const prune: Migration = {
      name: "0015_prune",
      schemaVersion: 7,
      transforms: { drop: () => null },
      up: (m) => m.transform("User", "drop", [])
    };
    const report = await run(backend, [prune], { schemaVersion: 7, minSupportedSchemaVersion: 5 });
    expect(report.deferred).toMatchObject([{ migration: "0015_prune" }]);
    expect(await readUsers(backend)).toHaveLength(2);
  });

  it("runs a declared-expand backfill, but fails it rather than let it delete", async () => {
    const backend = await seeded();
    const backfill: Migration = {
      name: "0016_tier",
      schemaVersion: 7,
      transforms: { tier: (row) => ({ ...row, tier: "free" }) },
      up: (m) => m.transform("User", "tier", ["tier"], undefined, { phase: "expand" })
    };
    await run(backend, [backfill], { schemaVersion: 7, minSupportedSchemaVersion: 5 });
    expect((await readUsers(backend)).map((user) => user.tier)).toEqual(["free", "free"]);

    const liar: Migration = {
      name: "0017_liar",
      schemaVersion: 7,
      transforms: { drop: () => null },
      up: (m) => m.transform("User", "drop", [], undefined, { phase: "expand" })
    };
    await expect(run(backend, [liar], { schemaVersion: 7, minSupportedSchemaVersion: 5 })).rejects.toThrow(
      /declared phase "expand" but deleted/
    );
    expect(await readUsers(backend)).toHaveLength(2);
  });

  it("withholds an overwriting copy", async () => {
    const backend = await seeded();
    backend.save("User", { uuid: "u1", name: "Ann", nick: "annie" }, ctx);
    await backend.persist(ctx);
    const report = await run(
      backend,
      [{ name: "0018_nick", schemaVersion: 7, up: (m) => m.copyField("User", "name", "nick", "text", { overwrite: true }) }],
      { schemaVersion: 7, minSupportedSchemaVersion: 5 }
    );
    expect(report.deferred).toMatchObject([{ migration: "0018_nick" }]);
    expect((await readUsers(backend))[0]!.nick).toBe("annie");
  });
});

describe("every refusal comes before any operation", () => {
  it("refuses a drifted migration before running the contract it guards or anything after it", async () => {
    const backend = await seeded();
    await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 5 });

    const edited: Migration = { ...rename(), up: (m) => m.renameField("User", "name", "displayName", "text") };
    const later: Migration = { name: "0020_later", up: (m) => m.addField("User", "later", "text", { fill: "x" }) };
    await expect(
      run(backend, [edited, later], { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true })
    ).rejects.toMatchObject({ blockers: [{ code: "CHECKSUM_DRIFT" }] });

    // Neither the drifted contract nor the later migration ran.
    expect(await readUsers(backend)).toEqual([
      { uuid: "u1", name: "Ann", fullName: "Ann" },
      { uuid: "u2", name: "Bo", fullName: "Bo" }
    ]);
    const log = await new BackendJournal(backend, ctx).load();
    expect(log.some((row) => row.name === "0020_later")).toBe(false);
  });

  it("refuses a narrowing retype late in the list before an earlier migration runs", async () => {
    const backend = await seeded();
    await expect(
      run(backend, [
        { name: "a", up: (m) => m.addField("User", "tier", "text", { fill: "free" }) },
        { name: "b", up: (m) => m.retypeField("User", "age", "float", "integer") }
      ])
    ).rejects.toMatchObject({ blockers: [{ code: "NARROWING_RETYPE" }] });
    expect((await readUsers(backend))[0]).not.toHaveProperty("tier");
  });

  it("reports an inconsistent journal as a blocker", async () => {
    const backend = await seeded();
    await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true });
    await new BackendJournal(backend, ctx).remove("0012_fullname", "expand");
    await expect(run(backend, [rename()], { schemaVersion: 7 })).rejects.toMatchObject({
      blockers: [{ code: "JOURNAL_INCONSISTENT" }]
    });
  });
});

describe("a rollback that fails part-way", () => {
  it("reports each migration it did revert as it goes, so callers can account for them", async () => {
    const backend = await seeded();
    const first: Migration = { name: "m1", up: (m) => m.addField("User", "a", "text"), down: () => { throw new Error("down failed"); } };
    const second: Migration = { name: "m2", up: (m) => m.addField("User", "b", "text", { fill: "B" }), down: (m) => m.dropField("User", "b") };
    await run(backend, [first, second]);

    const reverted: string[] = [];
    await expect(
      rollbackMigrations(backend, [first, second], 2, { models, now, onRolledBack: (migration) => void reverted.push(migration.name) })
    ).rejects.toThrow("down failed");
    expect(reverted).toEqual(["m2"]);
  });
});

describe("rollback refusals judge the migration being reverted, not its neighbours", () => {
  it("reverts a plain migration applied after one still mid-window", async () => {
    const backend = await seeded();
    const windowed: Migration = { ...rename(), down: (m) => m.renameField("User", "fullName", "name", "text") };
    const plain: Migration = { name: "m2", up: (m) => m.addField("User", "tier", "text", { fill: "x" }), down: (m) => m.dropField("User", "tier") };
    await run(backend, [windowed, plain], { schemaVersion: 7, minSupportedSchemaVersion: 5 });
    await expect(rollbackMigrations(backend, [windowed, plain], 1, { models, now })).resolves.toMatchObject({ applied: ["m2"] });
  });

  it("reverts a plain migration applied after one that destroyed data", async () => {
    const backend = await seeded();
    const destructive: Migration = { name: "m1", up: (m) => m.dropField("User", "name"), down: (m) => m.addField("User", "name", "text") };
    const plain: Migration = { name: "m2", up: (m) => m.addField("User", "tier", "text"), down: (m) => m.dropField("User", "tier") };
    await run(backend, [destructive, plain]);
    await expect(rollbackMigrations(backend, [destructive, plain], 1, { models, now })).resolves.toMatchObject({ applied: ["m2"] });
    await expect(rollbackMigrations(backend, [destructive, plain], 1, { models, now })).rejects.toThrow(/destroyed data/);
  });

  it("lists a migration whose expand and contract ran in one call once", async () => {
    const backend = await seeded();
    const report = await run(backend, [rename()], { schemaVersion: 7, minSupportedSchemaVersion: 7, applyContracts: true });
    expect(report.applied).toEqual(["0012_fullname"]);
  });
});


describe("a later migration on what an earlier one still owes", () => {
  const drop: Migration = { name: "0001_drop_nick", schemaVersion: 2, up: (m) => m.dropField("User", "nick") };
  const add: Migration = { name: "0002_nick", schemaVersion: 3, up: (m) => m.addField("User", "nick", "text", { fill: "new" }) };
  const names = async (backend: Backend) => (await readUsers(backend)).map((user) => ({ name: user.name, nick: user.nick }));
  /** Ann and Bo with a nick each, and `first` run but for its contract. */
  async function owing(first: Migration): Promise<InMemoryBackend> {
    const backend = await seeded();
    for (const user of await readUsers(backend)) backend.save("User", { ...user, nick: `${String(user.uuid)}!` }, ctx, ["nick"]);
    await backend.persist(ctx);
    expect((await run(backend, [first], { schemaVersion: 2, minSupportedSchemaVersion: 1 })).deferred).toHaveLength(1);
    return backend;
  }
  const refusal = async (attempt: Promise<unknown>): Promise<string> =>
    attempt.then(
      () => "",
      (error: Error) => error.message
    );

  it("says what to release, and how to give it up", async () => {
    const backend = await owing(drop);
    const message = await refusal(run(backend, [drop, add], { schemaVersion: 3, minSupportedSchemaVersion: 1 }));
    expect(message).toContain('"0001_drop_nick" still owes dropField(User.nick), and "0002_nick" comes after it with addField(User.nick)');
    expect(message).toContain("applyContracts: true and minSupportedSchemaVersion 2 or higher");
    expect(message).toContain('settleContracts: ["0001_drop_nick"]');

    // Given up, the field stays as it is, and the migration that wants it goes ahead at once.
    const report = await run(backend, [drop, add], { schemaVersion: 3, minSupportedSchemaVersion: 1, settleContracts: ["0001_drop_nick"] });
    expect(report).toMatchObject({ expanded: ["0002_nick"], contracted: [], deferred: [], settled: [{ migration: "0001_drop_nick" }] });
    expect(await names(backend)).toEqual([{ name: "Ann", nick: "u1!" }, { name: "Bo", nick: "u2!" }]);
    // Its `down` would undo a drop that never ran.
    const undoable = [{ ...drop, down: add.up }, { ...add, down: drop.up }];
    await rollbackMigrations(backend, undoable, 1, { models, now });
    await expect(rollbackMigrations(backend, undoable, 1, { models, now })).rejects.toThrow(/given up/);
  });

  it("gives up only what a run left owed: a store the migration is new to runs it as ever", async () => {
    const backend = await owing({ ...drop, name: "0000_other", up: (m) => m.dropField("User", "other") });
    const options = { schemaVersion: 2, minSupportedSchemaVersion: 1, settleContracts: ["0001_drop_nick", "no_such"] };
    expect((await run(backend, [drop], options)).deferred.map((entry) => entry.migration)).toContain("0001_drop_nick");
  });

  it("holds an ungated migration back too, whose steps all run at once", async () => {
    const rename: Migration = { name: "0001_full", schemaVersion: 2, up: (m) => m.renameField("User", "name", "fullName", "text") };
    const backend = await owing(rename);
    // The re-copy still owed would find the old field gone, and clear the new one with it.
    const message = await refusal(run(backend, [rename, { name: "0002_drop", up: (m) => m.dropField("User", "name") }], { schemaVersion: 2, minSupportedSchemaVersion: 1 }));
    expect(message).toContain("PHASE_REORDER");
    expect(message).toContain("dropField(User.name)");
  });

  it("lets everything else through while the contract waits", async () => {
    const waiting: Migration = {
      name: "0001_window",
      schemaVersion: 2,
      transforms: { dedupe: (row) => row },
      up: (m) => {
        m.renameField("User", "name", "fullName", "text");
        m.dropField("User", "nick");
        m.transform("User", "dedupe", ["email"]);
        m.addIndex("User", { name: "by_email", fields: ["email"], unique: true });
      }
    };
    const backend = await owing(waiting);
    const later: Migration = {
      name: "0002_more",
      schemaVersion: 3,
      transforms: { slug: (row) => ({ ...row, slug: String(row.fullName).toLowerCase() }) },
      up: (m) => {
        m.addIndex("User", { name: "by_full", fields: ["fullName"] });
        m.addField("User", "saved", "text");
        m.copyField("User", "nick", "saved", "text"); // while it is still there
        m.transform("User", "slug", ["slug"], undefined, { phase: "expand" });
        m.dropField("User", "old");
        m.addField("Other", "nick", "text");
      }
    };
    const report = await run(backend, [waiting, later], { schemaVersion: 3, minSupportedSchemaVersion: 1 });
    expect(report.expanded).toEqual(["0002_more"]);
    await run(backend, [waiting, later], { schemaVersion: 3, minSupportedSchemaVersion: 3, applyContracts: true });
    expect((await readUsers(backend))[0]).toEqual({ uuid: "u1", fullName: "Ann", saved: "u1!", slug: "ann" });
  });

  it("releases a deleted migration's contract before what was written after it", async () => {
    const backend = await owing(drop);
    const report = await run(backend, [add], { schemaVersion: 3, minSupportedSchemaVersion: 2, applyContracts: true });
    expect(report.contracted).toEqual(["0001_drop_nick"]);
    expect((await names(backend)).map((user) => user.nick)).toEqual(["new", "new"]);
  });

  it("can give up a deleted migration's transform, which nothing can release", async () => {
    const backend = await owing({ name: "0001_prune", schemaVersion: 2, transforms: { prune: () => null }, up: (m) => m.transform("User", "prune", []) });
    const options = { schemaVersion: 2, minSupportedSchemaVersion: 2, applyContracts: true };
    expect(await refusal(run(backend, [], options))).toContain("UNRECOVERABLE_CONTRACT");
    expect((await run(backend, [], { ...options, settleContracts: ["0001_prune"] })).settled).toMatchObject([{ migration: "0001_prune", orphaned: true }]);
    expect(await run(backend, [], options)).toMatchObject({ contracted: [], releasable: [] });
    expect(await readUsers(backend)).toHaveLength(2);
  });

  describe("on a new store", () => {
    const history = (over: Partial<Migration> = {}): Migration[] => [drop, add, { name: "0003_drop", schemaVersion: 4, up: (m) => m.dropField("User", "nick") }, { ...add, name: "0004_nick", schemaVersion: 5, ...over }];
    const options = { schemaVersion: 5, minSupportedSchemaVersion: 1 };

    it("runs the whole history in order, also after a crash on the way", async () => {
      const backend = new InMemoryBackend();
      const stops = history({ up: (m) => { m.sql("SELECT 1"); m.addField("User", "nick", "text"); } });
      await expect(run(backend, stops, options)).rejects.toThrow(/not supported/);
      const log = await new BackendJournal(backend, ctx).load();
      expect(log.filter((row) => row.status === "applied" && row.phase === "expand").map((row) => row.name).sort()).toEqual(["0001_drop_nick", "0002_nick", "0003_drop"]);
      await new BackendJournal(backend, ctx).remove("0004_nick", "expand"); // the operator's, to run it as mended
      expect((await run(backend, history(), options)).expanded).toEqual(["0004_nick"]);
      expect(await run(backend, history(), { ...options, minSupportedSchemaVersion: 5, applyContracts: true })).toMatchObject({ contracted: [], releasable: [] });
    });

    it("isn't taken for one while any model holds a record, or beside raw SQL the gate holds back", async () => {
      const backend = new InMemoryBackend();
      backend.save("Other", { uuid: "o" }, ctx);
      await backend.persist(ctx);
      const other = { ...models, Other: { fields: [], indexes: [] } };
      expect(await refusal(run(backend, history(), { ...options, models: other }))).toContain("PHASE_REORDER");
      const wipes: Migration = { name: "0000_wipe", schemaVersion: 2, up: (m) => m.sql("DELETE FROM audit", [], { phase: "contract" }) };
      expect(await refusal(run(new InMemoryBackend(), [wipes, ...history()], options))).toContain("PHASE_REORDER");
    });
  });
});
