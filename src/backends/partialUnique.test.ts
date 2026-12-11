/**
 * A partial unique index — `indexes: [{ fields, unique: true, where }]` — holds its key only on the rows
 * its predicate matches, on every engine.
 *
 * Only Mongo honoured `where` (as a `partialFilterExpression`). The reference and the SQL and Mongo
 * pre-checks built each key from the fields alone; SQLite, Postgres and MySQL built a full unique index,
 * and IndexedDB a native unique one. So two drafts sharing a slug were refused where only published slugs
 * were meant to be unique, and a post holding a 'notice' custom field could hold no other. Now SQLite and
 * Postgres build a native partial index, MySQL keys each part on `CASE WHEN <predicate> THEN part END`,
 * IndexedDB checks the key inside the write transaction, and the reference and both pre-checks test the
 * predicate. A predicate an engine can't express is refused when the model is provisioned, never widened
 * to a full unique index.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { newDb } from "pg-mem";
import { createPool, type Pool as MySqlPool } from "mysql2/promise";
import { MongoClient, type Db } from "mongodb";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { boolean, embedded, integer, relationToOne, text } from "../properties/factories.js";
import { and, eq, exists, inList, isNull, neq } from "../expressions/builders.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import { requireLiveDb } from "../testing/liveDb.testutil.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { SQLiteBackend } from "./sqlite/SQLiteBackend.js";
import { PostgresBackend } from "./sql/PostgresBackend.js";
import { MySqlBackend } from "./sql/MySqlBackend.js";
import { MongoBackend } from "./mongo/MongoBackend.js";
import { UniqueConstraintError, sameBatchConflict, uniqueKey, uniqueKeySets, uniqueKeySpecs } from "./util/unique.js";
import type { Backend, IndexSpec } from "../core/Backend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const PG_URL = process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test";
const MYSQL_URL = process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test";
const MONGO_URL = process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017";

const engines = useEngines("pu_");

// The SQL and Mongo backends again with the opt-in pre-write check, which must read `where` too. Their
// own connections, opened after the harness has locked the live databases; the harness's engine of the
// same kind is opened first only to empty the fixture's tables.
let pgPool: pg.Pool | undefined;
let myPool: MySqlPool | undefined;
let mongo: MongoClient | undefined;
let mongoDb: Db | undefined;
beforeAll(async () => {
  try {
    const pool = new pg.Pool({ connectionString: PG_URL, connectionTimeoutMillis: 2000 });
    await pool.query("SELECT 1");
    pgPool = pool;
  } catch (error) {
    requireLiveDb(error);
  }
  try {
    const pool = createPool({ uri: MYSQL_URL, connectTimeout: 2000 });
    await pool.query("SELECT 1");
    myPool = pool;
  } catch (error) {
    requireLiveDb(error);
  }
  try {
    const client = new MongoClient(MONGO_URL, { serverSelectionTimeoutMS: 2000 });
    await client.connect();
    mongo = client;
    mongoDb = client.db("fixture_pu"); // the harness's database for this prefix
  } catch (error) {
    requireLiveDb(error);
  }
}, 60_000);
afterAll(async () => {
  await pgPool?.end().catch(() => {});
  await myPool?.end().catch(() => {});
  await mongo?.close().catch(() => {});
});

const engine = (name: string): Engine => engines.list.find((e) => e.name === name)!;
/** `name`'s store, emptied by the harness, under a second backend that runs the pre-write check. */
const prechecked = (name: string, make: () => Backend | null): Engine => ({
  name: `${name} + uniquePreCheck`,
  open: async () => ((await engine(name).open()) ? make() : null)
});
const PRECHECKED: Engine[] = [
  { name: "Postgres (pg-mem) + uniquePreCheck", open: async () => new PostgresBackend(new (newDb().adapters.createPg().Pool)(), undefined, { uniquePreCheck: true }) },
  prechecked("Postgres", () => (pgPool ? new PostgresBackend(pgPool, undefined, { uniquePreCheck: true }) : null)),
  prechecked("MySQL", () => (myPool ? new MySqlBackend(myPool, undefined, { uniquePreCheck: true }) : null)),
  prechecked("Mongo", () => (mongoDb ? new MongoBackend(mongoDb as never, undefined, { uniquePreCheck: true }) : null))
];
const EVERY: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list, ...PRECHECKED];
/** Engines that refuse a duplicate with the library's own `UniqueConstraintError` (the rest raise the driver's). */
const TYPED_REFUSAL = new Set(["reference", "SQLite", "IndexedDB", ...PRECHECKED.map((e) => e.name)]);

