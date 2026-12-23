/**
 * A new database whose models are defined before its migrations run: `define()` makes the table as it is in the end,
 * and the whole history then goes over it, steps included that made what later ones changed. It has to come out as
 * the database that got each migration in its time. On a table an index goes with its column and is renamed with it,
 * so a history says nothing of it there.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { bigint, decimal, integer, text } from "../properties/factories.js";
import { eq, gt, isNotNull } from "../expressions/index.js";
import type { Backend } from "../core/Backend.js";
import type { SqlBackend } from "../backends/sql/SqlBackend.js";
import type { PropertyMap } from "../properties/infer.js";
import type { Migration } from "./types.js";
import { onEveryEngine, useEngines, withD1 } from "../testing/engines.testutil.js";
import { restarted } from "../testing/migrationScenarios.testutil.js";

const MODEL = "newdb_users";
const engines = useEngines("newdb_");
withD1(engines);

/** A process of the application's build that starts now: what it declares, and what its start reported. */
async function start(backend: Backend, properties: PropertyMap, indexes: IndexDecl[] = []) {
  const reported: string[] = [];
  const onProvisionError = (_model: string, error: unknown) => void reported.push((error as Error).message);
  const orm = new RepositoryManager({ backend: restarted(backend), onProvisionError });
  const users = orm.define({ name: MODEL, properties, indexes }) as any;
  await orm.ready().catch(() => {});
  return { orm, users, reported };
}
const stored = (write: Promise<unknown>) => write.then(() => "stored", (error: Error) => error.name);
const columns = async (backend: Backend) => (await (backend as SqlBackend).liveFieldSpecs(MODEL)).map(({ name }) => name).sort();

/** A test on each engine that keeps its records in tables; `run` gets a new database. */
function onEachTable(title: string, run: (backend: Backend) => Promise<void>): void {
  for (const engine of engines.list) {
    if (!["SQLite", "D1", "Postgres", "MySQL"].includes(engine.name)) continue;
    it(`${title} [${engine.name}]`, async (context) => {
      await engines.exclusive(engine.name, async () => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        await run(backend);
      });
    });
  }
}

const created: Migration = {
  name: "0001_users",
  up: (m) => m.createModel(MODEL, [{ name: "email", type: "text" }, { name: "n", type: "integer" }])
};

