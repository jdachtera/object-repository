/**
 * Every retype the type lattice allows between numbers, amounts, vectors and text (`ops.ts`), on every
 * engine, with the model defined before the migration and after it: the old values, the edges of the old type
 * among them, read as the new type's, filters, orders and the unique key find them, and what is written next is
 * stored as it is written. The values are what an application sees; `property.test.ts` compares the rest.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { bigint, boolean, date, decimal, float, integer, text, vector } from "../properties/factories.js";
import { decimalSpec } from "../core/decimal.js";
import { eq, gte } from "../expressions/builders.js";
import { inc } from "../repository/patch.js";
import { isProvisionWarning, type Backend } from "../core/Backend.js";
import type { Migration, MigrationBuilder, StoredType } from "./types.js";
import type { Db } from "mongodb";
import type { SqlBackend, SqlExecutor } from "../backends/sql/SqlBackend.js";
import type { SqlDialect } from "../backends/sql/dialect.js";
import type { MongoBackend } from "../backends/mongo/MongoBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { D1Backend } from "../backends/sqlite/D1Backend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { onEveryEngine, useEngines, withReplicaSet } from "../testing/engines.testutil.js";
import { FakeD1 } from "../testing/fakeD1.testutil.js";
import { restarted } from "../testing/migrationScenarios.testutil.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("rty_");
type AnyScalar = ReturnType<typeof text | typeof bigint | typeof integer | typeof decimal>;
withReplicaSet(engines);

/** Values of each type at its edges, in ascending order, and one that a column of the old type would change or refuse. */
const VALUES: Record<string, { old: unknown[]; fresh: unknown }> = {
  integer: { old: [-Number.MAX_SAFE_INTEGER, -7, 0, 5, 3_000_000_000, Number.MAX_SAFE_INTEGER], fresh: 6 },
  bigint: { old: [-(2n ** 63n), -9007199254740995n, -7n, 0n, 5n, 9007199254740995n, 2n ** 63n - 1n], fresh: 9007199254740997n },
  float: { old: [-2.25, 0, 1e-7, 1.5, 5, 1e15], fresh: 9.75 },
  text: { old: [], fresh: "007" },
  "decimal(12,2)": { old: ["-9999999999.99", "-0.05", "0.00", "1.50", "100.00", "9999999999.99"], fresh: "9.99" },
  "decimal(16,0)": { old: [], fresh: "1234567890123456" },
  "decimal(16,4)": { old: [], fresh: "9.9999" },
  "decimal(19,0)": { old: [], fresh: "9999999999999999999" },
  "decimal(20,4)": { old: ["-9999999999999999.9999", "-0.0005", "0.0000", "9999999999999999.9999"], fresh: "9.9999" },
  "decimal(34,15)": { old: [], fresh: "1234567890123456789.000000000000001" },
  "decimal(34,0)": { old: ["-9999999999999999999999999999999999", "0", "9999999999999999999999999999999999"], fresh: null },
  "vector(3)": { old: [[-2, 0.5, 1e-7], [0.1, 0, 3]], fresh: null }
};
const PAIRS: Array<[from: StoredType, to: StoredType]> = [
  ["integer", "bigint"],
  ["integer", "float"],
  ["integer", "decimal(16,0)"],
  ["integer", "decimal(20,4)"],
  ["integer", "text"],
  ["bigint", "decimal(19,0)"],
  ["bigint", "decimal(34,15)"],
  ["bigint", "text"],
  ["decimal(12,2)", "decimal(16,4)"],
  ["decimal(12,2)", "decimal(34,15)"],
  ["decimal(12,2)", "text"],
  ["decimal(20,4)", "decimal(34,15)"],
  ["decimal(34,0)", "text"],
  ["float", "text"],
  ["vector(3)", "text"]
];
/** Those a SQL store can't do in statements alone: it rewrites the records, and needs the model for that. */
const NEEDS_MODEL = new Set(["float", "vector(3)"]);

