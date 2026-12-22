/**
 * Portable indexes under migrations (docs/VECTOR_SEARCH.md, "Backfill"): whatever a migration writes, the
 * copies a `portable` index keeps are those of the values stored once it has run, on every engine and while
 * the application goes on writing.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { derivedFieldNames, derivedFields } from "../repository/derived.js";
import { integer, text, vector } from "../properties/factories.js";
import { set } from "../repository/patch.js";
import type { PropertyMap } from "../properties/infer.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import { eq } from "../expressions/builders.js";
import type { Backend, IndexSpec } from "../core/Backend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { MIGRATION_LOG_MODEL } from "./journal.js";
import { MigrationBlockedError } from "./errors.js";
import { everything } from "./paging.js";
import { runMigrations } from "./run.js";
import type { MigrateOptions, Migration, MigrationBuilder } from "./types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("pi_");
const MODEL = "pi_docs";
const WORDS: IndexDecl = { name: "words", fields: ["title", "body"], text: true, portable: true };
const NEAR: IndexDecl = { name: "near", fields: ["embedding"], vector: { metric: "cosine", portable: "compact" } };
/** The same two as a migration takes them. */
const SPECS: IndexSpec[] = [
  { name: "words", fields: [{ path: "title" }, { path: "body" }], text: true, portable: true },
  { name: "near", fields: [{ path: "embedding" }], vector: { metric: "cosine", dimensions: 3, portable: "compact" } }
];
const addIndexes = (m: MigrationBuilder) => SPECS.forEach((spec) => m.addIndex(MODEL, spec));
const properties: PropertyMap = { title: text(), body: text(), old: text(), n: integer(), embedding: vector({ dimensions: 3 }) };

const DOCS: JsonObject[] = [
  { uuid: "p1", title: "Crème soup", body: "alpha <b>one</b>", old: "omega", n: 1, embedding: [1, 1, 1] },
  { uuid: "p2", title: "bread", body: "alpha two", n: 2, embedding: [1, -1, 1] },
  { uuid: "p3", title: "soup", old: "sigma", n: 3 },
  { uuid: "p4", old: "bread", n: 4, embedding: [-1, 1, -1] }
];

/** A build of the application. One about to migrate isn't provisioned first: its columns may not have their types yet. */
function build(backend: Backend, indexes: IndexDecl[] = [WORDS, NEAR], over: PropertyMap = properties, schema?: { schemaVersion: number; minSupportedSchemaVersion: number }) {
  const orm = new RepositoryManager({ backend, onProvisionError: () => {}, ...(schema ? { schema } : {}) });
  return { orm, docs: orm.define({ name: MODEL, properties: over, indexes }) };
}

async function seed(backend: Backend, indexes?: IndexDecl[], over?: PropertyMap, records = DOCS): Promise<void> {
  const { orm, docs } = build(backend, indexes, over);
  await orm.ready();
  for (const doc of records) docs.save(docs.createInstance(structuredClone(doc) as Record<string, never>));
  await docs.persist();
}

