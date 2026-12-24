/**
 * A portable search box: `textSearch(fields, query)` filters, `textScore` ranks. Both read the same
 * query syntax and fold text the same way (`foldText`: NFKD, combining marks dropped, lowercased), so
 * "Zoë" finds "zoe" and "ZOE" on every engine.
 *
 * Query syntax: words separated by blanks, all required; `"two words"` for a phrase; `-word` (or
 * `-"two words"`) to exclude. There is no other: `or`, `&`, `*` or a hyphen by itself are no operators.
 * A term matches as a substring of any of `fields`. The filter is built of
 * `includesText(…, { fold: true })`, so it runs where folded matching runs: in memory over the rows the
 * rest of the filter narrows to in the store. It is not an inverted index: no stemming, no stop words.
 *
 * This is the one place a query is parsed. An engine's text index is asked for the parsed terms (`askedTerms`),
 * written in the engine's syntax, and never for the text a person typed, where the engine would find operators
 * of its own.
 *
 * With `match: "any"` one of the words or phrases is enough, as a question typed in full needs; punctuation
 * around a word ("password?") isn't part of it then.
 */
import type { TextSearchOptions } from "../core/Backend.ts";
import type { Expression } from "./Expression.ts";
import { all, and, includesText, not, or } from "./builders.ts";
import { indexOfText } from "./findText.ts";
import { foldText } from "./nodes.ts";

/** The parsed query: the terms a match must hold, and the ones it must not. Folded. */
export interface TextQuery {
  include: string[];
  exclude: string[];
}

const WORD = /[\p{L}\p{N}\p{M}]+/gu;
const BETWEEN_WORDS = /[^\p{L}\p{N}\p{M}]+/gu;

/**
 * The words of `text` as a `portable` text index records them: runs of letters, marks and digits, folded. Told
 * apart before folding, which makes letters of some symbols ("™").
 */
export function textWords(text: string): string[] {
  return foldText(text.replace(BETWEEN_WORDS, " ")).match(WORD) ?? [];
}

/** Whether one of a query's `terms` holds a word: an index has nothing to look for in punctuation. */
export function holdWords(terms: readonly string[]): boolean {
  return terms.some((term) => textWords(term).length > 0);
}

/** Fields to search: a list, or a weight per field for `textScore` (default 1). */
export type TextFields = readonly string[] | Readonly<Record<string, number>>;

/**
 * The terms of a search-box query as they were typed (see the module comment), without empty ones: hyphens alone are
 * nothing, a dash in a title.
 */
