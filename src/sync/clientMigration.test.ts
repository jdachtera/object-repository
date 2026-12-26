/**
 * A client migrates its own local store on open (`orm.migrate` over a `SyncBackend`), and the changes
 * still queued in its outbox — made offline, in the old shape — are brought to the new one, so they
 * don't push a field the server has renamed or dropped.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SyncBackend } from "./SyncBackend.js";
import { InMemorySyncTarget } from "./InMemorySyncTarget.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend } from "../core/Backend.js";
import { integer, text } from "../properties/factories.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import type { Migration } from "../migrations/types.js";
import type { PropertyMap } from "../properties/infer.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { SyncTargetAdapter } from "../transport/SyncTargetAdapter.js";
import { BackendSyncTarget } from "./BackendSyncTarget.js";
import { RemoteSyncTarget } from "./RemoteSyncTarget.js";
import { MODES } from "./replicas.testutil.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

describe("client-side migration of a SyncBackend's local store", () => {
  it("renames and drops fields in the queued outbox changes, then pushes the new shape", async () => {
    const server = new InMemorySyncTarget();
    const local = new InMemoryBackend();

    // Build 1: offline, two edits queued.
    const before = new RepositoryManager({ backend: new SyncBackend({ local, remote: server, nodeId: "A" }) });
    const users = before.define({ name: "User", properties: { name: text(), legacy: text() } });
    await before.ready();
    await users.create({ uuid: "u1", name: "Ada", legacy: "x" });
    await users.create({ uuid: "u2", name: "Bob" });

    // Build 2 opens the same local store and migrates it before syncing.
    const sync = new SyncBackend({ local, remote: server, nodeId: "A" });
    const after = new RepositoryManager({ backend: sync });
    after.define({ name: "User", properties: { fullName: text() } });
    const migrations: Migration[] = [
      { name: "0001_fullname", up: (m) => m.renameField("User", "name", "fullName", "text") },
      { name: "0002_drop_legacy", up: (m) => m.dropField("User", "legacy") }
    ];
    await after.migrate(migrations);
    await sync.reconcile(ctx);

    const pushed = (await server.pull(null, ctx)).changes.map((change) => change.record);
    expect(pushed).toEqual([
      expect.objectContaining({ uuid: "u1", fullName: "Ada" }),
      expect.objectContaining({ uuid: "u2", fullName: "Bob" })
    ]);
    for (const record of pushed) {
      expect(record).not.toHaveProperty("name");
      expect(record).not.toHaveProperty("legacy");
    }
    // The local records were migrated by the runner itself.
    expect(structuredClone(await after.repository("User")!.get("u1"))).toMatchObject({ fullName: "Ada" });
  });

  it("drops the queued changes of a dropped model", async () => {
    const server = new InMemorySyncTarget();
    const local = new InMemoryBackend();
    const before = new RepositoryManager({ backend: new SyncBackend({ local, remote: server, nodeId: "A" }) });
    const drafts = before.define({ name: "Draft", properties: { body: text() } });
    await before.ready();
    await drafts.create({ uuid: "d1", body: "x" });
    const sync = new SyncBackend({ local, remote: server, nodeId: "A" });
    const after = new RepositoryManager({ backend: sync });
    await after.migrate([{ name: "0001_drop_drafts", up: (m) => m.dropModel("Draft") }]);
    await sync.reconcile(ctx);
    expect((await server.pull(null, ctx)).changes).toEqual([]);
  });
});

describe.each(MODES)("edits made offline before a migration [%s]", (mode) => {
  const stores: Array<[string, () => Backend]> = [
    ["in memory", () => new InMemoryBackend()],
    ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))]
  ];

  /** Devices of one server, and what their `onRejected` heard. */
  function fleet() {
    const target = new BackendSyncTarget(new InMemoryBackend(), { compareAndSet: mode === "based" });
    const heard: string[] = [];
    const device = async (nodeId: string, store: Backend, properties: PropertyMap, migrations: Migration[] = []) => {
      const models = new RepositoryManager({ backend: new InMemoryBackend() });
      models.define({ name: "Item", properties });
      const remote = new RemoteSyncTarget(new InProcessTransport(new SyncTargetAdapter({ target, models })));
      const onRejected = ({ uuid, message }: { uuid: string; message: string }) => void heard.push(`${uuid} ${message}`);
      const backend = new SyncBackend({ local: store, remote, nodeId, fieldLevel: mode === "field", based: mode === "based", onRejected });
      const orm = new RepositoryManager({ backend });
      const items = orm.define({ name: "Item", properties });
      await (migrations.length ? orm.migrate(migrations) : orm.ready());
      const plainly = (item: object) => Object.fromEntries(Object.entries({ ...item }).filter(([, value]) => value != null));
      const rows = async () => (await items.all().sort("uuid").list()).map(plainly);
      const change = async (uuid: string, values: JsonObject) => {
        items.save(Object.assign((await items.get(uuid)) as object, values) as never);
        await items.persist();
      };
      return { backend, items, rows, change, sync: () => backend.reconcile(ctx) };
    };
    return { device, heard };
  }

  /** A device edits "old" and makes "new" with the first schema, migrates, and syncs with a server of the second. */
  async function upgraded(local: Backend, schemas: [PropertyMap, PropertyMap], first: JsonObject, edit: JsonObject, migration: Migration) {
    const { device, heard } = fleet();
    const before = await device("A", local, schemas[0]);
    await before.items.create({ uuid: "old", ...first } as never);
    await before.items.create({ uuid: "gone", ...first } as never);
    await before.sync();
    const otherStore = new InMemoryBackend();
    const other = await device("B", otherStore, schemas[0]);
    await other.sync();
    before.items.remove((await before.items.get("gone"))!);
    await before.change("old", edit);
    await before.items.create({ uuid: "new", ...first, ...edit } as never);

    const after = await device("A", local, schemas[1], [migration]);
    const migrated = await after.rows();
    const otherAfter = await device("B", otherStore, schemas[1], [migration]);
    for (let round = 0; round < 2; round++) for (const each of [after, otherAfter]) await each.sync();
    return { heard, migrated, device: await after.rows(), other: await otherAfter.rows() };
  }

  it.each(stores)("reach a server of the new schema, where a type was changed or a required field added: %s", async (_name, store) => {
    const migration: Migration = {
      name: "0001_code",
      up: (m) => {
        m.retypeField("Item", "code", "integer", "text");
        m.addField("Item", "state", "text", { fill: "open" });
      }
    };
    const schemas: [PropertyMap, PropertyMap] = [
      { code: integer(), name: text() },
      { code: text(), name: text(), state: text({ required: true }) }
    ];
    const { heard, migrated, device, other } = await upgraded(store(), schemas, { code: 7, name: "a" }, { code: 12 }, migration);
    const expected = ["new", "old"].map((uuid) => ({ uuid, code: "12", name: "a", state: "open" }));
    expect({ heard, migrated, device, other }).toEqual({ heard: [], migrated: expected, device: expected, other: expected });
  });

  it.each(stores)("say what a transform made of them, which sees no removed record: %s", async (_name, store) => {
    const seen: unknown[] = [];
    const migration: Migration = {
      name: "0001_cents",
      transforms: {
        cents: ({ price, ...rest }) => {
          seen.push(rest.uuid);
          return { ...rest, cents: Number(price!.toString()) * 100 };
        }
      },
      up: (m) => {
        m.addField("Item", "cents", "integer");
        m.transform("Item", "cents", ["cents", "price"]);
      }
    };
    const schemas: [PropertyMap, PropertyMap] = [
      { price: integer({ required: true }), name: text() },
      { cents: integer({ required: true }), name: text() }
    ];
    const { heard, migrated, device, other } = await upgraded(store(), schemas, { price: 7, name: "a" }, { price: 12 }, migration);
    const expected = ["new", "old"].map((uuid) => ({ uuid, cents: 1200, name: "a" }));
    expect({ heard, migrated, device, other }).toEqual({ heard: [], migrated: expected, device: expected, other: expected });
    expect(seen.sort()).toEqual(["gone", "new", "old", "old"]); // (B hadn't heard of the removal)
  });

  it.each(stores)("go with a record a transform removes: %s", async (_name, store) => {
    const migration: Migration = {
      name: "0001_clean",
      transforms: { clean: (row) => (row.code === 12 ? null : { ...row }) },
      up: (m) => m.transform("Item", "clean", ["code"])
    };
    const properties: PropertyMap = { code: integer(), name: text() };
    const { heard, migrated, other } = await upgraded(store(), [properties, properties], { code: 7, name: "a" }, { code: 12 }, migration);
    expect({ heard, migrated, other }).toEqual({ heard: [], migrated: [], other: [{ uuid: "old", code: 7, name: "a" }] });
  });

  const reshaped: Array<[string, [PropertyMap, PropertyMap], JsonObject, Migration, JsonObject]> = [
    [
      "a field renamed",
      [{ name: text(), note: text() }, { fullName: text(), note: text() }],
      { name: "Ada" },
      { name: "0001_full_name", up: (m) => m.renameField("Item", "name", "fullName", "text") },
      { fullName: "Ada" }
    ],
    [
      "a field of another type",
      [{ code: integer(), note: text() }, { code: text(), note: text() }],
      { code: 7 },
      { name: "0001_code", up: (m) => m.retypeField("Item", "code", "integer", "text") },
      { code: "7" }
    ],
    [
      "transformed",
      [{ cents: integer(), note: text() }, { cents: integer(), note: text() }],
      { cents: 5 },
      {
        name: "0001_cents",
        transforms: { cents: (row) => ({ ...row, cents: Number(row.cents) * 100 }) },
        up: (m) => m.transform("Item", "cents", ["cents"])
      },
      { cents: 500 }
    ]
  ];
  it.each(stores.flatMap(([name, store]) => reshaped.map((one) => [one[0], name, store, ...one.slice(1)] as const)))(
    "and a record that is synced and that nobody edits stays as the migration has made it (%s, %s)",
    async (_what, _name, store, ...rest) => {
      const [schemas, first, migration, made] = rest as unknown as [[PropertyMap, PropertyMap], JsonObject, Migration, JsonObject];
      const { device, heard } = fleet();
      const local = (store as () => Backend)();
      const before = await device("A", local, schemas[0]);
      await before.items.create({ uuid: "old", ...first, note: "n" } as never);
      await before.sync();
      await before.sync();
      // The server's log has the record in its old shape, and each session's first pull reads that again.
      for (let session = 0; session < 2; session++) {
        const after = await device("A", local, schemas[1], [migration]);
        expect(await after.rows()).toEqual([{ uuid: "old", ...made, note: "n" }]);
        await after.sync();
        expect(await after.rows()).toEqual([{ uuid: "old", ...made, note: "n" }]);
      }
      const last = await device("A", local, schemas[1], [migration]);
      await last.sync();
      await last.change("old", { note: "edited" });
      await last.sync();
      const edited = [{ uuid: "old", ...made, note: "edited" }];
      expect([await last.rows(), heard]).toEqual([edited, []]);
      if (mode === "field") return; // (only the note is pushed, and laid over what the log has)
      const fresh = await device("C", new InMemoryBackend(), schemas[1]);
      await fresh.sync();
      expect(await fresh.rows()).toEqual(edited);
    }
  );
});
