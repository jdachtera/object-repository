/**
 * The MySQL dialect held to the in-memory reference on every engine (src/testing/engines.testutil.ts).
 *
 * - Long text. `text()` is LONGTEXT: TEXT stops at 65,535 bytes, so it would refuse a longer value (as
 *   few as 21,846 CJK characters) with "Data too long".
 * - Trailing spaces. Tables are `utf8mb4_0900_bin`, binary and NO PAD: under `utf8mb4_bin` (PAD SPACE)
 *   'blue' = 'blue ' holds in `=`, IN, NOT IN, unique keys, GROUP BY and the uuid key.
 * - Unique text. A unique index keys a TEXT-backed column on a hash of its whole value as well as on its
 *   (255) prefix, which alone would refuse two values sharing their first 255 characters.
 * - Long uuids. The uuid key is `varchar(255)`, not `varchar(64)`.
 *
 * The cases on every engine run on the reference too; those that need live MySQL skip without it.
 */
import { expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer, relationToOne } from "../properties/factories.js";
import { eq, neq, inList, notInList } from "../expressions/index.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { Expression } from "../expressions/index.js";
import type { SqlBackend } from "./sql/SqlBackend.js";

const engines = useEngines("myd_");

/** The named engine, fresh and empty; skips the case when it isn't reachable. */
async function open(name: string, skip: () => void): Promise<Backend> {
  const backend = await engines.list.find((engine) => engine.name === name)!.open();
  if (!backend) skip();
  return backend!;
}

const raw = (backend: Backend, sql: string, params: unknown[] = []) => (backend as SqlBackend).raw({ sql, params }, SYSTEM_CONTEXT);

const outcome = async (write: () => Promise<unknown>): Promise<string> => {
  try {
    await write();
    return "accepted";
  } catch {
    return "refused";
  }
};

// ─── text() holds more than 64 KB ────────────────────────────────────────────────────────────────

onEveryEngine(engines, "a text() value over 64 KB is stored whole and read back by a fresh repository", async (backend) => {
  const values: Record<string, string> = {
    ascii: "x".repeat(70_000), // 70,000 bytes
    cjk: "中".repeat(22_000), // 66,000 bytes in only 22,000 characters
    edge: "y".repeat(65_536), // one byte past TEXT
    large: "z".repeat(1_000_000)
  };
  const orm = new RepositoryManager({ backend });
  const docs = orm.define({ name: "myd_docs", properties: { name: text(), body: text() } });
  await orm.ready();
  const writes: Record<string, string> = {};
  for (const [name, body] of Object.entries(values)) {
    writes[name] = await outcome(async () => {
      docs.save(docs.createInstance({ uuid: name, name, body }));
      await docs.persist();
    });
  }
  const fresh = new RepositoryManager({ backend }).define({ name: "myd_docs", properties: { name: text(), body: text() } });
  const lengths = Object.fromEntries((await fresh.all().sort("name").list()).map((doc) => [doc.name, doc.body.length]));
  const exact = (await fresh.all().filter(eq("name", "cjk")).list())[0]?.body === values.cjk;
  return { writes, lengths, exact };
});

// ─── a trailing space is significant ─────────────────────────────────────────────────────────────

onEveryEngine(engines, "a trailing space is significant in =, IN, NOT IN, unique keys, grouping and the uuid key", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const tags = orm.define({ name: "myd_tags", properties: { n: integer(), label: text() } });
  const options = orm.define({ name: "myd_options", properties: { name: text({ unique: true }), value: text() } });
  await orm.ready();
  const labels = ["blue", "blue ", "blue  ", "blue\t", " blue"];
  labels.forEach((label, n) => tags.save(tags.createInstance({ uuid: `t${n}`, n, label })));
  await tags.persist();
  const ns = async (where: Expression) => (await tags.all().filter(where).sort("n").list()).map((tag) => tag.n);
  options.save(options.createInstance({ uuid: "o1", name: "widget_text", value: "a" }));
  await options.persist();
  const padded = await outcome(async () => {
    options.save(options.createInstance({ uuid: "o2", name: "widget_text ", value: "b" }));
    await options.persist();
  });
  // Two uuids that differ only by a trailing space are two records, not one overwritten.
  tags.save(tags.createInstance({ uuid: "k", n: 10, label: "first" }));
  tags.save(tags.createInstance({ uuid: "k ", n: 11, label: "second" }));
  await tags.persist();
  const groups = await tags.all().filter(inList("label", labels)).groupBy("label", (a) => ({ n: a.count() }));
  return {
    eq: await ns(eq("label", "blue")),
    eqPadded: await ns(eq("label", "blue ")),
    in: await ns(inList("label", ["blue"])),
    notIn: await ns(notInList("label", ["blue", "first", "second"])),
    neq: await ns(neq("label", "blue")),
    padded,
    sorted: (await tags.all().filter(inList("label", labels)).sort("label").list()).map((tag) => JSON.stringify(tag.label)),
    groups: groups.map((group) => `${JSON.stringify(group.key)}:${group.n}`).sort(),
    keys: (await tags.all().filter(inList("uuid", ["k", "k "])).sort("n").list()).map((tag) => `${JSON.stringify(tag.uuid)}=${tag.label}`)
  };
});

