/**
 * A portable search box: `textSearch(fields, query)` filters, `textScore` ranks. Both read the same
 * query syntax and fold text the same way (`foldText`: NFKD, combining marks dropped, lowercased), so
 * "Zoë" finds "zoe" and "ZOE" on every engine.
 *
 * Query syntax: words separated by blanks, all required; `"two words"` for a phrase; `-word` (or
 * `-"two words"`) to exclude. A term matches as a substring of any of `fields`. The filter is built of
 * `includesText(…, { fold: true })`, so it runs where folded matching runs: in memory over the rows the
 * rest of the filter narrows to in the store. It is not an inverted index: no stemming, no stop words.
 */
import type { Expression } from "./Expression.ts";
import { all, and, includesText, not, or } from "./builders.ts";
import { foldText } from "./nodes.ts";

/** The parsed query: the terms a match must hold, and the ones it must not. Folded. */
export interface TextQuery {
  include: string[];
  exclude: string[];
}

/** Fields to search: a list, or a weight per field for `textScore` (default 1). */
export type TextFields = readonly string[] | Readonly<Record<string, number>>;

/** Parse a search-box query (see the module comment). Empty terms are dropped. */
export function parseTextQuery(query: string): TextQuery {
  const include: string[] = [];
  const exclude: string[] = [];
  for (const match of query.matchAll(/(-?)(?:"([^"]*)"?|(\S+))/g)) {
    const term = foldText((match[2] ?? match[3] ?? "").trim().replace(/\s+/g, " "));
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

/** A filter: every included term in one of `fields`, no excluded term in any. An empty query matches all. */
export function textSearch(fields: TextFields, query: string): Expression {
  const names = fieldNames(fields);
  const parsed = parseTextQuery(query);
  const anyField = (term: string) => or(...names.map((name) => includesText(name, term, { fold: true })));
  const parts = [...parsed.include.map(anyField), ...parsed.exclude.map((term) => not(anyField(term)))];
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

/**
 * How well `record` matches `query` over `fields`: per included term and field, its occurrences (a
 * whole-word one counts twice) times the field's weight. 0 when an included term is missing everywhere
 * or an excluded one is present — a record `textSearch` leaves out. Higher is better.
 */
export function textScore(record: object, fields: TextFields, query: string | TextQuery): number {
  const weights: Record<string, number> = Array.isArray(fields) ? Object.fromEntries(fields.map((name) => [name, 1])) : { ...(fields as Record<string, number>) };
  const parsed = typeof query === "string" ? parseTextQuery(query) : query;
  const texts = Object.keys(weights).map((name) => {
    const value = name.split(".").reduce<unknown>((at, key) => (at !== null && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined), record);
    return { text: typeof value === "string" ? foldText(value) : "", weight: weights[name]! };
  });
  if (parsed.exclude.some((term) => texts.some(({ text }) => text.includes(term)))) return 0;
  let score = 0;
  for (const term of parsed.include) {
    let termScore = 0;
    for (const { text, weight } of texts) {
      const { all, words } = occurrences(text, term);
      termScore += (all + words) * weight;
    }
    if (termScore === 0) return 0;
    score += termScore;
  }
  return score;
}
