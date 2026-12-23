/**
 * The Postgres dialect held to the in-memory reference on every engine (src/testing/engines.testutil.ts).
 *
 * - Text order. A stock Postgres database collates `en_US.utf8`, which folds case and accents and skips
 *   punctuation. Text-backed columns are declared `COLLATE "C"`, so ORDER BY, `<`/`>`, OFFSET and keyset
 *   pages follow code-point order like the reference — on a column provisioning or a migration adds too.
 * - pg-mem. It is the library's in-process Postgres and an advertised client, so the SQL the dialect emits
 *   must parse there: JSON-path filters (`->`, not `#>`) and `mod()` (no `trunc()`).
 * - Catalog probes. A table of the same name in another schema (Supabase's `auth.users`) is not the
 *   model's table.
 *
 * The cases on every engine run on the reference too; those that need live Postgres skip without it.
 */
import { expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, float, embedded, relationToOne } from "../properties/factories.js";
import { eq, gt, gte, lt, lte, inList, startsWith, compare, field, mod, sub, cond, cmp } from "../expressions/index.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { Expression } from "../expressions/index.js";
import type { MigrationOp } from "../migrations/types.js";
import type { SqlBackend } from "./sql/SqlBackend.js";
import { PostgresBackend } from "./sql/PostgresBackend.js";
import { newDb } from "pg-mem";

const engines = useEngines("pgd_");

/** The named engine, fresh and empty; skips the case when it isn't reachable. */
async function open(name: string, skip: () => void): Promise<Backend> {
  const backend = await engines.list.find((engine) => engine.name === name)!.open();
  if (!backend) skip();
  return backend!;
}

const raw = (backend: Backend, sql: string) => (backend as SqlBackend).raw({ sql }, SYSTEM_CONTEXT);

// Names that en_US.utf8 orders differently from code points: case ("apple" < "Banana"), accents
// ("Ärger", "éclair"), and punctuation it skips ("featured" < "feature-request", "1/2/41" < "1/2/4/11").
const NAMES = ["apple", "Banana", "a-b", "ab", "Zed", "éclair", "eclair", "Ärger", "1/2/41", "1/2/4/11", "feature-request", "featured", "mh01", "MH01", "about us", "aboutface"];

type Named = { name: string; n: number };
const names = (rows: Named[]) => rows.map((row) => row.name);

onEveryEngine(engines, "text sorts, range-compares and pages by code point, whatever the database collation", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "pgd_items", properties: { name: text(), n: integer() } });
  await orm.ready();
  NAMES.forEach((name, n) => items.save(items.createInstance({ uuid: `id:${name}`, name, n })));
  await items.persist();
  const byName = items.all().sort("name");
  const keyset: string[][] = [];
  let page = await byName.page({ limit: 5 });
  keyset.push(names(page.items));
  while (page.hasMore) {
    page = await byName.page({ limit: 5, after: page.nextCursor });
    keyset.push(names(page.items));
  }
  return {
    asc: names(await byName.list()),
    desc: names(await items.all().sort("name", true).list()),
    byUuid: (await items.all().sort("uuid").list()).map((row) => row.uuid), // the uuid key is text too
    gt: names(await items.all().filter(gt("name", "B")).sort("n").list()),
    lt: names(await items.all().filter(lt("name", "MH01")).sort("n").list()),
    gte: names(await items.all().filter(gte("name", "a-b")).sort("n").list()),
    lte: names(await items.all().filter(lte("name", "Zed")).sort("n").list()),
    offset: names(await byName.slice(4, 9).list()),
    keyset,
    prefix: names(await items.all().filter(startsWith("name", "a")).sort("name").list()) // LIKE, then ORDER BY
  };
});

