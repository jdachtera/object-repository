/**
 * An array, embedded or custom-codec value is edited in place (`tags.push(…)`, `meta.note = …`), not
 * assigned. The write baseline must not share it with the instance: the edit would then compare as
 * unchanged, and an engine that writes only the changed fields would drop it without a word.
 */
import { describe, it, expect } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager, type IndexDecl } from "./RepositoryManager.js";
import { defineFactory } from "./factory.js";
import { array, embedded, integer, scalar, text, relationToOne } from "../properties/factories.js";
import { anySchema } from "../properties/schema.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import type { Backend } from "../core/Backend.js";
import type { JsonValue } from "../core/types.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const engines = useEngines("ipe_");

type Meta = { note?: string; deep?: { list: number[] } };
type Part = { sizes: number[] };

const properties = () => ({
  title: text(),
  n: integer(),
  tags: array<string>(),
  meta: embedded<Meta>(),
  part: scalar<Part, JsonValue>(anySchema() as never, { encode: (value) => value as unknown as JsonValue, decode: (stored) => stored as unknown as Part })
});

/** A repository of its own (identity map and baselines) over `backend`. */
function open(backend: Backend, options: { indexes?: IndexDecl[]; timestamps?: boolean; readThrough?: boolean } = {}) {
  const orm = new RepositoryManager({ backend, readThrough: options.readThrough });
  return { orm, docs: orm.define({ name: "ipe_docs", properties: properties(), indexes: options.indexes, timestamps: options.timestamps as false | undefined }) };
}

const seed = { uuid: "r", title: "one", n: 1, tags: ["x"], meta: { note: "first", deep: { list: [1] } }, part: { sizes: [1] } };

/** What the store holds, read by a repository that has seen nothing before. */
async function stored(backend: Backend) {
  const { docs } = open(backend);
  const doc = (await docs.get("r"))!;
  docs.dispose();
  return { title: doc.title, n: doc.n, tags: doc.tags, meta: doc.meta, part: doc.part };
}

const portable: IndexDecl[] = [{ name: "words", fields: ["title", "meta.note"], text: true, portable: true }];

describe("a value edited in place is saved", () => {
  for (const [variant, options] of [
    ["alone", {}],
    ["with timestamps", { timestamps: true }],
    ["with a portable index over it", { indexes: portable }]
  ] as const) {
    onEveryEngine(engines, `created or loaded, ${variant}`, async (backend) => {
      const out: unknown[] = [];
      const first = open(backend, options);
      const { instance } = await first.docs.create(structuredClone(seed));
      instance.tags.push("y");
      await first.docs.save(instance).persist();
      out.push(await stored(backend));

      const second = open(backend, options);
      const doc = (await second.docs.get("r"))!;
      doc.meta.note = "second";
      await second.docs.save(doc).persist();
      out.push(await stored(backend));

      doc.meta.deep!.list.push(2);
      doc.part.sizes.push(2);
      doc.title = "two"; // another field changing in the same save must not hide them
      await second.docs.save(doc).persist();
      out.push(await stored(backend));
      if (options === undefined) return out;
      const found = await second.docs.all().search("second", { fields: ["title", "meta.note"], ...("indexes" in options ? { index: "words" } : {}) });
      out.push(found.map((hit) => hit.record.uuid));
      return out;
    });
  }

  onEveryEngine(engines, "after a patch, a query, a refresh and a transaction", async (backend) => {
    const { orm, docs } = open(backend, { timestamps: true });
    const { instance } = await docs.create(structuredClone(seed));
    await docs.patch("r", { title: "patched", meta: { note: "patched" } });
    instance.meta.note = "edited";
    await docs.save(instance).persist();
    const out = [await stored(backend)];

    const [listed] = await docs.all().list();
    listed!.tags.push("listed");
    await docs.save(listed!).persist();
    out.push(await stored(backend));

    await orm.transaction(async (tx) => {
      const scoped = tx.repository<typeof docs>("ipe_docs");
      const doc = (await scoped.get("r"))!;
      doc.tags.push("in a transaction");
      scoped.save(doc);
      await scoped.persist();
      doc.tags.push("twice");
      scoped.save(doc);
    });
    out.push(await stored(backend));

    const again = (await docs.get("r"))!;
    again.tags.push("after it");
    await docs.save(again).persist();
    out.push(await stored(backend));
    return out;
  });

  onEveryEngine(engines, "a read through keeps an edit that isn't saved yet", async (backend) => {
    const { docs } = open(backend, { readThrough: true });
    await docs.create(structuredClone(seed));
    const doc = (await docs.get("r"))!;
    doc.tags.push("mine");
    const other = open(backend);
    await other.docs.patch("r", { n: 2 });
    const again = (await docs.get("r"))!;
    const seen = { same: again === doc, tags: [...again.tags], n: again.n };
    await docs.save(again).persist();
    return [seen, await stored(backend)];
  });

  onEveryEngine(engines, "inside an embedded relation", async (backend) => {
    const define = () => {
      const orm = new RepositoryManager({ backend });
      orm.define({ name: "ipe_address", properties: { street: text(), lines: array<string>() } });
      return orm.define({ name: "ipe_person", properties: { name: text(), n: integer(), address: relationToOne<{ uuid: string; street: string; lines: string[] }>({ model: "ipe_address", storage: "embed" }) } });
    };
    const people = define();
    await people.create({ uuid: "p", name: "Ann", n: 1, address: { uuid: "a", street: "s", lines: ["1"] } } as never);
    const again = define();
    const person = (await again.get("p"))!;
    person.address!.lines.push("2");
    person.n = 2;
    await again.save(person).persist();
    const read = (await define().get("p"))!;
    return { n: read.n, lines: read.address!.lines };
  });
});

