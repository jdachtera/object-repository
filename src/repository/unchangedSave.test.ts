/**
 * A save of an instance that was loaded and in which nothing changed has nothing to store. Written all the same,
 * it would put back what others have changed since, or a record they have removed. What counts as a change is told
 * from the record last read (`Repository.changedFields`), so every kind of property is held to it here, both
 * ways: none of them changes by being read, and each edit is seen.
 */
import { describe, it, expect } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { array, bigint, boolean, date, decimal, embedded, float, integer, json, nullable, relationToMany, relationToOne, scalar, text, vector } from "../properties/factories.js";
import { anySchema } from "../properties/schema.js";
import { eq } from "../expressions/builders.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { JsonObject, JsonValue } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const engines = useEngines("ucs_");

type Inner = { uuid: string; zz: string; b: string; own?: number | null };
type Part = { uuid: string; zeta: string; a: number; when: Date; note?: string | null; tags: string[]; inner: Inner };
type Tag = { uuid: string; name: string };

function define(orm: RepositoryManager, timestamps = false) {
  orm.define({ name: "ucs_inner", properties: { zz: text(), b: text(), own: nullable(integer()) } });
  orm.define({
    name: "ucs_part",
    properties: { zeta: text(), a: integer(), when: date(), note: nullable(text()), tags: array<string>(), inner: relationToOne<Inner>({ model: "ucs_inner", storage: "embed" }) }
  });
  const tags = orm.define({ name: "ucs_tag", properties: { name: text() }, softDelete: true });
  const docs = orm.define({
    name: "ucs_doc",
    timestamps: timestamps as false,
    properties: {
      title: text(),
      count: integer(),
      ratio: float(),
      flag: boolean(),
      at: date(),
      data: json<{ z: number; a: { q: number[] } }>(),
      list: array<JsonValue>(),
      meta: embedded<{ zeta: number; a: { yy: number[]; b: number } }>(),
      big: bigint(),
      money: decimal({ scale: 2 }),
      vec: vector({ dimensions: 2 }),
      opt: nullable(text()),
      note: text(),
      own: scalar<{ z: number; a: number[] }, JsonValue>(anySchema() as never, { encode: (value) => value as never, decode: (stored) => stored as never }),
      part: relationToOne<Part>({ model: "ucs_part", storage: "embed" }),
      parts: relationToMany<Part>({ model: "ucs_part", storage: "embed" }),
      tag: relationToOne<Tag>({ model: "ucs_tag" }),
      tags: relationToMany<Tag>({ model: "ucs_tag" })
    }
  });
  return { orm, docs, tags };
}

/** A process of its own over `backend`: an identity map and baselines that have seen nothing. */
const open = (backend: Backend, timestamps = false) => define(new RepositoryManager({ backend }), timestamps);

const part = (uuid: string): Part => ({ uuid, zeta: "z", a: 1, when: new Date(5), tags: ["x"], inner: { uuid: `${uuid}-i`, zz: "z", b: "b" } });

async function seed(backend: Backend) {
  const { orm, docs, tags } = open(backend);
  await orm.ready();
  const [t1, t2] = ["t1", "t2"].map((uuid) => tags.createInstance({ uuid, name: uuid }));
  tags.save(t1!).save(t2!);
  docs.save(
    docs.createInstance({
      uuid: "d",
      title: "one",
      count: 1,
      ratio: 0.1,
      flag: true,
      at: new Date(1000),
      data: { z: 1, a: { q: [1] } },
      list: [1, { zeta: 1, a: 2 }],
      meta: { zeta: 1, a: { yy: [1], b: 2 } },
      big: 9007199254740991n,
      money: "12.30",
      vec: [0.1, 0.25],
      own: { z: 1, a: [1] },
      part: part("p"),
      parts: [part("p1"), part("p2")],
      tag: t1,
      tags: [t1!, t2!]
    } as never)
  );
  await docs.persist();
}

