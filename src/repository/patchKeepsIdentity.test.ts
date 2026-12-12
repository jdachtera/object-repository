/**
 * `patch()` and `patchWhere()` keep the record's one cached instance and bring it up to the patched
 * values (R3).
 *
 * Before the fix they evicted the cached instance before writing, so the write's change event never
 * reached it. Other cached instances still held it through their relations: `posts.get(p).author` kept
 * the old values, and an edit saved through it diffed the patched field as changed and wrote the old
 * value back over the patch. On all seven engines. Now the instance stays in the identity map and takes
 * the committed values through the same three-way merge as any other committed write, which keeps
 * fields edited here and not yet saved.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.ts";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.ts";
import { integer, text, relationToOne } from "../properties/factories.ts";
import { eq } from "../expressions/builders.ts";
import { inc } from "./patch.ts";
import { useEngines, type Engine } from "../testing/engines.testutil.ts";
import type { Backend, ChangeListener } from "../core/Backend.ts";
import type { Model } from "./Repository.ts";

const engines = useEngines("zzpki_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

function define(orm: RepositoryManager) {
  const authors = orm.define({ name: "zzpki_authors", properties: { name: text(), score: integer() } });
  const posts = orm.define({ name: "zzpki_posts", properties: { title: text(), author: relationToOne<Model<typeof authors>>({ model: "zzpki_authors" }) } });
  return { authors, posts };
}

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const { authors, posts } = define(orm);
  await orm.ready();
  const a = authors.createInstance({ uuid: "a1", name: "Ann", score: 1 });
  authors.save(a);
  authors.save(authors.createInstance({ uuid: "a2", name: "Bob", score: 1 }));
  posts.save(posts.createInstance({ uuid: "p1", title: "T", author: a }));
  await authors.persist();
}

/** A fresh manager over `backend`, so every instance comes from the store. */
async function open(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const models = define(orm);
  await orm.ready();
  return models;
}

async function stored(backend: Backend, uuid: string) {
  const row = await define(new RepositoryManager({ backend })).authors.get(uuid);
  return row ? { name: row.name, score: row.score } : null;
}

describe("patch keeps the cached instance and brings it up to date", () => {
  for (const engine of every) {
    describe(engine.name, () => {
      it("an instance reached through a relation takes the patched values, and saving it keeps the patch", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        await seed(backend);
        const { authors, posts } = await open(backend);
        const viaRelation = (await posts.get("p1"))!.author!;
        const patched = await authors.patch("a1", { score: inc(10) });
        expect(patched).toBe(viaRelation);
        expect(viaRelation.score).toBe(11);
        expect((await posts.get("p1"))!.author!.score).toBe(11);
        viaRelation.name = "Renamed";
        authors.save(viaRelation);
        await authors.persist();
        expect(await stored(backend, "a1")).toEqual({ name: "Renamed", score: 11 });
      });

      it("a field edited here and not yet saved keeps the edit; the patched field takes the new value", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        await seed(backend);
        const { authors } = await open(backend);
        const held = (await authors.get("a1"))!;
        held.name = "Edited";
        await authors.patch("a1", { score: inc(1) });
        expect(held.name).toBe("Edited");
        expect(held.score).toBe(2);
        authors.save(held);
        await authors.persist();
        expect(await stored(backend, "a1")).toEqual({ name: "Edited", score: 2 });
      });

      it("patchWhere() brings every cached match up to date", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        await seed(backend);
        const { authors, posts } = await open(backend);
        const viaRelation = (await posts.get("p1"))!.author!;
        const bob = (await authors.get("a2"))!;
        expect(await authors.patchWhere(eq("score", 1), { score: inc(5) })).toBe(2);
        expect(viaRelation.score).toBe(6);
        expect(bob.score).toBe(6);
        expect(await authors.get("a1")).toBe(viaRelation);
        viaRelation.name = "Renamed";
        authors.save(viaRelation);
        await authors.persist();
        expect(await stored(backend, "a1")).toEqual({ name: "Renamed", score: 6 });
      });
    });
  }
});

describe("a change feed that reports after the write resolves", () => {
  it("patch() reads the patched values back instead of serving the old ones", async () => {
    const inner = new InMemoryBackend();
    await seed(inner);
    // Events are held, then delivered late: a remote store's feed.
    const held: Array<() => void> = [];
    const late = new Proxy(inner, {
      get(target, property) {
        if (property === "changes") {
          return (listener: ChangeListener, ctx: never) => inner.changes((event) => void held.push(() => listener(event)), ctx);
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
    });
    const { authors, posts } = await open(late);
    held.length = 0;
    const viaRelation = (await posts.get("p1"))!.author!;
    const patched = await authors.patch("a1", { score: inc(10) });
    expect(patched).toBe(viaRelation);
    expect(viaRelation.score).toBe(11);
    // The late event changes nothing further.
    held.splice(0).forEach((deliver) => deliver());
    expect(viaRelation.score).toBe(11);
    viaRelation.name = "Renamed";
    authors.save(viaRelation);
    await authors.persist();
    expect(await stored(inner, "a1")).toEqual({ name: "Renamed", score: 11 });
  });
});