describe("a value edited in place belongs to its instance alone", () => {
  it("is stored as it was at save(), and what is changed after that by the next save", async () => {
    for (const backend of [new InMemoryBackend(), new SQLiteBackend(new DatabaseSync(":memory:"))]) {
      const { docs } = open(backend);
      const { instance } = await docs.create(structuredClone(seed));
      instance.n = 2;
      instance.tags.push("saved");
      docs.save(instance);
      instance.tags.push("later");
      await docs.persist();
      expect((await stored(backend)).tags).toEqual(["x", "saved"]);
      instance.n = 3;
      await docs.save(instance).persist();
      expect((await stored(backend)).tags).toEqual(["x", "saved", "later"]);
    }
  });

  it("isn't seen by another repository over the store", async () => {
    const backend = new InMemoryBackend();
    const [a, b] = [open(backend), open(backend)];
    await a.docs.create(structuredClone(seed));
    const mine = (await a.docs.get("r"))!;
    const theirs = (await b.docs.get("r"))!;
    await a.docs.patch("r", { tags: ["both"], meta: { note: "both" } }); // reaches each by the same change event
    mine.tags.push("mine");
    mine.meta.note = "mine";
    expect(theirs.tags).toEqual(["both"]);
    expect(theirs.meta).toEqual({ note: "both" });
  });

  it("isn't shared between records that took the same default", async () => {
    const orm = new RepositoryManager({ backend: new InMemoryBackend() });
    const docs = orm.define({ name: "ipe_defaults", properties: { tags: array<string>({ default: [] }), meta: embedded<Meta>({ default: { deep: { list: [] } } }) } });
    const [a, b] = [docs.createInstance(), docs.createInstance()];
    a.tags.push("a");
    a.meta.deep!.list.push(1);
    expect([b.tags, b.meta]).toEqual([[], { deep: { list: [] } }]);
    expect(docs.createInstance().tags).toEqual([]);
  });

  it("isn't shared between records a factory built from one literal", async () => {
    const { docs } = open(new InMemoryBackend());
    const factory = defineFactory(docs, { defaults: { tags: ["base"] } });
    const [a, b] = await factory.createMany(2, { meta: { deep: { list: [1] } } });
    a!.tags.push("a");
    a!.meta.deep!.list.push(2);
    await docs.save(a!).save(b!).persist();
    expect([b!.tags, b!.meta]).toEqual([["base"], { deep: { list: [1] } }]);
  });
});