/** The saves queued on `backend` from here on: which record, and the fields said to have changed. */
function recorded(backend: Backend): unknown[] {
  const calls: unknown[] = [];
  const save = backend.save.bind(backend);
  backend.save = (model, record, ctx, dirty, insert) => {
    calls.push([model, record.uuid, dirty ?? "whole"]);
    save(model, record, ctx, dirty, insert);
  };
  return calls;
}

const row = async (backend: Backend, model = "ucs_doc", uuid = "d"): Promise<JsonObject | undefined> =>
  (await backend.query({ model, where: eq("uuid", uuid).serialize(), order: [], paging: { start: 0 } }, SYSTEM_CONTEXT))[0];

/** Edits of a loaded document, each of one field, in place where its value can be. */
const EDITS: Record<string, (doc: Record<string, any>) => void> = {
  title: (doc) => (doc.title = "two"),
  count: (doc) => (doc.count = 2),
  ratio: (doc) => (doc.ratio = 0.3),
  flag: (doc) => (doc.flag = false),
  at: (doc) => doc.at.setTime(2000),
  data: (doc) => doc.data.a.q.push(2),
  list: (doc) => (doc.list[1].a = 3),
  meta: (doc) => doc.meta.a.yy.push(2),
  big: (doc) => (doc.big += -1n),
  money: (doc) => (doc.money = "12.31"),
  vec: (doc) => (doc.vec[1] = 0.5),
  opt: (doc) => (doc.opt = "set"),
  note: (doc) => (doc.note = "set"),
  own: (doc) => doc.own.a.push(2),
  part: (doc) => (doc.part.inner.own = 1),
  parts: (doc) => doc.parts[1].when.setTime(6),
  tag: (doc) => (doc.tag = doc.tags[1]),
  tags: (doc) => doc.tags.pop()
};