type Outcome = "accepted" | "rejected";

/** Run a write; a refusal is "rejected", whatever error the engine raises (recorded in `errors`). */
async function attempt(write: () => Promise<unknown>, errors?: unknown[]): Promise<Outcome> {
  try {
    await write();
    return "accepted";
  } catch (error) {
    errors?.push(error);
    return "rejected";
  }
}

function defineItems(orm: RepositoryManager) {
  return orm.define({
    name: "pu_items",
    properties: { k: text(), status: text(), n: integer() },
    indexes: [{ name: "live_k", fields: ["k"], unique: true, where: eq("status", "live") }]
  });
}

async function boot<T>(backend: Backend, define: (orm: RepositoryManager) => T): Promise<T> {
  const orm = new RepositoryManager({ backend });
  const models = define(orm);
  await orm.ready();
  return models;
}

describe("a partial unique index holds its key only where its predicate matches", () => {
  for (const each of EVERY) {
    describe(each.name, () => {
      const open = async (skip: () => void): Promise<Backend> => {
        const backend = await each.open();
        if (!backend) skip();
        return backend!;
      };

      it("rows outside the predicate share a key; rows inside it don't (WordPress's published slugs)", async (context) => {
        const backend = await open(() => context.skip());
        const items = await boot(backend, defineItems);
        const errors: unknown[] = [];
        const outcomes: string[] = [];
        for (const [uuid, status] of [["1", "draft"], ["2", "draft"], ["3", "live"], ["4", "live"]] as const) {
          const outcome = await attempt(async () => {
            items.save(items.createInstance({ uuid, k: "hello-world", status }));
            await items.persist();
          }, errors);
          outcomes.push(`${uuid} ${status}: ${outcome}`);
        }
        expect(outcomes).toEqual(["1 draft: accepted", "2 draft: accepted", "3 live: accepted", "4 live: rejected"]);
        expect(await items.all().count()).toBe(3);
        if (TYPED_REFUSAL.has(each.name)) expect(errors[0]).toBeInstanceOf(UniqueConstraintError);
      });

      it("over a to-one relation (no column: its JSON value in `_extra` on SQL), the key is held only where the predicate matches", async (context) => {
        const backend = await open(() => context.skip());
        const { threads, pins } = await boot(backend, (orm) => ({
          threads: orm.define({ name: "pu_threads", properties: { title: text() } }),
          pins: orm.define({
            name: "pu_pins",
            properties: { thread: relationToOne<{ uuid: string; title: string }>({ model: "pu_threads" }), status: text() },
            indexes: [{ name: "live_thread", fields: ["thread"], unique: true, where: eq("status", "live") }]
          })
        }));
        const [t1, t2] = [threads.createInstance({ uuid: "t1", title: "one" }), threads.createInstance({ uuid: "t2", title: "two" })];
        threads.save(t1).save(t2);
        await threads.persist();
        const outcomes: string[] = [];
        for (const [uuid, thread, status] of [
          ["1", t1, "draft"],
          ["2", t1, "draft"],
          ["3", t1, "live"],
          ["4", t1, "live"],
          ["5", t2, "live"],
          ["6", null, "live"],
          ["7", null, "live"]
        ] as const) {
          outcomes.push(
            `${uuid}: ${await attempt(async () => {
              pins.save(pins.createInstance({ uuid, thread, status }));
              await pins.persist();
            })}`
          );
        }
        expect(outcomes).toEqual(["1: accepted", "2: accepted", "3: accepted", "4: rejected", "5: accepted", "6: accepted", "7: accepted"]);
        expect(await pins.all().count()).toBe(6);
      });

      it("a row leaving the predicate frees its key, and one entering it claims it, by save and by patch", async (context) => {
        const backend = await open(() => context.skip());
        const items = await boot(backend, defineItems);
        items.save(items.createInstance({ uuid: "a", k: "x", status: "live", n: 1 }));
        items.save(items.createInstance({ uuid: "b", k: "x", status: "draft", n: 2 }));
        await items.persist();
        const outcomes = [
          // b enters the predicate while a holds the key
          await attempt(() => items.patch("b", { status: "live" })),
          await attempt(async () => {
            const b = (await items.get("b"))!;
            b.status = "live";
            items.save(b);
            await items.persist();
          }),
          // a leaves it, and b can enter
          await attempt(() => items.patch("a", { status: "archived" })),
          await attempt(() => items.patch("b", { status: "live" })),
          // a can't come back while b holds it, by a save either
          await attempt(async () => {
            const a = (await items.get("a"))!;
            a.status = "live";
            items.save(a);
            await items.persist();
          }),
          // a write that leaves the key alone is not a conflict with the row itself
          await attempt(() => items.patch("b", { n: 3 }))
        ];
        expect(outcomes).toEqual(["rejected", "rejected", "accepted", "accepted", "rejected", "accepted"]);
        const rows = await new RepositoryManager({ backend }).define({ name: "pu_items", properties: { k: text(), status: text(), n: integer() } }).all().sort("uuid").list();
        expect(rows.map((row) => [row.uuid, row.status, row.n])).toEqual([
          ["a", "archived", 1],
          ["b", "live", 3]
        ]);
      });

      it("within one batch: a row inside and a row outside share a key; two inside don't (Discourse's notice field)", async (context) => {
        const backend = await open(() => context.skip());
        const fields = await boot(backend, (orm) =>
          orm.define({
            name: "pu_post_custom_fields",
            properties: { post_id: integer(), name: text(), value: text() },
            indexes: [{ name: "notice", fields: ["post_id"], unique: true, where: eq("name", "notice") }]
          })
        );
        fields.save(fields.createInstance({ uuid: "1", post_id: 101, name: "notice", value: "new_user" }));
        fields.save(fields.createInstance({ uuid: "2", post_id: 101, name: "action_code_who", value: "sam" }));
        await fields.persist();
        const second = await attempt(async () => {
          fields.save(fields.createInstance({ uuid: "3", post_id: 102, name: "notice", value: "a" }));
          fields.save(fields.createInstance({ uuid: "4", post_id: 102, name: "notice", value: "b" }));
          await fields.persist();
        });
        const third = await attempt(async () => {
          fields.save(fields.createInstance({ uuid: "5", post_id: 101, name: "notice", value: "c" }));
          await fields.persist();
        });
        // (Whether the refused batch left its first row behind is the engine's atomicity, not the key's.)
        const notices = await fields.all().filter(and(eq("post_id", 102), eq("name", "notice"))).count();
        expect([await fields.all().filter(eq("post_id", 101)).count(), second, notices <= 1, third]).toEqual([2, "rejected", true, "rejected"]);
      });

      it("a compound key over a boolean, scoped by isNull and inList (Discourse's unique flags)", async (context) => {
        const backend = await open(() => context.skip());
        const actions = await boot(backend, (orm) =>
          orm.define({
            name: "pu_post_actions",
            properties: { user_id: integer(), post_id: integer(), type_id: integer(), targets_topic: boolean(), disagreed: text(), deleted: text() },
            indexes: [
              {
                name: "unique_flags",
                fields: ["user_id", "post_id", "targets_topic"],
                unique: true,
                where: and(isNull("deleted"), isNull("disagreed"), inList("type_id", [3, 4, 7, 8]))
              }
            ]
          })
        );
        const flag = (uuid: string, extra: Record<string, unknown> = {}) =>
          attempt(async () => {
            actions.save(actions.createInstance({ uuid, user_id: 5, post_id: 104, type_id: 8, targets_topic: false, ...extra }));
            await actions.persist();
          });
        const outcomes = [
          await flag("1", { disagreed: "2026-01-04" }), // a rejected flag
          await flag("2"), // flagging again is allowed
          await flag("3"), // but not twice while that one stands
          await flag("4", { type_id: 2 }), // a like is not a flag
          await flag("5", { targets_topic: true }), // the topic is another key
          await flag("6", { deleted: "2026-01-05" })
        ];
        expect(outcomes).toEqual(["accepted", "accepted", "rejected", "accepted", "accepted", "accepted"]);
        expect(await actions.all().count()).toBe(5);
      });

      it("a predicate a missing field satisfies scopes that row in, as the reference reads it", async (context) => {
        const backend = await open(() => context.skip());
        const declared = boot(backend, (orm) =>
          orm.define({
            name: "pu_codes",
            properties: { code: text(), state: text() },
            indexes: [{ name: "open_code", fields: ["code"], unique: true, where: neq("state", "deleted") }]
          })
        );
        if (each.name.startsWith("Mongo")) {
          // A partialFilterExpression can't say `$ne` (nor reach a missing field): Mongo refuses the index.
          await expect(declared).rejects.toThrow(/partial index/);
          return;
        }
        const codes = await declared;
        const put = (uuid: string, state?: string) =>
          attempt(async () => {
            codes.save(codes.createInstance(state === undefined ? { uuid, code: "c1" } : { uuid, code: "c1", state }));
            await codes.persist();
          });
        // no state: `!=` matches a missing field, so the row holds the key
        expect([await put("1"), await put("2", "deleted"), await put("3", "open"), await put("4")]).toEqual(["accepted", "accepted", "rejected", "rejected"]);
      });

      // The README's model example: a unique key over an embedded field's dotted path, full and partial.
      // The reference and IndexedDB's partial check once read the key as `record["billing.customerId"]`
      // (always absent), so they enforced nothing.
      for (const partial of [false, true]) {
        it(`README's paid_billing: a unique key over a dotted path into embedded() (${partial ? "partial" : "full"})`, async (context) => {
          const backend = await open(() => context.skip());
          const accounts = await boot(backend, (orm) =>
            orm.define({
              name: partial ? "pu_accounts_p" : "pu_accounts_f",
              properties: { handle: text(), tier: text(), billing: embedded<{ customerId?: string }>() },
              indexes: [{ name: "paid_billing", fields: ["billing.customerId"], unique: true, ...(partial ? { where: eq("tier", "pro") } : {}) }]
            })
          );
          const errors: unknown[] = [];
          const put = (...rows: Array<[string, string, string | undefined]>) =>
            attempt(async () => {
              for (const [uuid, tier, customerId] of rows)
                accounts.save(accounts.createInstance({ uuid, handle: uuid, tier, billing: customerId === undefined ? {} : { customerId } }));
              await accounts.persist();
            }, errors);
          const outcomes = [
            await put(["a", "pro", "cus_1"]),
            // a "free" account is outside the partial key; inside the full one it repeats the key
            await put(["f", "free", "cus_1"]),
            await put(["b", "pro", "cus_1"]),
            // two in one batch
            await put(["c", "pro", "cus_2"], ["d", "pro", "cus_2"]),
            // no customer id holds no key
            await put(["e", "pro", undefined], ["g", "pro", undefined])
          ];
          expect(outcomes).toEqual(["accepted", partial ? "accepted" : "rejected", "rejected", "rejected", "accepted"]);
          expect((await accounts.all().list()).map((a) => a.uuid).sort()).toEqual(partial ? ["a", "e", "f", "g"] : ["a", "e", "g"]);
          // IndexedDB enforces a full unique key natively: its refusal is the store's ConstraintError.
          const typed = TYPED_REFUSAL.has(each.name) && !(each.name === "IndexedDB" && !partial);
          if (typed) for (const error of errors) expect(error).toBeInstanceOf(UniqueConstraintError);
        });
      }
    });
  }
});

