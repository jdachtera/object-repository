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
import { MigrationBlockedError } from "./errors.js";
import { BackendJournal } from "./journal.js";
import type { Migration, MigrationBuilder } from "./types.js";

const engines = useEngines("sv_");
const MODEL = "sv_items";

interface Schema {
  schemaVersion: number;
  minSupportedSchemaVersion: number;
}
const at = (schemaVersion: number, minSupportedSchemaVersion: number): Schema => ({ schemaVersion, minSupportedSchemaVersion });

type Built = ReturnType<typeof build>;
/** "ok", or the name of what `run` threw. */
const outcome = async (run: () => Promise<unknown>): Promise<string> =>
  run().then(
    () => "ok",
    (error: Error) => error.name
  );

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
    const old = build(backend, { price: integer() }, undefined, [{ name: "by_code", fields: ["price"] }]);
    await old.orm.ready();
    await old.items.create({ uuid: "a", price: 5 } as unknown as Record<string, never>);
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

describe("a unique index the gate withholds", () => {
  const props = { email: text(), n: integer(), bio: text() };
  const UNIQUE: IndexDecl = { name: "by_email", fields: ["email"], unique: true };
  const WORDS: IndexDecl = { name: "words", fields: ["bio"], text: true, portable: true };
  const addUnique = (m: MigrationBuilder) => m.addIndex(MODEL, { name: "by_email", fields: ["email"], unique: true });
  const write = (backend: Backend, properties: PropertyMap, schema: Schema, record: JsonObject, indexes: IndexDecl[] = []) =>
    outcome(async () => {
      const { orm, items } = build(backend, properties, schema, indexes);
      await orm.ready();
      await items.create(structuredClone(record) as Record<string, never>);
    });

  const cases: Array<{ label: string; up: (m: MigrationBuilder) => void; properties?: PropertyMap; indexes?: IndexDecl[] }> = [
    { label: "alone", up: addUnique },
    {
      label: "after an expand transform",
      up: (m) => {
        m.transform(MODEL, "lower", ["email"], undefined, { phase: "expand" });
        addUnique(m);
      }
    },
    {
      label: "after a field added with a fill",
      up: (m) => {
        m.addField(MODEL, "tag", "text", { fill: "t" });
        addUnique(m);
      },
      properties: { ...props, tag: text() }
    },
    {
      label: "after a portable index",
      up: (m) => {
        m.addIndex(MODEL, { name: "words", fields: ["bio"], text: true, portable: true });
        addUnique(m);
      },
      indexes: [WORDS]
    }
  ];
  for (const { label, up, properties = props, indexes = [] } of cases) {
    onEveryEngine(engines, `isn't built by the run that withholds it, ${label}`, async (backend) => {
      await seed(backend, props, [{ uuid: "a", email: "A@x", n: 1, bio: "one" }], at(1, 1));
      const { orm, items } = build(backend, properties, at(2, 1), [...indexes, UNIQUE]);
      const report = await orm.migrate([
        { name: "0001_unique", schemaVersion: 2, up, transforms: { lower: (row) => ({ ...row, email: String(row.email).toLowerCase() }) } }
      ]);
      expect(report.deferred.map((entry) => entry.migration)).toEqual(["0001_unique"]);
      // The build before it may still write what the index will refuse, and this one read it.
      expect(await write(backend, props, at(1, 1), { uuid: "b", email: "z@x", n: 2 })).toBe("ok");
      expect(await write(backend, props, at(1, 1), { uuid: "c", email: "z@x", n: 3 })).toBe("ok");
      expect(await items.all().count()).toBe(3);
      // Nor by another process of the new build, started while it is withheld.
      expect(await write(backend, properties, at(2, 1), { uuid: "d", email: "z@x", n: 4 }, [...indexes, UNIQUE])).toBe("ok");
      return read(backend, properties);
    });
  }

  const dedupe: Migration = {
    name: "0001_unique",
    schemaVersion: 2,
    transforms: { dedupe: (row) => (["b", "e"].includes(String(row.uuid)) ? null : row), check: (row) => row },
    up: (m) => {
      m.transform(MODEL, "dedupe", ["email"]);
      addUnique(m);
      m.transform(MODEL, "check", ["email"]);
    }
  };
  const bump: Migration = {
    name: "0002_bump",
    schemaVersion: 3,
    transforms: { bump: (row) => ({ ...row, n: Number(row.n) + 1 }), back: (row) => ({ ...row, n: Number(row.n) - 1 }) },
    up: (m) => m.transform(MODEL, "bump", ["n"], undefined, { phase: "expand" }),
    down: (m) => m.transform(MODEL, "back", ["n"])
  };
  const duplicates: JsonObject[] = [
    { uuid: "a", email: "z@x", n: 1 },
    { uuid: "b", email: "z@x", n: 2 }
  ];
  /** What the process that ran a migration can do with the model afterwards. */
  const usable = async ({ items }: Built, uuid: string) => ({
    read: await outcome(async () => void (await items.all().list())),
    write: await outcome(async () => void (await items.create({ uuid, email: `${uuid}@x`, n: 0 } as unknown as Record<string, never>)))
  });
  const fine = { read: "ok", write: "ok" };

  onEveryEngine(engines, "leaves the model usable while duplicates are stored, whatever else runs on it", async (backend) => {
    await seed(backend, props, duplicates, at(1, 1));
    await build(backend, props, at(2, 1), [UNIQUE]).orm.migrate([dedupe]);

    const v3 = build(backend, props, at(3, 1), [UNIQUE]);
    await v3.orm.ready();
    expect((await v3.orm.migrate([dedupe, bump])).deferred.map((entry) => entry.migration)).toEqual(["0001_unique"]);
    expect(await usable(v3, "c")).toEqual(fine);
    expect(v3.failures).toEqual([]);

    // A rollback rewrites the model as a run does.
    await v3.orm.rollback([dedupe, bump]);
    expect(await usable(v3, "d")).toEqual(fine);
    expect(await write(backend, props, at(1, 1), { uuid: "e", email: "z@x", n: 0 })).toBe("ok");
    expect(v3.failures).toEqual([]);

    // Nor does a release that fails, before it built the index or after (where that is undone with it).
    const release = build(backend, props, at(3, 3), [UNIQUE]);
    await release.orm.ready();
    for (const [step, uuid] of [["dedupe", "f"], ["check", "g"]] as const) {
      const fails = (): never => {
        throw new Error(step);
      };
      const broken = { ...dedupe, transforms: { ...dedupe.transforms, [step]: fails } };
      // (Another migration ahead of it, so that a phase which stands has registered the model.)
      const ahead: Migration = { name: `0000_${step}`, transforms: { same: (row) => row }, up: (m) => m.transform(MODEL, "same", ["n"]) };
      expect(await outcome(() => release.orm.migrate([ahead, broken], { applyContracts: true }))).toBe("Error");
      expect(await usable(release, uuid)).toEqual(fine);
    }
    await release.orm.migrate([dedupe, bump], { applyContracts: true });
    expect(release.failures).toEqual([]);
    expect((await usable(release, "a2")).write).toBe("ok");
    expect(await write(backend, props, at(3, 3), { uuid: "h", email: "z@x", n: 0 }, [UNIQUE])).not.toBe("ok");
    return read(backend, props);
  });
});

