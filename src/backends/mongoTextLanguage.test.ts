/**
 * A record's own `language` field is data, not an instruction to Mongo's text index, which by default reads the
 * field of that name as the language to index the document in. An index that 3.0.0-rc.9 or earlier built so
 * goes on working, and is reported where the model has such a field.
 */
import { afterAll, expect, it } from "vitest";
import { MongoClient } from "mongodb";
import { mongoFixtureDb, onEveryEngine, useEngines, withReplicaSet } from "../testing/engines.testutil.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { embedded, text } from "../properties/factories.js";
import { isProvisionWarning, type Backend } from "../core/Backend.js";
import type { MigrationBuilder } from "../migrations/types.js";

const engines = useEngines("mtl_");
withReplicaSet(engines);
const client = new MongoClient(process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017", { serverSelectionTimeoutMS: 2000 });
afterAll(() => client.close());

const MODEL = "mtl_posts";
const FIND: IndexDecl = { name: "find", fields: ["title"], text: true };
const properties = { title: text(), language: text() };
function build(backend: Backend, indexes = [FIND], over: Record<string, ReturnType<typeof text>> = properties) {
  const reported: Error[] = [];
  const orm = new RepositoryManager({ backend, onProvisionError: (_model, error) => reported.push(error as Error) });
  return { orm, reported, posts: orm.define({ name: MODEL, properties: over as typeof properties, indexes }) };
}

onEveryEngine(engines, "a model with a text index stores any language, and finds its records by the index's own", async (backend) => {
  const { orm, posts, reported } = build(backend);
  await orm.ready();
  const stored = [];
  for (const [uuid, language] of [
    ["a", "de-DE"],
    ["b", "german"],
    ["c", "none"],
    ["d", "en"]
  ] as const) {
    stored.push(
      await posts.create({ uuid, title: "the running tomatoes", language }).then(
        () => language,
        (error: Error) => error.message
      )
    );
  }
  const found = (await posts.all().search("running", { fields: ["title"], index: "find" }))
    .map(({ record }) => `${record.uuid} ${record.language}`)
    .sort();
  const nested = orm.define({
    name: "mtl_nested",
    properties: { profile: embedded<{ bio: string; language: string }>() },
    indexes: [{ name: "bio", fields: ["profile.bio"], text: true }]
  });
  await orm.ready();
  return {
    stored,
    found,
    reported,
    nested: await nested.create({ uuid: "n", profile: { bio: "hello", language: "de-DE" } }).then(
      () => "stored",
      (error: Error) => error.message
    )
  };
});

it("an index that reads the field, built by an earlier release, is reported and works on until a migration builds it again [Mongo]", async (context) => {
  const engine = engines.list.find(({ name }) => name === "Mongo")!;
  await engines.exclusive("Mongo", async () => {
    const backend = await engine.open();
    if (!backend) return context.skip();
    await client.db(mongoFixtureDb("mtl_")).collection(MODEL).createIndex({ title: "text" }, { name: "find" }); // rc.9's
    const { orm, posts, reported } = build(backend);
    await orm.ready();
    expect(reported.map(isProvisionWarning)).toEqual([true]);
    expect(reported[0]!.message).toMatch(
      /^The text index "find" on "mtl_posts" was built by an earlier release and takes a record's "language".*m\.dropIndex\("mtl_posts", "find"\); m\.addIndex\("mtl_posts", \{"name":"find"/s
    );
    await posts.create({ uuid: "a", title: "tomatoes" });
    const found = async () => (await posts.all().search("tomato", { fields: ["title"], index: "find" })).map(({ record }) => record.uuid);
    expect(await found()).toEqual(["a"]);
    // Nor does a model without the field hear of it.
    const { language: _, ...without } = properties;
    const other = build(backend, [FIND], without);
    await other.orm.ready();
    expect(other.reported).toEqual([]);
    const add = (m: MigrationBuilder) => m.addIndex(MODEL, { name: "find", fields: ["title"], text: true });
    await expect(build(backend).orm.migrate([{ name: "0001", up: add }])).rejects.toMatchObject({ code: "INDEX_CONFLICT" });
    await build(backend).orm.migrate([{ name: "0001", up: (m) => (m.dropIndex(MODEL, "find"), add(m)) }]);
    const next = build(backend);
    await next.orm.ready();
    expect(next.reported).toEqual([]);
    await next.posts.create({ uuid: "b", title: "tomatoes", language: "de-DE" });
    expect((await found()).sort()).toEqual(["a", "b"]);
  });
});