describe("a predicate an engine can't express is refused, not widened to a full unique index", () => {
  // The columnar SQL stores can't tell a stored null from a missing field, so `exists` doesn't compile
  // there. Building the index without its predicate is what the bug did; it is refused instead.
  for (const name of ["Postgres (pg-mem)", "Postgres", "MySQL"]) {
    it(`[${name}]`, async (context) => {
      const backend = await engine(name).open();
      if (!backend) return context.skip();
      const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
      orm.define({
        name: "pu_tags",
        properties: { label: text(), color: text() },
        indexes: [{ name: "colored_label", fields: ["label"], unique: true, where: exists("color") }]
      });
      await expect(orm.ready()).rejects.toThrow(/partial unique index "colored_label" on "pu_tags"/);
    });
  }
  // Where it can be expressed, it is enforced.
  for (const name of ["reference", "SQLite", "IndexedDB", "Mongo"]) {
    it(`is enforced where the engine can express it [${name}]`, async (context) => {
      const backend = name === "reference" ? engines.reference() : await engine(name).open();
      if (!backend) return context.skip();
      const tags = await boot(backend, (orm) =>
        orm.define({
          name: "pu_tags",
          properties: { label: text(), color: text() },
          indexes: [{ name: "colored_label", fields: ["label"], unique: true, where: exists("color") }]
        })
      );
      const put = (uuid: string, color?: string) =>
        attempt(async () => {
          tags.save(tags.createInstance(color === undefined ? { uuid, label: "l" } : { uuid, label: "l", color }));
          await tags.persist();
        });
      expect([await put("1"), await put("2"), await put("3", "red"), await put("4", "blue")]).toEqual(["accepted", "accepted", "accepted", "rejected"]);
    });
  }
});