describe("an index step beside a unique index the application declares", () => {
  const props = { email: text(), n: integer(), bio: text() };
  onEveryEngine(engines, "doesn't build that one over the duplicates a later step removes", async (backend) => {
    await seed(backend, props, [
      { uuid: "a", email: "z@x", n: 1, bio: "one" },
      { uuid: "b", email: "z@x", n: 2 }
    ]);
    const { orm, items } = build(backend, props, undefined, [
      { name: "by_email", fields: ["email"], unique: true },
      { name: "words", fields: ["bio"], text: true }
    ]);
    await orm.ready().catch(() => {}); // the database refuses the unique index, until the migration has run
    await orm.migrate([
      {
        name: "0001",
        transforms: { dedupe: (row) => (row.uuid === "b" ? null : row) },
        up: (m) => {
          m.addIndex(MODEL, { name: "words", fields: ["bio"], text: true });
          m.transform(MODEL, "dedupe", ["email"]);
        }
      }
    ]);
    const twice = await outcome(async () => void (await items.create({ uuid: "c", email: "z@x", n: 3 } as never)));
    return [twice, await read(backend, props)];
  }, 120_000, { "Postgres (pg-mem)": "it takes an index it failed to build for one that is there" });
});

describe("a contract still owed when a migration on the same field arrives", () => {
  interface Pair {
    label: string;
    before: PropertyMap;
    first: Migration;
    /** What the first build declares beside, while its contract waits. */
    between: PropertyMap;
    second: Migration;
    after: PropertyMap;
    old: JsonObject;
    /** A record the build that brought the second writes. */
    own: JsonObject;
    /** The old record once both have run, in order. */
    want: Record<string, unknown>;
    /** ... and where the second had run already and the first's contract was given up. */
    settled: Record<string, unknown>;
  }
  const pairs: Pair[] = [
    {
      label: "a drop, then the name added again",
      before: { name: text(), nick: text() },
      first: { name: "0001_drop_nick", schemaVersion: 2, up: (m) => m.dropField(MODEL, "nick") },
      between: { name: text() },
      second: { name: "0002_nick", schemaVersion: 3, up: (m) => m.addField(MODEL, "nick", "text") },
      after: { name: text(), nick: text() },
      old: { uuid: "a", name: "Ann", nick: "old" },
      own: { uuid: "b", name: "Bo", nick: "new" },
      want: { uuid: "a", name: "Ann" },
      settled: { uuid: "a", name: "Ann", nick: "old" }
    },
    {
      label: "a transform, then its field retyped",
      before: { price: integer() },
      first: {
        name: "0001_cents",
        schemaVersion: 2,
        transforms: { cents: (row) => (typeof row.price === "number" ? { ...row, price: row.price * 100 } : row) },
        up: (m) => m.transform(MODEL, "cents", ["price"])
      },
      between: { price: integer() },
      second: { name: "0002_type", schemaVersion: 3, up: (m) => m.retypeField(MODEL, "price", "integer", "text") },
      after: { price: text() },
      old: { uuid: "a", price: 5 },
      own: { uuid: "b", price: "700" },
      want: { uuid: "a", price: "500" },
      settled: { uuid: "a", price: "5" }
    },
    {
      label: "a rename, then the old name used for something else",
      before: { name: text() },
      first: { name: "0001_full_name", schemaVersion: 2, up: (m) => m.renameField(MODEL, "name", "fullName", "text") },
      between: { fullName: text() },
      second: { name: "0002_name", schemaVersion: 3, up: (m) => m.addField(MODEL, "name", "text", { fill: "none" }) },
      after: { fullName: text(), name: text() },
      old: { uuid: "a", name: "Ann" },
      own: { uuid: "b", fullName: "Bo", name: "bee" },
      want: { uuid: "a", fullName: "Ann", name: "none" },
      settled: { uuid: "a", fullName: "Ann", name: "Ann" }
    }
  ];
  const codes = (list: Array<{ code: string; migration?: string }>) => list.map(({ code, migration }) => `${code} ${migration}`);
  const blockers = async (run: Promise<unknown>) =>
    run.then(
      () => [],
      (error: unknown) => (error instanceof MigrationBlockedError ? codes(error.blockers) : Promise.reject(error as Error))
    );
  const create = (built: Built, record: JsonObject) => built.items.create(structuredClone(record) as Record<string, never>);

  for (const { label, before, first, between, second, after, old, own, want, settled } of pairs) {
    const both = [first, second];
    const reorder = [`PHASE_REORDER ${second.name}`];
    const overtaken = [`CONTRACT_OVERTAKEN ${first.name}`];

    onEveryEngine(engines, `${label}: the second waits for the first's release`, async (backend) => {
      await seed(backend, before, [old], at(1, 1));
      // A store that skipped the first's release gets them together: refused before anything runs.
      const skipped = new RepositoryManager({ backend, schema: at(3, 1) });
      expect(await blockers(skipped.migrate(both))).toEqual(reorder);
      expect(await read(backend, before)).toEqual([old]);

      expect((await build(backend, between, at(2, 1)).orm.migrate([first])).deferred).toHaveLength(1);
      for (const floor of [1, 3]) {
        const waiting = new RepositoryManager({ backend, schema: at(3, floor) });
        expect(codes((await waiting.plan(both)).blockers)).toEqual(reorder);
        expect(await blockers(waiting.migrate(both))).toEqual(reorder);
      }

      // Released, the second goes ahead: in the same run too.
      const next = build(backend, after, at(3, 2));
      expect((await next.orm.plan(both, { applyContracts: true })).blockers).toEqual([]);
      expect(await next.orm.migrate(both, { applyContracts: true })).toMatchObject({ contracted: [first.name], expanded: [second.name], deferred: [] });
      await create(next, own);
      expect(await read(backend, after)).toEqual([want, own]);
      return read(backend, after);
    });

    onEveryEngine(engines, `${label}: a first one already overtaken isn't released, and can be given up`, async (backend) => {
      await seed(backend, before, [old], at(1, 1));
      await build(backend, between, at(2, 1)).orm.migrate([first]);
      // What 3.0.0-rc.9 let happen: the second ran while the first's contract was owed.
      const journal = new BackendJournal(backend, SYSTEM_CONTEXT);
      const debt = (await journal.load()).find((row) => row.name === first.name && row.phase === "contract")!;
      await journal.remove(first.name, "contract");
      const app = build(backend, after, at(3, 1));
      await app.orm.migrate([second]);
      await journal.write(debt);
      await create(app, own);

      // It stops no deploy that leaves it owed, and a plan says so before anyone releases it.
      const plan = await app.orm.plan(both);
      expect([codes(plan.blockers), codes(plan.warnings.filter(({ code }) => code !== "COMPAT_WINDOW_OPEN"))]).toEqual([[], overtaken]);
      expect((await app.orm.migrate(both)).deferred.map((entry) => entry.migration)).toEqual([first.name]);

      const later = build(backend, after, at(3, 3));
      expect(codes((await later.orm.plan(both, { applyContracts: true })).blockers)).toEqual(overtaken);
      expect(await blockers(later.orm.migrate(both, { applyContracts: true }))).toEqual(overtaken);
      // Nor once its migration is gone from the array.
      expect(await blockers(later.orm.migrate([second], { applyContracts: true }))).toContain(overtaken[0]);
      expect(await read(backend, after)).toEqual([settled, own]);

      const giveUp = { applyContracts: true, settleContracts: [first.name] };
      expect(await later.orm.plan(both, giveUp)).toMatchObject({ blockers: [], releasable: [], settled: [{ migration: first.name }] });
      expect(await later.orm.migrate(both, giveUp)).toMatchObject({ contracted: [], releasable: [], settled: [{ migration: first.name }] });
      expect(await later.orm.migrate(both, { applyContracts: true })).toMatchObject({ skipped: [first.name, second.name], contracted: [] });
      expect(await read(backend, after)).toEqual([settled, own]);
      return read(backend, after);
    });

    // Every client's store, every test database: the whole history at once, over nothing.
    onEveryEngine(engines, `${label}: a new store runs both in order`, async (backend) => {
      const app = build(backend, after, at(3, 1));
      const plan = await app.orm.plan(both);
      expect(plan.blockers).toEqual([]);
      expect(await app.orm.migrate(both)).toMatchObject({ applied: [first.name, second.name], deferred: [], releasable: [] });
      await create(app, own);
      // So a later release finds nothing of it owed.
      expect((await build(backend, after, at(3, 3)).orm.migrate(both, { applyContracts: true })).contracted).toEqual([]);
      expect(await read(backend, after)).toEqual([own]);
      return read(backend, after);
    });
  }
});