function readTerms(query: string): Array<{ text: string; quoted: boolean; excluded: boolean }> {
  // No text holds U+0000, and no database takes it: between words like a blank.
  return [...query.replace(/\0/g, " ").matchAll(/(-?)(?:"([^"]*)"?|(\S+))/g)]
    .map(([, minus, phrase, word]) => {
      const text = (phrase ?? word ?? "").trim().replace(/\s+/g, " ");
      return { text, quoted: phrase !== undefined, excluded: minus === "-" };
    })
    .filter(({ text }) => !/^[\s-]*$/.test(foldText(text)));
}

/** A word without what surrounds it in a sentence; `c++` and `c#` keep their ends. */
function bare(word: string): string {
  const chars = [...word];
  let [from, to] = [0, chars.length];
  while (from < to && !/[\p{L}\p{N}\p{M}]/u.test(chars[from]!)) from++;
  while (from < to && !/[\p{L}\p{N}\p{M}+#]/u.test(chars[to - 1]!)) to--;
  return chars.slice(from, to).join("");
}

/** Parse a search-box query (see the module comment). Empty terms are dropped. */
export function parseTextQuery(query: string, options: TextSearchOptions = {}): TextQuery {
  const terms = readTerms(query);
  const term = ({ text, quoted }: (typeof terms)[number]) => foldText(options.match === "any" && !quoted ? bare(text) : text);
  const which = (excluded: boolean) => [...new Set(terms.filter((read) => read.excluded === excluded).map(term))].filter((text) => text !== "");
  return { include: which(false), exclude: which(true) };
}

/**
 * The same query for a search by whole words: its terms as they were typed, accents, case and punctuation kept, each
 * once by its words. `textWords` tells words apart before it folds them, and an engine folds and stems by rules of
 * its own.
 */
export function typedTextQuery(query: string): TextQuery {
  const terms = readTerms(query);
  const which = (excluded: boolean) => {
    const byWords = new Map<string, string>();
    for (const { text } of terms.filter((term) => term.excluded === excluded)) {
      const words = textWords(text).join(" ");
      if (!byWords.has(words)) byWords.set(words, text);
    }
    return [...byWords.values()];
  };
  return { include: which(false), exclude: which(true) };
}

/** A term an engine's text index is asked for: as typed, and the words in it. */
export interface AskedTerm {
  text: string;
  words: readonly string[];
}

/**
 * What an engine's text index is asked for: the terms of `query` that hold a word. `matchesNone` for a query whose
 * included terms are punctuation alone, which is in no index.
 */
export function askedTerms(query: string): { include: AskedTerm[]; exclude: AskedTerm[]; matchesNone: boolean } {
  const { include, exclude } = typedTextQuery(query);
  const asked = (terms: readonly string[]): AskedTerm[] =>
    terms.map((text) => ({ text, words: text.match(WORD) ?? [] })).filter(({ words }) => words.length > 0);
  const included = asked(include);
  return { include: included, exclude: asked(exclude), matchesNone: include.length > 0 && included.length === 0 };
}

function fieldNames(fields: TextFields): string[] {
  const names = Array.isArray(fields) ? [...fields] : Object.keys(fields);
  if (names.length === 0) throw new Error("textSearch: name at least one field to search.");
  return names as string[];
}

/**
 * A filter: every included term in one of `fields` (with `match: "any"`, one of them), no excluded term in
 * any. An empty query matches all.
 */
export function textSearch(fields: TextFields, query: string, options: TextSearchOptions = {}): Expression {
  const names = fieldNames(fields);
  const parsed = parseTextQuery(query, options);
  const anyField = (term: string) => or(...names.map((name) => includesText(name, term, { fold: true })));
  const included = parsed.include.map(anyField);
  const parts = [...(options.match === "any" && included.length > 1 ? [or(...included)] : included), ...parsed.exclude.map((term) => not(anyField(term)))];
  return parts.length === 0 ? all() : parts.length === 1 ? parts[0]! : and(...parts);
}

function occurrences(text: string, term: string): { all: number; words: number } {
  let all = 0;
  let words = 0;
  for (let at = indexOfText(text, term); at !== -1; at = indexOfText(text, term, at + term.length)) {
    all++;
    const before = at === 0 ? "" : text[at - 1]!;
    const after = text[at + term.length] ?? "";
    if (!/[\p{L}\p{N}]/u.test(before) && !/[\p{L}\p{N}]/u.test(after)) words++;
  }
  return { all, words };
}

function textAt(record: object, path: string): string {
  const value = path.split(".").reduce<unknown>((at, key) => (at !== null && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined), record);
  return typeof value === "string" ? value : "";
}

const weighted = (fields: TextFields): Array<[string, number]> =>
  Array.isArray(fields) ? fields.map((name: string) => [name, 1]) : Object.entries(fields as Record<string, number>);

/** How a term is looked for: as a part of the text (a whole word counts twice), or by whole words, as an engine's text index does. */
type Matching = "parts" | "words";

/** The included terms a record holds, by their places in the query, and how often: a field's occurrences times its weight. */
export interface HeldTerms {
  places: number[];
  counts: number[];
}

/** BM25's saturation: how soon another occurrence of a word stops adding to a score. */
const SATURATION = 1.2;

/**
 * Matches and scores records for a query, one at a time, so that a search needn't have the texts of all it finds
 * in memory at once. By whole words the terms have to be as typed (`typedTextQuery`), and one of punctuation
 * alone, which no word matches, is left out.
 */
export class TextScorer {
  private readonly fields: Array<[string, number]>;
  private readonly count: (text: string) => Map<number, number>;
  private readonly included: number;
  private readonly any: boolean;
  /** How many of the included terms a record has to hold. */
  private readonly needed: number;

  constructor(fields: TextFields, query: TextQuery, options: TextSearchOptions & { matching: Matching }) {
    this.fields = weighted(fields);
    this.included = query.include.length;
    this.any = options.match === "any" && this.included > 0;
    const terms = [...query.include, ...query.exclude];
    if (options.matching === "parts") {
      this.needed = this.any ? 1 : this.included;
      this.count = (text) => {
        const folded = foldText(text);
        return new Map(terms.flatMap((term, place): Array<[number, number]> => {
          const { all, words } = occurrences(folded, term);
          return all ? [[place, all + words]] : [];
        }));
      };
      return;
    }
    const byFirst = new Map<string, Array<{ place: number; words: string[] }>>();
    const wordy = terms.map((term, place) => ({ place, words: textWords(term) })).filter(({ words }) => words.length > 0);
    for (const term of wordy) {
      const first = term.words[0]!;
      const same = byFirst.get(first);
      if (same) same.push(term);
      else byFirst.set(first, [term]);
    }
    this.needed = this.any ? 1 : wordy.filter(({ place }) => place < this.included).length;
    this.count = (text) => {
      const words = textWords(text);
      const found = new Map<number, number>();
      words.forEach((word, at) => {
        for (const term of byFirst.get(word) ?? []) {
          if (term.words.every((next, i) => words[at + i] === next)) found.set(term.place, (found.get(term.place) ?? 0) + 1);
        }
      });
      return found;
    };
  }

  /** What `record` holds, `null` when it doesn't match: an included term is missing, or an excluded one is there. */
  held(record: object): HeldTerms | null {
    const totals = new Map<number, number>();
    for (const [name, weight] of this.fields) {
      for (const [place, count] of this.count(textAt(record, name))) totals.set(place, (totals.get(place) ?? 0) + count * weight);
    }
    const found = [...totals].filter(([, count]) => count !== 0).sort(([a], [b]) => a - b);
    if (found.some(([place, count]) => place >= this.included && count > 0)) return null;
    const held = found.filter(([place]) => place < this.included);
    return held.length < this.needed ? null : { places: held.map(([place]) => place), counts: held.map(([, count]) => count) };
  }

  /**
   * The scores of the matching records, by what they hold; higher is better. Where every term is required, how
   * often a record holds them. Where any is enough, a term weighs by how rare it is among the matching records
   * (BM25's weight), so that a question's "how" and "the" count for little, and one repeated often doesn't
   * outweigh the others.
   */
  scores(matching: readonly HeldTerms[]): number[] {
    if (!this.any) return matching.map(({ counts }) => counts.reduce((sum, n) => sum + n, 0));
    const holding = new Map<number, number>();
    for (const { places } of matching) for (const place of places) holding.set(place, (holding.get(place) ?? 0) + 1);
    const weights = new Map([...holding].map(([place, n]) => [place, Math.log(1 + (matching.length - n + 0.5) / (n + 0.5))]));
    const saturated = (n: number) => (n * (SATURATION + 1)) / (n + SATURATION);
    return matching.map(({ places, counts }) => places.reduce((sum, place, i) => sum + weights.get(place)! * saturated(counts[i]!), 0));
  }
}

/** The score of each of `records` for `query` (`TextScorer`); `null` for one that doesn't match. */
export function scoreRecords(
  records: readonly object[],
  fields: TextFields,
  query: TextQuery,
  options: TextSearchOptions & { matching: Matching }
): Array<number | null> {
  const scorer = new TextScorer(fields, query, options);
  const held = records.map((record) => scorer.held(record));
  const scores = scorer.scores(held.filter((terms) => terms !== null));
  let at = 0;
  return held.map((terms) => terms && scores[at++]!);
}

/**
 * How well `record` matches `query` over `fields`: per included term and field, its occurrences (a
 * whole-word one counts twice) times the field's weight. 0 when an included term is missing everywhere
 * or an excluded one is present — a record `textSearch` leaves out. Higher is better.
 */
export function textScore(record: object, fields: TextFields, query: string | TextQuery): number {
  return scoreRecords([record], fields, typeof query === "string" ? parseTextQuery(query) : query, { matching: "parts" })[0] ?? 0;
}