describe("the physical index carries the predicate", () => {
  const declare = async (backend: Backend) => {
    await boot(backend, defineItems);
  };

  it("SQLite builds CREATE UNIQUE INDEX … WHERE, with the predicate's values inlined", async () => {
    const db = new DatabaseSync(":memory:");
    await declare(new SQLiteBackend(db));
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'pu_items_live_k_idx'").get() as { sql: string };
    expect(row.sql).toBe(`CREATE UNIQUE INDEX "pu_items_live_k_idx" ON "pu_items" (json_extract(data, '$.k')) WHERE (json_type(data, '$.status') = 'text' AND json_extract(data, '$.status') = 'live')`);
  });

  it("Postgres builds a partial unique index", async (context) => {
    const backend = await engine("Postgres").open();
    if (!backend || !pgPool) return context.skip();
    await declare(backend);
    const { rows } = await pgPool.query("SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'pu_items_live_k'");
    expect(rows[0].indexdef).toMatch(/^CREATE UNIQUE INDEX pu_items_live_k ON .*pu_items USING btree \(k\) WHERE \(status = 'live'::text\)$/);
  });

  it("MySQL keys the index on the column only where the predicate holds", async (context) => {
    const backend = await engine("MySQL").open();
    if (!backend || !myPool) return context.skip();
    await declare(backend);
    const [rows] = (await myPool.query(
      "SELECT non_unique AS nonUnique, column_name AS col, expression AS expr FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'pu_items' AND index_name = 'pu_items_live_k'"
    )) as unknown as [Array<{ nonUnique: number; col: string | null; expr: string | null }>];
    expect(rows).toHaveLength(1);
    expect(Number(rows[0]!.nonUnique)).toBe(0);
    expect(rows[0]!.col).toBeNull();
    expect(rows[0]!.expr).toMatch(/case when \(`status` = .*live.*\) then .*`k`.* end/i);
  });
});

