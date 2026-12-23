/**
 * Renames, on every engine, with the model defined before the migration and after it: what a field held is found
 * under its new name, whatever type it is of, and a new field under its old name is of its own type.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { bigint, boolean, decimal, float, integer, text, vector } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import type { Backend } from "../core/Backend.js";
import type { Migration, MigrationBuilder, StoredType } from "./types.js";
import { onEveryEngine, useEngines, withReplicaSet } from "../testing/engines.testutil.js";
import { restarted } from "../testing/migrationScenarios.testutil.js";

const engines = useEngines("rnm_");
withReplicaSet(engines);

const PG_MEM = { "Postgres (pg-mem)": "pg-mem reads an integer past 2^53 as a rounded number" };
const plain = (value: unknown): unknown => (typeof value === "bigint" ? `${value}n` : (value ?? null));

/** A manager as a process that starts now has it, its model defined; `version`: of its schema and the oldest it supports. */
async function start(
  backend: Backend,
  name: string,
  properties: Record<string, unknown>,
  version?: [number, number],
  indexes: IndexDecl[] = [],
  reported?: string[]
) {
  const schema = version && { schemaVersion: version[0], minSupportedSchemaVersion: version[1] };
  const report = reported && { onProvisionError: (_model: string, error: unknown) => void reported.push((error as Error).message) };
  const orm = new RepositoryManager({ backend: restarted(backend), ...(schema ? { schema } : {}), ...report });
  const docs = orm.define({ name, properties, indexes } as never) as any;
  await orm.ready();
  return { orm, docs };
}

describe("a renamed field of a type of its own", () => {
  const FIELDS: Array<[StoredType, (options?: object) => unknown, unknown[]]> = [
    ["decimal(12,2)", (options) => decimal({ precision: 12, scale: 2, ...options }), ["-0.05", "1.50", "9999999999.99"]],
    ["bigint", (options) => bigint(options), [-(2n ** 63n), 5n, 9007199254740995n]],
    ["vector(3)", (options) => vector({ dimensions: 3, ...options }), [[0.1, 0, 1e-7]]]
  ];
  for (const defineFirst of [true, false]) {
    for (const gated of [false, true]) {
      const title = `keeps its values, and a filter finds them: ${gated ? "over a version window" : "at once"}, the model defined ${defineFirst ? "before" : "after"} the migration`;
      onEveryEngine(
        engines,
        title,
        async (backend) => {
          const results: Record<string, unknown> = {};
          for (const [i, [type, property, values]] of FIELDS.entries()) {
            const name = `rnm_${i}`;
            const old = await start(backend, name, { v: property(), k: text() });
            for (const [n, v] of values.entries()) await old.docs.create({ uuid: `r${n}`, v, k: "k" });
            const migration: Migration = { name: `rename_${i}`, ...(gated ? { schemaVersion: 2 } : {}), up: (m) => m.renameField(name, "v", "w", type) };
            const window = { w: property(), v: property({ mirrors: "w", deprecatedSince: 2 }), k: text() };
            const migrate = async (properties: Record<string, unknown>, version?: [number, number]) => {
              const schema = version && { schema: { schemaVersion: version[0], minSupportedSchemaVersion: version[1] } };
              const orm = defineFirst ? (await start(backend, name, properties, version)).orm : new RepositoryManager({ backend: restarted(backend), ...schema });
              await orm.migrate([migration], gated && version![1] === 2 ? { applyContracts: true } : {});
            };
            const seen = async (properties: Record<string, unknown>, version?: [number, number]) => {
              const { docs } = await start(backend, name, properties, version);
              const found = await Promise.all(values.map((v) => (type === "vector(3)" ? 1 : docs.all().filter(eq("w", v as never)).count())));
              return { values: (await docs.all().sort("uuid").list()).map((doc: any) => plain(doc.w)), found };
            };
            const during = gated ? (await migrate(window, [2, 1]), await seen(window, [2, 1])) : null;
            await migrate({ w: property(), k: text() }, gated ? [2, 2] : undefined);
            results[type] = { during, after: await seen({ w: property(), k: text() }, gated ? [2, 2] : undefined) };
          }
          return results;
        },
        300_000,
        PG_MEM
      );
    }
  }
});

