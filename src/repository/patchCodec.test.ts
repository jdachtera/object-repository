/**
 * `patch` / conditional `patch` / `patchWhere` must store a `set` value in the property's *stored*
 * form — through its codec — exactly like `create`/`save`/`upsert` do. Regression: a raw `set` on a
 * `json()` field stored the object itself (the next read threw `"[object Object]" is not valid JSON`),
 * and a `date()` field was stored as an ISO string instead of epoch ms (so it no longer compared with
 * values `create` wrote). Runs on every backend: native SQL, D1, and the read-modify-write fallbacks.
 */
import { describe, it, expect } from "vitest";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { RepositoryManager } from "./RepositoryManager.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import { D1Backend, type D1Database, type D1PreparedStatement } from "../backends/sqlite/D1Backend.js";
import { set, inc } from "./patch.js";
import { eq, gte } from "../expressions/index.js";
import { text, json, date, integer } from "../properties/factories.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
type Db = InstanceType<typeof DatabaseSync>;

/** Minimal async D1 over node:sqlite (same shape as the one in d1Backend.test.ts). */
class FakeD1 implements D1Database {
  constructor(private readonly db: Db) {}
  prepare(sql: string): D1PreparedStatement {
    const db = this.db;
    let params: unknown[] = [];
    const stmt: D1PreparedStatement = {
      bind: (...p: unknown[]) => ((params = p), stmt),
      all: async <T>() => ({ results: db.prepare(sql).all(...(params as never[])) as T[] }),
      run: async () => ({ success: true, meta: { changes: Number(db.prepare(sql).run(...(params as never[])).changes) } })
    } as D1PreparedStatement;
    return stmt;
  }
  async batch(statements: D1PreparedStatement[]): Promise<unknown[]> {
    this.db.exec("BEGIN");
    try {
      const out: unknown[] = [];
      for (const s of statements) out.push(await s.run());
      this.db.exec("COMMIT");
      return out;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  async exec(sql: string): Promise<unknown> {
    this.db.exec(sql);
    return { count: 0 };
  }
}

let idb = 0;
const backends: [string, () => Backend][] = [
  ["InMemoryBackend", () => new InMemoryBackend()],
  ["SQLiteBackend", () => new SQLiteBackend(new DatabaseSync(":memory:"))],
  ["D1Backend", () => new D1Backend(new FakeD1(new DatabaseSync(":memory:")))],
  ["IndexedDBBackend", () => new IndexedDBBackend({ factory: new IDBFactory(), keyRange: IDBKeyRange, name: `patch-codec-${idb++}` })]
];

const T0 = new Date("2026-01-01T00:00:00.000Z");
const T1 = new Date("2026-06-15T12:30:00.000Z");

for (const [name, makeBackend] of backends) {
  describe(`patch() encodes set values through the property codec on ${name}`, () => {
    async function setup() {
      const orm = new RepositoryManager({ backend: makeBackend() });
      const posts = orm.define({
        name: "Post",
        properties: { title: text(), meta: json<{ a: number; tags?: string[] }>(), at: date(), n: integer() }
      });
      const post = posts.createInstance({ title: "t0", meta: { a: 0 }, at: T0, n: 0 });
      posts.save(post);
      await posts.persist();
      return { orm, posts, uuid: post.uuid };
    }

    /** Re-read after the patch (patch drops the cached instance, so this decodes the stored row). */
    async function expectRoundTrip(posts: Awaited<ReturnType<typeof setup>>["posts"], uuid: string) {
      const got = await posts.get(uuid);
      expect(got!.title).toBe("t1");
      expect(got!.meta).toEqual({ a: 1, tags: ["x"] });
      expect(got!.at).toBeInstanceOf(Date);
      expect(got!.at.getTime()).toBe(T1.getTime());
      // Stored as epoch ms like `create` writes it: a filter on the epoch value still matches.
      expect(await posts.all().filter(eq("at", T1.getTime())).count()).toBe(1);
      expect(await posts.all().filter(gte("at", T0.getTime())).count()).toBe(1);
    }

    it("plain patch round-trips text, json and date", async () => {
      const { posts, uuid } = await setup();
      const returned = await posts.patch(uuid, { title: "t1", meta: { a: 1, tags: ["x"] }, at: T1 });
      expect(returned!.meta).toEqual({ a: 1, tags: ["x"] });
      await expectRoundTrip(posts, uuid);
    });

    it("explicit set() ops are encoded too, and numeric ops are left alone", async () => {
      const { posts, uuid } = await setup();
      await posts.patch(uuid, { title: set("t1"), meta: set({ a: 1, tags: ["x"] }), at: set(T1 as never), n: inc(5) });
      await expectRoundTrip(posts, uuid);
      expect((await posts.get(uuid))!.n).toBe(5);
    });

    it("conditional patch (where) round-trips", async () => {
      const { posts, uuid } = await setup();
      expect(await posts.patch(uuid, { title: "nope", meta: { a: 9 } }, { where: eq("title", "other") })).toBeNull();
      const updated = await posts.patch(uuid, { title: "t1", meta: { a: 1, tags: ["x"] }, at: T1 }, { where: eq("title", "t0") });
      expect(updated).not.toBeNull();
      await expectRoundTrip(posts, uuid);
    });

    it("patchWhere (patchMany) round-trips", async () => {
      const { posts, uuid } = await setup();
      const changed = await posts.patchWhere(eq("title", "t0"), { title: "t1", meta: { a: 1, tags: ["x"] }, at: T1 });
      expect(changed).toBe(1);
      await expectRoundTrip(posts, uuid);
    });

    it("validates a set value like create does", async () => {
      const { posts, uuid } = await setup();
      await expect(posts.patch(uuid, { at: "not a date" as never })).rejects.toThrow();
    });
  });
}
