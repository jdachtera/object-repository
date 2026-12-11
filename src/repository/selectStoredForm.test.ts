/**
 * `select()` answers as a filter does. SQLite projects a record as it holds it: an absent field stays
 * absent, not 1970-01-01 or null, and a boolean stays a boolean (V6). A computed field compares a
 * `date()` with epoch ms, and two dates by time, as the same comparison in a filter does (SEL-1).
 * Every engine is compared with the reference.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { boolean, date, embedded, integer, relationToOne, text } from "../properties/factories.js";
import { cmp, field, year } from "../expressions/values.js";
import { eq, lt } from "../expressions/builders.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("rsel_");
const day = (d: number): Date => new Date(Date.UTC(2026, 0, d));
const MID = day(15).getTime();

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const owners = orm.define({ name: "rsel_owners", properties: { name: text() } });
  const items = orm.define({
    name: "rsel_items",
    properties: {
      n: integer(),
      flag: boolean(),
      due: date(),
      due2: date(),
      label: text(),
      doc: embedded<{ s?: string; on?: boolean }>(),
      owner: relationToOne({ model: "rsel_owners" })
    }
  });
  await orm.ready();
  const o1 = owners.createInstance({ uuid: "o1", name: "Ada" });
  owners.save(o1);
  await owners.persist();
  items.save(items.createInstance({ uuid: "i1", n: 1, flag: true, due: day(10), due2: day(20), label: "a", doc: { s: "x", on: true }, owner: o1 }));
  items.save(items.createInstance({ uuid: "i2", n: 2, flag: false, due: day(20), due2: day(20), label: "b", doc: { on: false } }));
  items.save(items.createInstance({ uuid: "i3", n: 3 }));
  await items.persist();
  return { orm, items };
}

const byUuid = <T extends { uuid?: unknown }>(rows: T[]) => [...rows].sort((a, b) => String(a.uuid).localeCompare(String(b.uuid)));

describe("V6 SQLite select() keeps absent fields absent and booleans boolean", () => {
  onEveryEngine(engines, "select plain fields", async (b) => {
    const { items } = await seed(b);
    return byUuid(await items.all().select({ uuid: true, due: true, flag: true, label: true, doc: true }));
  });
  onEveryEngine(engines, "select a computed comparison with null", async (b) => {
    const { items } = await seed(b);
    return byUuid(await items.all().select({ uuid: true, nul: cmp(field("due"), "=", null), off: cmp(field("flag"), "=", false) }));
  });
});

describe("SEL-1 select() computed fields answer as a filter does", () => {
  onEveryEngine(engines, "a date compared with epoch ms, as in a filter", async (b) => {
    const { items } = await seed(b);
    const selected = byUuid(await items.all().select({ uuid: true, early: cmp(field("due"), "<", MID) }));
    const filtered = (await items.all().filter(lt("due", day(15))).listUuids()).sort();
    return { selected, filtered };
  });
  onEveryEngine(engines, "two dates compared", async (b) => {
    const { items } = await seed(b);
    return byUuid(await items.all().select({ uuid: true, same: cmp(field("due"), "=", field("due2")), before: cmp(field("due"), "<", field("due2")) }));
  });
  onEveryEngine(engines, "a date part, a bare date and an embedded path", async (b) => {
    const { items } = await seed(b);
    return byUuid(await items.all().select({ uuid: true, y: year(field("due")), d: field("due"), s: field("doc.s"), on: field("doc.on") }));
  });
  onEveryEngine(engines, "a mistyped comparand folds as in a filter", async (b) => {
    const { items } = await seed(b);
    return byUuid(await items.all().select({ uuid: true, seven: cmp(field("n"), "=", "1") }));
  });
  onEveryEngine(engines, "a nested selection's computed field", async (b) => {
    const { items } = await seed(b);
    return byUuid(await items.all().filter(eq("uuid", "i1")).select({ uuid: true, owner: { name: true, isAda: cmp(field("name"), "=", "Ada") } }));
  });

  it("the reference answers as a filter does", async () => {
    const { items } = await seed(engines.reference());
    const rows = byUuid(await items.all().select({ uuid: true, early: cmp(field("due"), "<", MID), same: cmp(field("due"), "=", field("due2")) }));
    expect(rows).toEqual([
      { uuid: "i1", early: true, same: false },
      { uuid: "i2", early: false, same: true },
      { uuid: "i3", early: false, same: true }
    ]);
  });
});
