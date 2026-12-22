/**
 * Several migrations at once: what one `migrate()` over all of them does is what a run for each would have
 * done, in order. A store that skipped a release, or a client's that was offline, gets them that way.
 *
 * And several at different stages: a contract still withheld when a later migration arrives, which must
 * neither be built nor undone by it, nor undo it once released.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { array, bigint, decimal, float, integer, text } from "../properties/factories.js";
import type { PropertyMap } from "../properties/infer.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { Migration } from "./types.js";

const engines = useEngines("sv_");
const MODEL = "sv_items";

interface Schema {
  schemaVersion: number;
  minSupportedSchemaVersion: number;
}
const at = (schemaVersion: number, minSupportedSchemaVersion: number): Schema => ({ schemaVersion, minSupportedSchemaVersion });

/** A build of the application, freshly started over `backend`. */
function build(backend: Backend, properties: PropertyMap, schema?: Schema, indexes: IndexDecl[] = []) {
  const failures: string[] = [];
  const orm = new RepositoryManager({ backend, onProvisionError: (_model, error) => void failures.push(String(error)), ...(schema ? { schema } : {}) });
  return { orm, failures, items: orm.define({ name: MODEL, properties, indexes }) };
}

async function seed(backend: Backend, properties: PropertyMap, records: JsonObject[], schema?: Schema): Promise<void> {
  const { orm, items } = build(backend, properties, schema);
  await orm.ready();
  for (const record of records) items.save(items.createInstance(structuredClone(record) as Record<string, never>));
  await items.persist();
}

/** The records a build with `properties` reads, unset fields left out. */
async function read(backend: Backend, properties: PropertyMap): Promise<Array<Record<string, unknown>>> {
  const records = (await build(backend, properties).items.all().list()) as unknown as Array<Record<string, unknown>>;
  return records
    .map((record) => Object.fromEntries(["uuid", ...Object.keys(properties)].filter((name) => record[name] != null).map((name) => [name, record[name]])))
    .sort((a, b) => String(a.uuid).localeCompare(String(b.uuid)));
}