function property(type: string, options: object = { unique: true }) {
  const spec = decimalSpec(type);
  if (spec) return decimal({ ...spec, ...options });
  if (type === "vector(3)") return vector({ dimensions: 3 });
  return { integer, bigint, float, text }[type as "integer"](options);
}

const plain = (value: unknown): unknown => (typeof value === "bigint" ? `${value}n` : value);
const attempt = async (act: () => Promise<unknown>): Promise<unknown> => {
  try {
    return await act();
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`;
  }
};

/** What an application of the new type makes of records written with the old one, before and after more writes. */
async function retyped(backend: Backend, [from, to]: [string, string], defineFirst: boolean, name: string): Promise<unknown> {
  const { old } = VALUES[from]!;
  const define = (orm: RepositoryManager, type: string) => orm.define({ name, properties: { v: property(type), k: text() } } as never) as any;
  /** A process that starts now: its own manager, its own backend over the store where there is one. */
  const start = async (type: string, told: unknown[] = []) => {
    const orm = new RepositoryManager({ backend: restarted(backend), onProvisionError: (_model, error) => void told.push(isProvisionWarning(error) ? "warning" : String(error)) });
    const docs = define(orm, type);
    await orm.ready().catch(() => {});
    return { orm, docs };
  };
  const before = await start(from);
  for (const [i, v] of old.entries()) await before.docs.create({ uuid: `o${i}`, v, k: "old" });
  await before.docs.create({ uuid: "none", k: "old" });

  const migration = { name: `retype_${name}`, up: (m: any) => m.retypeField(name, "v", from, to) };
  const orm = defineFirst ? (await start(to)).orm : new RepositoryManager({ backend: restarted(backend) });
  await orm.migrate([migration]);

  const told: unknown[] = [];
  const { docs } = await start(to, told);
  const read = async (repository: any) => (await repository.all().sort("uuid").list()).map((record: any) => [record.uuid, plain(record.v ?? null)]);
  const values = await read(docs);
  const comparable = to !== "vector(3)" && from !== "vector(3)";
  const each = async (find: (value: unknown) => Promise<unknown>) => Promise.all(values.slice(1).map(([, v]: [string, unknown]) => find(typeof v === "string" && /^-?\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v)));
  const result: Record<string, unknown> = { told, values };
  if (comparable) {
    result.found = await each((v) => docs.all().filter(eq("v", v as never)).count());
    result.atLeast = await each((v) => docs.all().filter(gte("v", v as never)).count());
    result.ordered = (await docs.all().sort("v").sort("uuid").list()).map((record: any) => record.uuid);
    result.taken = await each((v) => docs.create({ uuid: "again", v, k: "new" }).then(() => "stored", (error: Error) => error.name));
  }
  const { fresh } = VALUES[to]!;
  result.wrote = await attempt(async () => {
    if (fresh !== null) await docs.create({ uuid: "p1", v: fresh, k: "new" });
    if (to === "text") await docs.create({ uuid: "p2", v: "not a number", k: "new" });
    else if (!decimalSpec(to)) await docs.patch("o1", { v: inc(1) });
    else await docs.patch("o1", { v: inc(decimalSpec(to)!.scale ? `0.${"1".padStart(decimalSpec(to)!.scale, "0")}` : "1") });
    return read((await start(to)).docs);
  });
  return result;
}

async function every(backend: Backend, defineFirst: boolean, pairs = PAIRS): Promise<unknown> {
  const results: Record<string, unknown> = {};
  for (const [i, [from, to]] of pairs.entries()) {
    if (!defineFirst && NEEDS_MODEL.has(from)) continue;
    results[`${from} → ${to}`] = await attempt(() => retyped(backend, [from, to], defineFirst, `rty_${i}`));
  }
  return results;
}

describe("a retype between numbers, amounts, vectors and text", () => {
  for (const defineFirst of [true, false]) {
    const title = `keeps and finds every value, the model defined ${defineFirst ? "before" : "after"} it`;
    onEveryEngine(engines, title, (backend) => every(backend, defineFirst), 300_000, { "Postgres (pg-mem)": "pg-mem holds a numeric as a double" });

    it(`${title} [D1]`, async () => {
      // Without bigint(): D1 returns every integer as a number, and one past 2^53 is refused.
      const pairs = PAIRS.filter(([from, to]) => from !== "bigint" && to !== "bigint");
      expect(await every(new D1Backend(new FakeD1(new DatabaseSync(":memory:"))), defineFirst, pairs)).toEqual(await every(new InMemoryBackend(), defineFirst, pairs));
    });
  }
});

/** The SQL engines of the file, each over a store of its own; `raw` runs a statement there. */
function onEverySqlEngine(title: string, scenario: (backend: SqlBackend, raw: (sql: string) => Promise<Record<string, unknown>[]>) => Promise<void>): void {
  for (const name of ["SQLite", "Postgres", "MySQL"]) {
    it(`${title} [${name}]`, async (context) => {
      const backend = (await engines.list.find((engine) => engine.name === name)!.open()) as SqlBackend | null;
      if (!backend) return context.skip();
      const { exec } = backend as unknown as { exec: SqlExecutor };
      await scenario(backend, (sql) => exec.run(name === "MySQL" ? sql.replace(/"/g, "`") : sql, []));
    });
  }
}

