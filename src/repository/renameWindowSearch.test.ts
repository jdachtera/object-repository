/**
 * While a field is being renamed, an older build writes only its old name (`mirror.ts`). What an index keeps
 * of the new one is out of date then: the engine's text index, and the word list a `portable` one keeps.
 * `search()` has to answer as filters do, from the old name, and a patch has to compute from it.
 */
import { describe, expect } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager, type IndexDecl } from "./RepositoryManager.js";
import { set } from "./patch.js";
import { wordListName } from "./derived.js";
import { embedded, integer, text } from "../properties/factories.js";
import { concat, eq, field } from "../expressions/index.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("rws_");

/** The build before the rename of `name` to `fullName` and of `meta` to `info`. It knows no index. */
const older = (backend: Backend) =>
  new RepositoryManager({ backend }).define({ name: "rws_people", properties: { title: text(), name: text(), meta: embedded<{ note?: string; n?: number }>(), year: integer() } });

/** The build that renames them, its window open. */
async function newer(backend: Backend, portable: boolean) {
  const orm = new RepositoryManager({ backend, schema: { schemaVersion: 2, minSupportedSchemaVersion: 1 } });
  const index = (name: string, fields: string[]): IndexDecl => ({ name, fields, text: true, ...(portable ? { portable: true } : {}) });
  const people = orm.define({
    name: "rws_people",
    properties: {
      title: text(),
      fullName: text(),
      name: text({ deprecatedSince: 2, mirrors: "fullName" }),
      info: embedded<{ note?: string; n?: number }>(),
      meta: embedded<{ note?: string; n?: number }>({ deprecatedSince: 2, mirrors: "info" }),
      year: integer()
    },
    // (A path isn't a column: an index over one is only ever a portable one. And Mongo has one text index.)
    indexes: portable ? [index("words", ["title", "fullName", "info.note"])] : [index("words", ["title", "fullName"])]
  });
  await orm.ready();
  return people;
}

type People = Awaited<ReturnType<typeof newer>>;

/** The records a search for `word` finds: through the index, and without it. */
async function hits(people: People, word: string, fields = ["title", "fullName"]) {
  const found = async (index?: string) => (await people.all().search(word, { fields, index })).map((hit) => hit.record.uuid).sort();
  return { indexed: await found("words"), plain: await found() };
}

for (const portable of [false, true]) {
  describe(`a text index over a field being renamed${portable ? ", portable" : ""}`, () => {
    onEveryEngine(engines, "is searched by what the older build last wrote", async (backend) => {
      const before = older(backend);
      await before.create({ uuid: "a", title: "soup", name: "ann" });
      const people = await newer(backend, portable);
      // Not copied yet: only the old name holds a value.
      expect(await hits(people, "ann")).toEqual({ indexed: ["a"], plain: ["a"] });
      await people.create({ uuid: "b", title: "bread", fullName: "bob" });
      await before.patch("b", { name: "zoe" });
      expect(await hits(people, "zoe")).toEqual({ indexed: ["b"], plain: ["b"] });
      expect(await hits(people, "bob")).toEqual({ indexed: [], plain: [] });
      expect(await hits(people, "bread zoe")).toEqual({ indexed: ["b"], plain: ["b"] });
      return [await hits(people, "zoe -bread"), await hits(people, "soup")];
    });
  });
}

describe("a patch while a field is being renamed", () => {
  onEveryEngine(engines, "computes from the old name, and leaves a word list as its own field's", async (backend) => {
    const people = await newer(backend, true);
    const before = older(backend);
    await people.create({ uuid: "a", title: "one", fullName: "ann", info: { note: "tall", n: 1 } });
    await before.patch("a", { name: "zoe", meta: { note: "short", n: 5 } });
    await people.patch("a", { title: "two" });
    await people.patch("a", { fullName: set(concat(field("fullName"), " b")), "info.n": 6 } as never);
    const [row] = await backend.query({ model: "rws_people", where: { type: "all" }, order: [], paging: { start: 0 } }, {} as never);
    expect(row![wordListName("title")]).toEqual(["", "two"]);
    expect(row![wordListName("fullName")]).toEqual(["", "b", "zoe"]);
    const person = (await (await newer(backend, true)).get("a"))!;
    expect([person.fullName, person.info]).toEqual(["zoe b", { note: "short", n: 6 }]);
    // A path into the renamed value reads the old one, in a filter and in a search.
    expect(await people.all().filter(eq("info.note", "short")).count()).toBe(1);
    expect(await hits(people, "short", ["info.note"])).toEqual({ indexed: ["a"], plain: ["a"] });
    return [person.name, person.title];
  });
});
