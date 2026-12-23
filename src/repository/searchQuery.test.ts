/**
 * What a search-box query asks for is the library's to say: words, phrases and exclusions, and nothing else is an
 * operator. Every engine's text index is given the parsed query, so a title typed as it is written, or a question,
 * finds the same records on each. How a word is stemmed, which ones are stop words, how a stored text falls into
 * words and how hits rank stay the engine's.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines, withD1 } from "../testing/engines.testutil.js";
import { seededRandom } from "../testing/random.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { text } from "../properties/factories.js";
import { askedTerms, parseTextQuery, scoreRecords, typedTextQuery } from "../expressions/textSearch.js";
import { postgresDialect } from "../backends/sql/dialect.js";
import { SqlBackend, type SqlExecutor } from "../backends/sql/SqlBackend.js";
import { MongoBackend } from "../backends/mongo/MongoBackend.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("sq_");
withD1(engines);

type Match = "all" | "any";

/** Records under a text index: in no language, where words are what they are, unless one is given. */
async function open(backend: Backend, texts: Readonly<Record<string, string>>, language?: string) {
  const orm = new RepositoryManager({ backend });
  const inNone = backend instanceof MongoBackend ? "none" : undefined; // Mongo's own default is English
  const docs = orm.define({
    name: "sq_docs",
    properties: { title: text(), body: text() },
    // Portable, so that an engine without a text index of its own finds whole words, as the others do.
    indexes: [{ name: "words", fields: ["title", "body"], text: true, portable: true, language: language ?? inNone }]
  });
  await orm.ready();
  for (const [uuid, body] of Object.entries(texts)) docs.save(docs.createInstance({ uuid, title: "", body }));
  await docs.persist();
  const ranked = async (query: string, match: Match = "all", limit?: number) =>
    (await docs.all().search(query, { fields: ["title", "body"], index: "words", match, limit })).map((hit) => hit.record.uuid as string);
  return { ranked, search: async (query: string, match?: Match) => (await ranked(query, match)).sort() };
}

/** One test per named engine that is there. */
function on(names: string[], title: string, run: (backend: Backend) => Promise<void>) {
  for (const name of names) {
    it(`${title} [${name}]`, async (ctx) => {
      await engines.exclusive(name, async () => {
        const backend = await engines.list.find((engine) => engine.name === name)!.open();
        if (!backend) return ctx.skip();
        await run(backend);
      });
    });
  }
}

const TITLES = {
  title: "Dune - Frank Herbert",
  messiah: "Dune Messiah",
  frank: "Dune, illustrated by Frank Miller",
  treat: "Trick or treat",
  trick: "Trick a dog",
  roll: "rock & roll forever",
  band: "rock band",
  budget: "R&D budget 2024 / 2025",
  partners: "A. & B. partners",
  creme: "Crème brûlée à la carte",
  street: "Straße nach Ärzten"
};