onEveryEngine(engines, "a text column provisioning adds to an existing table sorts by code point too", async (backend) => {
  const before = new RepositoryManager({ backend });
  const old = before.define({ name: "pgd_grown", properties: { n: integer() } });
  await before.ready();
  NAMES.forEach((_name, n) => old.save(old.createInstance({ uuid: `u${n}`, n })));
  await old.persist();
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "pgd_grown", properties: { n: integer(), name: text() } }); // ADD COLUMN "name"
  await orm.ready();
  for (const item of await items.all().list()) items.save(Object.assign(item, { name: NAMES[item.n]! }));
  await items.persist();
  return { asc: names(await items.all().sort("name").list()), gt: names(await items.all().filter(gt("name", "B")).sort("n").list()) };
});

onEveryEngine(engines, "a text field a migration adds sorts by code point too", async (backend) => {
  const before = new RepositoryManager({ backend });
  const old = before.define({ name: "pgd_migrated", properties: { n: integer() } });
  await before.ready();
  NAMES.forEach((_name, n) => old.save(old.createInstance({ uuid: `u${n}`, n })));
  await old.persist();
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "pgd_migrated", properties: { n: integer(), name: text() } });
  await orm.migrate([{ name: "pgd_add_name", up: (m) => m.addField("pgd_migrated", "name", "text") }]);
  for (const item of await items.all().list()) items.save(Object.assign(item, { name: NAMES[item.n]! }));
  await items.persist();
  return { asc: names(await items.all().sort("name").list()), lt: names(await items.all().filter(lt("name", "MH01")).sort("n").list()) };
});

it("live Postgres declares every text-backed column COLLATE \"C\" — created, added or retyped — and ranks by it", async (context) => {
  const backend = await open("Postgres", () => context.skip());
  const orm = new RepositoryManager({ backend });
  orm.define({
    name: "pgd_typed",
    properties: { name: text(), code: integer(), meta: embedded<{ a: number }>(), n: integer() }
  });
  await orm.ready();
  await orm.migrate([
    { name: "pgd_typed_1", up: (m) => m.addField("pgd_typed", "label", "text") },
    { name: "pgd_typed_2", up: (m) => m.retypeField("pgd_typed", "code", "integer", "text") }
  ]);
  const collations = await raw(
    backend,
    `SELECT column_name, data_type, collation_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'pgd_typed' ORDER BY column_name`
  );
  expect(collations).toEqual([
    { column_name: "_extra", data_type: "text", collation_name: "C" },
    { column_name: "code", data_type: "text", collation_name: "C" },
    { column_name: "label", data_type: "text", collation_name: "C" },
    { column_name: "meta", data_type: "text", collation_name: "C" },
    { column_name: "n", data_type: "bigint", collation_name: null },
    { column_name: "name", data_type: "text", collation_name: "C" },
    { column_name: "uuid", data_type: "text", collation_name: "C" }
  ]);

  // A window's ORDER BY uses the column's collation as well (pg-mem has no OVER, so it is checked here).
  const ranked = async (b: Backend) => {
    const o = new RepositoryManager({ backend: b });
    const rows = o.define({ name: "pgd_ranked", properties: { name: text(), grp: text() } });
    NAMES.forEach((name, i) => rows.save(rows.createInstance({ name, grp: i % 2 ? "odd" : "even" })));
    await rows.persist();
    const out = await rows.all().sort("name").windowed({ partitionBy: "grp" }, (w) => ({ r: w.rank() }));
    return out.map((row) => `${row.grp}:${row.r}:${row.name}`).sort();
  };
  expect(await ranked(backend)).toEqual(await ranked(engines.reference()));
});

// ─── pg-mem must parse what the dialect emits ────────────────────────────────────────────────────

