/**
 * SQL provisioning builds every declared unique index, or says why not (src/backends/sql/SqlBackend.ts
 * `provision`), held to the in-memory reference on every engine where the outcome is portable.
 *
 * - A unique index over a field with no column — a to-one relation, kept in the `_extra` overflow — is
 *   keyed on the field's JSON value. It was skipped without a word, so duplicates were accepted.
 * - An index name longer than the engine keeps is shortened with a hash. MySQL refused it (and the
 *   error was swallowed); Postgres cut it to 63 characters, so two such names were one index.
 * - A failed `CREATE INDEX` or `ADD COLUMN` rejects `registerModel`, so `onProvisionError` hears of it
 *   and `ready()` rejects. Both were swallowed (`.catch(() => {})`). Only "already there" is fine.
 * - A failed provisioning is not kept: the model's next operation provisions it again.
 */
import { expect, it, onTestFinished } from "vitest";
import { newDb } from "pg-mem";
import pg from "pg";
import { createPool } from "mysql2/promise";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, json, embedded, relationToOne } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { SqlBackend } from "./sql/SqlBackend.js";
import { PostgresBackend, type PgClient } from "./sql/PostgresBackend.js";
import { MySqlBackend } from "./sql/MySqlBackend.js";
import { UniqueConstraintError } from "./util/unique.js";

const engines = useEngines("prv_");
const SQL_ENGINES = ["Postgres (pg-mem)", "Postgres", "MySQL"];

/** The named engine, fresh and empty; skips the case when it isn't reachable. */
async function open(name: string, skip: () => void): Promise<Backend> {
  const backend = await engines.list.find((engine) => engine.name === name)!.open();
  if (!backend) skip();
  return backend!;
}

const raw = (backend: Backend, sql: string) => (backend as SqlBackend).raw({ sql }, SYSTEM_CONTEXT);
const quote = (backend: Backend, name: string) => (backend instanceof MySqlBackend ? `\`${name}\`` : `"${name}"`);

const outcome = async (write: () => Promise<unknown>): Promise<string> => {
  try {
    await write();
    return "accepted";
  } catch {
    return "refused";
  }
};

type Term = { uuid: string; name: string };

// ─── a unique index over a relation is built ─────────────────────────────────────────────────────

onEveryEngine(engines, "a unique index over a to-one relation is enforced, a null relation left out", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const terms = orm.define({ name: "prv_terms", properties: { name: text() } });
  const taxonomy = orm.define({
    name: "prv_term_taxonomy",
    properties: {
      term: relationToOne<Term>({ model: "prv_terms" }),
      parent: relationToOne<Term>({ model: "prv_terms" }),
      taxonomy: text()
    },
    indexes: [
      { name: "term_id_taxonomy", fields: ["term", "taxonomy"], unique: true },
      { name: "by_parent", fields: ["parent"] } // not unique: left out on SQL, no error
    ]
  });
  await orm.ready();
  const news = terms.createInstance({ uuid: "t1", name: "News" });
  const sport = terms.createInstance({ uuid: "t2", name: "Sport" });
  terms.save(news).save(sport);
  await terms.persist();
  const write = (uuid: string, term: Term | null, kind: string) =>
    outcome(async () => {
      taxonomy.save(taxonomy.createInstance({ uuid, term, parent: sport, taxonomy: kind }));
      await taxonomy.persist();
    });
  const results = {
    first: await write("102", news, "category"),
    duplicate: await write("103", news, "category"),
    otherTaxonomy: await write("104", news, "post_tag"),
    otherTerm: await write("105", sport, "category"),
    noTerm: await write("106", null, "category"),
    noTermAgain: await write("107", null, "category")
  };
  const moved = await outcome(async () => {
    const row = (await taxonomy.get("105"))!;
    row.term = news; // onto (t1, category), which 102 holds
    taxonomy.save(row);
    await taxonomy.persist();
  });
  const fresh = new RepositoryManager({ backend });
  fresh.define({ name: "prv_terms", properties: { name: text() } });
  const reread = fresh.define({
    name: "prv_term_taxonomy",
    properties: { term: relationToOne<Term>({ model: "prv_terms" }), parent: relationToOne<Term>({ model: "prv_terms" }), taxonomy: text() }
  });
  return {
    results,
    moved,
    rows: (await reread.all().list()).map((row) => `${row.uuid}:${row.term?.uuid ?? "-"}:${row.taxonomy}`).sort(),
    byTerm: (await reread.all().filter(eq("term", "t1")).list()).map((row) => row.uuid).sort()
  };
});

