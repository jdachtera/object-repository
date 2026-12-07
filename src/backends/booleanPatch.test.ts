/**
 * A boolean written by a set-based write — `patch`, a conditional `patch`, `patchWhere`, `upsert` — held
 * to the in-memory reference on every engine (src/testing/engines.testutil.ts).
 *
 * SQLite's native writes bound the boolean as a statement parameter, which node:sqlite (and
 * better-sqlite3) refuse: "Provided value cannot be bound to SQLite parameter 1". They now pass it to
 * `json_set` as JSON (`json('false')`), so the record holds a JSON boolean, as `save()` writes it — not
 * the `1.0` a bound 1 would leave, which would read back as a number.
 */
import { expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { boolean, integer, text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import { set } from "../repository/patch.js";
import { SQLiteBackend } from "./sqlite/SQLiteBackend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const engines = useEngines("bpt_");

onEveryEngine(engines, "patch, a guarded patch, patchWhere and upsert write a boolean that reads back as one", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const define = (manager: RepositoryManager) =>
    manager.define({ name: "bpt_flags", properties: { key: integer({ unique: true }), on: boolean(), label: text() } });
  const flags = define(orm);
  await orm.ready();
  [true, false, true, false].forEach((on, i) => flags.save(flags.createInstance({ uuid: `f${i + 1}`, key: i + 1, on, label: "x" })));
  await flags.persist();

  const writes = {
    patch: (await flags.patch("f1", { on: false }))?.on,
    patchSet: (await flags.patch("f2", { on: set(true) }))?.on,
    guarded: (await flags.patch("f3", { on: false }, { where: eq("on", true) }))?.on,
    guardRefused: await flags.patch("f3", { on: true }, { where: eq("on", true) }), // f3 is false now: no write
    patchWhere: await flags.patchWhere(eq("key", 4), { on: true, label: "y" }),
    upsertUpdate: (await flags.upsert(eq("key", 1), { set: { on: true } })).on,
    upsertInsert: (await flags.upsert(eq("key", 5), { set: { on: false }, setOnInsert: { key: 5, label: "z" } })).on
  };

  // Read back through a fresh manager: what the store holds, not an identity-map instance.
  const stored = await define(new RepositoryManager({ backend })).all().sort("key").list();
  return {
    writes,
    stored: stored.map((row) => [row.key, row.on, typeof row.on, row.label]),
    on: (await flags.all().filter(eq("on", true)).list()).map((row) => row.key).sort(),
    off: await flags.all().filter(eq("on", false)).count()
  };
});

it("SQLite stores a patched boolean as a JSON boolean, as save() does", async () => {
  const db = new DatabaseSync(":memory:");
  const orm = new RepositoryManager({ backend: new SQLiteBackend(db) });
  const flags = orm.define({ name: "bpt_raw", properties: { key: integer(), on: boolean() } });
  flags.save(flags.createInstance({ uuid: "saved", key: 1, on: false }));
  flags.save(flags.createInstance({ uuid: "patched", key: 2, on: true }));
  await flags.persist();
  await flags.patch("patched", { on: false });
  const raw = db.prepare(`SELECT uuid, json_type(data, '$.on') AS type FROM "bpt_raw" ORDER BY uuid`).all();
  expect(raw).toEqual([
    { uuid: "patched", type: "false" },
    { uuid: "saved", type: "false" }
  ]);
});
