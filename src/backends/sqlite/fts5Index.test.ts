/**
 * The FTS5 table and triggers of a `text` index on SQLite and D1: all there and filled, or not there at all.
 *
 * - A build that is cut short leaves nothing behind that would pass for the index: searches through a table that was
 *   never filled miss every record stored before it. One an earlier release left so is filled.
 * - A migration that takes the index down for a step puts it up again in the same transaction, from what the
 *   database has: in a process that hasn't defined the model too, where the schema is left to migrations.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager, type IndexDecl } from "../../repository/RepositoryManager.js";
import { integer, text } from "../../properties/factories.js";
import type { PropertyMap } from "../../properties/infer.js";
import type { MigrationBuilder } from "../../migrations/types.js";
import { SQLiteBackend, type SqliteBackendOptions, type SqliteDatabase } from "./SQLiteBackend.js";
import { D1Backend, type D1Database, type D1PreparedStatement } from "./D1Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const MODEL = "fts_docs";
const FIND: IndexDecl = { name: "find", fields: ["title"], text: true };

/** One database, each backend over it another process, and statements that can be made to fail. */
function store(kind: string) {
  const db = new DatabaseSync(":memory:");
  const control = { sent: [] as string[], fail: undefined as ((sql: string) => boolean) | undefined };
  const check = (sql: string) => {
    control.sent.push(sql);
    if (control.fail?.(sql)) throw new Error("connection lost");
  };
  const sqlite: SqliteDatabase = {
    exec: (sql) => (check(sql), db.exec(sql)),
    prepare: (sql) => ({
      all: (...params) => (check(sql), db.prepare(sql).all(...(params as never[]))),
      run: (...params) => (check(sql), db.prepare(sql).run(...(params as never[])))
    })
  };
  const statement = (sql: string, params: unknown[] = []): D1PreparedStatement & { sql: string; now(): unknown } => ({
    sql,
    bind: (...next) => statement(sql, next),
    all: async <T,>() => (check(sql), { results: db.prepare(sql).all(...(params as never[])) as T[] }),
    run: async () => (check(sql), statement(sql, params).now()),
    now: () => ({ success: true, results: db.prepare(sql).all(...(params as never[])) })
  });
  const d1 = (): D1Database => ({
    prepare: (sql) => statement(sql),
    exec: async (sql) => (check(sql), db.exec(sql)),
    batch: async (statements) => {
      db.exec("BEGIN");
      try {
        const results = (statements as Array<ReturnType<typeof statement>>).map((one) => (check(one.sql), one.now()));
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
  });
  const open = (options?: SqliteBackendOptions) => (kind === "D1" ? new D1Backend(d1(), options) : new SQLiteBackend(sqlite, options));
  const names = () =>
    (
      db
        .prepare(
          `SELECT name FROM sqlite_master WHERE name LIKE '${MODEL}__fts_%' AND name NOT GLOB '*_data' AND name NOT GLOB '*_idx' AND name NOT GLOB '*_docsize' AND name NOT GLOB '*_config' ORDER BY name`
        )
        .all() as Array<{ name: string }>
    ).map(({ name }) => name);
  return { db, control, open, names };
}
type Store = ReturnType<typeof store>;
const BUILT = [`${MODEL}__fts_find`, `${MODEL}__fts_find_ad`, `${MODEL}__fts_find_ai`, `${MODEL}__fts_find_au`];

const properties = { title: text(), n: integer() };
function build(backend: SQLiteBackend, indexes: IndexDecl[] = [FIND], over: PropertyMap = properties) {
  const reported: Error[] = [];
  const orm = new RepositoryManager({ backend, onProvisionError: (_model, error) => reported.push(error as Error) });
  return { orm, docs: orm.define({ name: MODEL, properties: over as typeof properties, indexes }), reported };
}
type Docs = ReturnType<typeof build>["docs"];
/** What a search through the index finds, and whether it was the index that answered. */
async function search(from: Store, docs: Docs, word = "hello", field = "title") {
  from.control.sent.length = 0;
  const hits = await docs.all().search(word, { fields: [field as "title"], index: "find" });
  return { found: hits.map(({ record }) => record.uuid).sort(), indexed: from.control.sent.some((sql) => / MATCH /.test(sql)) };
}
const both = { found: ["a", "b"], indexed: true };
async function seed(docs: Docs) {
  for (const uuid of ["a", "b"]) await docs.create({ uuid, title: `hello ${uuid}`, n: 1 });
}

describe.each(["SQLite", "D1"])("a text index on %s", (kind) => {
  it("is built whole or not at all, wherever its build is cut short", async () => {
    for (const cut of [/^CREATE VIRTUAL TABLE/, /_ai"/, /_ad"/, /_au"/, /'rebuild'/, /^COMMIT/]) {
      const s = store(kind);
      const before = build(s.open(), []);
      await before.orm.ready();
      await seed(before.docs);
      s.control.fail = (sql) => cut.test(sql) && !/^SELECT/.test(sql);
      const interrupted = build(s.open());
      if (kind === "D1" && String(cut) === "/^COMMIT/") continue; // a batch has none
      await expect(interrupted.orm.ready(), String(cut)).rejects.toThrow(
        /index "find" could not be created on "fts_docs": connection lost/
      );
      expect([String(cut), s.names()]).toEqual([String(cut), []]);
      s.control.fail = undefined;
      // The same process heals with its next operation, and another at its start.
      expect(await search(s, interrupted.docs)).toEqual(both);
      const next = build(s.open());
      await next.orm.ready();
      expect(await search(s, next.docs)).toEqual(both);
      expect(next.reported).toEqual([]);
    }
  });

  it("is built by one of the processes that start together", async () => {
    const s = store(kind);
    await seed(build(s.open(), []).docs);
    const starts = Array.from({ length: 5 }, () => build(s.open()));
    await Promise.all(starts.map(({ orm }) => orm.ready()));
    expect(starts.flatMap(({ reported }) => reported)).toEqual([]);
    expect([s.names(), await search(s, starts[0]!.docs)]).toEqual([BUILT, both]);
  });

  it("that an earlier release left unfilled is filled at the next start", async () => {
    for (const triggers of [0, 3]) {
      const s = store(kind);
      const before = build(s.open(), []);
      await before.orm.ready();
      await seed(before.docs);
      s.db.exec(
        `CREATE VIRTUAL TABLE "${MODEL}__fts_find" USING fts5("title", content='${MODEL}', content_rowid='rowid', tokenize='unicode61 remove_diacritics 2')`
      );
      const [add, remove] = [
        `INSERT INTO "${MODEL}__fts_find" (rowid, "title") VALUES (new.rowid, new."title");`,
        `INSERT INTO "${MODEL}__fts_find" ("${MODEL}__fts_find", rowid, "title") VALUES ('delete', old.rowid, old."title");`
      ];
      for (const [name, event, body] of (
        [
          ["ai", "INSERT", add],
          ["ad", "DELETE", remove],
          ["au", "UPDATE", `${remove} ${add}`]
        ] as const
      ).slice(0, triggers)) {
        s.db.exec(`CREATE TRIGGER "${MODEL}__fts_find_${name}" AFTER ${event} ON "${MODEL}" BEGIN ${body} END`);
      }
      await build(s.open(), []).docs.create({ uuid: "c", title: "hello c", n: 1 }); // in the index, unlike those before it
      const now = build(s.open());
      await now.orm.ready();
      expect(await search(s, now.docs)).toEqual({ found: ["a", "b", "c"], indexed: true });
      s.control.sent.length = 0;
      await build(s.open()).orm.ready();
      expect(s.control.sent.filter((sql) => /^(CREATE|DROP|INSERT)/.test(sql))).toEqual([]);
    }
  });

  it("stands through a migration, and a step that fails with it leaves it as it was", async () => {
    const steps: Record<string, (m: MigrationBuilder) => void> = {
      addField: (m) => m.addField(MODEL, "extra", "text", { fill: "x" }),
      dropField: (m) => m.dropField(MODEL, "n"),
      retypeField: (m) => m.retypeField(MODEL, "n", "integer", "text")
    };
    for (const [name, up] of Object.entries(steps)) {
      const s = store(kind);
      const old = build(s.open());
      await old.orm.ready();
      await seed(old.docs);
      const migrated = {
        ...properties,
        ...(name === "addField" ? { extra: text() } : name === "retypeField" ? { n: text() } : {})
      } as PropertyMap;
      if (name === "dropField") delete migrated.n;
      const run = async () => (await build(s.open(), [FIND], migrated).orm.migrate([{ name: "0001", up }])).applied;
      if (name !== "addField") {
        s.control.fail = (sql) => /'rebuild'/.test(sql);
        await expect(run(), name).rejects.toThrow("connection lost");
        s.control.fail = undefined;
        expect([name, s.names(), (await search(s, build(s.open({ ensureSchema: false })).docs)).found]).toEqual([name, BUILT, ["a", "b"]]);
      }
      expect([name, await run()]).toEqual([name, ["0001"]]);
      expect([name, await search(s, build(s.open(), [FIND], migrated).docs)]).toEqual([name, both]);
    }
  });

  it("stands through migrations run before the model is defined, where they own the schema", async () => {
    const schema = { ensureSchema: false };
    const first = {
      name: "0001",
      up: (m: MigrationBuilder) =>
        m.createModel(
          MODEL,
          [
            { name: "title", type: "text" },
            { name: "body", type: "text" },
            { name: "n", type: "integer" }
          ],
          [
            { name: "find", fields: ["title"], text: true },
            { name: "other", fields: ["body"], text: true }
          ]
        )
    };
    const later: Record<string, { up: (m: MigrationBuilder) => void; field?: string; left?: string[] }> = {
      addField: { up: (m) => m.addField(MODEL, "extra", "text") },
      dropField: { up: (m) => m.dropField(MODEL, "n") },
      "dropField of an indexed one": { up: (m) => m.dropField(MODEL, "body"), left: ["find"] },
      renameField: { up: (m) => m.renameField(MODEL, "title", "name", "text"), field: "name" },
      retypeField: { up: (m) => m.retypeField(MODEL, "n", "integer", "text") },
      dropIndex: { up: (m) => m.dropIndex(MODEL, "other"), left: ["find"] },
      "dropIndex and addIndex": {
        up: (m) => (m.dropIndex(MODEL, "find"), m.addIndex(MODEL, { name: "find", fields: ["title"], text: true }))
      },
      dropModel: { up: (m) => m.dropModel(MODEL), left: [] }
    };
    for (const together of [false, true]) {
      for (const [name, { up, field = "title", left = ["find", "other"] }] of Object.entries(later)) {
        const s = store(kind);
        const record = (uuid: string) => ({ uuid, title: `hello ${uuid}` });
        const orm = () => new RepositoryManager({ backend: s.open(schema) });
        if (!together) {
          await orm().migrate([first]);
          await seed(build(s.open(schema)).docs);
        }
        const second = { name: "0002", up };
        const fields = {
          title: {
            fields: [
              { name: "title", type: "text" },
              { name: "body", type: "text" },
              { name: "n", type: "integer" }
            ],
            indexes: []
          }
        };
        // An addIndex needs to know the model's columns, where nothing defines it.
        await orm().migrate([first, second], name === "dropIndex and addIndex" ? { models: { [MODEL]: fields.title } } : {});
        const at = [name, together];
        expect([...at, s.names().filter((table) => !/_a[idu]$/.test(table))]).toEqual([
          ...at,
          left.map((index) => `${MODEL}__fts_${index}`)
        ]);
        if (name === "dropModel") continue;
        const { docs } = build(s.open(schema), [{ ...FIND, fields: [field] }], { [field]: text() });
        if (together) for (const uuid of ["a", "b"]) await docs.create({ ...record(uuid), [field]: `hello ${uuid}` } as never);
        expect([...at, await search(s, docs, "hello", field)]).toEqual([...at, both]);
      }
    }
  });

  it("over other fields than the declared ones is reported and passed over, and a migration builds the declared one", async () => {
    const s = store(kind);
    const old = build(s.open());
    await old.orm.ready();
    await seed(old.docs);
    const wider: PropertyMap = { ...properties, body: text() };
    const both: IndexDecl = { ...FIND, fields: ["title", "body"] };
    const now = build(s.open(), [both], wider);
    await now.orm.ready();
    expect(now.reported.map(({ message }) => message)).toEqual([
      expect.stringMatching(
        /The text index "find" on "fts_docs" isn't the one declared: in the database it is over title\..*m\.dropIndex\("fts_docs", "find"\); m\.addIndex/s
      )
    ]);
    await now.docs.create({ uuid: "c", title: "bread", body: "hello", n: 1 } as never);
    const fields = async (docs: Docs) =>
      (await docs.all().search("hello", { fields: ["title", "body" as "title"], index: "find" })).map(({ record }) => record.uuid).sort();
    expect(await fields(now.docs)).toEqual(["a", "b", "c"]);
    const add = (m: MigrationBuilder) => m.addIndex(MODEL, { name: "find", fields: ["title", "body"], text: true });
    await expect(build(s.open(), [both], wider).orm.migrate([{ name: "0001", up: add }])).rejects.toMatchObject({ code: "INDEX_CONFLICT" });
    await build(s.open(), [both], wider).orm.migrate([{ name: "0001", up: (m) => (m.dropIndex(MODEL, "find"), add(m)) }]);
    const next = build(s.open(), [both], wider);
    await next.orm.ready();
    expect(next.reported).toEqual([]);
    s.control.sent.length = 0;
    expect(await fields(next.docs)).toEqual(["a", "b", "c"]);
    expect(s.control.sent.some((sql) => / MATCH /.test(sql))).toBe(true);
  });
});
