/**
 * A layer below may store something else than was saved: a `beforeSave` hook strips markup, a server normalizes a
 * value. The saved instance takes what was stored, or it would go on showing, and at its next save write back, what
 * never was; an edit made to it since `save()` stays an edit.
 */
import { describe, it, expect } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { array, embedded, integer, relationToOne, text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { multiWriteBackend } from "../backends/decorators/MultiWriteBackend.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { JsonObject, JsonValue } from "../core/types.js";

const engines = useEngines("nrm_");

const strip = (value: JsonValue): JsonValue =>
  typeof value === "string"
    ? value.replace(/<[^>]*>/g, "")
    : Array.isArray(value)
      ? value.map(strip)
      : value && typeof value === "object"
        ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, strip(item)]))
        : value;

/** Strips markup from every value, whatever it is in, in place; an empty title is none. */
const stripping = (store: Backend) =>
  new HooksBackend(store, {
    beforeSave: (_model, record) => {
      for (const [key, value] of Object.entries(record)) record[key] = strip(value as JsonValue);
      if (record.title === "") delete record.title;
    }
  });

function define(orm: RepositoryManager) {
  orm.define({ name: "nrm_part", properties: { name: text(), n: integer() } });
  return orm.define({
    name: "nrm_doc",
    properties: { title: text(), n: integer(), tags: array<string>(), meta: embedded<{ note: string; deep: string[] }>(), part: relationToOne<{ uuid: string; name: string; n: number }>({ model: "nrm_part", storage: "embed" }) }
  });
}

/** Runs the scenario over `backend`, whose `save` normalizes; `store` is where it ends up. */
async function scenario(backend: Backend, store: Backend) {
  const orm = new RepositoryManager({ backend });
  const docs = define(orm);
  await orm.ready();
  const stored = async (uuid = "d") => (await store.query({ model: "nrm_doc", where: eq("uuid", uuid).serialize(), order: [], paging: { start: 0 } }, SYSTEM_CONTEXT))[0] as JsonObject;

  // A new record.
  const doc = docs.createInstance({ uuid: "d", title: "<b>one</b>", n: 1, tags: ["<i>x</i>"], meta: { note: "<i>m</i>", deep: ["<i>y</i>"] }, part: { uuid: "p", name: "<i>p</i>", n: 1 } });
  await docs.save(doc).persist();
  expect(doc).toEqual({ uuid: "d", title: "one", n: 1, tags: ["x"], meta: { note: "m", deep: ["y"] }, part: { uuid: "p", name: "p", n: 1 } });
  expect(await docs.get("d")).toBe(doc);

  // One that is stored: each kind of value, assigned or edited in place.
  doc.title = "<b>two</b>";
  doc.tags.push("<i>z</i>");
  doc.meta.deep.push("<i>w</i>");
  doc.part!.name = "<i>q</i>";
  await docs.save(doc).persist();
  expect(doc).toEqual({ uuid: "d", title: "two", n: 1, tags: ["x", "z"], meta: { note: "m", deep: ["y", "w"] }, part: { uuid: "p", name: "q", n: 1 } });
  expect(await docs.get("d")).toBe(doc);

  // There is nothing of it left to save.
  const saves: unknown[] = [];
  const save = store.save.bind(store);
  store.save = (model, record, ctx, dirty, insert) => (saves.push(dirty ?? "whole"), save(model, record, ctx, dirty, insert));
  await docs.save(doc).persist();
  expect(saves).toEqual([]);

  // Edited again after `save()`, before and while it is flushed: that stays an edit, and the rest is taken.
  doc.title = "<b>three</b>";
  doc.tags = ["<i>a</i>"];
  docs.save(doc);
  doc.title = "four";
  const flushing = docs.persist();
  doc.n = 4;
  await flushing;
  expect(doc).toMatchObject({ title: "four", n: 4, tags: ["a"] });
  expect(await stored()).toMatchObject({ title: "three", n: 1, tags: ["a"] });
  await docs.save(doc).persist();
  expect(saves.at(-1)).toEqual(["title", "n"]);
  expect(await stored()).toMatchObject({ title: "four", n: 4, tags: ["a"] });

  // Cleared below.
  doc.title = "<br>";
  await docs.save(doc).persist();
  expect("title" in doc).toBe(false);

  // By create(), by an insert that gave way, and in a transaction.
  const { instance } = await docs.create({ uuid: "e", title: "<b>new</b>" });
  expect(instance.title).toBe("new");
  expect(await docs.create({ uuid: "e", title: "<b>late</b>" }, { onConflict: "ignore" })).toMatchObject({ inserted: false });
  expect((await docs.get("e"))!.title).toBe("new");
  docs.queueCreate({ uuid: "e", title: "<b>late</b>" }, { onConflict: "ignore" });
  await docs.persist();
  expect((await docs.get("e"))!.title).toBe("new");
  await orm.transaction(async () => {
    doc.title = "<b>in it</b>";
    docs.save(doc);
  });
  expect(doc.title).toBe("in it");
  return stored();
}

describe("a saved instance takes what was stored for it", () => {
  onEveryEngine(engines, "below a hook", async (store) => scenario(stripping(store), store));

  it("on a server, whose clients see only its answer", async () => {
    const store = new InMemoryBackend();
    const served = stripping(store);
    const orm = new RepositoryManager({ backend: served });
    define(orm);
    const adapter = new BackendAdapter({ backend: served, models: orm });
    await scenario(new RemoteBackend(new InProcessTransport(adapter), served.capabilities), store);
  });

  it("where another writer has changed it again by the time the save is through", async () => {
    // The primary's change feed is told long before a slow secondary is done.
    const primary = new InMemoryBackend();
    const secondary = new InMemoryBackend();
    let arrive = () => {};
    const slow: Backend = Object.assign(Object.create(secondary) as InMemoryBackend, {
      persist: async (ctx: typeof SYSTEM_CONTEXT) => {
        await new Promise<void>((resolve) => (arrive = resolve));
        return secondary.persist(ctx);
      }
    });
    const orm = new RepositoryManager({ backend: multiWriteBackend({ primary: stripping(primary), secondaries: [slow] }) });
    const docs = define(orm);
    const doc = docs.createInstance({ uuid: "d", title: "one", n: 1 });
    const save = async (during: () => Promise<unknown>) => {
      const flushing = docs.save(doc).persist();
      await new Promise((resolve) => setTimeout(resolve, 1));
      await during();
      arrive();
      await flushing;
    };
    await save(async () => {});
    doc.title = "<b>two</b>";
    await save(() => primary.patchMany("nrm_doc", eq("uuid", "d").serialize(), { title: { kind: "set", value: "theirs" } }, SYSTEM_CONTEXT));
    expect(doc.title).toBe("theirs");
  });
});
