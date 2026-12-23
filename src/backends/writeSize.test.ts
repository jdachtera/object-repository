/**
 * A bulk write is split by how much it carries, not by its number of records alone: long texts, many columns or
 * long keys don't make a command its server refuses, now and each time it is tried again.
 */
import { afterAll, beforeAll, expect, it } from "vitest";
import { MongoClient } from "mongodb";
import { mongoFixtureDb, useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import type { Backend } from "../core/Backend.js";
import { batches } from "./util/batches.js";
import { MongoBackend } from "./mongo/MongoBackend.js";

const engines = useEngines("wsz_");
let client: MongoClient;
beforeAll(() => {
  client = new MongoClient(process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017", { serverSelectionTimeoutMS: 5000 });
});
afterAll(() => client.close());

const on = (name: string, title: string, run: (backend: Backend) => Promise<void>) =>
  it(`${title} [${name}]`, async (context) => {
    await engines.exclusive(name, async () => {
      const backend = await engines.list.find((engine) => engine.name === name)!.open();
      if (!backend) return context.skip();
      await run(backend);
    });
  }, 240_000);

it("batches keep the order, a count and a size, and give an item that is too large one of its own", () => {
  expect(batches([1, 2, 3, 9, 1, 1, 1, 1], 3, 6, (n) => n)).toEqual([[1, 2, 3], [9], [1, 1, 1], [1]]);
  expect(batches([], 3, 6, () => 1)).toEqual([]);
});

on("MySQL", "texts past max_allowed_packet together are inserted, saved over and created", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const docs = orm.define({ name: "wsz_docs", properties: { title: text(), body: text() } });
  await orm.ready();
  const count = 70; // of 1 MB each: more than a statement's 64 MB
  const put = async (letter: string, mode: "save" | "insert") => {
    for (let i = 0; i < count; i++)
      backend.save(
        "wsz_docs",
        { uuid: `${mode[0]}${i}`, title: letter, body: letter.repeat(1_000_000) },
        {} as never,
        undefined,
        mode === "insert" ? "fail" : undefined
      );
    await backend.persist({} as never);
  };
  await put("a", "save");
  await put("b", "save");
  await put("c", "insert");
  const stored = await docs.all().select({ uuid: true, title: true });
  expect(stored.map(({ uuid, title }) => `${String(uuid)[0]}${String(title)}`).sort()).toEqual([
    ...Array<string>(count).fill("ic"),
    ...Array<string>(count).fill("sb")
  ]);
});

for (const [name, transaction] of [
  ["Postgres", false],
  ["Postgres", true],
  ["MySQL", false],
  ["SQLite", false]
] as const) {
  on(
    name,
    `records of many columns are written, past what a statement binds${transaction ? ", in a transaction too" : ""}`,
    async (backend) => {
      const orm = new RepositoryManager({ backend });
      const names = Array.from({ length: 140 }, (_, i) => `n${i}`);
      const wide = orm.define({ name: "wsz_wide", properties: Object.fromEntries(names.map((column) => [column, integer()])) });
      await orm.ready();
      const write = async (repository: typeof wide) => {
        for (let i = 0; i < 500; i++)
          repository.save(repository.createInstance({ uuid: `w${i}`, ...Object.fromEntries(names.map((column) => [column, i])) } as never));
        await repository.persist();
      };
      if (transaction) await orm.transaction((tx) => write(tx.repository<typeof wide>("wsz_wide")));
      else await write(wide);
      expect(await wide.all().count()).toBe(500);
    }
  );
}

on("Mongo", "a portable index is filled over long texts in any script", async (backend) => {
  const [letters, length] = ["абвгдежзийклмнопрстуфхцчшщъыьэюя", 8000];
  let seed = 7;
  const letter = () => letters[((seed = (seed * 1103515245 + 12345) % 2147483648) >> 16) % letters.length]!;
  const words = () => Array.from({ length: length / 8 }, () => `${Array.from({ length: 7 }, letter).join("")} `).join("");
  const spec = { name: "find", fields: ["body"], text: true, portable: true } as const;
  await client
    .db(mongoFixtureDb("wsz_"))
    .collection("wsz_texts")
    .insertMany(Array.from({ length: 600 }, (_, i) => ({ uuid: `u${i}`, body: words() })));
  const orm = new RepositoryManager({ backend });
  const texts = orm.define({ name: "wsz_texts", properties: { body: text() }, indexes: [{ ...spec, fields: ["body"] }] });
  await orm.ready();
  expect((await orm.migrate([{ name: "0001", up: (m) => m.addIndex("wsz_texts", { ...spec, fields: ["body"] }) }])).applied).toEqual([
    "0001"
  ]);
  const stored = await client
    .db(mongoFixtureDb("wsz_"))
    .collection("wsz_texts")
    .countDocuments({ __words_body: { $type: "array" } });
  expect([stored, await texts.all().count()]).toEqual([600, 600]);
});

on("Mongo", "records of long keys are saved, patched, removed and checked beforehand", async () => {
  const backend = new MongoBackend(client.db(mongoFixtureDb("wsz_")) as never, undefined, { uniquePreCheck: true });
  const orm = new RepositoryManager({ backend });
  const pages = orm.define({ name: "wsz_pages", properties: { n: integer(), url: text({ unique: true }) } });
  await orm.ready();
  const key = (i: number) => `https://example.com/${String(i).padStart(3000, "0")}`;
  const instances = Array.from({ length: 6000 }, (_, i) => pages.createInstance({ uuid: key(i), n: 1, url: key(i) })); // 18 MB of keys
  for (const page of instances) pages.save(page);
  await pages.persist();
  expect(await pages.patchWhere({ serialize: () => ({ type: "all" }) } as never, { n: 2 })).toBe(6000);
  for (const page of instances.slice(1)) pages.remove(page);
  await pages.persist();
  expect((await pages.all().list()).map(({ n }) => n)).toEqual([2]);
});