onEveryEngine(engines, "relation and embedded dotted-path filters push down and agree (pg-mem parses the JSON path)", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const posts = orm.define({ name: "pgd_posts", properties: { kind: text(), level: integer() } });
  const comments = orm.define({
    name: "pgd_comments",
    properties: {
      body: text(),
      post: relationToOne<{ uuid: string; kind: string; level: number }>({ model: "pgd_posts" }),
      data: embedded<{ who: string; level: number; nested?: { tag: string } }>()
    }
  });
  await orm.ready();
  const page = posts.createInstance({ uuid: "p1", kind: "page", level: 2 });
  const post = posts.createInstance({ uuid: "p2", kind: "post", level: 5 });
  posts.save(page).save(post);
  await posts.persist();
  comments.save(comments.createInstance({ uuid: "c1", body: "one", post: page, data: { who: "sam", level: 2, nested: { tag: "x" } } }));
  comments.save(comments.createInstance({ uuid: "c2", body: "two", post, data: { who: "eve", level: 5 } }));
  comments.save(comments.createInstance({ uuid: "c3", body: "three", post: page, data: { who: "5", level: 3, nested: { tag: "y" } } }));
  await comments.persist();
  const bodies = async (where: Expression) => (await comments.all().filter(where).sort("body").list()).map((c) => c.body);
  return {
    byRelatedField: await bodies(eq("post.kind", "page")),
    byRelatedList: await bodies(inList("post.kind", ["post", "draft"])),
    byReference: await bodies(eq("post", "p2")),
    byReferenceList: await bodies(inList("post", ["p1", "p9"])),
    embeddedString: await bodies(eq("data.who", "sam")),
    embeddedNumber: await bodies(eq("data.level", 5)), // type-exact: 5, not "5"
    embeddedStringOfNumber: await bodies(eq("data.who", "5")),
    embeddedList: await bodies(inList("data.who", ["eve", "5"])),
    embeddedDeep: await bodies(eq("data.nested.tag", "y"))
  };
});

onEveryEngine(engines, "mod() filters and patches agree (pg-mem has no trunc())", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const rows = orm.define({
    name: "pgd_mod",
    properties: { n: integer(), d: integer(), x: float(), y: float(), r: float(), bucket: integer(), kind: text() }
  });
  await orm.ready();
  const seed: Array<[number, number, number, number]> = [
    [13, 8, 7.5, 2],
    [12, 8, -7.5, 2],
    [-13, 8, 4.5, -2.5],
    [1799, 900, 5.5, 1.5],
    [1800, 900, 0.3, 0.1],
    [-7, -3, 2.25, 0.5],
    [5, 0, 5, 0] // a zero divisor: 0, as the reference guards it
  ];
  seed.forEach(([n, d, x, y], i) => rows.save(rows.createInstance({ uuid: `m${i}`, n, d, x, y, kind: i % 2 ? "odd" : "even" })));
  await rows.persist();
  const ids = async (where: Expression) => (await rows.all().filter(where).sort("uuid").list()).map((row) => row.uuid);
  const hasBit4 = await ids(compare(mod(field("n"), 8), ">=", 4)); // osTicket's flags__hasbit
  const negative = await ids(compare(mod(field("n"), field("d")), "<", 0));
  const bucketed = await ids(eq(sub(field("n"), mod(field("n"), 900)), 900)); // Gitea's 15-minute buckets
  const floats = await ids(compare(mod(field("x"), field("y")), ">", 1));
  // a divisor carrying a bound string: bound once per use in the truncation
  const bound = await ids(compare(mod(field("n"), cond(cmp(field("kind"), "=", "odd"), 8, 5)), ">=", 3));
  for (const row of await rows.all().list()) await rows.patch(row.uuid, { r: mod(field("x"), field("y")), bucket: sub(field("n"), mod(field("n"), field("d"))) });
  const patched = (await rows.all().sort("uuid").list()).map((row) => [row.uuid, Math.round(row.r * 1e9) / 1e9, row.bucket]);
  return { hasBit4, negative, bucketed, floats, bound, patched };
});