describe("a field renamed aside, and a new one under its name", () => {
  const FRESH: Array<[StoredType, () => unknown, unknown]> = [
    ["decimal(10,2)", () => decimal({ precision: 10, scale: 2, unique: true }), "9.90"],
    ["float", () => float(), 9.9],
    ["text", () => text({ unique: true }), "nine"],
    ["integer", () => integer({ unique: true }), 9]
  ];
  for (const defineFirst of [true, false]) {
    onEveryEngine(engines, `is of the new one's type, the model defined ${defineFirst ? "before" : "after"} the migration`, async (backend) => {
      const results: Record<string, unknown> = {};
      for (const [i, [type, property, value]] of FRESH.entries()) {
        const name = `rnm_new${i}`;
        const old = await start(backend, name, { price: integer() });
        for (const price of [990, 5]) await old.docs.create({ uuid: `old${price}`, price });
        await old.docs.create({ uuid: "none" });
        const properties = () => ({ priceCents: integer({ index: true }), price: property() });
        const orm = new RepositoryManager({ backend: restarted(backend) });
        if (defineFirst) {
          orm.define({ name, properties: properties() } as never);
          await orm.ready().catch(() => {}); // (MySQL can't build the index of a text field over the old column yet)
        }
        // (A step over the records before them registers the model as it is at that point; on SQL it needs the model.)
        const double = (m: MigrationBuilder) => (defineFirst && i % 2 ? m.transform(name, "double", ["price"]) : undefined);
        const up = (m: MigrationBuilder) => (double(m), m.renameField(name, "price", "priceCents", "integer"), m.addField(name, "price", type));
        const transforms: Migration["transforms"] = { double: (row) => ({ ...row, price: row.price == null ? null : Number(row.price) * 1 }) };
        await orm.migrate([{ name: `aside_${i}`, up, transforms }]);
        // The process that migrated writes on, and one that starts now reads.
        const docs = defineFirst ? (orm.repository(name) as any) : (await start(backend, name, properties())).docs;
        await docs.create({ uuid: "new", priceCents: 1, price: value });
        const twice = await docs.create({ uuid: "twice", price: value }).then(() => "stored", (error: Error) => error.name);
        const seen = await start(backend, name, properties());
        results[type] = {
          twice: type === "float" ? null : twice,
          values: (await seen.docs.all().sort("uuid").list()).filter(({ uuid }: any) => uuid !== "twice").map((doc: any) => [doc.uuid, plain(doc.priceCents), plain(doc.price)]),
          found: [await seen.docs.all().filter(eq("priceCents", 990)).count(), await seen.docs.all().filter(eq("price", value as never)).count() - (type === "float" ? 1 : 0)]
        };
      }
      return results;
    });
  }

  onEveryEngine(engines, "values the application wrote under the new name before the migration give way to the renamed ones", async (backend) => {
    const old = await start(backend, "rnm_both", { a: text() });
    await old.docs.create({ uuid: "x", a: "old" });
    await old.docs.create({ uuid: "y" });
    const { orm, docs } = await start(backend, "rnm_both", { b: text({ unique: true }) });
    await docs.patch("x", { b: "early" });
    await docs.patch("y", { b: "kept" });
    await orm.migrate([{ name: "rename", up: (m) => m.renameField("rnm_both", "a", "b", "text") }]);
    const seen = await start(backend, "rnm_both", { b: text({ unique: true }) });
    return [
      (await seen.docs.all().sort("uuid").list()).map((doc: any) => doc.b),
      await seen.docs.create({ uuid: "z", b: "old" }).then(() => "stored", (error: Error) => error.name)
    ];
  });

  onEveryEngine(engines, "a later step takes the renamed field to the type the model declares", async (backend) => {
    const old = await start(backend, "rnm_later", { n: integer(), ok: boolean() });
    await old.docs.create({ uuid: "x", n: 5, ok: true });
    await old.docs.create({ uuid: "y", n: -7, ok: false });
    const next = { label: text(), flag: text(), n: text() };
    const { orm } = await start(backend, "rnm_later", next);
    const up = (m: MigrationBuilder) => {
      m.renameField("rnm_later", "n", "label", "integer");
      m.retypeField("rnm_later", "label", "integer", "text");
      m.renameField("rnm_later", "ok", "flag", "boolean");
      m.retypeField("rnm_later", "flag", "boolean", "text");
      m.addField("rnm_later", "n", "text", { fill: "none" });
    };
    await orm.migrate([{ name: "steps", up }]);
    const { docs } = await start(backend, "rnm_later", next);
    return (await docs.all().sort("uuid").list()).map(({ label, flag, n }: any) => [label, flag, n]);
  });

  onEveryEngine(engines, "a name that passes to another field takes its declared index along", async (backend) => {
    const old = await start(backend, "rnm_taken", { active: boolean(), score: float() });
    await old.docs.create({ uuid: "x", active: true, score: 1.5 });
    const next = () => ({ enabled: boolean(), active: float({ index: true }) });
    const { orm } = await start(backend, "rnm_taken", next());
    const up = (m: MigrationBuilder) => {
      m.transform("rnm_taken", "double", ["score"]); // a pass over the records, which goes by the columns there are
      m.renameField("rnm_taken", "active", "enabled", "boolean");
      m.renameField("rnm_taken", "score", "active", "float");
      m.addIndex("rnm_taken", { name: "active", fields: ["active"] });
    };
    await orm.migrate([{ name: "taken", up, transforms: { double: (row) => ({ ...row, score: Number(row.score) * 2 }) } }]);
    const reported: string[] = [];
    const { docs } = await start(backend, "rnm_taken", next(), undefined, [], reported);
    return [(await docs.all().list()).map(({ enabled, active }: any) => [enabled, active]), reported];
  });

  for (const adds of [true, false]) {
    const how = adds ? "added by a step" : "declared only";
    const title = `an index is over the later field of a name that two renames have passed on, ${how}`;
    onEveryEngine(engines, title, async (backend) => {
      const old = await start(backend, "rnm_chain", { nick: text(), login: text(), n: integer() });
      await old.docs.create({ uuid: "x", nick: "ann", login: "a@b.c", n: 1 });
      const next = () => ({ name: text(), nick: text(), login: text(), n: integer() });
      const [key, words] = [{ name: "key", fields: ["name", "login"], unique: true }, { name: "words", fields: ["login"], text: true }];
      const { orm } = await start(backend, "rnm_chain", next(), undefined, [key, words]);
      const up = (m: MigrationBuilder) => {
        m.renameField("rnm_chain", "nick", "name", "text");
        m.renameField("rnm_chain", "login", "nick", "text");
        m.transform("rnm_chain", "double", ["n"]);
        m.addField("rnm_chain", "login", "text", { fill: "late arrival" });
        if (adds) (m.addIndex("rnm_chain", key), m.addIndex("rnm_chain", words));
      };
      await orm.migrate([{ name: "chain", up, transforms: { double: (row) => ({ ...row, n: Number(row.n) * 2 }) } }]);
      const reported: string[] = [];
      const { docs } = await start(backend, "rnm_chain", next(), undefined, [key, words], reported);
      const write = (record: object) => docs.create(record).then(() => "stored", (error: Error) => error.name);
      const writes = [
        await write({ uuid: "y", name: "ann", login: "b", nick: "a@b.c" }),
        await write({ uuid: "z", name: "ann", login: "late arrival" })
      ];
      const hits = await docs.all().search("arrival", { fields: ["login"], index: "words" });
      return [reported, writes, hits.map(({ record }: any) => [record.uuid, record.name, record.nick, record.login, record.n])];
    }, 120_000, { "Postgres (pg-mem)": "it reads a renamed column by its old place" });
  }

  for (const adds of [true, false]) {
    const how = adds ? "added by a step" : "declared only";
    const title = `an index is over the later field of a name whose number went aside and became text, ${how}`;
    onEveryEngine(engines, title, async (backend) => {
      const old = await start(backend, "rnm_code", { code: integer(), k: text() });
      await old.docs.create({ uuid: "x", code: 5, k: "k" });
      const [next, key] = [{ oldCode: text(), code: integer(), k: text() }, { name: "key", fields: ["code"], unique: true }];
      const { orm } = await start(backend, "rnm_code", next, undefined, [key]);
      const up = (m: MigrationBuilder) => {
        m.renameField("rnm_code", "code", "oldCode", "integer");
        m.retypeField("rnm_code", "oldCode", "integer", "text");
        m.addField("rnm_code", "code", "integer");
        if (adds) m.addIndex("rnm_code", key);
      };
      await orm.migrate([{ name: "code", up }]);
      const reported: string[] = [];
      const { docs } = await start(backend, "rnm_code", next, undefined, [key], reported);
      const write = (record: object) => docs.create(record).then(() => "stored", (error: Error) => error.name);
      const writes = [await write({ uuid: "y", code: 7, oldCode: "b" }), await write({ uuid: "z", code: 7, oldCode: "c" })];
      return [reported, writes, plain((await docs.get("x")).oldCode)];
    }, 120_000, { "Postgres (pg-mem)": "it reads a renamed column by its old place" });
  }

  onEveryEngine(engines, "a text index declared under the old name of a renamed amount is over the new field", async (backend) => {
    const old = await start(backend, "rnm_amount", { note: decimal({ precision: 12, scale: 2 }), n: integer() });
    await old.docs.create({ uuid: "x", note: "1.50", n: 1 });
    const next = () => ({ fee: decimal({ precision: 12, scale: 2 }), note: text(), n: integer() });
    const words = { name: "words", fields: ["note"], text: true };
    const { orm } = await start(backend, "rnm_amount", next(), undefined, [words]);
    const up = (m: MigrationBuilder) => {
      m.transform("rnm_amount", "double", ["n"]); // a pass over the records, which goes by the columns there are
      m.renameField("rnm_amount", "note", "fee", "decimal(12,2)");
      m.addField("rnm_amount", "note", "text", { fill: "paid late" });
      m.addIndex("rnm_amount", words);
    };
    await orm.migrate([{ name: "amount", up, transforms: { double: (row) => ({ ...row, n: Number(row.n) * 2 }) } }]);
    const reported: string[] = [];
    const { docs } = await start(backend, "rnm_amount", next(), undefined, [words], reported);
    const hits = await docs.all().search("late", { fields: ["note"], index: "words" });
    return [reported, hits.map(({ record }: any) => [record.fee, record.note, record.n])];
  });

  onEveryEngine(engines, "a whole history runs on a new store whose models are defined first", async (backend) => {
    const next = { priceCents: integer(), price: decimal({ precision: 10, scale: 2 }), size: text() };
    const { orm, docs } = await start(backend, "rnm_history", next);
    await docs.create({ uuid: "a" }); // before the migration, as a store seeded at its first start has one
    await orm.migrate([
      { name: "1", up: (m) => m.createModel("rnm_history", [{ name: "price", type: "integer" }]) },
      { name: "2", up: (m) => (m.renameField("rnm_history", "price", "priceCents", "integer"), m.addField("rnm_history", "price", "decimal(10,2)")) },
      { name: "3", up: (m) => (m.addField("rnm_history", "size", "integer", { fill: 5 }), m.retypeField("rnm_history", "size", "integer", "text")) }
    ]);
    await docs.create({ uuid: "x", priceCents: 990, price: "9.90", size: "XL" });
    const seen = await start(backend, "rnm_history", next);
    return (await seen.docs.all().sort("uuid").list()).map(({ priceCents, price, size }: any) => [plain(priceCents), plain(price), size]);
  }, 120_000, { "Postgres (pg-mem)": "pg-mem can't plan CREATE TABLE IF NOT EXISTS over an existing table" });
});