describe("the reference's unique-key toolkit", () => {
  const index = (where?: IndexSpec["where"]): IndexSpec => ({ name: "live_k", fields: [{ path: "k" }], unique: true, ...(where ? { where } : {}) });
  const live = eq("status", "live").serialize();

  it("uniqueKeySpecs carries a partial index's predicate; uniqueKey leaves a row outside it keyless", () => {
    const [spec] = uniqueKeySpecs([index(live), { name: "t", fields: [{ path: "k" }], unique: true, text: true }]);
    expect(uniqueKeySpecs([index(live)])).toHaveLength(1);
    expect(spec).toEqual({ fields: ["k"], where: live });
    expect(uniqueKey({ k: "x", status: "live" }, spec!)).toBe('["x"]');
    expect(uniqueKey({ k: "x", status: "draft" }, spec!)).toBeNull();
    expect(uniqueKey({ k: "x", status: "draft" }, ["k"])).toBe('["x"]'); // a bare field list has no predicate
    expect(uniqueKeySets([index(live)])).toEqual([["k"]]);
  });

  it("sameBatchConflict ignores rows outside the predicate", () => {
    const specs = uniqueKeySpecs([index(live)]);
    const change = (uuid: string, status: string) => ({ model: "m", record: { uuid, k: "x", status } });
    expect(sameBatchConflict([change("1", "draft"), change("2", "live")], specs)).toBeNull();
    expect(sameBatchConflict([change("1", "live"), change("2", "live")], specs)).toEqual(["k"]);
  });

  it("uniqueKey and sameBatchConflict walk a dotted path into an embedded value", () => {
    const spec = { fields: ["billing.customerId"], where: live };
    expect(uniqueKey({ status: "live", billing: { customerId: "c1" } }, spec)).toBe('["c1"]');
    expect(uniqueKey({ status: "draft", billing: { customerId: "c1" } }, spec)).toBeNull();
    expect(uniqueKey({ status: "live", billing: {} }, spec)).toBeNull();
    expect(uniqueKey({ status: "live", billing: { customerId: null } }, spec)).toBeNull();
    const change = (uuid: string) => ({ model: "m", record: { uuid, status: "live", billing: { customerId: "c1" } } });
    expect(sameBatchConflict([change("1"), change("2")], [spec])).toEqual(["billing.customerId"]);
  });

  it("the reference builds its key index from the rows already stored, outside the predicate left out", async () => {
    const backend = new InMemoryBackend();
    backend.save("m", { uuid: "1", k: "x", status: "draft" }, SYSTEM_CONTEXT);
    backend.save("m", { uuid: "2", k: "x", status: "live" }, SYSTEM_CONTEXT);
    await backend.persist(SYSTEM_CONTEXT);
    backend.registerModel("m", [index(live)]);
    backend.save("m", { uuid: "3", k: "x", status: "draft" }, SYSTEM_CONTEXT);
    await backend.persist(SYSTEM_CONTEXT);
    backend.save("m", { uuid: "4", k: "x", status: "live" }, SYSTEM_CONTEXT);
    await expect(backend.persist(SYSTEM_CONTEXT)).rejects.toBeInstanceOf(UniqueConstraintError);
  });
});

