/**
 * A sort key that isn't of one kind in every record: a path into an `embedded()` field, a field nobody declared, or a
 * relation whose record is gone. One user's record with a text, a list or nothing where the others have a number puts
 * nobody else's out of order, and ends nobody's pages early (or never).
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { array, embedded, integer, relationToOne, text } from "../properties/factories.js";
import { field, type ValueExpr } from "../expressions/values.js";
import { compareForOrder } from "../expressions/order.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { SYSTEM_CONTEXT, type JsonObject, type JsonValue } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("msk_");

async function seeded(backend: Backend, others: readonly JsonObject[]) {
  const orm = new RepositoryManager({ backend });
  orm.define({ name: "msk_user", properties: { name: text() } });
  const docs = orm.define({
    name: "msk_doc",
    properties: { n: integer(), meta: embedded<JsonObject>(), author: relationToOne({ model: "msk_user" }), tags: array() }
  });
  await orm.ready();
  const mine = [4, 2, 5, 1, 3].map((n) => ({ uuid: `mine${n}`, n, meta: { k: n, of: { k: n } }, author: `user${n}`, loose: n, tags: [n] }));
  for (const record of [...mine, ...others]) backend.save("msk_doc", record, SYSTEM_CONTEXT);
  for (const n of [1, 2, 3, 4, 5]) backend.save("msk_user", { uuid: `user${n}`, name: `${n}` }, SYSTEM_CONTEXT);
  await backend.persist(SYSTEM_CONTEXT);
  return docs;
}

const ODD: readonly JsonValue[] = ["abc", "3", "", [3], [0, 9], [], [null], {}, { k: 3 }, true, false, null, -1, 9];
/** Each odd value in every place a sort can look, and what is above the place in its stead. */
const odd: JsonObject[] = [
  ...ODD.map((value, i) => ({ uuid: `odd${i}`, meta: { k: value, of: { k: value } }, loose: value, author: `gone${i}`, tags: value })),
  { uuid: "none" },
  { uuid: "listed", meta: [{ k: 3, of: { k: 3 } }, { k: 0 }] },
  { uuid: "nested", meta: { k: 3, of: [{ k: 3 }] } }
];

const keys: Record<string, string | ValueExpr> = {
  "a path into an embedded() field": "meta.k",
  "a longer one": "meta.of.k",
  "the value of one": field("meta.k"),
  "a field nobody declared": "loose",
  "a relation, to records that are gone too": "author",
  "a list": "tags"
};

for (const [title, key] of Object.entries(keys)) {
  onEveryEngine(engines, `${title} sorts, and is paged by, whatever other records hold there`, async (backend) => {
    const docs = await seeded(backend, odd);
    const lists: Record<string, string[]> = {};
    for (const descending of [false, true]) {
      const sorted = docs.all().sort(key as "n", descending);
      const all = (await sorted.sort("uuid").list()).map((doc) => doc.uuid);
      const mine = all.filter((uuid) => uuid.startsWith("mine"));
      if (key !== "tags") expect(mine).toEqual(descending ? ["mine5", "mine4", "mine3", "mine2", "mine1"] : ["mine1", "mine2", "mine3", "mine4", "mine5"]);
      for (const limit of [1, 2, 5]) {
        const paged: string[] = [];
        for (let after: string | null = null; ; ) {
          const page = await sorted.page({ limit, after });
          paged.push(...page.items.map((doc) => doc.uuid));
          if (!page.nextCursor || paged.length > 100) break;
          after = page.nextCursor;
        }
        expect(paged).toEqual(all);
      }
      lists[String(descending)] = all;
    }
    const ranked = await docs.all().sort(key as "n").windowed({}, (w) => ({ rank: w.rank() }));
    const ranks = Object.fromEntries(ranked.filter(({ uuid }) => uuid.startsWith("mine")).map(({ uuid, rank }) => [uuid, rank]));
    if (key !== "tags") expect(ranks.mine1! < ranks.mine2! && ranks.mine2! < ranks.mine3! && ranks.mine4! < ranks.mine5!).toBe(true);
    return lists;
  });
}

describe("compareForOrder", () => {
  it("says the same of any three values, whichever way they are asked", () => {
    const values = [...ODD.filter((value) => value !== null), 2, 10, "10", "é", "\u{1f389}", "\uff01"];
    for (const a of values) {
      expect(compareForOrder(a, a)).toBe(0);
      for (const b of values) {
        expect(Math.sign(compareForOrder(a, b))).toBe(0 - Math.sign(compareForOrder(b, a)));
        for (const c of values) if (compareForOrder(a, b) <= 0 && compareForOrder(b, c) <= 0) expect(compareForOrder(a, c)).toBeLessThanOrEqual(0);
      }
    }
  });
});