describe("a save of a loaded instance", () => {
  onEveryEngine(engines, "stores nothing while nothing in it has changed, and each change of it", async (backend) => {
    await seed(backend);
    const calls = recorded(backend);
    const reader = open(backend);
    const doc = (await reader.docs.get("d"))!;
    const other = open(backend);
    await other.docs.patch("d", { title: "theirs" });
    // (The feed tells `reader` of a patch made over the same backend object; the store is then behind its back.)
    await reader.docs.save(doc).persist();
    const out: unknown[] = [[...calls], (await row(backend))!.title];

    for (const [field, edit] of Object.entries(EDITS)) {
      calls.length = 0;
      const { docs } = open(backend);
      const loaded = (await docs.get("d"))! as Record<string, any>;
      const before = docs.snapshotBaselines().get("d")!;
      edit(loaded);
      await docs.save(loaded as never).persist();
      const after = (await row(backend))!;
      out.push([field, [...calls], JSON.stringify(after[field] ?? null) !== JSON.stringify(before[field] ?? null)]);
      calls.length = 0;
      await docs.save(loaded as never).persist();
      out.push([...calls]);
    }
    expect(out[0]).toEqual([]);
    expect(out.slice(2)).toEqual(Object.keys(EDITS).flatMap((field) => [[field, [["ucs_doc", "d", [field]]], true], []]));
    return out;
  }, 120_000, { "Postgres (pg-mem)": "pg-mem reads a bigint back rounded" });

  onEveryEngine(engines, "leaves what another process has changed or removed since", async (backend) => {
    await seed(backend);
    // A second process: its writes reach the store without a word to this one.
    const mine = open(quiet(backend));
    const doc = (await mine.docs.get("d"))!;
    const other = open(backend);
    const theirs = (await other.docs.get("d"))!;
    theirs.title = "theirs";
    theirs.part!.inner.zz = "theirs";
    await other.docs.save(theirs).persist();
    await mine.docs.save(doc).persist();
    const kept = (await row(backend))!;
    const out: unknown[] = [kept.title, (kept.part as JsonObject).inner];
    // Saved for a change of its own, it leaves the rest too, where a store writes single fields.
    await other.docs.remove(theirs).persist();
    await mine.docs.save(doc).persist();
    out.push((await row(backend)) ?? "removed");
    expect(out).toEqual(["theirs", expect.objectContaining({ zz: "theirs" }), "removed"]);
    return [out[0], (out[1] as JsonObject).zz, out[2]];
  }, 120_000, { "Postgres (pg-mem)": "pg-mem reads a bigint back rounded" });

  onEveryEngine(engines, "brings a record another process has removed back whole, for a change of its own", async (backend) => {
    await seed(backend);
    const mine = open(quiet(backend));
    const doc = (await mine.docs.get("d"))!;
    const before = (await row(backend))!;
    const other = open(backend);
    await other.docs.remove((await other.docs.get("d"))!).persist();
    doc.title = "mine";
    doc.note = undefined as never;
    await mine.docs.save(doc).persist();
    const after = (await row(backend))!;
    const bare = (record: JsonObject) => JSON.parse(JSON.stringify(record, (_name, value: unknown) => (value === null ? undefined : value))) as JsonObject;
    expect(bare(after)).toEqual(bare({ ...before, title: "mine" }));
    return [after.title, after.count, after.money, (after.part as JsonObject).zeta];
  }, 120_000, { "Postgres (pg-mem)": "pg-mem reads a bigint back rounded" });

  onEveryEngine(engines, "stamps `updatedAt`, and only that, on a model with timestamps", async (backend) => {
    const mine = open(quiet(backend), true);
    await mine.orm.ready();
    const doc = mine.docs.createInstance({ uuid: "d", title: "one", count: 1 });
    await mine.docs.save(doc).persist();
    const calls = recorded(backend);
    await new Promise((resolve) => setTimeout(resolve, 3));
    await mine.docs.save(doc).persist();
    expect(calls).toEqual([["ucs_doc", "d", ["updatedAt"]]]);
    return calls;
  });

  onEveryEngine(engines, "goes back to the stored value after another save of it", async (backend) => {
    const { orm, docs } = open(backend);
    await orm.ready();
    const doc = docs.createInstance({ uuid: "d", title: "one", count: 1 });
    await docs.save(doc).persist();
    const titles: unknown[] = [];
    const store = async () => titles.push([(await row(backend))!.title, (await row(backend))!.count, doc.title]);

    // Queued, and not persisted yet.
    doc.title = "two";
    docs.save(doc);
    doc.title = "one";
    await docs.save(doc).persist();
    await store();

    // The same with another field changed in between.
    doc.title = "two";
    docs.save(doc);
    doc.title = "one";
    doc.count = 2;
    await docs.save(doc).persist();
    await store();

    // Its flush under way.
    doc.title = "two";
    const flushing = docs.save(doc).persist();
    doc.title = "one";
    docs.save(doc);
    await flushing;
    await docs.persist();
    await store();

    // In a transaction, where persist() may only hold it.
    await orm.transaction(async (tx) => {
      const scoped = tx.repository<typeof docs>("ucs_doc");
      const mine = (await scoped.get("d"))!;
      mine.title = "two";
      await scoped.save(mine).persist();
      mine.title = "one";
      await scoped.save(mine).persist();
    });
    await store();
    await orm.transaction(async (tx) => {
      doc.title = "two";
      docs.save(doc);
      await tx.repository("ucs_doc").persist();
      doc.title = "one";
      docs.save(doc);
    });
    await store();
    return titles;
  });

  onEveryEngine(engines, "a related record it cascades to included", async (backend) => {
    const app = (over: Backend) => {
      const orm = new RepositoryManager({ backend: over });
      type Post = { uuid: string; title: string; author: Author | null };
      type Author = { uuid: string; name: string; posts: Post[] };
      const authors = orm.define({ name: "ucs_author", properties: { name: text(), posts: relationToMany<Post>({ model: "ucs_post", remoteProperty: "author" }) } });
      const posts = orm.define({ name: "ucs_post", properties: { title: text(), author: relationToOne<Author>({ model: "ucs_author", remoteProperty: "posts" }) } });
      return { orm, authors, posts };
    };
    const first = app(backend);
    await first.orm.ready();
    const ann = first.authors.createInstance({ uuid: "ann", name: "Ann" });
    await first.posts.save(first.posts.createInstance({ uuid: "p", title: "one", author: ann as never })).persist();

    const mine = app(quiet(backend));
    const post = (await mine.posts.get("p"))!;
    await app(backend).authors.patch("ann", { name: "Anna" });
    post.title = "two";
    await mine.posts.save(post).persist();
    const [author, stored] = [await row(backend, "ucs_author", "ann"), await row(backend, "ucs_post", "p")];
    expect([author!.name, author!.posts, stored!.title, stored!.author]).toEqual(["Anna", ["p"], "two", "ann"]);
    return [author!.name, stored!.title];
  });

  onEveryEngine(engines, "keeps its references to records that weren't found", async (backend) => {
    await seed(backend);
    const { tags } = open(backend);
    await tags.remove((await tags.get("t1"))!).persist(); // a soft delete: it may come back
    const calls = recorded(backend);
    const { docs } = open(backend);
    const doc = (await docs.get("d"))!;
    const out: unknown[] = [doc.tag, doc.tags.map((tag) => tag.uuid)];
    await docs.save(doc).persist();
    out.push([...calls]);
    doc.title = "two";
    await docs.save(doc).persist();
    out.push(calls.pop(), (await row(backend))!.tag, (await row(backend))!.tags);
    doc.tags.push((await open(backend).tags.get("t2"))!); // a change of the relation is one
    await docs.save(doc).persist();
    out.push((await row(backend))!.tags);
    expect(out).toEqual([null, ["t2"], [], ["ucs_doc", "d", ["title"]], "t1", ["t1", "t2"], ["t2", "t2"]]);
    return out;
  }, 120_000, { "Postgres (pg-mem)": "pg-mem reads a bigint back rounded" });
});