/** Define `name` as an application that starts now, and what it is told of the column. */
async function defined(backend: Backend, name: string, properties: Record<string, unknown>, indexes: unknown[] = []) {
  const told: string[] = [];
  const orm = new RepositoryManager({ backend: restarted(backend), onProvisionError: (_model, error) => void told.push((error as Error).message) });
  const docs = orm.define({ name, properties, indexes } as never) as any;
  await orm.ready();
  return { orm, docs, told };
}

const money = (precision: number, scale: number) => decimal({ precision, scale });

describe("a column that holds less than its field", () => {
  // What a retype before 3.0.0 left: the journal says it ran, the column is the old type's.
  const LEFT: Array<[from: StoredType, to: StoredType, before: unknown, after: unknown, want: unknown[]]> = [
    ["decimal(12,2)", "decimal(16,4)", "1.50", "2.25", ["1.5000", "2.2500"]],
    ["integer", "decimal(20,4)", 5, "7", ["5.0000", "7.0000"]], // (Postgres refused the second)
    ["bigint", "text", 9007199254740995n, "12", ["9007199254740995", "12"]],
    ["decimal(12,2)", "text", "-0.05", "12.00", ["-0.05", "12.00"]]
  ];
  onEverySqlEngine("is reported where its model is defined, and the same retype again changes it", async (backend) => {
    for (const [i, [from, to, before, after, want]] of LEFT.entries()) {
      const name = `rty_left${i}`;
      const old = await defined(backend, name, { v: property(from) });
      await old.docs.create({ uuid: "a", v: before });
      const left = await defined(backend, name, { v: property(to) });
      expect(old.told).toEqual([]);
      // (An amount as text in SQLite is in a column of text either way.)
      if (!(from.startsWith("decimal") && backend instanceof SQLiteBackend)) {
        expect(left.told).toEqual([expect.stringContaining(`"v" on "${name}" is declared ${to}, and its column is `)]);
        expect(left.told[0]).toContain(`retypeField("${name}", "v", "${from}", "${to}")`);
      }
      const refused = await left.docs.create({ uuid: "b", v: after }).then(() => false, () => true);
      await left.orm.migrate([{ name: `again${i}`, up: (m) => m.retypeField(name, "v", from, to) }]);
      const { docs, told } = await defined(backend, name, { v: property(to) });
      expect(told).toEqual([]);
      if (refused) await docs.create({ uuid: "b", v: after });
      expect((await docs.all().sort("uuid").list()).map((record: any) => record.v)).toEqual(want);
      expect(await Promise.all(want.map((v) => docs.all().filter(eq("v", v as never)).count()))).toEqual([1, 1]);
    }
  });

  onEverySqlEngine("isn't reported where it holds as much, or was made by hand of another type", async (backend, raw) => {
    const engine = (backend as unknown as { dialect: SqlDialect }).dialect.name;
    const overflow = engine === "mysql" ? "longtext" : "text";
    const columns: Record<string, [column: string, property: unknown]> = {
      wide: ["numeric(20,6)", money(12, 2)],
      whole: ["bigint", money(12, 0)],
      name: ["varchar(40)", text()],
      label: ["char(3)", text()],
      day: ["date", text()],
      n: [engine === "sqlite" ? "int" : "integer", integer()],
      ratio: ["real", float()],
      ...(engine === "postgres" ? { any: ["numeric", money(30, 10)], id: ["uuid", text()], data: ["jsonb", text()] } : {})
    };
    if (engine === "sqlite") delete columns.whole; // an amount is text there
    await raw(`CREATE TABLE "rty_hand" ("uuid" varchar(255) PRIMARY KEY, ${Object.entries(columns).map(([name, [type]]) => `"${name}" ${type}`).join(", ")}, "_extra" ${overflow})`);
    const { told } = await defined(backend, "rty_hand", Object.fromEntries(Object.entries(columns).map(([name, [, property]]) => [name, property])));
    expect(told).toEqual([]);
  });

  onEverySqlEngine("an older build still reads the amounts of a column a later one has widened", async (backend) => {
    const old = await defined(backend, "rty_older", { price: money(12, 2), n: bigint() });
    await old.docs.create({ uuid: "a", price: "1.50", n: 5n });
    if (backend instanceof SQLiteBackend) return; // its stored amount says its scale
    const later = await defined(backend, "rty_older", { price: money(16, 4), n: money(22, 2) });
    await later.orm.migrate([{ name: "wider", up: (m) => (m.retypeField("rty_older", "price", "decimal(12,2)", "decimal(16,4)"), m.retypeField("rty_older", "n", "bigint", "decimal(22,2)")) }]);
    const { docs } = await defined(backend, "rty_older", { price: money(12, 2), n: bigint() });
    await docs.create({ uuid: "b", price: "2.25", n: 6n });
    expect((await docs.all().sort("uuid").list()).map(({ price, n }: any) => [price, n])).toEqual([["1.50", 5n], ["2.25", 6n]]);
  });
});