// ─── a unique text() column compares whole values ────────────────────────────────────────────────

const sharedPrefix = "https://blog.example.com/2026/01/" + "a-very-long-article-slug-".repeat(10) + "?utm_campaign="; // 293 chars

onEveryEngine(engines, "a unique text() refuses only a true duplicate, however long the shared prefix", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const embeds = orm.define({ name: "myd_embeds", properties: { topic: integer(), url: text({ unique: true }) } });
  const pairs = orm.define({
    name: "myd_pairs",
    properties: { topic: integer(), url: text() },
    indexes: [{ name: "topic_url", fields: ["topic", "url"], unique: true }]
  });
  const triples = orm.define({
    name: "myd_triples",
    properties: { user: text(), app: text(), key: text(), value: text() },
    indexes: [{ name: "user_app_key", fields: ["user", "app", "key"], unique: true }]
  });
  await orm.ready();
  type Repo = { createInstance(value: never): object; save(instance: never): unknown; persist(): Promise<unknown> };
  const write = (repo: Repo, value: object) =>
    outcome(async () => {
      repo.save(repo.createInstance(value as never) as never);
      await repo.persist();
    });
  const long = "k".repeat(255);
  const results = {
    january: await write(embeds, { uuid: "e1", topic: 1, url: `${sharedPrefix}january` }),
    february: await write(embeds, { uuid: "e2", topic: 2, url: `${sharedPrefix}february` }),
    at256: await write(embeds, { uuid: "e3", topic: 3, url: `${long}a` }),
    at256b: await write(embeds, { uuid: "e4", topic: 4, url: `${long}b` }),
    at255: await write(embeds, { uuid: "e5", topic: 5, url: `${"k".repeat(254)}a` }),
    duplicate: await write(embeds, { uuid: "e6", topic: 6, url: `${sharedPrefix}january` }),
    pairA: await write(pairs, { uuid: "p1", topic: 1, url: `${sharedPrefix}a` }),
    pairB: await write(pairs, { uuid: "p2", topic: 1, url: `${sharedPrefix}b` }),
    pairOtherTopic: await write(pairs, { uuid: "p3", topic: 2, url: `${sharedPrefix}a` }),
    pairDuplicate: await write(pairs, { uuid: "p4", topic: 1, url: `${sharedPrefix}a` }),
    tripleA: await write(triples, { uuid: "t1", user: long, app: long, key: `${long}1`, value: "a" }),
    tripleB: await write(triples, { uuid: "t2", user: long, app: long, key: `${long}2`, value: "b" }),
    tripleDuplicate: await write(triples, { uuid: "t3", user: long, app: long, key: `${long}1`, value: "c" }),
    nullsDistinct1: await write(triples, { uuid: "t4", user: long, app: long, value: "d" }),
    nullsDistinct2: await write(triples, { uuid: "t5", user: long, app: long, value: "e" })
  };
  return {
    results,
    embeds: (await embeds.all().sort("uuid").list()).map((embed) => embed.uuid),
    found: (await embeds.all().filter(eq("url", `${sharedPrefix}february`)).list()).map((embed) => embed.uuid),
    triples: (await triples.all().filter(eq("key", `${long}2`)).list()).map((triple) => triple.value)
  };
});