/** `backend` as another process sees it: the same store, without its change feed but for this one's own writes. */
function quiet(backend: Backend): Backend {
  const listeners = new Set<Parameters<Backend["changes"]>[0]>();
  let own = false;
  backend.changes((event) => own && listeners.forEach((listener) => listener(event)), SYSTEM_CONTEXT);
  return new Proxy(backend, {
    get(target, name) {
      if (name === "changes") return (listener: Parameters<Backend["changes"]>[0]) => (listeners.add(listener), () => listeners.delete(listener));
      const value = Reflect.get(target, name, target) as unknown;
      if (name === "persist") {
        return async (ctx: Parameters<Backend["persist"]>[0]) => {
          own = true;
          try {
            return await target.persist(ctx);
          } finally {
            own = false;
          }
        };
      }
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
}

describe("what the comparison with the record last read must not miss", () => {
  it("a value set back after a flush that failed, or a transaction that rolled back", async () => {
    const backend = new InMemoryBackend();
    const orm = new RepositoryManager({ backend });
    const docs = orm.define({ name: "doc", properties: { slug: text({ unique: true }), n: integer() } });
    const [a, b] = [docs.createInstance({ uuid: "a", slug: "a", n: 1 }), docs.createInstance({ uuid: "b", slug: "b", n: 1 })];
    await docs.save(a).save(b).persist();
    b.slug = "a";
    b.n = 2;
    await expect(docs.save(b).persist()).rejects.toThrow();
    b.slug = "b";
    await docs.save(b).persist();
    expect(await row(backend, "doc", "b")).toEqual({ uuid: "b", slug: "b", n: 2 });

    let patched: typeof b | null = null;
    const failing = orm.transaction(async () => {
      patched = await docs.patch("b", { n: 3 });
      throw new Error("rolled back");
    });
    await expect(failing).rejects.toThrow("rolled back");
    expect(await row(backend, "doc", "b")).toMatchObject({ n: 2 });
    expect(await docs.get("b")).toBe(b);
    // As it is stored, and nothing of the application's to save: so is the instance that the transaction had of its own.
    expect([b.n, patched!.n]).toEqual([2, 2]);
    b.n = 3;
    await docs.save(b).persist();
    expect(await row(backend, "doc", "b")).toMatchObject({ n: 3 });
  });

  it("a write another caller of the backend flushed, or one that never told of it", async () => {
    // Neither the change feed nor persist() says what was stored: a custom backend's shortcoming, not a lost edit.
    const store = new InMemoryBackend();
    const mute: Backend = { ...bound(store), changes: () => () => {}, persist: async (ctx) => (await store.persist(ctx), { saved: [], removed: [] }) };
    for (const backend of [store as Backend, mute]) {
      const docs = new RepositoryManager({ backend }).define({ name: "doc", properties: { title: text() } });
      const doc = docs.createInstance({ uuid: "d", title: "one" });
      docs.save(doc);
      await backend.persist(SYSTEM_CONTEXT); // a second manager's persist, say
      doc.title = "two";
      await docs.save(doc).persist();
      doc.title = "one";
      await docs.save(doc).persist();
      expect(await row(store, "doc")).toMatchObject({ title: "one" });
    }
    const docs = new RepositoryManager({ backend: mute }).define({ name: "doc", properties: { title: text() } });
    const loaded = (await docs.get("d"))!;
    for (const title of ["two", "one", "two"]) {
      loaded.title = title;
      await docs.save(loaded).persist();
      expect(await row(store, "doc")).toMatchObject({ title });
    }
  });

  it("a record soft-deleted by another process, when it is restored here", async () => {
    const db = new DatabaseSync(":memory:");
    const app = () => new RepositoryManager({ backend: new SQLiteBackend(db) }).define({ name: "doc", properties: { title: text() }, softDelete: true });
    const [mine, theirs] = [app(), app()];
    await mine.save(mine.createInstance({ uuid: "d", title: "one" })).persist();
    const doc = (await theirs.get("d"))!;
    doc.title = "theirs";
    await theirs.save(doc).persist();
    await theirs.remove(doc).persist();
    const restored = await mine.restore("d"); // it has the record as it was before
    expect(restored).toMatchObject({ title: "theirs", deletedAt: null });
    expect(await app().get("d")).toMatchObject({ title: "theirs" });
  });

  it("a record saved again right after its removal, or never stored", async () => {
    const backend = new InMemoryBackend();
    const docs = new RepositoryManager({ backend }).define({ name: "doc", properties: { title: text() } });
    const doc = docs.createInstance({ uuid: "d", title: "one" });
    await docs.save(doc).persist();
    await docs.remove(doc).persist();
    await docs.save(doc).persist();
    expect(await row(backend, "doc")).toEqual({ uuid: "d", title: "one" });
    // Saved and removed in one flush: it isn't there.
    const gone = docs.createInstance({ uuid: "e", title: "gone" });
    await docs.save(gone).remove(gone).persist();
    await docs.save(gone).persist();
    expect(await row(backend, "doc", "e")).toEqual({ uuid: "e", title: "gone" });
  });

  it("a field cleared in the store, on an instance another query reads again", async () => {
    const db = new DatabaseSync(":memory:");
    const app = () => new RepositoryManager({ backend: new SQLiteBackend(db) }).define({ name: "doc", properties: { title: text(), note: text(), more: text() } });
    const [mine, theirs] = [app(), app()];
    await mine.save(mine.createInstance({ uuid: "d", title: "one", note: "old" })).persist();
    const doc = (await theirs.get("d"))!;
    (doc as { note?: string }).note = undefined;
    await theirs.save(doc).persist();
    const held = (await mine.get("d"))!;
    held.more = "an edit of a field the store has no value of";
    const [read] = await mine.all().filter(eq("title", "one")).list();
    expect(read).toBe(held);
    expect(read!.note).toBeUndefined();
    await mine.save(read!).persist();
    expect(await app().get("d")).toMatchObject({ title: "one", more: held.more });
    expect((await app().get("d"))!.note).toBeUndefined();
  });
});

/** A backend's methods, bound, as own properties. */
function bound(backend: InMemoryBackend): Backend {
  const names = ["query", "queryUuids", "save", "remove", "persist", "changes", "discardPending", "takePending", "restorePending"] as const;
  return Object.assign({ capabilities: backend.capabilities }, ...names.map((name) => ({ [name]: (backend[name] as (...args: unknown[]) => unknown).bind(backend) }))) as Backend;
}

describe("through a layer that keeps fields of its own", () => {
  for (const mode of [{}, { fieldLevel: true }, { based: true }]) {
    it(`a sync layer is given nothing to push (${Object.keys(mode)[0] ?? "whole records"})`, async () => {
      const server = new InMemorySyncTarget();
      const open = (nodeId: string) => {
        const backend = new SyncBackend({ local: new InMemoryBackend(), remote: server, nodeId, ...mode });
        return { backend, docs: new RepositoryManager({ backend }).define({ name: "doc", properties: { title: text() } }) };
      };
      const [a, b] = [open("A"), open("B")];
      await a.docs.save(a.docs.createInstance({ uuid: "d", title: "one" })).persist();
      for (const { backend } of [a, b]) await backend.reconcile(SYSTEM_CONTEXT);
      const doc = (await a.docs.get("d"))!;
      await b.docs.patch("d", { title: "theirs" });
      await b.backend.reconcile(SYSTEM_CONTEXT);
      await new Promise((resolve) => setTimeout(resolve, 3));
      await a.docs.save(doc).persist(); // made later than theirs, and changes nothing
      for (const { backend } of [a, b, a]) await backend.reconcile(SYSTEM_CONTEXT);
      for (const { docs } of [a, b]) expect((await docs.get("d"))!.title).toBe("theirs");
    });
  }

  it("a policy that hides a field, and what an index keeps of it", async () => {
    const store = new InMemoryBackend();
    const define = (backend: Backend, context = SYSTEM_CONTEXT) =>
      new RepositoryManager({ backend, context }).define({ name: "doc", properties: { title: text(), secret: text() }, indexes: [{ name: "words", fields: ["title", "secret"], text: true, portable: true }] });
    const all = define(store);
    await all.save(all.createInstance({ uuid: "d", title: "one", secret: "hush" })).persist();
    const secured = new PolicyBackend(store, { hide: (_model, ctx) => (ctx.identity ? ["secret"] : null) });
    const mine = define(secured, { identity: { id: "guest" } });
    const doc = (await mine.get("d"))!;
    const calls = recorded(store);
    await mine.save(doc).persist();
    expect(calls).toEqual([]);
    doc.title = "two";
    await mine.save(doc).persist();
    expect(await row(store, "doc")).toMatchObject({ title: "two", secret: "hush", __words_secret: expect.arrayContaining(["hush"]) });
  });

  it("a renamed field's window: its new name is still to be filled", async () => {
    const store = new InMemoryBackend();
    const old = new RepositoryManager({ backend: store }).define({ name: "User", properties: { name: text() } });
    await old.save(old.createInstance({ uuid: "u", name: "Ann" })).persist();
    const now = new RepositoryManager({ backend: store, schema: { schemaVersion: 7, minSupportedSchemaVersion: 5 } }).define({
      name: "User",
      properties: { fullName: text(), age: integer(), name: text({ deprecatedSince: 7, mirrors: "fullName" }) }
    });
    const user = (await now.get("u"))!;
    const calls = recorded(store);
    await now.save(user).persist();
    expect(calls).toEqual([]);
    user.age = 3;
    await now.save(user).persist();
    expect(await row(store, "User", "u")).toEqual({ uuid: "u", name: "Ann", fullName: "Ann", age: 3 });
  });
});
