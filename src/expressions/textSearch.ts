/**
 * A portable search box: `textSearch(fields, query)` filters, `textScore` ranks. Both read the same
 * query syntax and fold text the same way (`foldText`: NFKD, combining marks dropped, lowercased), so
 * "Zoë" finds "zoe" and "ZOE" on every engine.
 *
 * Query syntax: words separated by blanks, all required; `"two words"` for a phrase; `-word` (or
 * `-"two words"`) to exclude. A term matches as a substring of any of `fields`. The filter is built of
 * `includesText(…, { fold: true })`, so it runs where folded matching runs: in memory over the rows the
 * rest of the filter narrows to in the store. It is not an inverted index: no stemming, no stop words.
 *
 * With `match: "any"` one of the words or phrases is enough, as a question typed in full needs; punctuation
 * around a word ("password?") isn't part of it then.
 */
import type { TextSearchOptions } from "../core/Backend.ts";
import type { Expression } from "./Expression.ts";
import { all, and, includesText, not, or } from "./builders.ts";
import { foldText } from "./nodes.ts";

/** The parsed query: the terms a match must hold, and the ones it must not. Folded. */
export interface TextQuery {
  include: string[];
  exclude: string[];
}

/** The words of `text` as a `portable` text index records them: runs of letters, marks and digits, folded. */
export function textWords(text: string): string[] {
  return foldText(text).match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
}

/** Whether one of a query's `terms` holds a word: an index has nothing to look for in punctuation. */
export function holdWords(terms: readonly string[]): boolean {
  return terms.some((term) => textWords(term).length > 0);
}

/** Fields to search: a list, or a weight per field for `textScore` (default 1). */
export type TextFields = readonly string[] | Readonly<Record<string, number>>;

/** Parse a search-box query (see the module comment). Empty terms are dropped. */
export function parseTextQuery(query: string, options: TextSearchOptions = {}): TextQuery {
  const include: string[] = [];
  const exclude: string[] = [];
  // What surrounds a word in a sentence; `c++` and `c#` keep their ends.
  const around = /^[^\p{L}\p{N}\p{M}]+|[^\p{L}\p{N}\p{M}+#]+$/gu;
  const bare = (word: string) => (options.match === "any" ? word.replace(around, "") : word);
  for (const match of query.matchAll(/(-?)(?:"([^"]*)"?|(\S+))/g)) {
    const term = foldText((match[2] ?? bare(match[3] ?? "")).trim().replace(/\s+/g, " "));
    if (!term || (match[1] === "" && term === "-")) continue;
    (match[1] ? exclude : include).push(term);
  }
  return { include: [...new Set(include)], exclude: [...new Set(exclude)] };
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
  for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + term.length)) {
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

/** How often the word sequence `term` occurs in `words`. */
function sequences(words: readonly string[], term: readonly string[]): number {
  let count = 0;
  for (let at = 0; at + term.length <= words.length; at++) if (term.every((word, i) => words[at + i] === word)) count++;
  return count;
}

/** How a term is looked for: as a part of the text (a whole word counts twice), or by whole words, as an engine's text index does. */
type Matching = "parts" | "words";

const weighted = (fields: TextFields): Array<[string, number]> =>
  Array.isArray(fields) ? fields.map((name: string) => [name, 1]) : Object.entries(fields as Record<string, number>);

/**
 * How often `record` holds each included term of `query`, a field's occurrences times its weight; `null` for a
 * term of punctuation alone, which no whole word matches. `null` when it holds an excluded one.
 */
function termCounts(record: object, fields: TextFields, query: TextQuery, matching: Matching): Array<number | null> | null {
  // How often a term is in each field, by the field's text prepared once.
  const byParts = (text: string) => {
    const folded = foldText(text);
    return (term: string) => {
      const found = occurrences(folded, term);
      return found.all + found.words;
    };
  };
  const byWords = (text: string) => {
    const words = textWords(text);
    return (term: string) => sequences(words, textWords(term));
  };
  const texts = weighted(fields).map(([name, weight]) => ({ in: (matching === "words" ? byWords : byParts)(textAt(record, name)), weight }));
  const count = (term: string): number | null =>
    matching === "words" && textWords(term).length === 0 ? null : texts.reduce((sum, text) => sum + text.in(term) * text.weight, 0);
  return query.exclude.some((term) => (count(term) ?? 0) > 0) ? null : query.include.map(count);
}

/** BM25's saturation: how soon another occurrence of a word stops adding to a score. */
const SATURATION = 1.2;

/**
 * The score of each of `records` for `query`, higher being better; `null` for one that doesn't match. Where
 * every term is required it is the sum of `termCounts`. Where any is enough, a term weighs by how rare it is
 * among the matching records (BM25's weight), so that a question's "how" and "the" count for little, and
 * one repeated often doesn't outweigh the others.
 */
export function scoreRecords(
  records: readonly object[],
  fields: TextFields,
  query: TextQuery,
  options: TextSearchOptions & { matching: Matching }
): Array<number | null> {
  const counts = records.map((record) => termCounts(record, fields, query, options.matching));
  if (options.match !== "any" || query.include.length === 0) {
    return counts.map((terms) => (!terms || terms.includes(0) ? null : terms.reduce<number>((sum, n) => sum + (n ?? 0), 0)));
  }
  const matching = counts.map((terms) => (terms?.some((n) => n) ? terms : null));
  const total = matching.filter(Boolean).length;
  const weights = query.include.map((_, i) => {
    const holding = matching.filter((terms) => terms?.[i]).length;
    return Math.log(1 + (total - holding + 0.5) / (holding + 0.5));
  });
  const saturated = (n: number) => (n * (SATURATION + 1)) / (n + SATURATION);
  return matching.map((terms) => terms && terms.reduce<number>((sum, n, i) => sum + weights[i]! * saturated(n ?? 0), 0));
}

/**
 * How well `record` matches `query` over `fields`: per included term and field, its occurrences (a
 * whole-word one counts twice) times the field's weight. 0 when an included term is missing everywhere
 * or an excluded one is present — a record `textSearch` leaves out. Higher is better.
 */
export function textScore(record: object, fields: TextFields, query: string | TextQuery): number {
  return scoreRecords([record], fields, typeof query === "string" ? parseTextQuery(query) : query, { matching: "parts" })[0] ?? 0;
}