it("live MySQL keys a unique text() on its prefix and a hash, and equality lookups use the prefix", async (context) => {
  const backend = await open("MySQL", () => context.skip());
  const orm = new RepositoryManager({ backend });
  orm.define({ name: "myd_lookup", properties: { topic: integer(), url: text({ unique: true }), tag: text({ index: true }) } });
  await orm.ready();
  const parts = await raw(
    backend,
    "SELECT index_name AS name, column_name AS col, sub_part AS sub, expression AS expr, non_unique AS nonUnique FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = 'myd_lookup' AND index_name <> 'PRIMARY' ORDER BY index_name, seq_in_index"
  );
  expect(parts).toEqual([
    { name: "myd_lookup_tag", col: "tag", sub: 255, expr: null, nonUnique: 1 },
    { name: "myd_lookup_url", col: "url", sub: 255, expr: null, nonUnique: 0 },
    { name: "myd_lookup_url", col: null, sub: null, expr: "cast(unhex(sha2(`url`,256)) as char(32) charset binary)", nonUnique: 0 }
  ]);
  const [plan] = await raw(backend, "EXPLAIN SELECT * FROM `myd_lookup` WHERE `url` = ?", [`${sharedPrefix}x`]);
  expect(plan).toMatchObject({ key: "myd_lookup_url", type: "ref" });
  const [table] = await raw(
    backend,
    "SELECT table_collation AS collation FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = 'myd_lookup'"
  );
  expect(table).toEqual({ collation: "utf8mb4_0900_bin" });
  const columns = await raw(
    backend,
    "SELECT column_name AS name, column_type AS type FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'myd_lookup' ORDER BY ordinal_position"
  );
  expect(columns).toEqual([
    { name: "uuid", type: "varchar(255)" },
    { name: "topic", type: "bigint" },
    { name: "url", type: "longtext" },
    { name: "tag", type: "longtext" },
    { name: "_extra", type: "longtext" }
  ]);
});

onEveryEngine(engines, "a column a migration retypes to text keeps its unique index, keyed on the whole value", async (backend) => {
  const before = new RepositoryManager({ backend });
  const old = before.define({
    name: "myd_codes",
    properties: { code: integer(), shop: integer() },
    indexes: [{ name: "shop_code", fields: ["shop", "code"], unique: true }]
  });
  await before.ready();
  old.save(old.createInstance({ uuid: "c1", code: 1, shop: 1 }));
  await old.persist();
  const orm = new RepositoryManager({ backend });
  const codes = orm.define({
    name: "myd_codes",
    properties: { code: text(), shop: integer() },
    indexes: [{ name: "shop_code", fields: ["shop", "code"], unique: true }]
  });
  await orm.migrate([{ name: "myd_codes_text", up: (m) => m.retypeField("myd_codes", "code", "integer", "text") }]);
  const write = (uuid: string, code: string) =>
    outcome(async () => {
      codes.save(codes.createInstance({ uuid, code, shop: 1 }));
      await codes.persist();
    });
  return {
    a: await write("c2", `${sharedPrefix}a`),
    b: await write("c3", `${sharedPrefix}b`),
    duplicate: await write("c4", `${sharedPrefix}a`),
    codes: (await codes.all().sort("uuid").list()).map((row) => row.code.slice(-1))
  };
});

// MySQL refuses to drop or rename a column a functional key part reads ("has a functional index
// dependency"), and a unique index keys a text column on such a part, the hash of its whole value.
onEveryEngine(engines, "a migration renames and drops text columns a unique index covers", async (backend) => {
  const before = new RepositoryManager({ backend });
  const old = before.define({
    name: "myd_slugs",
    properties: { slug: text({ unique: true }), shop: integer(), legacy: text({ unique: true }), note: text() },
    indexes: [{ name: "shop_note", fields: ["shop", "note"], unique: true }]
  });
  await before.ready();
  old.save(old.createInstance({ uuid: "s1", slug: `${sharedPrefix}a`, shop: 1, legacy: "x", note: "n" }));
  await old.persist();
  const orm = new RepositoryManager({ backend });
  const slugs = orm.define({ name: "myd_slugs", properties: { path: text({ unique: true }), shop: integer() } });
  await orm.migrate([
    {
      name: "myd_slugs_path",
      up: (m) => {
        m.renameField("myd_slugs", "slug", "path", "text");
        m.dropField("myd_slugs", "legacy");
        m.dropField("myd_slugs", "note");
      }
    }
  ]);
  const write = (uuid: string, path: string) =>
    outcome(async () => {
      slugs.save(slugs.createInstance({ uuid, path, shop: 1 }));
      await slugs.persist();
    });
  return {
    other: await write("s2", `${sharedPrefix}b`),
    duplicate: await write("s3", `${sharedPrefix}a`),
    paths: (await slugs.all().sort("uuid").list()).map((row) => [row.path.slice(-1), row.shop])
  };
});