// ─── long index names ────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "an index name longer than the engine keeps is built, and two sharing their first 63 characters both are", async (backend) => {
  const errors: string[] = [];
  const orm = new RepositoryManager({ backend, onProvisionError: (model) => errors.push(model) });
  const relations = orm.define({
    name: "prv_issue_relations",
    properties: { issue_from_id: integer(), issue_to_id: integer(), relation_type: text() },
    indexes: [
      // Redmine's: `prv_issue_relations_` + this is 74 characters, past MySQL's 64 and Postgres's 63.
      { name: "index_issue_relations_on_issue_from_id_and_issue_to_id", fields: ["issue_from_id", "issue_to_id"], unique: true },
      // The same first 63 characters, Postgres's whole name for both before.
      { name: "index_issue_relations_on_issue_from_id_and_relation_type", fields: ["issue_from_id", "relation_type"], unique: true }
    ]
  });
  await orm.ready();
  const write = (uuid: string, from: number, to: number, type: string) =>
    outcome(async () => {
      relations.save(relations.createInstance({ uuid, issue_from_id: from, issue_to_id: to, relation_type: type }));
      await relations.persist();
    });
  return {
    errors,
    first: await write("1", 4, 7, "blocks"),
    samePair: await write("2", 4, 7, "relates"),
    sameType: await write("3", 4, 8, "blocks"),
    neither: await write("4", 4, 9, "precedes")
  };
});

for (const name of ["Postgres", "MySQL"]) {
  it(`live ${name} names a long index within its limit, and a migration's dropIndex finds it`, async (context) => {
    const backend = await open(name, () => context.skip());
    const limit = name === "MySQL" ? 64 : 63;
    const declared = "index_issue_relations_on_issue_from_id_and_issue_to_id";
    const orm = new RepositoryManager({ backend });
    orm.define({
      name: "prv_longnames",
      properties: { from: integer(), to: integer() },
      indexes: [{ name: declared, fields: ["from", "to"], unique: true }]
    });
    await orm.ready();
    const indexes = async () =>
      (
        await raw(
          backend,
          name === "MySQL"
            ? "SELECT DISTINCT index_name AS name FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'prv_longnames' AND index_name <> 'PRIMARY'"
            : "SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'prv_longnames' AND indexname <> 'prv_longnames_pkey'"
        )
      ).map((row) => String(row.name));
    const [physical] = await indexes();
    expect(physical).toMatch(/^prv_longnames_index_issue_relations_on_issue_from_\w*_[0-9a-f]{8}$/);
    expect(physical!.length).toBe(limit);
    await orm.migrate([{ name: "prv_long_drop", up: (m) => m.dropIndex("prv_longnames", declared) }]);
    expect(await indexes()).toEqual([]);
  });
}

it("live Postgres keeps using an index an earlier release built under its first 63 characters", async (context) => {
  const backend = await open("Postgres", () => context.skip());
  const declared = "index_issue_relations_on_issue_from_id_and_issue_to_id";
  const legacy = `prv_legacy_${declared}`.slice(0, 63);
  const v1 = new RepositoryManager({ backend });
  v1.define({ name: "prv_legacy", properties: { from: integer(), to: integer() } });
  await v1.ready();
  await raw(backend, `CREATE UNIQUE INDEX "${legacy}" ON "prv_legacy" ("from", "to")`);
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({
    name: "prv_legacy",
    properties: { from: integer(), to: integer() },
    indexes: [{ name: declared, fields: ["from", "to"], unique: true }]
  });
  await orm.ready();
  const indexes = async () =>
    (await raw(backend, "SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'prv_legacy' AND indexname <> 'prv_legacy_pkey'")).map((row) =>
      String(row.name)
    );
  expect(await indexes()).toEqual([legacy]); // not built a second time under the new name
  rows.save(rows.createInstance({ uuid: "1", from: 1, to: 2 }));
  await rows.persist();
  expect(
    await outcome(async () => {
      rows.save(rows.createInstance({ uuid: "2", from: 1, to: 2 }));
      await rows.persist();
    })
  ).toBe("refused");
  await orm.migrate([{ name: "prv_legacy_drop", up: (m) => m.dropIndex("prv_legacy", declared) }]);
  expect(await indexes()).toEqual([]);
});