describe("a rename onto the column that is there, while a build before it still writes the old field", () => {
  for (const name of ["SQLite", "Postgres"]) {
    it(`doesn't lose what that one is told is stored [${name}]`, async (context) => {
      const backend = await engines.list.find((engine) => engine.name === name)!.open();
      if (!backend) return context.skip();
      const old = await start(backend, "rnm_live", { email: text() });
      await old.docs.create({ uuid: "a", email: "before" });
      const { orm } = await start(backend, "rnm_live", { address: text() });
      // Right after the statement that moves the values, or in vain where the table is locked until the rename is through.
      let written: Promise<unknown> | undefined;
      type Exec = {
        run(sql: string, params: unknown[]): Promise<unknown>;
        transaction?(fn: (tx: Exec) => Promise<unknown>, options?: unknown): Promise<unknown>;
      };
      const write = () => old.docs.patch("a", { email: "during" }).then(() => "stored", () => "refused");
      const watch = (exec: Exec): Exec => {
        const run = exec.run.bind(exec);
        return Object.assign(exec, {
          run: async (sql: string, params: unknown[]) => {
            const rows = await run(sql, params);
            if (/^UPDATE "rnm_live" SET "address" = "email"/.test(sql)) written ??= write();
            await new Promise((resolve) => setTimeout(resolve, written ? 20 : 0));
            return rows;
          }
        });
      };
      const { exec } = (orm as unknown as { backend: { exec: Exec } }).backend;
      const transaction = exec.transaction!.bind(exec);
      watch(exec).transaction = (fn, options) => transaction((tx) => fn(watch(tx)), options);
      await orm.migrate([{ name: "rename", up: (m) => m.renameField("rnm_live", "email", "address", "text") }]);
      const { docs } = await start(backend, "rnm_live", { address: text() });
      expect([await written, (await docs.get("a")).address]).toEqual(["refused", "before"]);
    });
  }
});