describe("one run over several pending migrations", () => {
  /** ×100, on whatever is a number: the guard is what made a field seen in its later type a silent no-op. */
  const cents: Migration = {
    name: "0001_cents",
    transforms: { cents: (row) => (typeof row.price === "number" ? { ...row, price: row.price * 100 } : row) },
    up: (m) => m.transform(MODEL, "cents", ["price"])
  };
  /** Upper-cases every tag, on whatever is an array. */
  const shout: Migration = {
    name: "0001_shout",
    transforms: { shout: (row) => (Array.isArray(row.tags) ? { ...row, tags: row.tags.map((tag) => String(tag).toUpperCase()) } : row) },
    up: (m) => m.transform(MODEL, "shout", ["tags"])
  };
  interface Case {
    label: string;
    /** The builds in order: what each declares, and the migration it brings (none for the first). */
    builds: Array<{ properties: PropertyMap; migration?: Migration }>;
    records: JsonObject[];
    want: Array<Record<string, unknown>>;
  }
  const price: JsonObject[] = [{ uuid: "a", price: 5 }, { uuid: "b" }];
  const tags: JsonObject[] = [{ uuid: "a", tags: ["x", "y"] }, { uuid: "b" }];
  const retyped = (to: "bigint" | "decimal(20,2)" | "text" | "float"): Migration => ({ name: "0002_type", up: (m) => m.retypeField(MODEL, "price", "integer", to) });
  const cases: Case[] = [
    {
      label: "a transform, then a retype to bigint",
      builds: [{ properties: { price: integer() } }, { properties: { price: integer() }, migration: cents }, { properties: { price: bigint() }, migration: retyped("bigint") }],
      records: price,
      want: [{ uuid: "a", price: 500n }, { uuid: "b" }]
    },
    {
      label: "a transform, then a retype to decimal",
      builds: [
        { properties: { price: integer() } },
        { properties: { price: integer() }, migration: cents },
        { properties: { price: decimal({ precision: 20, scale: 2 }) }, migration: retyped("decimal(20,2)") }
      ],
      records: price,
      want: [{ uuid: "a", price: "500.00" }, { uuid: "b" }]
    },
    {
      label: "a transform, then a retype to text",
      builds: [{ properties: { price: integer() } }, { properties: { price: integer() }, migration: cents }, { properties: { price: text() }, migration: retyped("text") }],
      records: price,
      want: [{ uuid: "a", price: "500" }, { uuid: "b" }]
    },
    {
      label: "a transform, a retype, and another retype",
      builds: [
        { properties: { price: integer() } },
        { properties: { price: integer() }, migration: cents },
        { properties: { price: float() }, migration: retyped("float") },
        { properties: { price: text() }, migration: { name: "0003_text", up: (m) => m.retypeField(MODEL, "price", "float", "text") } }
      ],
      records: price,
      want: [{ uuid: "a", price: "500" }, { uuid: "b" }]
    },
    {
      label: "a transform, then a rename of the field",
      builds: [
        { properties: { tags: array<string>() } },
        { properties: { tags: array<string>() }, migration: shout },
        { properties: { labels: array<string>() }, migration: { name: "0002_labels", up: (m) => m.renameField(MODEL, "tags", "labels", "array") } }
      ],
      records: tags,
      want: [{ uuid: "a", labels: ["X", "Y"] }, { uuid: "b" }]
    },
    {
      label: "a transform, a retype and a rename",
      builds: [
        { properties: { price: integer() } },
        { properties: { price: integer() }, migration: cents },
        { properties: { price: float() }, migration: retyped("float") },
        { properties: { amount: float() }, migration: { name: "0003_amount", up: (m) => m.renameField(MODEL, "price", "amount", "float") } }
      ],
      records: price,
      want: [{ uuid: "a", amount: 500 }, { uuid: "b" }]
    },
    {
      label: "a transform, a copy of the field, then its drop",
      builds: [
        { properties: { tags: array<string>() } },
        { properties: { tags: array<string>() }, migration: shout },
        { properties: { tags: array<string>(), labels: array<string>() }, migration: { name: "0002_copy", up: (m) => { m.addField(MODEL, "labels", "array"); m.copyField(MODEL, "tags", "labels", "array", { fromType: "array" }); } } },
        { properties: { labels: array<string>() }, migration: { name: "0003_drop", up: (m) => m.dropField(MODEL, "tags") } }
      ],
      records: tags,
      want: [{ uuid: "a", labels: ["X", "Y"] }, { uuid: "b" }]
    },
    {
      label: "a transform, a drop, and the name added again in another type",
      builds: [
        { properties: { price: integer(), total: integer() } },
        {
          properties: { price: integer(), total: integer() },
          migration: {
            name: "0001_total",
            transforms: { total: (row) => (typeof row.price === "number" ? { ...row, total: row.price * 2 } : row) },
            up: (m) => m.transform(MODEL, "total", ["total"])
          }
        },
        { properties: { total: integer() }, migration: { name: "0002_drop", up: (m) => m.dropField(MODEL, "price") } },
        { properties: { price: text(), total: integer() }, migration: { name: "0003_price", up: (m) => m.addField(MODEL, "price", "text", { fill: "n/a" }) } }
      ],
      records: price,
      want: [{ uuid: "a", price: "n/a", total: 10 }, { uuid: "b", price: "n/a" }]
    }
  ];

  // The application's layout is that of the model created last: the one the transform rewrites had another.
  onEveryEngine(engines, "a transform, then the model dropped and created anew: the first sees the old model", async (backend) => {
    await seed(backend, { price: integer() }, price);
    const seen: unknown[] = [];
    const log: Migration = {
      name: "0001_log",
      transforms: { log: (row) => (seen.push(row.price ?? null), typeof row.price === "number" ? { ...row, price: row.price * 100 } : row) },
      up: (m) => m.transform(MODEL, "log", ["price"])
    };
    const anew: Migration = {
      name: "0002_anew",
      up: (m) => {
        m.dropModel(MODEL);
        m.createModel(MODEL, [{ name: "price", type: "text" }, { name: "code", type: "text" }], [{ name: "by_code", fields: ["code"] }]);
      }
    };
    // Migrated before the model is defined, as after it: the store is as the old build left it.
    const orm = new RepositoryManager({ backend });
    const layout = { [MODEL]: { fields: [{ name: "price", type: "text" }, { name: "code", type: "text" }], indexes: [{ name: "by_code", fields: [{ path: "code" }] }] } };
    await orm.migrate([log, anew], { models: layout });
    const items = orm.define({ name: MODEL, properties: { price: text(), code: text() }, indexes: [{ name: "by_code", fields: ["code"] }] });
    await items.create({ uuid: "c", price: "1.50", code: "x" });
    return { seen: seen.map(String).sort(), rows: await read(backend, { price: text(), code: text() }) };
  }, undefined, { "Postgres (pg-mem)": "pg-mem keeps a dropped table's primary key name taken" });

  // The rename of the later migration opens a window: its contract, withheld, names the old field last.
  onEveryEngine(engines, "a transform, then a gated rename of the field: the transform sees its values", async (backend) => {
    await seed(backend, { tags: array<string>() }, tags, at(1, 1));
    const migrations: Migration[] = [
      { ...shout, schemaVersion: 2, up: (m) => m.transform(MODEL, "shout", ["tags"], undefined, { phase: "expand" }) },
      { name: "0002_labels", schemaVersion: 3, up: (m) => m.renameField(MODEL, "tags", "labels", "array") }
    ];
    const window = { labels: array<string>() };
    await build(backend, window, at(3, 1)).orm.migrate(migrations);
    expect(await read(backend, window)).toEqual([{ uuid: "a", labels: ["X", "Y"] }, { uuid: "b" }]);
    await build(backend, window, at(3, 3)).orm.migrate(migrations, { applyContracts: true });
    return read(backend, window);
  });

  // A field no build declares has no column on SQL, and must not be given an empty one by the passes before its rename.
  onEveryEngine(engines, "a transform, then a rename of a field no model declares", async (backend) => {
    await seed(backend, { price: integer() }, price);
    backend.save(MODEL, { uuid: "a", price: 5, note: "kept" }, SYSTEM_CONTEXT, ["note"]);
    await backend.persist(SYSTEM_CONTEXT);
    const after = { price: integer(), remark: text() };
    const orm = new RepositoryManager({ backend });
    await orm.migrate([cents, { name: "0002_remark", up: (m) => m.renameField(MODEL, "note", "remark", "text") }], {
      models: { [MODEL]: { fields: [{ name: "price", type: "integer" }, { name: "remark", type: "text" }], indexes: [] } }
    });
    return read(backend, after);
  });

  // Newest first: what the later `down` rewrites is under the name the older one is about to take away.
  onEveryEngine(engines, "a rollback of several: each `down` sees the fields as they are at its turn", async (backend) => {
    const [before, after] = [{ tags: array<string>() }, { labels: array<string>() }];
    const each = (change: (tag: string) => string) => (row: Readonly<JsonObject>) =>
      Array.isArray(row.labels) ? { ...row, labels: row.labels.map((tag) => change(String(tag))) } : { ...row };
    const migrations: Migration[] = [
      { name: "0001_labels", up: (m) => m.renameField(MODEL, "tags", "labels", "array"), down: (m) => m.renameField(MODEL, "labels", "tags", "array") },
      {
        name: "0002_shout",
        transforms: { shout: each((tag) => tag.toUpperCase()), hush: each((tag) => tag.toLowerCase()) },
        up: (m) => m.transform(MODEL, "shout", ["labels"]),
        down: (m) => m.transform(MODEL, "hush", ["labels"])
      }
    ];
    await seed(backend, before, tags);
    await build(backend, after).orm.migrate(migrations);
    expect(await read(backend, after)).toEqual([{ uuid: "a", labels: ["X", "Y"] }, { uuid: "b" }]);
    // By the build before them, which declares `tags` alone.
    const orm = new RepositoryManager({ backend });
    await orm.rollback(migrations, 2, { models: { [MODEL]: { fields: [{ name: "tags", type: "array" }], indexes: [] } } });
    return read(backend, before);
  });

  for (const { label, builds, records, want } of cases) {
    const after = builds[builds.length - 1]!.properties;
    const migrations = builds.flatMap(({ migration }) => (migration ? [migration] : []));
    onEveryEngine(engines, `${label}: as a run for each would leave it`, async (backend) => {
      await seed(backend, builds[0]!.properties, records);
      expect((await build(backend, after).orm.migrate(migrations)).applied).toEqual(migrations.map((migration) => migration.name));
      const together = await read(backend, after);
      expect(together).toEqual(want);
      return together;
    });
  }
});