describe("a new database whose models are defined before the migrations run", () => {
  onEachTable("an index over a field that a later migration renames is the one declared", async (backend) => {
    const history: Migration[] = [
      created,
      {
        name: "0002_index",
        up: (m) => {
          m.addIndex(MODEL, { name: "login", fields: ["email"], unique: true });
          m.addIndex(MODEL, { name: "words", fields: ["email"], text: true });
        }
      },
      { name: "0003_rename", up: (m) => m.renameField(MODEL, "email", "address", "text") }
    ];
    const properties = { address: text(), n: integer() };
    const indexes: IndexDecl[] = [{ name: "login", fields: ["address"], unique: true }, { name: "words", fields: ["address"], text: true }];
    const { orm, users } = await start(backend, properties, indexes);
    await orm.migrate(history);
    await users.create({ uuid: "a", address: "ann here" });
    expect(await stored(users.create({ uuid: "b", address: "ann here" }))).toBe("UniqueConstraintError");
    const next = await start(backend, properties, indexes);
    expect(next.reported).toEqual([]);
    expect((await next.users.all().search("ann", { fields: ["address"], index: "words" })).length).toBe(1);
  });

  onEachTable("a unique index over a field that a later migration drops is gone, and the model works", async (backend) => {
    const index = { name: "login", fields: [{ path: "email", caseInsensitive: true }], unique: true };
    const history: Migration[] = [
      created,
      { name: "0002_index", up: (m) => m.addIndex(MODEL, index) },
      { name: "0003_drop", up: (m) => m.dropField(MODEL, "email") }
    ];
    const { orm, users } = await start(backend, { n: integer() });
    await orm.migrate(history);
    await users.create({ uuid: "a", n: 1 });
    expect(await users.all().count()).toBe(1);
    // ... and out of the way of a field that has the name, and the index, later on.
    const again: Migration = {
      name: "0004_again",
      up: (m) => (m.addField(MODEL, "email", "text"), m.addIndex(MODEL, { ...index, fields: ["email"] }))
    };
    const next = await start(backend, { n: integer() });
    await next.orm.migrate([...history, again]);
    const declared = [{ name: "login", fields: ["email"], unique: true }];
    const { users: writing, reported } = await start(backend, { n: integer(), email: text() }, declared);
    expect(reported).toEqual([]);
    expect(await stored(writing.create({ uuid: "b", email: "x" }))).toBe("stored");
    expect(await stored(writing.create({ uuid: "c", email: "x" }))).toBe("UniqueConstraintError");
  });

  onEachTable("a plain index that a later migration makes a unique one for some of the records", async (backend) => {
    const unique = { name: "login", fields: ["email"], unique: true, where: isNotNull("n") };
    const history: Migration[] = [
      created,
      { name: "0002_index", up: (m) => m.addIndex(MODEL, { name: "login", fields: ["email"] }) },
      { name: "0003_unique", up: (m) => m.addIndex(MODEL, { ...unique, where: unique.where.serialize() }) }
    ];
    const { orm, users } = await start(backend, { email: text(), n: integer() }, [unique]);
    await orm.migrate(history);
    await users.create({ uuid: "a", email: "x", n: 1 });
    expect(await stored(users.create({ uuid: "b", email: "x" }))).toBe("stored");
    expect(await stored(users.create({ uuid: "c", email: "x", n: 2 }))).toBe("UniqueConstraintError");
    expect((await start(backend, { email: text(), n: integer() }, [unique])).reported).toEqual([]);
  });

  onEachTable("a field that one migration adds and a later one renames leaves no column behind", async (backend) => {
    const history: Migration[] = [
      created,
      { name: "0002_add", up: (m) => m.addField(MODEL, "nick", "text") },
      { name: "0003_rename", up: (m) => m.renameField(MODEL, "nick", "handle", "text") },
      { name: "0004_index", up: (m) => m.addIndex(MODEL, { name: "handles", fields: ["handle"], unique: true }) }
    ];
    const declared = [{ name: "handles", fields: ["handle"], unique: true }];
    const { orm } = await start(backend, { email: text(), n: integer(), handle: text() }, declared);
    await orm.migrate(history);
    expect(await columns(backend)).toEqual(["email", "handle", "n"]);
  });

  onEveryEngine(engines, "a model is written as it is declared, not as the migration that created it had it", async (backend) => {
    const properties = { email: text(), price: decimal({ precision: 12, scale: 2 }), id: bigint() };
    const indexes: IndexDecl[] = [{ name: "login", fields: ["email"], unique: true }];
    const { orm, users } = await start(backend, properties, indexes);
    await orm.migrate([
      created,
      { name: "0002_more", up: (m) => (m.addField(MODEL, "price", "decimal(12,2)"), m.addField(MODEL, "id", "bigint")) }
    ]);
    const writes = [
      await stored(users.create({ uuid: "a", email: "x", price: "9.50", id: 5n })),
      await stored(users.create({ uuid: "b", email: "x" }))
    ];
    const { users: reading } = await start(backend, properties, indexes);
    return [writes, await reading.all().filter(gt("price", "1.00")).count(), await reading.all().filter(eq("id", 5n)).count()];
  }, 120_000, { "Postgres (pg-mem)": "it can't plan CREATE TABLE IF NOT EXISTS over a table that is there" });

  for (const existing of [false, true]) {
    const where = existing ? "over a store of the old one" : "on a new store";
    const title = `a model dropped and made anew has the indexes the application declares, ${where}`;
    onEveryEngine(engines, title, async (backend) => {
      if (existing) await (await start(backend, { old: text({ unique: true }) })).users.create({ uuid: "a", old: "x" });
      const properties = { email: text(), bio: text() };
      const indexes: IndexDecl[] = [{ name: "login", fields: ["email"], unique: true }, { name: "words", fields: ["bio"], text: true }];
      const { orm, users } = await start(backend, properties, indexes);
      await orm.migrate([
        { name: "0001_old", up: (m) => m.createModel(MODEL, [{ name: "old", type: "text" }]) },
        { name: "0002_drop", up: (m) => m.dropModel(MODEL) },
        { name: "0003_new", up: (m) => m.createModel(MODEL, [{ name: "email", type: "text" }]) },
        { name: "0004_bio", up: (m) => m.addField(MODEL, "bio", "text") }
      ]);
      const writes = [
        await stored(users.create({ uuid: "b", email: "x", bio: "hello world" })),
        await stored(users.create({ uuid: "c", email: "x" }))
      ];
      const next = await start(backend, properties, indexes);
      const hits = await next.users.all().search("hello", { fields: ["bio"], index: "words" });
      return [writes, next.reported, hits.map((hit: any) => hit.record.uuid)];
    }, 120_000, { "Postgres (pg-mem)": "it can't plan CREATE TABLE IF NOT EXISTS over a table that is there" });
  }

  onEachTable("an index goes on under the new name of a field the application has let go by now", async (backend) => {
    const old = await start(backend, { email: text(), note: text(), n: integer() });
    await old.users.create({ uuid: "a", email: "x", note: "seen", n: 1 });
    const { orm, users } = await start(backend, { email: text(), n: integer() });
    await orm.migrate([
      {
        name: "0001_index",
        up: (m) => m.addIndex(MODEL, { name: "noted", fields: ["n"], unique: true, where: isNotNull("note").serialize() })
      },
      { name: "0002_rename", up: (m) => m.renameField(MODEL, "note", "remark", "text") },
      { name: "0003_words", up: (m) => m.addIndex(MODEL, { name: "words", fields: ["email"], text: true }) },
      { name: "0004_drop", up: (m) => m.dropField(MODEL, "remark") }
    ]);
    expect(await stored(users.create({ uuid: "b", email: "y", n: 1 }))).toBe("stored");
    const words: IndexDecl = { name: "words", fields: ["email"], text: true };
    expect((await start(backend, { email: text(), n: integer() }, [words])).reported).toEqual([]);
  });

  onEveryEngine(engines, "a migration that drops an index is through before the models are defined, too", async (backend) => {
    const orm = new RepositoryManager({ backend: restarted(backend) });
    await orm.migrate([{ name: "0001_drop", up: (m) => m.dropIndex(MODEL, "words") }]); // one that an earlier build declared
    const { users } = await start(backend, { n: integer() });
    await users.create({ uuid: "a", n: 1 });
    return (await users.all().list()).length;
  });

  const taken = "a field renamed to the name of one just dropped is read under it, in the process that migrated too";
  onEveryEngine(engines, taken, async (backend) => {
    const old = await start(backend, { size: text(), n: integer() });
    await old.users.create({ uuid: "a", size: "large", n: 5 });
    const { orm, users } = await start(backend, { size: integer() });
    const loaded = await users.get("a");
    await orm.migrate([{ name: "0001", up: (m) => (m.dropField(MODEL, "size"), m.renameField(MODEL, "n", "size", "integer")) }]);
    const { users: reading } = await start(backend, { size: integer() });
    return [loaded.size, (await users.get("a")).size, (await reading.get("a")).size];
  }, 120_000, { "Postgres (pg-mem)": "it reads a renamed column by its old place" });
});