// Not on pg-mem: an expression index there stops enforcing anything once a column it covers is retyped.
const retypeWithRelation = async (backend: Backend) => {
  type Shop = { uuid: string; name: string };
  const before = new RepositoryManager({ backend });
  before.define({ name: "myd_shops", properties: { name: text() } });
  before.define({
    name: "myd_skus",
    properties: { code: integer(), shop: relationToOne<Shop>({ model: "myd_shops" }) },
    indexes: [{ name: "shop_code", fields: ["code", "shop"], unique: true }]
  });
  await before.ready();
  const orm = new RepositoryManager({ backend });
  const shops = orm.define({ name: "myd_shops", properties: { name: text() } });
  const skus = orm.define({
    name: "myd_skus",
    properties: { code: text(), shop: relationToOne<Shop>({ model: "myd_shops" }) },
    indexes: [{ name: "shop_code", fields: ["code", "shop"], unique: true }]
  });
  await orm.migrate([{ name: "myd_skus_text", up: (m) => m.retypeField("myd_skus", "code", "integer", "text") }]);
  const [north, south] = [shops.createInstance({ uuid: "n", name: "North" }), shops.createInstance({ uuid: "s", name: "South" })];
  shops.save(north).save(south);
  await shops.persist();
  const write = (uuid: string, code: string, shop: Shop) =>
    outcome(async () => {
      skus.save(skus.createInstance({ uuid, code, shop }));
      await skus.persist();
    });
  return {
    a: await write("1", `${sharedPrefix}a`, north),
    b: await write("2", `${sharedPrefix}b`, north),
    otherShop: await write("3", `${sharedPrefix}a`, south),
    duplicate: await write("4", `${sharedPrefix}a`, north)
  };
};
for (const engine of engines.list.filter((candidate) => candidate.name !== "Postgres (pg-mem)")) {
  it(`a retype rebuilds a unique index that also keys a relation, keeping that key [${engine.name}]`, async (context) => {
    const backend = await engine.open();
    if (!backend) return context.skip();
    try {
      expect(await retypeWithRelation(backend)).toEqual(await retypeWithRelation(engines.reference()));
    } finally {
      (backend as Partial<{ close(): void }>).close?.();
    }
  });
}

// ─── a uuid longer than 64 characters ────────────────────────────────────────────────────────────

onEveryEngine(engines, "a uuid of up to 255 characters is stored, found and updated", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const prefs = orm.define({ name: "myd_prefs", properties: { userid: text(), value: text() } });
  await orm.ready();
  const composite = JSON.stringify(["8f3a6f10-1d4c-4bde-9b3e-2a6d0e5c7f11", "files_sharing", "default_accept"]); // 73 chars
  const longest = "u".repeat(255);
  const writes: string[] = [];
  for (const uuid of [composite, longest, `${"p".repeat(64)}-A`, `${"p".repeat(64)}-B`]) {
    writes.push(
      await outcome(async () => {
        prefs.save(prefs.createInstance({ uuid, userid: uuid.slice(0, 8), value: `v${uuid.length}${uuid.slice(-1)}` }));
        await prefs.persist();
      })
    );
  }
  const fresh = new RepositoryManager({ backend }).define({ name: "myd_prefs", properties: { userid: text(), value: text() } });
  const found = await fresh.get(composite);
  found!.value = "changed";
  fresh.save(found!);
  await fresh.persist();
  return {
    writes,
    stored: (await fresh.all().sort("uuid").list()).map((pref) => `${pref.uuid.length}:${pref.value}`),
    byKey: (await fresh.all().filter(eq("uuid", longest)).list()).map((pref) => pref.value)
  };
});