describe("an index over several fields, one of which goes", () => {
  const seat = { name: "seat", fields: ["row", "nr"], unique: true };
  const seated = async (backend: Backend, name: string) => {
    const old = await start(backend, name, { row: integer(), nr: integer() }, undefined, [seat, { name: "line", fields: ["row", "nr"] }]);
    for (const nr of [1, 2]) await old.docs.create({ uuid: `s${nr}`, row: 7, nr });
  };
  const outcome = (write: Promise<unknown>) => write.then(() => "stored", (error: Error) => error.name);

  onEveryEngine(engines, "a dropped field takes it along, rather than leave it over the others", async (backend) => {
    await seated(backend, "rnm_drop");
    const { orm, docs } = await start(backend, "rnm_drop", { row: integer() });
    await orm.migrate([{ name: "drop", up: (m) => m.dropField("rnm_drop", "nr") }]);
    return [await outcome(docs.create({ uuid: "s3", row: 7 })), (await docs.all().sort("uuid").list()).map(({ row }: any) => row)];
  });

  onEveryEngine(engines, "a field renamed onto the column that is there is in it under its new name", async (backend) => {
    await seated(backend, "rnm_seat");
    const indexes = [{ ...seat, fields: ["row", "number"] }, { name: "line", fields: ["row", "number"] }];
    const { orm } = await start(backend, "rnm_seat", { row: integer(), number: integer() });
    const steps = (m: MigrationBuilder) => {
      for (const { name } of indexes) m.dropIndex("rnm_seat", name); // a document store's index stays on the old field
      m.renameField("rnm_seat", "nr", "number", "integer");
      for (const index of indexes) m.addIndex("rnm_seat", index);
    };
    const follows = "columnar" in backend && backend.columnar === true;
    await orm.migrate([{ name: "rename", up: (m) => (follows ? m.renameField("rnm_seat", "nr", "number", "integer") : steps(m)) }]);
    const reported: string[] = [];
    const { docs } = await start(backend, "rnm_seat", { row: integer(), number: integer() }, undefined, indexes, reported);
    const writes = [
      await outcome(docs.create({ uuid: "s3", row: 7, number: 3 })),
      await outcome(docs.create({ uuid: "s4", row: 7, number: 2 }))
    ];
    return [writes, reported, (await docs.all().sort("uuid").list()).map(({ row, number }: any) => [row, number])];
  });
});