it("a retype to an amount is refused on SQLite under an index over the records where the field compares with a number", async () => {
  const backend = new SQLiteBackend(new DatabaseSync(":memory:"));
  const old = await defined(backend, "rty_dear", { sku: text(), price: integer() }, [{ name: "dear", fields: ["sku"], unique: true, where: gte("price", 10) }]);
  await old.docs.create({ uuid: "a", sku: "s", price: 12 });
  const migrate = (up: (m: MigrationBuilder) => void) => new RepositoryManager({ backend: restarted(backend) }).migrate([{ name: "money", up }]);
  await expect(migrate((m) => m.retypeField("rty_dear", "price", "integer", "decimal(20,2)"))).rejects.toThrow(/"rty_dear_dear".*dropIndex/);
  expect((await old.docs.get("a")).price).toBe(12);
  await migrate((m) => (m.dropIndex("rty_dear", "dear"), m.retypeField("rty_dear", "price", "integer", "decimal(20,2)")));
  expect((await (await defined(backend, "rty_dear", { sku: text(), price: money(20, 2) })).docs.get("a")).price).toBe("12.00");
});

onEverySqlEngine("a copy from a field nothing declares any more keeps every digit", async (backend) => {
  const amounts = !(backend instanceof SQLiteBackend); // (text there, which says nothing of its scale: a copy names it, `fromType`)
  const old = await defined(backend, "rty_copy", { id: bigint(), ...(amounts ? { price: money(30, 10) } : {}) });
  const price = "12345678901234567890.0123456789";
  await old.docs.create({ uuid: "a", id: 9007199254740995n, ...(amounts ? { price } : {}) });
  const next = { id2: bigint(), label: text(), ...(amounts ? { same: money(30, 10), wider: money(34, 12), digits: text() } : {}) };
  const { orm } = await defined(backend, "rty_copy", next);
  const up = (m: MigrationBuilder) => {
    m.copyField("rty_copy", "id", "id2", "bigint");
    m.copyField("rty_copy", "id", "label", "text");
    if (!amounts) return;
    m.copyField("rty_copy", "price", "same", "decimal(30,10)");
    m.copyField("rty_copy", "price", "wider", "decimal(34,12)");
    m.copyField("rty_copy", "price", "digits", "text");
  };
  await orm.migrate([{ name: "copy", up }]);
  const copied = { id2: 9007199254740995n, label: "9007199254740995", ...(amounts ? { same: price, wider: `${price}00`, digits: price } : {}) };
  expect(await (await defined(backend, "rty_copy", next)).docs.get("a")).toMatchObject(copied);
});

