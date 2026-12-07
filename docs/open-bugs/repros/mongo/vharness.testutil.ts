import { afterAll, beforeAll, expect, it } from "vitest";
import { MongoClient, type Db } from "mongodb";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { MongoBackend, type MongoBackendOptions } from "../backends/mongo/MongoBackend.js";
import type { Backend } from "../core/Backend.js";

const MONGO_URL = process.env.MONGO_URL ?? "mongodb://127.0.0.1:27017";
let client: MongoClient | undefined;
let counter = 0;
const tag = `${process.pid}_${Math.floor(Math.random() * 1e6)}`;
const used: Db[] = [];

export function useMongo(url = MONGO_URL): { db(): Promise<Db>; client(): MongoClient } {
  let c: MongoClient | undefined;
  beforeAll(async () => {
    c = new MongoClient(url, { serverSelectionTimeoutMS: 3000 });
    await c.connect();
    client = c;
  });
  afterAll(async () => {
    for (const db of used) await db.dropDatabase().catch(() => {});
    await c?.close().catch(() => {});
  });
  return {
    async db() {
      const db = c!.db(`zzrevmv_${tag}_${counter++}`);
      await db.dropDatabase();
      used.push(db);
      return db;
    },
    client: () => c!
  };
}

export function mongoBackend(db: Db, options: MongoBackendOptions = {}): MongoBackend {
  return new MongoBackend(db as never, undefined, options);
}

/** Run scenario on the reference and on Mongo; assert equal. */
export function parity(m: ReturnType<typeof useMongo>, title: string, scenario: (backend: Backend, kind: "ref" | "mongo") => Promise<unknown>): void {
  it(title, async () => {
    const expected = await scenario(new InMemoryBackend(), "ref");
    const actual = await scenario(mongoBackend(await m.db()), "mongo");
    console.log(title, "\n  reference:", JSON.stringify(expected), "\n  mongo:    ", JSON.stringify(actual));
    expect(actual).toEqual(expected);
  }, 60_000);
}

/** Run scenario on the reference and on Mongo (identity/options given); assert Mongo gives the reference's answer. */
export function parityWith(m: ReturnType<typeof useMongo>, title: string, make: (db: Db) => Backend, scenario: (backend: Backend) => Promise<unknown>, timeout = 60_000): void {
  it(title, async () => {
    const expected = await scenario(new InMemoryBackend());
    const actual = await scenario(make(await m.db()));
    console.log(title, "\n  reference:", JSON.stringify(expected), "\n  mongo:    ", JSON.stringify(actual));
    expect(actual).toEqual(expected);
  }, timeout);
}