describe("a migration's addIndex of a partial unique index", () => {
  for (const each of [{ name: "reference", open: async () => engines.reference() } as Engine, ...engines.list]) {
    it(`is refused over rows that repeat the key inside the predicate, and built over rows that repeat it outside [${each.name}]`, async (context) => {
      const backend = await each.open();
      if (!backend) return context.skip();
      const orm = new RepositoryManager({ backend });
      const items = orm.define({ name: "pu_items", properties: { k: text(), status: text() } });
      await orm.ready();
      items.save(items.createInstance({ uuid: "1", k: "x", status: "draft" }));
      items.save(items.createInstance({ uuid: "2", k: "x", status: "draft" }));
      items.save(items.createInstance({ uuid: "3", k: "x", status: "live" }));
      items.save(items.createInstance({ uuid: "4", k: "y", status: "live" }));
      await items.persist();
      const draftKey: IndexSpec = { name: "draft_k", fields: [{ path: "k" }], unique: true, where: eq("status", "draft").serialize() };
      const liveKey: IndexSpec = { name: "live_k", fields: [{ path: "k" }], unique: true, where: eq("status", "live").serialize() };
      // "x" repeats among the drafts: a unique key over drafts can't be built.
      await expect(orm.migrate([{ name: "0001", up: (m) => m.addIndex("pu_items", draftKey) }])).rejects.toBeInstanceOf(UniqueConstraintError);
      // Among the live rows nothing repeats: that key holds, though "x" is on a draft too.
      await expect(orm.migrate([{ name: "0002", up: (m) => m.addIndex("pu_items", liveKey) }])).resolves.toBeDefined();
    });

    it(`is refused, by the library's pre-check, over rows that repeat a dotted-path key [${each.name}]`, async (context) => {
      const backend = await each.open();
      if (!backend) return context.skip();
      const orm = new RepositoryManager({ backend });
      const accounts = orm.define({ name: "pu_accounts_m", properties: { tier: text(), billing: embedded<{ customerId: string }>() } });
      await orm.ready();
      accounts.save(accounts.createInstance({ uuid: "1", tier: "pro", billing: { customerId: "c1" } }));
      accounts.save(accounts.createInstance({ uuid: "2", tier: "pro", billing: { customerId: "c1" } }));
      await accounts.persist();
      const key: IndexSpec = { name: "paid_billing", fields: [{ path: "billing.customerId" }], unique: true };
      await expect(orm.migrate([{ name: "0001", up: (m) => m.addIndex("pu_accounts_m", key) }])).rejects.toBeInstanceOf(UniqueConstraintError);
    });
  }
});

describe("IndexedDB: an index an earlier release built unique", () => {
  it("is rebuilt non-unique on the next open, and the key checked by the backend from then on", async () => {
    const { IndexedDBBackend } = await import("./indexeddb/IndexedDBBackend.js");
    const name = `pu_upgrade_${Date.now()}`;
    const ctx = SYSTEM_CONTEXT;
    const full: IndexSpec = { name: "live_k", fields: [{ path: "k" }], unique: true };
    const before = new IndexedDBBackend({ name });
    before.registerModel("pu_items", [full]);
    before.save("pu_items", { uuid: "1", k: "x", status: "draft" }, ctx);
    await before.persist(ctx);
    before.save("pu_items", { uuid: "2", k: "x", status: "draft" }, ctx);
    await expect(before.persist(ctx)).rejects.toThrow(); // the old, full unique index
    before.close();

    const after = new IndexedDBBackend({ name });
    after.registerModel("pu_items", [{ ...full, where: eq("status", "live").serialize() }]);
    const put = async (uuid: string, status: string) => {
      after.save("pu_items", { uuid, k: "x", status }, ctx);
      return after.persist(ctx).then(
        () => "accepted",
        (error: unknown) => (error instanceof UniqueConstraintError ? "refused" : String(error))
      );
    };
    expect([await put("2", "draft"), await put("3", "live"), await put("4", "live")]).toEqual(["accepted", "accepted", "refused"]);
    after.close();
  });
});