const undeclared = "a pass over records leaves the 64-bit integers of a field that isn't declared any more as they are";
onEveryEngine(engines, undeclared, async (backend) => {
  const ids = [-(2n ** 63n), 9007199254740995n, 2n ** 63n - 1n];
  const old = await defined(backend, "rty_edge", { id: bigint(), note: text() });
  for (const [i, id] of ids.entries()) await old.docs.create({ uuid: `r${i}`, id, note: "n" });
  const { orm } = await defined(backend, "rty_edge", { note: text() });
  const transforms: Migration["transforms"] = { note: (row) => ({ ...row, note: "seen" }) };
  await orm.migrate([{ name: "note", up: (m) => m.transform("rty_edge", "note", ["note"]), transforms }]);
  const { docs } = await defined(backend, "rty_edge", { id: bigint(), note: text() });
  return (await docs.all().sort("uuid").list()).map(({ id, note }: any) => [String(id), note]);
}, 120_000, { "Postgres (pg-mem)": "it reads an integer past 2^53 as a rounded number" });

onEveryEngine(engines, "a rollback that would narrow a type is refused, and changes nothing", async (backend) => {
  const old = await defined(backend, "rty_back", { v: money(12, 2), note: text() });
  await old.docs.create({ uuid: "a", v: "1.50", note: "n" });
  const { orm, docs } = await defined(backend, "rty_back", { v: money(16, 4), note: text(), more: text() });
  const migration: Migration = {
    name: "wider",
    up: (m) => (m.addField("rty_back", "more", "text"), m.retypeField("rty_back", "v", "decimal(12,2)", "decimal(16,4)")),
    down: (m) => (m.dropField("rty_back", "note"), m.retypeField("rty_back", "v", "decimal(16,4)", "decimal(12,2)"))
  };
  await orm.migrate([migration]);
  await docs.create({ uuid: "b", v: "9.9999", note: "n" });
  const refused = await orm.rollback([migration]).then(() => "rolled back", (error: Error) => [error.name, error.message.replace(/\s+/g, " ")]);
  return { refused, left: (await docs.all().sort("uuid").list()).map(({ v, note }: any) => [v, note]) };
});

for (const defineFirst of [true, false]) {
  const order = defineFirst ? "before" : "after";
  const title = `a field added, copied into and retyped in one run holds the values' own text, the model defined ${order} the migration`;
  onEveryEngine(engines, title, async (backend) => {
    const old = { n: integer(), ok: boolean(), at: date() };
    await (await defined(backend, "rty_added", old)).docs.create({ uuid: "a", n: 5, ok: true, at: new Date(1_700_000_000_000) });
    const next = { ...old, label: text({ index: true }), flag: text(), stamp: text() };
    const orm = defineFirst ? (await defined(backend, "rty_added", next)).orm : new RepositoryManager({ backend: restarted(backend) });
    const FIELDS = [["n", "label", "integer"], ["ok", "flag", "boolean"], ["at", "stamp", "date"]] as const;
    const up = (m: MigrationBuilder) => {
      for (const [from, to, type] of FIELDS) {
        m.addField("rty_added", to, type);
        m.copyField("rty_added", from, to, type, { fromType: type });
        m.retypeField("rty_added", to, type, "text");
      }
    };
    await orm.migrate([{ name: "added", up }]);
    const { docs } = await defined(backend, "rty_added", next);
    const { label, flag, stamp } = await docs.get("a");
    return [label, flag, stamp, await docs.all().filter(eq("label", "5")).count()];
  }, 120_000, { "Postgres (pg-mem)": "its column becomes text, and the date in it stays a number" });
}