// ─── failures are reported ───────────────────────────────────────────────────────────────────────

// pg-mem leaves out: a failed CREATE UNIQUE INDEX still leaves an index of that name behind there.
for (const name of ["Postgres", "MySQL"]) {
  it(`a unique index the rows violate is reported, and the model's operations wait until it is built [${name}]`, async (context) => {
    const backend = await open(name, () => context.skip());
    const before = new RepositoryManager({ backend });
    const loose = before.define({ name: "prv_users", properties: { email: text() } });
    await before.ready();
    loose.save(loose.createInstance({ uuid: "u1", email: "a@example.com" }));
    loose.save(loose.createInstance({ uuid: "u2", email: "a@example.com" }));
    await loose.persist();

    const reported: string[] = [];
    const orm = new RepositoryManager({ backend, onProvisionError: (model) => reported.push(model) });
    const users = orm.define({ name: "prv_users", properties: { email: text({ unique: true }) } });
    await expect(orm.ready()).rejects.toThrow(/index "email" could not be created on "prv_users"/);
    expect(reported).toEqual(["prv_users"]);
    // Nothing runs against the table without its unique index — and each call tries to build it again.
    await expect(users.all().count()).rejects.toThrow(/could not be created/);
    await raw(backend, `DELETE FROM ${quote(backend, "prv_users")} WHERE ${quote(backend, "uuid")} = 'u2'`);
    expect(await users.all().count()).toBe(1);
    users.save(users.createInstance({ uuid: "u3", email: "a@example.com" }));
    await expect(users.persist()).rejects.toThrow();
    users.save(users.createInstance({ uuid: "u4", email: "b@example.com" }));
    await users.persist();
    expect((await users.all().sort("uuid").list()).map((user) => user.uuid)).toEqual(["u1", "u4"]);
  });
}