describe("a query", () => {
  onEveryEngine(engines, "of a title as it is written finds that title", async (backend) => {
    const { search } = await open(backend, TITLES);
    const all: Record<string, string[]> = {
      "Dune - Frank Herbert": ["title"],
      "Dune - Herbert": ["title"],
      "Dune -- Herbert": ["title"],
      "dune -herbert": ["frank", "messiah"],
      "trick or treat": ["treat"],
      "treat or dog": [],
      "rock & roll": ["roll"],
      "rock&roll": ["roll"],
      '"rock roll"': ["roll"],
      "2024 / 2025": ["budget"],
      "A. & B.": ["partners"],
      "frank-herbert": ["title"],
      "rock -& roll": ["roll"],
      "(NEAR(rock* AND body:roll^2)": []
    };
    for (const [query, found] of Object.entries(all)) expect([query, await search(query)]).toEqual([query, found]);
    const any: Record<string, string[]> = { "treat or dog": ["treat", "trick"], "herbert - miller": ["frank", "title"], "band & !": ["band"] };
    for (const [query, found] of Object.entries(any)) expect([query, await search(query, "any")]).toEqual([query, found]);
    return null;
  });

  onEveryEngine(engines, "finds an accented word as it is typed, whatever the match", async (backend) => {
    const { search } = await open(backend, TITLES);
    for (const match of ["all", "any"] as const) {
      expect(await search("crème", match)).toEqual(["creme"]);
      expect(await search("Straße", match)).toEqual(["street"]);
      expect(await search("Ärzten", match)).toEqual(["street"]);
      expect(await search('"Crème brûlée"', match)).toEqual(["creme"]);
    }
    expect(await search("Ärzten carte", "any")).toEqual(["creme", "street"]);
    expect(await search("rock -Ärzten -Crème", "any")).toEqual(["band", "roll"]);
    return null;
  });

  onEveryEngine(engines, "of punctuation alone finds nothing, whatever the match", async (backend) => {
    const { search } = await open(backend, TITLES);
    for (const match of ["all", "any"] as const) for (const query of ["&", "& ?", '"!!"', "™"]) expect([query, await search(query, match)]).toEqual([query, []]);
    return null;
  });

  onEveryEngine(engines, "with U+0000 in it is answered", async (backend) => {
    const { search } = await open(backend, TITLES);
    for (const match of ["all", "any"] as const) for (const query of ["rock\0roll", '"rock\0roll"', "forever \0"]) expect([query, await search(query, match)]).toEqual([query, expect.arrayContaining(["roll"])]);
    return null;
  });

  onEveryEngine(engines, "takes U+0000 for a blank", async (backend) => {
    const { search } = await open(backend, TITLES);
    for (const match of ["all", "any"] as const) {
      for (const query of ["\0rock roll\0", "rock\0-band\0roll"]) expect([query, await search(query, match)]).toEqual([query, expect.arrayContaining(["roll"])]);
      expect(await search("\0", match)).toHaveLength(Object.keys(TITLES).length); // an empty one
      expect(await search("band\0-rock", match)).toEqual([]);
    }
    return null;
  });

  onEveryEngine(engines, "of any length is answered", async (backend) => {
    const { search } = await open(backend, TITLES);
    const many = (n: number, sign = "") => Array.from({ length: n }, (_, i) => `${sign}w${i}`).join(" ");
    expect(await search(`${many(1500)} messiah`, "any")).toEqual(["messiah"]);
    expect(await search(`${many(1500)} messiah`)).toEqual([]);
    expect(await search(`messiah ${many(600, "-")}`)).toEqual(["messiah"]);
    expect(await search(many(700, "x-"), "any")).toEqual([]);
    for (const match of ["all", "any"] as const) expect(await search(`${"é".repeat(3000)} messiah`, match)).toEqual(match === "all" ? [] : ["messiah"]);
    expect(await search(`${'"'.repeat(999)} dune messiah`)).toEqual(["messiah"]);
    return null;
  });

  // Stored texts of plain words, for how a text falls into words is up to the engine: Postgres takes "ice-cream" for
  // three, "-5" for one, and Mongo a word with an emoji at it for another word.
  onEveryEngine(engines, "of anything a person may type finds the same records", async (backend) => {
    const random = seededRandom(2024);
    const pick = (list: readonly string[]) => list[Math.floor(random() * list.length)]!;
    const words = ["cream", "soup", "rock", "roll", "dune", "herbert", "the", "or", "and", "not", "near", "OR", "Crème", "Ärzte", "2024", "a"];
    const between = [" ", " ", " ", " ", ", ", " - ", " & ", "! ", " (", ") ", ": ", " / ", " – ", ' "', '" ', ". ", " 🍰 ", "\n"];
    const signs = ["-", "--", "–", "&", "|", "!", "(", ")", ":", "*", '"', "'", "\\", "?", "+", "/", "<->", ":*", "\0", "^", "{", "~", "NEAR(", "$", "`", ";"];
    const texts = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`d${10 + i}`, Array.from({ length: 1 + Math.floor(random() * 6) }, () => pick(words) + pick(between)).join("")]));
    const part = () => {
      const [kind, word] = [random(), pick(words)];
      if (kind < 0.4) return word;
      if (kind < 0.55) return `-${word}`;
      if (kind < 0.65) return `${kind < 0.58 ? "-" : ""}"${word}${pick([" ", " - ", ", "])}${pick(words)}"`;
      if (kind < 0.75) return `${kind < 0.67 ? "-" : ""}${word}-${pick(words)}`;
      return kind < 0.8 ? pick([...signs, "🍰", "™"]) : kind < 0.9 ? pick(signs) + word : word + pick(signs);
    };
    const { search } = await open(backend, texts);
    const out: Record<string, string[]> = {};
    for (let i = 0; i < 120; i++) {
      const query = Array.from({ length: 1 + Math.floor(random() * 4) }, part).join(pick([" ", " ", "  ", "\t"]));
      for (const match of ["all", "any"] as const) out[`${match} ${query}`] = await search(query, match);
    }
    expect(Object.values(out).filter((found) => found.length > 0 && found.length < 50).length).toBeGreaterThan(80);
    return out;
  });
});