describe("a newer build that writes before the migration has run", () => {
  const FIELDS: Array<[field: string, from: StoredType, to: StoredType, before: unknown, ahead: unknown, want: unknown]> = [
    ["a", "integer", "decimal(20,4)", 5, "7.1234", "5.0000"],
    ["b", "bigint", "decimal(22,2)", 9007199254740995n, "7.12", "9007199254740995.00"],
    ["c", "decimal(12,2)", "decimal(16,4)", "1.50", "2.2512", "1.5000"],
    ["d", "bigint", "text", 9007199254740995n, "012", "9007199254740995"],
    ["e", "decimal(12,2)", "text", "1.50", "12.5 or so", "1.50"]
  ];
  const shape = (at: 1 | 2) => ({ ...Object.fromEntries(FIELDS.map((field) => [field[0], property(field[at], {})])), note: text() });
  const reason = "its column refuses or rounds what the old type can't hold, and the application is told";
  for (const defineFirst of [true, false]) {
    onEveryEngine(
      engines,
      `doesn't stop it, and keeps what it wrote, the model defined ${defineFirst ? "before" : "after"} the migration`,
      async (backend) => {
        const old = await defined(backend, "rty_ahead", shape(1));
        await old.docs.create({ uuid: "a", ...Object.fromEntries(FIELDS.map(([field, , , before]) => [field, before])) });
        const newer = await defined(backend, "rty_ahead", shape(2));
        for (const [field, , , , ahead] of FIELDS) await newer.docs.create({ uuid: `b${field}`, [field]: ahead });
        // The older one still reads an amount of more decimal places than it knows.
        expect((await (await defined(backend, "rty_ahead", shape(1))).docs.get("bc")).c).toBe("2.2512");
        const { orm } = defineFirst ? await defined(backend, "rty_ahead", shape(2)) : { orm: new RepositoryManager({ backend: restarted(backend) }) };
        const up = (m: MigrationBuilder) => {
          m.transform("rty_ahead", "note", ["note"], undefined, { phase: "expand" });
          for (const [field, from, to] of FIELDS) m.retypeField("rty_ahead", field, from, to);
        };
        await orm.migrate([{ name: "types", up, transforms: { note: (record) => ({ ...record, note: "seen" }) } }]);
        const { docs } = await defined(backend, "rty_ahead", shape(2));
        for (const [field, , , , ahead, want] of FIELDS) {
          expect([(await docs.get("a"))[field], (await docs.get(`b${field}`))[field]]).toEqual([want, ahead]);
          expect(await docs.all().filter(eq(field, ahead as never)).count()).toBe(1);
        }
        return (await docs.all().sort("uuid").list()).map((record: any) => record.note);
      },
      120_000,
      { SQLite: reason, "Postgres (pg-mem)": reason, Postgres: reason, MySQL: reason }
    );
  }
});

