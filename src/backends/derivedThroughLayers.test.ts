/**
 * What a portable index keeps of a field (`__words_…`, `__vec_…`) is what the stored field gives, whichever
 * layers a write came through: a hook that changes the record, a policy that hides fields from the
 * writer, a client with an outdated copy or none of the index, a copy into another store.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { derivedFields } from "../repository/derived.js";
import { HooksBackend } from "./decorators/HooksBackend.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { integer, text, vector } from "../properties/factories.js";
import { eq, field, upper } from "../expressions/index.js";
import { set } from "../repository/patch.js";
import { everything } from "../migrations/paging.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import type { Backend, IndexSpec } from "../core/Backend.js";

const engines = useEngines("dl_");
const MODEL = "dl_docs";
const properties = { title: text(), notes: text(), slug: text(), year: integer(), embedding: vector({ dimensions: 3 }) };
const INDEXES: IndexDecl[] = [
  { name: "words", fields: ["title", "notes"], text: true, portable: true },
  { name: "near", fields: ["embedding"], vector: { metric: "cosine", portable: "compact" } }
];
const KEPT = derivedFields([
  { name: "words", fields: [{ path: "title" }, { path: "notes" }], text: true, portable: true },
  { name: "near", fields: [{ path: "embedding" }], vector: { metric: "cosine", dimensions: 3, portable: "compact" } }
] satisfies IndexSpec[]);

const define = (backend: Backend, context = SYSTEM_CONTEXT, indexes: IndexDecl[] | undefined = INDEXES) => {
  const orm = new RepositoryManager({ backend, context });
  return { orm, docs: orm.define({ name: MODEL, properties, indexes }) };
};
type Docs = ReturnType<typeof define>["docs"];

/** The stored records, each holding exactly what its fields give; without the copies. */
async function inStep(store: Backend): Promise<JsonObject[]> {
  const rows = await store.query({ model: MODEL, where: everything(), order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, SYSTEM_CONTEXT);
  for (const row of rows) {
    for (const kept of KEPT) expect([row.uuid, kept.name, row[kept.name] ?? null]).toEqual([row.uuid, kept.name, kept.compute(row)]);
  }
  return rows.map((row) => Object.fromEntries(Object.entries(row).filter(([name, value]) => !name.startsWith("__") && value !== null)) as JsonObject);
}

const found = async (docs: Docs, query: string, field: "title" | "notes" = "title") =>
  (await docs.all().search(query, { fields: [field], index: "words" })).map((hit) => hit.record.uuid).sort();

onEveryEngine(engines, "what a beforeSave hook changes is stored, and what an index keeps of it", async (store) => {
  const seen: string[] = [];
  const hooked = new HooksBackend(store, {
    beforeSave(_model, record) {
      seen.push(...Object.keys(record));
      record.title = String(record.title ?? "").replace(/<[^>]*>/g, "");
      record.slug = String(record.title).toLowerCase().replace(/ /g, "-");
      if (record.year === 1999) record.embedding = "[0,-1,0]";
      if (record.year === 2000) delete record.notes;
    },
    afterSave: (_model, record) => void seen.push(...Object.keys(record))
  });
  const { orm, docs } = define(hooked);
  await orm.ready();
  await docs.create({ uuid: "d1", title: "<b>First</b> page", notes: "kept", year: 1999, embedding: [1, 0, 0] });
  await docs.create({ uuid: "d2", title: "Second", notes: "dropped", year: 2001 });
  const out: unknown[] = [await inStep(store)];

  // A scoped save: only `title` is an edit, the slug is the hook's.
  const held = (await docs.get("d1"))!;
  held.title = "<i>Renamed</i>";
  docs.save(held);
  await docs.persist();
  const other = (await docs.get("d2"))!;
  other.year = 2000;
  docs.save(other);
  await docs.persist();
  out.push(await inStep(store));

  await docs.patch("d1", { title: "<u>Patched</u>" });
  await docs.patchWhere(eq("year", 2000), { title: set(upper(field("title"))) });
  await docs.upsert(eq("title", "Upserted"), { set: { notes: "new" } });
  out.push((await inStep(store)).map(({ uuid, ...row }) => [uuid === "d1" || uuid === "d2" ? uuid : "new", row]).sort());

  const reader = define(hooked).docs; // holds no instance as it was before the hook
  out.push(await found(reader, "patched"), await found(reader, "renamed"), await found(reader, "second"));
  expect(seen.filter((name) => name.startsWith("__"))).toEqual([]);
  return out;
});