const rows = (backend: Backend): Promise<JsonObject[]> =>
  backend.query({ model: MODEL, where: everything(), order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, SYSTEM_CONTEXT);

/** The copies each record holds, or lacks, that aren't its stored values': `[]` when every one is right. */
async function outOfStep(backend: Backend, indexes: IndexDecl[] = [WORDS, NEAR]): Promise<JsonObject[]> {
  const specs = indexes.map((index) => ({ ...index, fields: index.fields.map((field) => (typeof field === "string" ? { path: field } : field)) }) as IndexSpec);
  return (await rows(backend)).flatMap((row) =>
    derivedFields(specs)
      .filter((field) => JSON.stringify(row[field.name] ?? null) !== JSON.stringify(field.compute(row)))
      .map((field) => ({ uuid: row.uuid!, field: field.name, source: row[field.source] ?? null, copy: row[field.name] ?? null }))
  );
}

type Docs = Awaited<ReturnType<typeof build>>["docs"];
const found = async (docs: Docs, query: string, fields = ["title", "body"], index = "words") =>
  (await docs.all().search(query, { fields, index })).map((hit) => hit.record.uuid).sort();

describe("a migration that rewrites an indexed field leaves its copies right", () => {
  interface Case {
    label: string;
    up: (m: MigrationBuilder) => void;
    transforms?: Migration["transforms"];
    /** The build before it, where it differs from the one after. */
    before?: { indexes?: IndexDecl[]; properties?: PropertyMap };
    after?: { indexes?: IndexDecl[]; properties?: PropertyMap };
    query: string;
    fields?: string[];
    index?: string;
    skip?: Record<string, string>;
  }
  const PG_MEM = { "Postgres (pg-mem)": "after an ALTER TABLE, pg-mem reads rows by their primary key as they were before it" };
  const { old: _old, ...withoutOld } = properties;
  const CODES: IndexDecl = { name: "codes", fields: ["n"], text: true, portable: true };
  const CASES: Case[] = [
    {
      label: "transform",
      up: (m) => m.transform(MODEL, "strip", ["body", "embedding"]),
      transforms: {
        strip: (row) => ({ ...row, body: String(row.body ?? "none").replace(/<\/?b>|alpha/g, "gamma"), embedding: row.embedding ? "[-1,-1,1]" : "[1,2,3]" })
      },
      query: "gamma"
    },
    {
      label: "transform of a field it doesn't name, removing a record and clearing a value",
      up: (m) => m.transform(MODEL, "undeclared", ["n"]),
      transforms: {
        undeclared: (row) => {
          expect(Object.keys(row).filter((name) => name.startsWith("__"))).toEqual([]); // the library's own, and none of its business
          if (row.uuid === "p2") return null;
          const { embedding: _gone, ...rest } = row;
          return { ...rest, title: `${String(row.uuid)} delta` };
        }
      },
      query: "delta"
    },
    { label: "copyField, filling what is unset", up: (m) => m.copyField(MODEL, "old", "body", "text"), query: "sigma" },
    { label: "copyField with overwrite", up: (m) => m.copyField(MODEL, "old", "body", "text", { overwrite: true }), query: "omega" },
    { label: "addField with a fill", up: (m) => m.addField(MODEL, "body", "text", { fill: "filled in" }), query: "filled" },
    {
      label: "retypeField",
      up: (m) => m.retypeField(MODEL, "n", "integer", "text"),
      before: { indexes: [CODES] },
      after: { indexes: [CODES], properties: { ...properties, n: text() } },
      skip: PG_MEM,
      query: "3",
      fields: ["n"],
      index: "codes"
    },
    {
      label: "renameField onto a field whose index the same migration adds first",
      up: (m) => {
        m.dropField(MODEL, "body");
        addIndexes(m);
        m.renameField(MODEL, "old", "body", "text");
      },
      before: { indexes: [] },
      after: { properties: withoutOld },
      skip: PG_MEM,
      query: "omega"
    },
    {
      label: "renameField onto a field an index already covers",
      up: (m) => {
        m.dropField(MODEL, "body");
        m.renameField(MODEL, "old", "body", "text");
      },
      after: { properties: withoutOld },
      skip: PG_MEM,
      query: "omega"
    },
    {
      label: "dropField and addField of the same field",
      up: (m) => {
        m.dropField(MODEL, "body");
        m.addField(MODEL, "body", "text");
      },
      query: "bread"
    },
    {
      label: "addIndex before a copy into its field",
      up: (m) => {
        addIndexes(m);
        m.copyField(MODEL, "old", "title", "text", { overwrite: true });
      },
      before: { indexes: [] },
      query: "sigma"
    }
  ];

  for (const { label, up, transforms, before, after, query, fields, index, skip } of CASES) {
    onEveryEngine(engines, label, async (backend) => {
      await seed(backend, before?.indexes, before?.properties);
      const { orm, docs } = build(backend, after?.indexes, after?.properties);
      await orm.migrate([{ name: "0001_rewrite", up, ...(transforms ? { transforms } : {}) }], { batchSize: 2 });
      expect(await outOfStep(backend, after?.indexes)).toEqual([]);
      const hits = await found(docs, query, fields, index);
      expect(hits.length).toBeGreaterThan(0);
      return hits;
    }, undefined, skip);
  }

  onEveryEngine(engines, "a rollback's own steps", async (backend) => {
    await seed(backend);
    const { orm, docs } = build(backend);
    const migration: Migration = {
      name: "0001_note",
      up: (m) => m.addField(MODEL, "note", "text"),
      down: (m) => {
        m.copyField(MODEL, "old", "body", "text", { overwrite: true });
        m.dropField(MODEL, "note");
      }
    };
    await orm.migrate([migration]);
    await orm.rollback([migration]);
    expect(await outOfStep(backend)).toEqual([]);
    return found(docs, "omega");
  });

  for (const added of [false, true]) {
    onEveryEngine(engines, `a rename's window, the index ${added ? "added by the same migration" : "only declared"}`, async (backend) => {
      const base: PropertyMap = { title: text(), name: text() };
      const during: PropertyMap = { title: text(), fullName: text(), name: text({ deprecatedSince: 2, mirrors: "fullName" }) };
      const index: IndexDecl = { name: "names", fields: ["title", "fullName"], text: true, portable: true };
      const migration: Migration = {
        name: "0001_full_name",
        schemaVersion: 2,
        up: (m) => {
          if (added) m.addIndex(MODEL, index as IndexSpec);
          m.renameField(MODEL, "name", "fullName", "text");
        }
      };
      const release = async (minSupportedSchemaVersion: number, options: MigrateOptions = {}) => {
        const { orm, docs } = build(backend, [index], during, { schemaVersion: 2, minSupportedSchemaVersion });
        await orm.migrate([migration], options);
        return docs;
      };
      // Declared without the migration that fills it, an index may leave records without a copy, never with a wrong one.
      const wrong = async () => (await outOfStep(backend, [index])).filter(({ copy }) => added || copy !== null);
      await seed(backend, [], base, [{ uuid: "a", title: "first", name: "ann lee" }, { uuid: "b", title: "second", name: "ben" }, { uuid: "c", title: "third", name: "cy" }]);
      await release(1);
      expect(await wrong()).toEqual([]);
      // An older build writes the name it knows, knowing nothing of the index.
      const older = build(backend, [], base);
      const [ann, cleared] = [(await older.docs.get("a"))!, (await older.docs.get("b"))!];
      older.docs.save(Object.assign(ann, { name: "zoe lee" }));
      older.docs.save(Object.assign(cleared, { name: undefined }));
      await older.docs.persist();
      const docs = await release(2, { applyContracts: true });
      expect(await wrong()).toEqual([]);
      return [await found(docs, "zoe", ["title", "fullName"], "names"), await found(docs, "ann", ["title", "fullName"], "names"), await found(docs, "ben", ["title", "fullName"], "names")];
    });
  }

  onEveryEngine(engines, "a rewrite in raw SQL, with fillIndex after it", async (backend) => {
    await seed(backend);
    const { orm, docs } = build(backend);
    const sql = "raw" in backend;
    await orm.migrate([
      {
        name: "0001_raw",
        up: (m) => {
          const quote = (name: string) => (backend.constructor.name === "MySqlBackend" ? `\`${name}\`` : `"${name}"`);
          // The document stores have no statement to run: the same rewrite as a pass over the records.
          if (sql && !/Mongo/.test(backend.constructor.name)) m.sql(`UPDATE ${quote(MODEL)} SET ${quote("body")} = 'kappa'`);
          else m.transform(MODEL, "kappa", ["body"]);
          m.fillIndex(MODEL, SPECS[0]!);
        },
        transforms: { kappa: (row) => ({ ...row, body: "kappa" }) }
      }
    ]);
    expect(await outOfStep(backend)).toEqual([]);
    return found(docs, "kappa");
  });
});

/**
 * Run `action` once, right after the migration has read a page of the model's records and before it can
 * write what it made of them: what another process does meanwhile. Inside a transaction too.
 */
function betweenReadAndWrite(backend: Backend, action: (page: JsonObject[]) => Promise<void>, onPage = 1): { fired: () => boolean } {
  let pages = 0;
  const watch = (store: Backend) => {
    const query = store.query.bind(store);
    store.query = async (plan, ctx) => {
      const page = await query(plan, ctx);
      if (plan.model === MODEL && plan.order[0]?.property === "uuid" && plan.paging.end !== undefined && page.length && ++pages === onPage) await action(page);
      return page;
    };
    const transactional = store as Partial<{ transaction(fn: (tx: Backend) => Promise<unknown>, ctx: unknown): Promise<unknown> }>;
    const transaction = transactional.transaction?.bind(store);
    if (transaction) transactional.transaction = (fn, ctx) => transaction((tx) => fn(watch(tx)), ctx);
    return store;
  };
  watch(backend);
  return { fired: () => pages >= onPage };
}

describe("the fill of a portable index, while the application writes", () => {
  onEveryEngine(engines, "keeps what another writer stored between its read and its write", async (backend) => {
    await seed(backend, []);
    const migrating = build(backend);
    const live = build(backend).docs; // another process, already on the new build
    const race = betweenReadAndWrite(backend, async () => {
      await live.patch("p1", { body: set("fresh words"), embedding: set([-1, -1, -1]) });
      await live.patch("p2", { n: set(20) }); // another field: the record still needs its copies
      await live.removeWhere(eq("uuid", "p3"));
    });
    await migrating.orm.migrate([{ name: "0001_portable", up: addIndexes }]);
    expect(race.fired()).toBe(true);
    expect(await outOfStep(backend)).toEqual([]);
    // Not a record put back, nor another writer's edit undone: only copies are written.
    expect((await rows(backend)).map((row) => [row.uuid, row.body ?? null, row.n])).toEqual([["p1", "fresh words", 1], ["p2", "alpha two", 20], ["p4", null, 4]]);
    return { fresh: await found(live, "fresh"), alpha: await found(live, "alpha") };
  });

  onEveryEngine(engines, "goes page by page: an interrupted one resumes, and holds up no writer of a record it has filled", async (backend) => {
    await seed(backend, []);
    const live = build(backend).docs;
    const first = build(backend);
    betweenReadAndWrite(
      backend,
      async () => {
        const patched = live.patch("p1", { title: set("written meanwhile") }).then(() => "written");
        const waited = new Promise((resolve) => setTimeout(resolve, 3000, "held up by the migration"));
        expect(await Promise.race([patched, waited])).toBe("written");
        throw new Error("the process dies here");
      },
      2
    );
    await expect(first.orm.migrate([{ name: "0001_portable", up: addIndexes }], { batchSize: 2 })).rejects.toThrow("the process dies here");
    expect(await outOfStep(backend)).not.toEqual([]);

    const second = build(backend);
    const reads: string[] = [];
    betweenReadAndWrite(backend, async (page) => void reads.push(...page.map((row) => String(row.uuid))));
    await second.orm.migrate([{ name: "0001_portable", up: addIndexes }], { batchSize: 2 });
    expect(await outOfStep(backend)).toEqual([]);
    return { resumedAt: reads, found: await found(second.docs, "meanwhile") };
  });
});

describe("a fill an earlier run didn't finish", () => {
  const add: Migration = { name: "0001_portable", up: addIndexes };
  const journal = async (backend: Backend) =>
    (await backend.query({ model: MIGRATION_LOG_MODEL, where: everything(), order: [], paging: { start: 0 } }, SYSTEM_CONTEXT)).map((row) => [row.name, row.phase, row.status, row.cursor ?? null]).sort();
  /** Run `migrations` and die where the fill has read its second page. */
  const dieFilling = async (backend: Backend, orm: RepositoryManager, migrations: Migration[], options: MigrateOptions = {}) => {
    betweenReadAndWrite(backend, () => Promise.reject(new Error("the process dies here")), 2);
    await expect(orm.migrate(migrations, { batchSize: 2, ...options })).rejects.toThrow("the process dies here");
  };

  onEveryEngine(engines, "is finished by the next one, unless that drops the index", async (backend) => {
    await seed(backend, []);
    await dieFilling(backend, build(backend).orm, [add]);
    const interrupted = await journal(backend);
    expect((await build(backend).orm.plan([add])).steps.filter((step) => step.status === "pending").map((step) => step.op.kind)).toEqual(["fillIndex", "fillIndex"]);
    const drop: Migration = {
      name: "0002_drop",
      up: (m) => {
        for (const spec of SPECS) {
          m.dropIndex(MODEL, spec.name);
          for (const name of derivedFieldNames(spec)) m.dropField(MODEL, name);
        }
      }
    };
    const { orm } = build(backend, []);
    await orm.migrate([add, drop]);
    expect((await rows(backend)).flatMap((row) => Object.keys(row).filter((name) => name.startsWith("__")))).toEqual([]);
    expect((await orm.plan([add, drop])).steps.filter((step) => step.status === "pending")).toEqual([]);
    return [interrupted, await journal(backend)];
  });

  onEveryEngine(engines, "leaves a rename's window closed: the field it dropped takes no more writes", async (backend) => {
    const base: PropertyMap = { name: text() };
    const during: PropertyMap = { fullName: text(), name: text({ deprecatedSince: 2, mirrors: "fullName" }) };
    const index: IndexDecl = { name: "names", fields: ["fullName"], text: true, portable: true };
    const migration: Migration = {
      name: "0001_full_name",
      schemaVersion: 2,
      up: (m) => {
        m.addIndex(MODEL, index as IndexSpec);
        m.renameField(MODEL, "name", "fullName", "text");
      }
    };
    await seed(backend, [], base, ["ann", "ben", "cy"].map((name, i) => ({ uuid: `p${i}`, name })));
    await build(backend, [index], during, { schemaVersion: 2, minSupportedSchemaVersion: 1 }).orm.migrate([migration]);
    const released = { schemaVersion: 2, minSupportedSchemaVersion: 2 };
    await dieFilling(backend, build(backend, [index], during, released).orm, [migration], { applyContracts: true });

    const { orm, docs } = build(backend, [index], during, released);
    await orm.ready();
    await docs.patch("p1", { fullName: set("zoe") });
    await orm.migrate([migration], { applyContracts: true });
    expect(await outOfStep(backend, [index])).toEqual([]);
    return [await found(docs, "zoe", ["fullName"], "names"), (await rows(backend)).map((row) => [row.fullName, row.name ?? null])];
  });
});

describe("addIndex with portable where migrations own the schema", () => {
  /** The same store, its schema left to migrations from here on (`ensureSchema: false`). */
  const handedOver = (backend: Backend) => Object.assign(backend, { ensureSchema: false });

  onEveryEngine(engines, "creates the columns, and dropping it takes them away", async (backend) => {
    await seed(backend, []);
    handedOver(backend);
    const { orm, docs } = build(backend);
    const add: Migration = { name: "0001_portable", up: addIndexes };
    await orm.migrate([add]);
    expect(await outOfStep(backend)).toEqual([]);
    await docs.patch("p1", { body: set("beta"), embedding: set([1, 0, 1]) });
    await docs.create({ uuid: "p9", title: "beta too" } as object);
    expect(await outOfStep(backend)).toEqual([]);
    const hits = await found(docs, "beta");

    const after = build(backend, []);
    const drop: Migration = {
      name: "0002_drop",
      up: (m) => {
        for (const spec of SPECS) m.dropIndex(MODEL, spec.name);
        for (const name of derivedFieldNames({ fields: [{ path: "title" }, { path: "body" }], text: true, portable: true })) m.dropField(MODEL, name);
        m.dropField(MODEL, "__vec_embedding");
      }
    };
    await after.orm.migrate([add, drop]);
    await after.docs.patch("p1", { body: set("epsilon") });
    const left = (await rows(backend)).flatMap((row) => Object.keys(row).filter((key) => key.startsWith("__")));
    return { hits, left };
  });

  onEveryEngine(engines, "builds the engine's own search indexes too", async (backend) => {
    await seed(backend, []);
    handedOver(backend);
    const { orm } = build(backend);
    const catalog = {
      PostgresBackend: "SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema()",
      SQLiteBackend: "SELECT name FROM sqlite_master WHERE type = 'table'"
    }[backend.constructor.name];
    const built = async () => ((catalog ? await orm.raw({ sql: catalog }) : []) as Array<{ name: string }>).map(({ name }) => name).filter((name) => /words|near/.test(name));
    const add: Migration = {
      name: "0001_portable",
      up: (m) => {
        addIndexes(m);
        m.createModel("pi_new", ["title", "body", "embedding"].map((name) => ({ name, type: "text" })), SPECS);
      }
    };
    await orm.migrate([add]);
    const names = await built();
    if (backend.constructor.name === "PostgresBackend") expect(names.sort()).toEqual(["pi_docs_near", "pi_docs_words", "pi_new_near", "pi_new_words"]);
    if (backend.constructor.name === "SQLiteBackend") expect(names).toEqual(expect.arrayContaining(["pi_docs__fts_words", "pi_new__fts_words"]));
    await build(backend, []).orm.migrate([add, { name: "0002_drop", up: (m) => SPECS.forEach(({ name }) => m.dropIndex(MODEL, name)) }]);
    expect((await built()).filter((name) => name.startsWith(MODEL))).toEqual([]);
  }, undefined, { "Postgres (pg-mem)": "pg-mem has no pg_indexes, nor either kind of index" });

  onEveryEngine(engines, "leaves the columns to it, in migrations that rewrite records before it", async (backend) => {
    await seed(backend, []);
    handedOver(backend);
    const { orm, docs } = build(backend);
    await orm.migrate([
      { name: "0001_transform", up: (m) => m.transform(MODEL, "shout", ["body"]), transforms: { shout: (row) => ({ ...row, body: "loud words" }) } },
      { name: "0002_copy", up: (m) => m.copyField(MODEL, "old", "body", "text", { overwrite: true }) },
      { name: "0003_portable", up: addIndexes }
    ]);
    expect(await outOfStep(backend)).toEqual([]);
    return [await found(docs, "loud"), await found(docs, "omega")];
  });
});

onEveryEngine(engines, "a column the starting application adds while the migration does is there for both", async (backend) => {
  await seed(backend, []);
  // The table as the step reads it, just before another process provisions the model.
  const store = backend as Backend & Partial<{ liveColumns(model: string): Promise<Set<string>> }>;
  const read = store.liveColumns?.bind(backend);
  if (read) store.liveColumns = async (model) => new Set([...(await read(model))].filter((name) => !name.startsWith("__")));
  const { orm } = build(backend);
  await orm.ready();
  await orm.migrate([{ name: "0001_portable", up: addIndexes }]);
  return outOfStep(backend);
}, undefined, Object.fromEntries(["SQLite", "Postgres", "Postgres (pg-mem)"].map((name) => [name, "the statement fails there, and the next run finds the column"])));

it("addIndex doesn't create the column a later rename is to give its name", async () => {
  const backend = new SQLiteBackend(new DatabaseSync(":memory:"));
  await seed(backend, []);
  const { old, ...rest } = properties;
  // The layout a build that migrates before it defines its models hands over.
  const models = new RepositoryManager({ backend: new InMemoryBackend() });
  models.define({ name: MODEL, properties: { ...rest, renamed: old! }, indexes: [WORDS, NEAR] });
  await runMigrations(backend, [{ name: "0001_rename", up: (m) => { addIndexes(m); m.renameField(MODEL, "old", "renamed", "text"); } }], { models: models.layouts() });
  const columns = (await backend.liveFieldSpecs(MODEL)).map(({ name }) => name);
  expect(columns.filter((name) => name === "old" || name === "renamed")).toEqual(["renamed"]); // the store's own rename, not a copy
});

describe("a vector index in a migration", () => {
  onEveryEngine(engines, "as docs/VECTOR_SEARCH.md writes it", async (backend) => {
    await seed(backend, []);
    const { orm, docs } = build(backend);
    await orm.migrate([
      {
        name: "0001_vectors",
        up(m) {
          m.addIndex(MODEL, {
            name: "near",
            fields: ["embedding"],
            vector: { metric: "cosine", dimensions: 3, portable: "compact" }
          });
        }
      }
    ]);
    expect(await outOfStep(backend, [NEAR])).toEqual([]);
    return (await docs.all().nearest("embedding", [1, -1, 1], { limit: 1 })).map((hit) => hit.record.uuid);
  });

  const good = { name: "near", fields: ["embedding"], vector: { metric: "cosine", dimensions: 3, portable: "compact" } };
  const BAD: Array<[string, Record<string, unknown>, RegExp]> = [
    ["no name", { ...good, name: undefined }, /name/],
    ["no fields", { ...good, fields: [] }, /at least one field/],
    ["a field that is neither a name nor a path", { ...good, fields: [{ field: "embedding" }] }, /field/],
    ["no dimensions", { ...good, vector: { metric: "cosine", portable: "compact" } }, /dimensions/],
    ["an unknown metric", { ...good, vector: { metric: "manhattan", dimensions: 3 } }, /metric/],
    ["two fields", { ...good, fields: ["embedding", "title"] }, /one vector\(\) field/],
    ["portable on an index that isn't one", { name: "x", fields: ["title"], portable: true }, /text index/],
    ["a field the model doesn't have", { ...good, fields: ["embeding"] }, /embeding/]
  ];
  onEveryEngine(engines, "is refused before anything is written when it can't work, so the corrected one runs", async (backend) => {
    await seed(backend, []);
    const { orm, docs } = build(backend);
    const names: string[] = [];
    for (const [label, index, message] of BAD) {
      const bad: Migration = {
        name: "0001_vectors",
        up: (m) => {
          m.addField(MODEL, "extra", "text", { fill: "x" });
          m.addIndex(MODEL, index as unknown as IndexSpec);
        }
      };
      await expect(orm.migrate([bad]), label).rejects.toThrow(message);
      names.push(label);
    }
    const journal = await backend.query({ model: MIGRATION_LOG_MODEL, where: everything(), order: [], paging: { start: 0 } }, SYSTEM_CONTEXT);
    expect(journal).toEqual([]);
    expect((await rows(backend)).filter((row) => row.extra != null)).toEqual([]);
    await orm.migrate([{ name: "0001_vectors", up: addIndexes }]);
    return [names, (await docs.all().nearest("embedding", [1, -1, 1], { limit: 1 })).map((hit) => hit.record.uuid)];
  });

  it("on a table of a model nobody defines is refused before its columns are added", async () => {
    const backend = new SQLiteBackend(new DatabaseSync(":memory:"));
    await seed(backend, []);
    const orm = new RepositoryManager({ backend });
    await expect(orm.migrate([{ name: "0001_portable", up: addIndexes }])).rejects.toMatchObject({ blockers: [{ code: "SCHEMA_UNKNOWN" }, { code: "SCHEMA_UNKNOWN" }] });
    expect(Object.keys((await rows(backend))[0]!).filter((name) => name.startsWith("__"))).toEqual([]);
    // One the same migration creates is known from there.
    const fields = [{ name: "body", type: "text" }];
    await orm.migrate([{ name: "0001_new", up: (m) => { m.createModel("pi_new", fields); m.addIndex("pi_new", { name: "words", fields: ["body"], text: true, portable: true }); } }]);
  });

  it("over an unknown field is a blocker plan() shows, and one another migration names isn't", async () => {
    const backend = new InMemoryBackend();
    await seed(backend, []);
    const { orm } = build(backend, []);
    const over = (field: string): Migration => ({ name: `over_${field}`, up: (m) => m.addIndex(MODEL, { name: `by_${field}`, fields: [field], text: true, portable: true }) });
    expect((await orm.plan([over("tilte")])).blockers).toMatchObject([{ code: "SCHEMA_UNKNOWN", migration: "over_tilte" }]);
    await expect(orm.migrate([over("tilte")])).rejects.toBeInstanceOf(MigrationBlockedError);
    // The history of a field since dropped, run on a fresh store.
    const drop: Migration = { name: "9_drop", up: (m) => { m.dropIndex(MODEL, "by_gone"); m.dropField(MODEL, "gone"); m.dropField(MODEL, "__words_gone"); } };
    expect((await orm.plan([over("gone"), drop])).blockers).toEqual([]);
    await orm.migrate([over("gone"), drop]);
  });
});