describe("a new field whose column another one left", () => {
  for (const engine of ["SQLite", "Postgres", "MySQL"]) {
    it(`takes the column's place if it holds nothing, and is refused otherwise [${engine}]`, async (context) => {
      const backend = await engines.list.find(({ name }) => name === engine)!.open();
      if (!backend) return context.skip();
      const old = await start(backend, "rnm_left", { size: integer({ unique: true }), weight: integer() });
      await old.docs.create({ uuid: "x", weight: 5 });
      const next = { size: text(), weight: float() };
      const add = (field: string, type: StoredType) => new RepositoryManager({ backend: restarted(backend) }).migrate([{ name: `add_${field}`, up: (m) => m.addField("rnm_left", field, type) }]);
      await add("size", "text");
      const beside = new RepositoryManager({ backend: restarted(backend) });
      beside.define({ name: "rnm_left", properties: { size: text(), weight: float() } } as never);
      const up = (m: MigrationBuilder) => (m.transform("rnm_left", "same", ["size"]), m.addField("rnm_left", "weight", "float"));
      await expect(beside.migrate([{ name: "beside", up, transforms: { same: (row) => row } }])).rejects.toThrow(/Can't add "weight"/);
      await expect(add("weight", "float")).rejects.toThrow(/Can't add "weight" to "rnm_left" as float: the table has a column of that name for (bigint|INTEGER) values/);
      expect((await old.docs.get("x")).weight).toBe(5);
      const migrated = new RepositoryManager({ backend: restarted(backend) });
      await migrated.migrate([{ name: "aside", up: (m) => (m.renameField("rnm_left", "weight", "grams", "integer"), m.addField("rnm_left", "weight", "float")) }]);
      const { docs } = await start(backend, "rnm_left", { ...next, grams: integer() });
      await docs.create({ uuid: "y", size: "XL", weight: 2.5 });
      expect((await docs.all().sort("uuid").list()).map(({ size, weight, grams }: any) => [size ?? null, weight ?? null, grams ?? null])).toEqual([[null, null, 5], ["XL", 2.5, null]]);
    });
  }
});