describe("an index declared over a field that a migration has yet to make text", () => {
  const indexes: Record<string, IndexDecl> = {
    unique: { name: "key", fields: ["code"], unique: true },
    "unique, over two": { name: "key", fields: ["n", "code"], unique: true },
    plain: { name: "key", fields: ["code"] }
  };
  for (const [name, index] of Object.entries(indexes)) {
    onEveryEngine(engines, `keeps no process from starting before it, and is as declared after: ${name}`, async (backend) => {
      const start = async (code: AnyScalar, declared: IndexDecl[] = []) => {
        const reported: string[] = [];
        const orm = new RepositoryManager({ backend: restarted(backend), onProvisionError: (_model, error) => reported.push(String(error)) });
        const items = orm.define({ name: "rty_code", properties: { code: code as ReturnType<typeof text>, n: integer() }, indexes: declared });
        const ready = await orm.ready().then(() => "ready", (error: Error) => error.message);
        return { orm, items, ready, reported };
      };
      const codes: Array<[() => AnyScalar, StoredType, unknown]> = [[bigint, "bigint", 12n], [integer, "integer", 7], [() => decimal({ precision: 12, scale: 2 }), "decimal(12,2)", "1.50"]];
      const out: unknown[] = [];
      for (const [i, [old, type, value]] of codes.entries()) {
        const before = await start(old());
        for (const { uuid } of await before.items.all().list()) await before.items.removeWhere(eq("uuid", uuid));
        await before.items.create({ uuid: "old", code: value as never, n: 1 });
        const now = await start(text(), [index]);
        const read = await now.items.all().count();
        await now.orm.migrate([{ name: `to_text_${i}`, up: (m) => m.retypeField("rty_code", "code", type, "text") }]);
        const twice = await Promise.all(["a", "b"].map((uuid) => now.items.create({ uuid, code: "x".repeat(400), n: 1 }).then(() => "stored", (error: { code?: string }) => error.code)));
        const again = await start(text(), [index]);
        out.push([type, now.ready, read, twice.sort(), again.ready, again.reported, (await again.items.get("old"))?.code]);
        // Back to where the next one starts from: a field dropped by name leaves its index to be dropped with it.
        await now.orm.migrate([{ name: `aside_${i}`, up: (m) => (m.dropIndex("rty_code", "key"), m.dropField("rty_code", "code")) }], { applyContracts: true });
      }
      return out;
    }, 300_000, { "Postgres (pg-mem)": "it retypes no column to text" });
  }
});

describe("a bigint() or decimal() in Mongo", () => {
  for (const defineFirst of [true, false]) {
    it(`is in the driver's own type after a retype, the model defined ${defineFirst ? "before" : "after"} it`, async (context) => {
      const backend = (await engines.list.find((engine) => engine.name === "Mongo")!.open()) as MongoBackend | null;
      if (!backend) return context.skip();
      const old = await defined(backend, "rty_types", { n: integer(), id: integer(), price: money(12, 2) });
      await old.docs.create({ uuid: "a", n: 5, id: 3_000_000_000, price: "1.50" });
      const next = { n: money(20, 2), id: bigint(), price: text(), fee: money(12, 2), seq: bigint() };
      const { orm } = defineFirst ? await defined(backend, "rty_types", next) : { orm: new RepositoryManager({ backend: restarted(backend) }) };
      const up = (m: MigrationBuilder) => {
        m.retypeField("rty_types", "n", "integer", "decimal(20,2)");
        m.retypeField("rty_types", "id", "integer", "bigint");
        m.retypeField("rty_types", "price", "decimal(12,2)", "text");
        m.addField("rty_types", "fee", "decimal(12,2)", { fill: "0.10" });
        m.addField("rty_types", "seq", "bigint", { fill: 7 });
      };
      await orm.migrate([{ name: "types", up }]);
      const { db } = backend as unknown as { db: Db };
      const [doc] = await db.collection("rty_types").aggregate([{ $project: { _id: 0, n: { $type: "$n" }, id: { $type: "$id" }, price: 1, fee: { $type: "$fee" }, seq: { $type: "$seq" } } }]).toArray();
      expect(doc).toEqual({ n: "decimal", id: "long", price: "1.50", fee: "decimal", seq: "long" });
      const { docs } = await defined(backend, "rty_types", next);
      expect(await docs.get("a")).toMatchObject({ n: "5.00", id: 3_000_000_000n, price: "1.50", fee: "0.10", seq: 7n });
    });
  }
});