describe("the engine's text index", () => {
  const MIXED = {
    host: "see example.com/docs for me@example.com",
    path: "in /usr/bin or ~/notes",
    money: "5€ cream",
    sign: "+5 and -5 degrees",
    markup: "Tom &amp; Jerry <b>bold</b>",
    emoji: "cream🍰 cake",
    name: "foo_bar is Acme™",
    chef: "the chef's ice-cream, 1,000 at 12:30",
    version: "C++ 1.2.3 & C#"
  };
  for (const language of ["english", undefined]) {
    on(["Postgres", "Mongo", "SQLite"], `finds a text by what it says, whatever the engine makes one word of [${language ?? "no language"}]`, async (backend) => {
      const { search } = await open(backend, MIXED, language);
      for (const [uuid, typed] of Object.entries(MIXED)) {
        for (const match of ["all", "any"] as const) expect([typed, (await search(typed.replace("and -5", "and 5"), match)).includes(uuid)]).toEqual([typed, true]);
      }
    });
  }

  const PASSWORDS = {
    a: "Email address of the office, and a note about one password at the very end of a long text",
    b: "How to wash a car without a password",
    m: "Password notes by Brian, reviewed by Ann Herbert",
    x: "Password draft",
    z: "Password password password: how a password is stored"
  };
  onEveryEngine(engines, "ranks by the words looked for, not by those left out", async (backend) => {
    const { ranked, search } = await open(backend, PASSWORDS);
    for (const match of ["all", "any"] as const) {
      expect(await ranked("password", match, 1)).toEqual(["z"]);
      expect(await ranked("password -draft", match, 1)).toEqual(["z"]);
      expect(await ranked('password -"brian herbert"', match, 1)).toEqual(["z"]);
      expect(await search("password -draft", match)).toEqual(["a", "b", "m", "z"]);
    }
    return null;
  });

  onEveryEngine(engines, "leaves out the records with an excluded stop word, where nothing else is asked for", async (backend) => {
    const { search } = await open(backend, { with: "the soup of the day", without: "a soup a day", other: "bread" }, "english");
    for (const match of ["all", "any"] as const) {
      expect(await search("-the", match)).toEqual(["other", "without"]);
      expect(await search("-the -bread", match)).toEqual(["without"]);
      expect(await search('-"of the"', match)).toEqual(["other", "without"]);
      expect(await search("-soup", match)).toEqual(["other"]);
    }
    return null;
  });

  on(["Postgres", "Mongo"], "finds nothing for stop words alone, whatever is excluded beside them", async (backend) => {
    const { search } = await open(backend, { with: "the soup of the day", without: "a soup a day", other: "bread" }, "english");
    for (const match of ["all", "any"] as const) expect(await search("the -bread", match)).toEqual([]);
  });

  on(["Postgres"], "excludes a word in every form of it, where nothing else is asked for", async (backend) => {
    const { search } = await open(backend, { day: "soup of the day", bread: "bread" }, "english");
    expect(await search("-days")).toEqual(["bread"]);
  });

  on(["Postgres"], "is what Postgres looks the terms up in", async (backend) => {
    const { search } = await open(backend, TITLES, "english");
    const { exec } = backend as unknown as { exec: SqlExecutor };
    const run = exec.run.bind(exec);
    const plans: string[] = [];
    exec.run = async (sql, params) => {
      if (sql.includes('AS "__score"')) {
        const plan = await exec.transaction!(async (tx) => (await tx.run("SET LOCAL enable_seqscan = off", []), tx.run(`EXPLAIN ${sql}`, params)));
        plans.push(plan.map((row) => Object.values(row)[0]).join("\n"));
      }
      return run(sql, params);
    };
    for (const query of ["dune - frank herbert", "ice-cream -draft", '"frank herbert"', "example.com"]) for (const match of ["all", "any"] as const) await search(query, match);
    expect(plans).toHaveLength(8);
    for (const plan of plans) expect(plan).toMatch(/Bitmap Index Scan on "?sq_docs_words/);
  });

  on(["Postgres"], "ranks for many words by how often a text has each, not by how near they are to one another", async (backend) => {
    const words = Array.from({ length: 64 }, (_, i) => `w${i}`);
    const page = (times: number) => Array.from({ length: times }, () => words.join(" ")).join(" ");
    const texts = { often: page(255), "often too": page(254), seldom: words.join(" "), "one missing": words.slice(1).join(" ") };
    const { ranked } = await open(backend, texts);
    const start = performance.now();
    expect(await ranked(words.join(" "))).toEqual(["often", "often too", "seldom"]);
    expect(await ranked(`"${words.join(" ")}"`, "any")).toEqual(["often", "often too", "seldom"]);
    expect(performance.now() - start).toBeLessThan(3_000); // some 0.3 s; as many seconds for each long text when every place was compared
  });

  onEveryEngine(engines, "takes a query of hundreds of phrases as it takes one, without taking a text apart for each", async (backend) => {
    const words = Array.from({ length: 400 }, (_, i) => `w${i}`);
    const rest = Array.from({ length: 12_000 }, (_, i) => `x${i}`).join(" ");
    const forth = `${words.join(" ")} ${rest}`;
    const { search } = await open(backend, { forth, back: [...words].reverse().join(" "), other: `${words[0]} ${words[1]}` });
    const phrases = (from: number, to: number, sign = "") =>
      words.slice(from, to).map((word, i) => `${sign}"${word} ${words[from + i + 1]}"`).join(" ");
    const start = performance.now();
    const found = [
      await search(phrases(0, 30)),
      await search(`${words[0]} ${phrases(0, 399, "-")}`),
      await search(`${words[0]} ${phrases(1, 399, "-")}`),
      await search(phrases(1, 399), "any")
    ];
    expect(performance.now() - start).toBeLessThan(3_000); // on Postgres some 10 ms for each phrase, field and record before
    return found;
  });

  on(["Postgres"], "takes each field's words apart no more often for many phrases than for a few", async (backend) => {
    const words = Array.from({ length: 200 }, (_, i) => `w${i}`);
    const { search } = await open(backend, { forth: words.join(" "), other: `${words[0]} ${words[2]}` });
    const { exec } = backend as unknown as { exec: SqlExecutor };
    const run = exec.run.bind(exec);
    let apart = 0; // how often the searches' statements do so for each record
    exec.run = async (sql, params) => {
      if (sql.includes('AS "__score"')) apart += sql.split("to_tsvector(").length - 1;
      return run(sql, params);
    };
    const phrases = (count: number, sign = "") => words.slice(1, count + 1).map((word, i) => `${sign}"${word} ${words[i + 2]}"`).join(" ");
    const times = async (query: string, match?: Match) => {
      apart = 0;
      await search(query, match);
      return apart;
    };
    expect(await times(`w0 ${phrases(1, "-")}`)).toBeGreaterThan(0);
    expect(await times(`w0 ${phrases(190, "-")}`)).toBe(await times(`w0 ${phrases(1, "-")}`));
    expect(await times(phrases(190), "any")).toBe(await times(phrases(1), "any"));
    expect(await times(phrases(190))).toBeLessThanOrEqual(await times(phrases(20))); // (as a search without an index)
  });

  on(["Postgres"], "of a dialect with a rank of its own is asked as it always was", async (backend) => {
    await open(backend, TITLES);
    const { fullText } = postgresDialect;
    const rank = (columns: readonly string[]) => `ts_rank_cd(to_tsvector('simple', ${columns.map((column) => `coalesce(${column}, '')`).join(" || ' ' || ")}), websearch_to_tsquery('simple', ?))`;
    const own = new SqlBackend({ ...postgresDialect, fullText: { ...fullText!, rank } }, (backend as unknown as { exec: SqlExecutor }).exec);
    const { search } = await open(own, TITLES);
    expect(await search("dune frank -herbert")).toEqual(["frank"]);
    expect(await search("herbert miller", "any")).toEqual(["frank", "title"]);
  });
});

describe("parsing", () => {
  it("knows words, phrases and exclusions, and no other operator", () => {
    expect(parseTextQuery('Dune - "Frank  Herbert" or -draft & (x) --')).toEqual({ include: ["dune", "frank herbert", "or", "&", "(x)"], exclude: ["draft"] });
    expect(parseTextQuery('Dune - "Frank  Herbert!" or, -draft & (x) -- C++', { match: "any" })).toEqual({ include: ["dune", "frank herbert!", "or", "x", "c++"], exclude: ["draft"] });
    expect(parseTextQuery('- -- "-" -"" \0 -"-"')).toEqual({ include: [], exclude: [] });
  });

  it("takes no longer for a hostile text than for another of its length", () => {
    const start = performance.now();
    const texts = [
      `a${"!".repeat(200_000)}b`, "<".repeat(200_000), `<a${" ".repeat(200_000)}`, `"${"- ".repeat(100_000)}`, "&a".repeat(100_000),
      `${"<_>".repeat(60_000)}a`, `${"&_;".repeat(60_000)}a`, `a${"\u0301\u0327".repeat(50_000)}`
    ];
    for (const text of texts) {
      parseTextQuery(text, { match: "any" });
      postgresDialect.fullText!.parsed!.value(askedTerms(text).include, [], true);
    }
    expect(performance.now() - start).toBeLessThan(3_000); // some 0.2 s; minutes if each sign were looked at from each other
  });

  it("takes phrases that begin with one word as fast as others", () => {
    const start = performance.now();
    const query = typedTextQuery(Array.from({ length: 60_000 }, (_, i) => `"a ${i}"`).join(" "));
    expect(scoreRecords([{ t: "a 7" }], ["t"], query, { matching: "words", match: "any" })).toHaveLength(1);
    expect(performance.now() - start).toBeLessThan(1_500);
  });

  it("keeps the terms as typed for whole words, each once", () => {
    expect(typedTextQuery('Crème creme, "a  B" (A) b -Ünder')).toEqual({ include: ["Crème", "a B", "(A)", "b"], exclude: ["Ünder"] });
    expect(askedTerms("5€ & ice-cream™ -™")).toEqual({ include: [{ text: "5€", words: ["5"] }, { text: "ice-cream™", words: ["ice", "cream"] }], exclude: [], matchesNone: false });
    expect(askedTerms("& -draft")).toMatchObject({ include: [], matchesNone: true });
    expect(askedTerms("")).toEqual({ include: [], exclude: [], matchesNone: false });
  });
});