for (const name of SQL_ENGINES) {
  it(`a unique index over a path into a json() column is refused, a plain one left out [${name}]`, async (context) => {
    const backend = await open(name, () => context.skip());
    const plain = new RepositoryManager({ backend });
    plain.define({ name: "prv_settings", properties: { data: json(), name: text() }, indexes: [{ name: "by_key", fields: ["data.key"] }] });
    await plain.ready();
    const reported: unknown[] = [];
    const orm = new RepositoryManager({ backend, onProvisionError: (_model, error) => reported.push(error) });
    orm.define({ name: "prv_settings", properties: { data: json(), name: text() }, indexes: [{ name: "key", fields: ["data.key"], unique: true }] });
    await expect(orm.ready()).rejects.toThrow(/unique index "key" on "prv_settings" can't be built/);
    expect(reported).toHaveLength(1);
  });

  it(`a unique index over a field of an embedded subdocument is enforced [${name}]`, async (context) => {
    const backend = await open(name, () => context.skip());
    const orm = new RepositoryManager({ backend });
    const people = orm.define({
      name: "prv_people",
      properties: { name: text(), address: embedded<{ city?: string | null }>() },
      indexes: [{ name: "city", fields: ["address.city"], unique: true }]
    });
    await orm.ready();
    const write = (uuid: string, city: string | null | undefined) =>
      outcome(async () => {
        people.save(people.createInstance({ uuid, name: uuid, address: city === undefined ? {} : { city } }));
        await people.persist();
      });
    expect([await write("1", "Paris"), await write("2", "Paris"), await write("3", "Lyon"), await write("4", null), await write("5", null), await write("6", undefined), await write("7", undefined)]).toEqual(
      ["accepted", "refused", "accepted", "accepted", "accepted", "accepted", "accepted"]
    );
  });

  it(`uniquePreCheck reports a duplicate relation key as a UniqueConstraintError [${name}]`, async (context) => {
    await open(name, () => context.skip()); // empties the engine's prv_ tables
    const { backend, close } = withPreCheck(name);
    onTestFinished(close);
    const orm = new RepositoryManager({ backend });
    const terms = orm.define({ name: "prv_terms", properties: { name: text() } });
    const taxonomy = orm.define({
      name: "prv_term_taxonomy",
      properties: { term: relationToOne<Term>({ model: "prv_terms" }), taxonomy: text() },
      indexes: [{ name: "term_id_taxonomy", fields: ["term", "taxonomy"], unique: true }]
    });
    await orm.ready();
    const news = terms.createInstance({ uuid: "t1", name: "News" });
    terms.save(news);
    taxonomy.save(taxonomy.createInstance({ uuid: "1", term: news, taxonomy: "category" }));
    await terms.persist();
    taxonomy.save(taxonomy.createInstance({ uuid: "2", term: news, taxonomy: "category" }));
    await expect(taxonomy.persist()).rejects.toBeInstanceOf(UniqueConstraintError);
    taxonomy.save(taxonomy.createInstance({ uuid: "3", term: news, taxonomy: "post_tag" }));
    await taxonomy.persist();
    expect((await taxonomy.all().list()).map((row) => row.uuid).sort()).toEqual(["1", "3"]);
  });
}

/** The engine's database under a backend of its own that runs the pre-write uniqueness check. */
function withPreCheck(name: string): { backend: Backend; close: () => Promise<void> } {
  if (name === "MySQL") {
    const pool = createPool({ uri: process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test" });
    return { backend: new MySqlBackend(pool, undefined, { uniquePreCheck: true }), close: () => pool.end() };
  }
  if (name === "Postgres") {
    const pool = new pg.Pool({ connectionString: process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test" });
    return { backend: new PostgresBackend(pool, undefined, { uniquePreCheck: true }), close: () => pool.end() };
  }
  return { backend: new PostgresBackend(new (newDb().adapters.createPg().Pool)(), undefined, { uniquePreCheck: true }), close: async () => {} };
}

// ─── an executor that fails on cue (pg-mem) ──────────────────────────────────────────────────────

/** A pg-mem Postgres whose statements `fail` may refuse, before or after running them. */
function failingPgMem(fail: (sql: string) => "before" | "after" | null): Backend {
  const pool = new (newDb().adapters.createPg().Pool)();
  const client: PgClient = {
    query: async (sql, params) => {
      const when = fail(sql);
      if (when === "before") throw new Error(`refused: ${sql.slice(0, 40)}`);
      const result = await pool.query(sql, params);
      if (when === "after") throw new Error(`lost the reply to: ${sql.slice(0, 40)}`);
      return result;
    }
  };
  return new PostgresBackend(client);
}

it("a column provisioning can't add is reported; one another process added first is not", async () => {
  const seed = (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    orm.define({ name: "prv_grown", properties: { n: integer() } });
    return orm.ready();
  };
  let mode: "before" | "after" | null = null;
  const backend = failingPgMem((sql) => (/ADD COLUMN/.test(sql) ? mode : null));
  await seed(backend);

  mode = "before";
  const reported: string[] = [];
  const failed = new RepositoryManager({ backend, onProvisionError: (model) => reported.push(model) });
  const grown = failed.define({ name: "prv_grown", properties: { n: integer(), label: text() } });
  await expect(failed.ready()).rejects.toThrow(/column "label" could not be added to "prv_grown": refused/);
  expect(reported).toEqual(["prv_grown"]);

  mode = "after"; // the column is there, the error a race's: carry on
  grown.save(grown.createInstance({ uuid: "1", n: 1, label: "one" }));
  await grown.persist();
  expect((await grown.get("1"))?.label).toBe("one");
});

it("a provisioning that failed is tried again on the next operation", async () => {
  let failures = 1;
  const backend = failingPgMem((sql) => (/CREATE TABLE/.test(sql) && failures-- > 0 ? "before" : null));
  const reported: string[] = [];
  const orm = new RepositoryManager({ backend, onProvisionError: (model) => reported.push(model) });
  const items = orm.define({ name: "prv_items", properties: { n: integer() } });
  await expect(orm.ready()).rejects.toThrow(/refused/);
  expect(reported).toEqual(["prv_items"]);
  items.save(items.createInstance({ uuid: "1", n: 1 }));
  await items.persist();
  expect(await items.all().count()).toBe(1);
});

it("an index over a column the table has but the layout no longer declares is left alone", async () => {
  const backend = failingPgMem(() => null);
  const before = new RepositoryManager({ backend });
  before.define({ name: "prv_retired", properties: { name: text(), legacy: text() } });
  await before.ready();
  const orm = new RepositoryManager({ backend });
  orm.define({ name: "prv_retired", properties: { name: text() }, indexes: [{ name: "legacy", fields: ["legacy"], unique: true }] });
  await orm.ready();
});
