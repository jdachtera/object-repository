/**
 * Strings order by Unicode code point on every engine — sort, `<`/`<=`/`>`/`>=`, `between`, keyset
 * `page()` and window ranking — as SQLite (BINARY), MySQL (`utf8mb4_bin`), Mongo and Postgres under
 * `COLLATE "C"` order them. The reference compared with JavaScript's `<`, by UTF-16 code unit, so an
 * emoji (surrogates 0xD800–0xDFFF) sorted before U+E000–U+FFFF (halfwidth katakana, fullwidth
 * punctuation, U+FFFD) there and after it everywhere else. IndexedDB orders its index keys by code unit,
 * so it takes no index range for a bound in that block.
 *
 * Two engines still differ, for causes outside this change: live Postgres sorts by the database's
 * collation (en_US.utf8 here; pinned it.fails until text compares under `COLLATE "C"`), and pg-mem, the
 * test emulator, compares with JavaScript's `<` (noted at the bottom).
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { gt, lt, gte, lte, between, and } from "../expressions/builders.js";
import { compareText } from "../expressions/nodes.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("sto_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

/** Engines that differ for a cause outside this change (see the file header). */
const ELSEWHERE: Record<string, string> = {
  Postgres: "sorts by the database collation (C1)",
  "Postgres (pg-mem)": "compares with JavaScript's < (UTF-16)"
};

// In code-point order. "pua" starts with U+E000, "！" is U+FF01, "ｱ" U+FF71, "�" the replacement
// character; "🔥" and "😀" are astral (U+1F525, U+1F600) and "𝔘" (U+1D518) too.
const ORDERED = ["Störung", "vpn", "日本", "pua", "！bang", "ｱﾆﾒ", "�bad", "𝔘nicode", "🔥hot", "😀smile"];

async function scenario(backend: Backend, indexed: boolean) {
  const orm = new RepositoryManager({ backend });
  const tags = orm.define({ name: "sto_tags", properties: { name: text({ index: indexed }), rank: integer() } });
  await orm.ready();
  [...ORDERED].reverse().forEach((name, i) => tags.save(tags.createInstance({ uuid: `t${i}`, name, rank: 1 })));
  await tags.persist();
  const names = async (q: ReturnType<typeof tags.all>) => (await q.list()).map((t) => t.name);
  let page = await tags.all().sort("name").page({ limit: 3 });
  const pages = [page.items.map((t) => t.name)];
  while (page.hasMore) {
    page = await tags.all().sort("name").page({ limit: 3, after: page.nextCursor });
    pages.push(page.items.map((t) => t.name));
  }
  const ranked = (await tags.all().sort("name").windowed({}, (w) => ({ r: w.rank() }))).map((row) => [row.name, row.r]).sort((a, b) => (a[1] as number) - (b[1] as number));
  return {
    asc: await names(tags.all().sort("name")),
    desc: await names(tags.all().sort("name", true)),
    gt: (await names(tags.all().filter(gt("name", "！")))).sort(compareText),
    lt: (await names(tags.all().filter(lt("name", "")))).sort(compareText),
    gte: (await names(tags.all().filter(gte("name", "🔥hot")))).sort(compareText),
    lte: (await names(tags.all().filter(lte("name", "ｱﾆﾒ")))).sort(compareText),
    between: (await names(tags.all().filter(between("name", "！", "🔥hot")))).sort(compareText),
    range: (await names(tags.all().filter(and(gt("name", "ｱ"), lt("name", "😀"))))).sort(compareText),
    count: await tags.all().filter(gt("name", "�")).count(),
    pages,
    ranked
  };
}

describe("strings order by code point", () => {
  it("compareText is the order of the stores (UTF-8 bytes)", () => {
    const sample = [...ORDERED, "a", "ab", "", "퟿", "ࠀ", "z😀", "z！"];
    const bytes = [...sample].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
    expect([...sample].sort(compareText)).toEqual(bytes);
    expect([...ORDERED].sort(compareText)).toEqual(ORDERED);
    expect(compareText("a", "a")).toBe(0);
  });

  for (const engine of every) {
    for (const indexed of [false, true]) {
      const elsewhere = ELSEWHERE[engine.name];
      (elsewhere ? it.fails : it)(`sorts, filters, pages and ranks by code point${indexed ? " over an index" : ""} [${engine.name}]${elsewhere ? ` — ${elsewhere}` : ""}`, async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        try {
          const result = await scenario(backend, indexed);
          expect(result).toEqual(await scenario(engines.reference(), indexed));
          expect(result.asc).toEqual(ORDERED);
          expect(result.desc).toEqual([...ORDERED].reverse());
          expect(result.gt).toEqual(ORDERED.slice(4));
          expect([result.lt, result.gte, result.lte]).toEqual([ORDERED.slice(0, 3), ORDERED.slice(8), ORDERED.slice(0, 6)]);
          expect([result.range, result.count]).toEqual([ORDERED.slice(5, 9), 4]);
          expect(result.ranked).toEqual(ORDERED.map((name, i) => [name, i + 1]));
          expect(result.between).toEqual(ORDERED.slice(4, 9));
          expect(result.pages.flat()).toEqual(ORDERED);
        } finally {
          (backend as Partial<{ close(): void }>).close?.();
        }
      });
    }
  }
});