it("pg-mem gets its ALTER TABLE statements without the collation it refuses there, asked of it once", async () => {
  const pool = new (newDb().adapters.createPg().Pool)();
  const seen: string[] = [];
  const backend = new PostgresBackend({
    query: (sql: string, params: unknown[]) => {
      seen.push(sql);
      return pool.query(sql, params);
    }
  });
  const first = new RepositoryManager({ backend });
  first.define({ name: "pgd_spy", properties: { n: integer() } });
  await first.ready();
  const orm = new RepositoryManager({ backend });
  orm.define({ name: "pgd_spy", properties: { n: integer(), name: text() } }); // provisioning adds "name"
  await orm.ready();
  await orm.migrate([{ name: "pgd_spy_1", up: (m) => m.addField("pgd_spy", "tag", "text") }]);
  // CREATE TABLE takes it (pg-mem accepts and ignores it there); ADD COLUMN doesn't
  expect(seen.find((sql) => sql.startsWith("CREATE TABLE IF NOT EXISTS \"pgd_spy\""))).toContain(`"uuid" text COLLATE "C" PRIMARY KEY`);
  expect(seen.filter((sql) => sql.startsWith("ALTER TABLE"))).toEqual([
    `ALTER TABLE "pgd_spy" ADD COLUMN IF NOT EXISTS "name" text`,
    `ALTER TABLE "pgd_spy" ADD COLUMN IF NOT EXISTS "tag" text`
  ]);
  expect(seen.filter((sql) => sql.includes("pg_collation"))).toHaveLength(1);
});

it("a collation probe that fails is asked again, not remembered as 'no collations'", async () => {
  const pool = new (newDb().adapters.createPg().Pool)();
  let probes = 0;
  const backend = new PostgresBackend({
    query: (sql: string, params: unknown[]) => {
      if (sql.includes("pg_collation") && ++probes === 1) return Promise.reject(new Error("connection reset"));
      return pool.query(sql, params);
    }
  });
  const ops: MigrationOp[] = [{ kind: "addField", model: "pgd_probe", field: "a", type: "text" }];
  await expect(backend.previewMigrationOps(ops)).rejects.toThrow("connection reset");
  await expect(backend.previewMigrationOps(ops)).resolves.toEqual([[]]); // no table yet: nothing to lower
  await backend.previewMigrationOps(ops);
  expect(probes).toBe(2);
});

// ─── catalog probes ───────────────────────────────────────────────────────────────────────────────

it("a table of the same name in another schema is not taken for the model's table [Postgres]", async (context) => {
  // pg-mem can't host this case: its information_schema reports every table under `public`.
  const backend = await open("Postgres", () => context.skip());
  await raw(backend, `DROP SCHEMA IF EXISTS pgd_other CASCADE`);
  await raw(backend, `CREATE SCHEMA pgd_other`);
  try {
    await raw(backend, `CREATE TABLE pgd_other.pgd_users (id integer PRIMARY KEY, email text)`);
    await raw(backend, `CREATE UNIQUE INDEX pgd_users_email ON pgd_other.pgd_users (email)`);
    const orm = new RepositoryManager({ backend });
    const users = orm.define({ name: "pgd_users", properties: { name: text(), email: text() }, indexes: [{ name: "email", fields: ["email"], unique: true }] });
    await orm.ready();
    users.save(users.createInstance({ name: "Ann", email: "ann@example.com" }));
    await users.persist();
    expect((await users.all().list()).map((user) => user.name)).toEqual(["Ann"]);
    // its own unique index was built, in its own schema
    users.save(users.createInstance({ name: "Ann again", email: "ann@example.com" }));
    await expect(users.persist()).rejects.toThrow();
    expect(await raw(backend, `SELECT count(*)::int AS n FROM pgd_other.pgd_users`)).toEqual([{ n: 0 }]);
    expect(await (backend as SqlBackend).liveFieldSpecs("pgd_users")).toEqual([
      { name: "name", type: "text" },
      { name: "email", type: "text" }
    ]);
  } finally {
    await raw(backend, `DROP SCHEMA pgd_other CASCADE`);
  }
});
