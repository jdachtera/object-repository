/**
 * Mongo keeps one text index to a collection. Of several a model declares the first is built, whichever of them the
 * server would come to first, and what is said of the others is that.
 */
import { afterAll, expect, it } from "vitest";
import { MongoClient, type Db } from "mongodb";
import { mongoFixtureDb, useEngines } from "../testing/engines.testutil.js";
import { MongoBackend } from "./mongo/MongoBackend.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";

const engines = useEngines("mti_");
const client = new MongoClient(process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017", { serverSelectionTimeoutMS: 2000 });
afterAll(() => client.close());

const MODEL = "mti_posts";
const TITLE = { name: "by_title", fields: ["title"], text: true as const };
const BODY = { name: "by_body", fields: ["body"], text: true as const };

/** A database whose collections take their time over building the index `name`. */
const slowFor = (db: Db, name: string) => ({
  command: (command: object) => db.command(command),
  collection: (model: string) => {
    const collection = db.collection(model);
    const createIndex = collection.createIndex.bind(collection) as (keys: unknown, options?: { name?: string }) => Promise<string>;
    const slowly = async (keys: unknown, options?: { name?: string }) => {
      if (options?.name === name) await new Promise((resolve) => setTimeout(resolve, 100));
      return createIndex(keys, options);
    };
    return Object.assign(collection, { createIndex: slowly });
  }
});

async function start(db: object, indexes: IndexDecl[]) {
  const reported: string[] = [];
  const orm = new RepositoryManager({ backend: new MongoBackend(db as never), onProvisionError: (_model, error) => reported.push((error as Error).message) });
  const posts = orm.define({ name: MODEL, properties: { title: text(), body: text() }, indexes });
  await orm.ready();
  const found = async (query: string, index: typeof TITLE) =>
    (await posts.all().search(query, { fields: index.fields, index: index.name })).map(({ record }) => record.uuid);
  return { orm, posts, reported, found };
}
const textIndexes = async (db: Db) => (await db.collection(MODEL).listIndexes().toArray()).filter(({ weights }) => weights).map(({ name }) => name as string);

it("of two text indexes the first declared is built, and the other is said to be the second [Mongo]", async (context) => {
  await engines.exclusive("Mongo", async () => {
    if (!(await engines.list.find(({ name }) => name === "Mongo")!.open())) return context.skip();
    const db = client.db(mongoFixtureDb("mti_"));
    const { posts, reported, found } = await start(slowFor(db, "by_title"), [TITLE, BODY]);
    expect(await textIndexes(db)).toEqual(["by_title"]);
    expect(reported).toEqual([
      'The text index "by_body" on "mti_posts" isn\'t built: Mongo keeps one text index to a collection, and another is declared before it. ' +
        'Writes go on, and a search through "by_body" reads the records.'
    ]);
    await posts.create({ uuid: "a", title: "cream", body: "soup" });
    expect([await found("cream", TITLE), await found("soup", TITLE), await found("soup", BODY)]).toEqual([["a"], [], ["a"]]);
  });
});

it("one that is there already stays, and the first declared is told of it and how to have its place [Mongo]", async (context) => {
  await engines.exclusive("Mongo", async () => {
    if (!(await engines.list.find(({ name }) => name === "Mongo")!.open())) return context.skip();
    const db = client.db(mongoFixtureDb("mti_"));
    await start(db, [BODY]);
    const { posts, reported, found } = await start(db, [TITLE, BODY]);
    expect(await textIndexes(db)).toEqual(["by_body"]);
    expect(reported).toEqual([
      'The text index "by_title" on "mti_posts" isn\'t built: Mongo keeps one text index to a collection, and "by_body" is there already. ' +
        'Writes go on, and a search through "by_title" reads the records. The migration to write to have it instead: ' +
        `m.dropIndex("mti_posts", "by_body"); m.addIndex("mti_posts", {"name":"by_title","fields":[{"path":"title"}],"text":true});`
    ]);
    await posts.create({ uuid: "a", title: "cream", body: "soup" });
    expect([await found("cream", TITLE), await found("soup", BODY)]).toEqual([["a"], ["a"]]);

    const { orm } = await start(db, [TITLE, BODY]);
    await orm.migrate([{ name: "0001_title", up: (m) => (m.dropIndex(MODEL, "by_body"), m.addIndex(MODEL, TITLE)) }]);
    const after = await start(db, [TITLE, BODY]);
    expect([await textIndexes(db), after.reported.length, await after.found("cream", TITLE)]).toEqual([["by_title"], 1, ["a"]]);
  });
});
