/**
 * Which models a client reaches, and hears of. `expose` keeps the others off the wire: in every request, and in what
 * the server tells of its migrations. A server that names no models at all still serves models alone, each under its
 * own name, which is what its rules go by.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines, withD1 } from "../testing/engines.testutil.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { observe } from "../backends/decorators/ObservabilityBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { text } from "../properties/factories.js";
import { all } from "../expressions/index.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT as system, type Context } from "../core/types.js";
import type { JournalRow } from "../migrations/journal.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("exm_");
withD1(engines);
const guest: Context = { identity: { id: "guest" } };
const about = (model: string) => ({ plan: { model, where: all().serialize(), order: [], paging: { start: 0 } } });
const send = (adapter: BackendAdapter, method: string, params: object, ctx = guest) => adapter.handle({ method, params } as never, ctx);
const saving = (model: string) => ({ saves: [{ model, record: { uuid: "x" } }], removes: [] });

describe("a server with `models: null` and no `expose`", () => {
  onEveryEngine(engines, "serves a model under its own name alone, and nothing of the database's", async (store) => {
    const secured = new PolicyBackend(store, { hide: (model, ctx) => (model === "exm_User" && ctx !== system ? ["passwordHash"] : null) });
    const orm = new RepositoryManager({ backend: secured });
    const users = orm.define({
      name: "exm_User",
      properties: { name: text(), about: text(), passwordHash: text() },
      indexes: [{ name: "about", fields: ["about"], text: true }]
    });
    await orm.ready();
    await users.create({ uuid: "u", name: "Ann", about: "climbs", passwordHash: "hash of ann" });
    const adapter = new BackendAdapter({ backend: observe(secured), models: null });
    const ask = async (model: string) => {
      const answer = await send(adapter, "query", about(model));
      return answer.ok ? JSON.stringify(answer.result) : answer.error!.code;
    };
    expect(await ask("exm_User")).toMatch(/"name":"Ann"/);
    const others = [
      "exm_user", "EXM_USER", "sqlite_master", "SQLITE_SCHEMA", "sqlite_sequence", "pragma_table_list", "PRAGMA_database_list", "dbstat",
      "exm_User__fts_about", "exm_user__FTS_about_content", "pg_user", "PG_Tables", "pg_stat_activity", "system.profile", "system.views"
    ];
    const answers = await Promise.all(others.map(ask));
    // (A store that tells names of another case apart has no model by that one, whatever it says of it.)
    expect(answers.join()).not.toMatch(/hash of ann|climbs/);
    const engine = (store as { dialect?: { name: string } }).dialect?.name;
    const refused = answers.slice(engine === "sqlite" || engine === "mysql" ? 0 : 2);
    expect(refused).toEqual(refused.map(() => "FORBIDDEN_MODEL"));
    expect((await send(adapter, "persist", saving("sqlite_master"))).error?.code).toBe("FORBIDDEN_MODEL");
    return null;
  });

  onEveryEngine(engines, "takes a name longer than a table's for no model that begins like it", async (store) => {
    const name = `exm_${"n".repeat(59)}`; // 63 characters, where Postgres cuts a name
    const secured = new PolicyBackend(store, { hide: (model) => (model === name ? ["passwordHash"] : null) });
    const users = new RepositoryManager({ backend: store }).define({ name, properties: { name: text(), passwordHash: text() } });
    await users.create({ uuid: "u", name: "Ann", passwordHash: "hash of ann" });
    const adapter = new BackendAdapter({ backend: secured, models: null });
    expect((await send(adapter, "query", about(name))).result).toEqual([{ uuid: "u", name: "Ann" }]);
    for (const longer of [`${name}n`, `${name}_of_another`]) {
      expect(JSON.stringify(await send(adapter, "query", about(longer)))).not.toContain("hash of ann");
    }
    return null;
  });

  it("serves a model that is registered under such a name, and one of a name nobody has registered", async () => {
    const store = new InMemoryBackend();
    new RepositoryManager({ backend: store }).define({ name: "pg_notes", properties: { name: text() } });
    const adapter = new BackendAdapter({ backend: store, models: null });
    for (const model of ["pg_notes", "notes"]) {
      expect([model, (await send(adapter, "persist", saving(model))).ok]).toEqual([model, true]);
    }
  });

  it("goes by `expose` where it is set, as ever", async () => {
    const store = new SQLiteBackend(new DatabaseSync(":memory:"));
    const adapter = new BackendAdapter({ backend: store, models: null, expose: ["pg_notes"] });
    const [exposed, other] = [await send(adapter, "count", about("pg_notes")), await send(adapter, "count", about("notes"))];
    expect([exposed.ok, other.error?.code]).toEqual([true, "FORBIDDEN_MODEL"]);
  });
});

describe("what a client is told of the server's migrations", () => {
  async function migrated() {
    const backend: Backend = new InMemoryBackend();
    const orm = new RepositoryManager({ backend });
    orm.define({ name: "Post", properties: { title: text(), internalNote: text() } });
    orm.define({ name: "FraudCase", properties: { witness: text() } });
    await orm.migrate([
      { name: "0001_posts", up: (m) => void m.addField("Post", "title", "text") },
      { name: "0002_title", up: (m) => void m.renameField("Post", "name", "title", "text") },
      { name: "0003_informant_of_ACME", up: (m) => void m.renameField("FraudCase", "informant", "witness", "text") },
      {
        name: "0004_both",
        up: (m) => {
          m.dropField("Post", "oldTitle");
          m.dropField("FraudCase", "bribe");
          m.renameField("Post", "remark", "internalNote", "text");
        }
      }
    ], { applyContracts: true });
    const secured = new PolicyBackend(backend, { hide: (model, ctx) => (model === "Post" && ctx !== system ? ["internalNote"] : null) });
    return { orm, secured };
  }

  it("is of the models it reaches and the fields it may see, and what it needs of those", async () => {
    const { orm, secured } = await migrated();
    const adapter = new BackendAdapter({ backend: secured, models: orm, expose: ["Post"] });
    const rows = (await send(adapter, "migrationState", {})).result as unknown as JournalRow[];
    expect(JSON.stringify(rows)).not.toMatch(/Fraud|informant|bribe|witness|ACME|internalNote|remark/);
    const ops = rows.flatMap((row) => row.ops.map((op) => [row.name, op.kind])).sort();
    expect(ops).toEqual([["0002_title", "renameField"], ["0004_both", "dropField"]]);
    // Whoever may see the field is told of it.
    const own = (await send(adapter, "migrationState", {}, system)).result;
    expect(JSON.stringify(own)).toMatch(/internalNote/);
  });

  it("closes a client's compatibility window over a rename, as before", async () => {
    const { orm, secured } = await migrated();
    await orm.repository("Post")!.create({ uuid: "p", title: "Hi" } as never);
    const adapter = new BackendAdapter({ backend: secured, models: orm, expose: ["Post"] });
    const remote = new RemoteBackend(new InProcessTransport(adapter), secured.capabilities);
    const client = new RepositoryManager({ backend: remote, context: guest });
    const posts = client.define({ name: "Post", properties: { title: text(), name: text({ deprecatedSince: 2, mirrors: "title" }) } });
    await client.ready();
    expect((await posts.get("p"))!.title).toBe("Hi");
  });
});
