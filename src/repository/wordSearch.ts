/**
 * The portable search through the word lists of a `portable` text index (docs/VECTOR_SEARCH.md), over nothing but
 * `Backend.query`: the lists narrow what is read, the texts say what matches and how well, and only the records
 * returned are read whole. A store with a text search of its own answers instead (`TextSearchingBackend`).
 */
import type { Backend, TextSearchOptions } from "../core/Backend.ts";
import type { QueryPlan } from "../core/QueryPlan.ts";
import type { Context, JsonObject } from "../core/types.ts";
import { applyOrder, applyPaging, fieldsNamed } from "../backends/util/scan.ts";
import { and, contains, isNotNull, isNull, or } from "../expressions/builders.ts";
import type { Expression } from "../expressions/Expression.ts";
import { parse } from "../expressions/parse.ts";
import { TextScorer, textWords, type HeldTerms, type TextFields, type TextQuery } from "../expressions/textSearch.ts";
import { wordListName } from "./derived.ts";
import { byUuid, pages } from "./nearest.ts";

export interface WordSearch extends TextSearchOptions {
  /** The fields to search, each covered by the index. */
  fields: TextFields;
  /** The query, its terms as typed (`typedTextQuery`). */
  query: TextQuery;
  limit?: number;
}

/** Records per read of their texts, and of whole ones. */
const TEXTS = 1_000;
const RECORDS = 500;

/**
 * How many words a read asks the lists for: where a record needs all of them, each is a condition, and a parameter,
 * of its own for each list, of which D1 takes 100 with the collection's own filter and a read rule among them.
 * Where any will do, a list is asked for them at once.
 */
const MOST_CONDITIONS = 60;
const MOST_OF_ANY = 200;

/**
 * The records among `plan`'s that `search.query` matches, as stored rows with their scores: best first, equal
 * ones in the plan's order and then by uuid.
 */
export async function wordSearchRows(backend: Backend, ctx: Context, plan: QueryPlan, search: WordSearch): Promise<Array<{ row: JsonObject; score: number }>> {
  const { fields, query, match, limit } = search;
  if (limit === 0) return [];
  const names: readonly string[] = Array.isArray(fields) ? fields : Object.keys(fields);
  const { model, order } = plan;
  const where = and(parse(plan.where), narrowed(names, query, match)).serialize();
  const scorer = new TextScorer(fields, query, { match, matching: "words" });
  // A store that sorts in memory has whole records in its hands with every read: one is enough.
  const whole = !backend.capabilities.sortPushdown;
  const held = new Map<JsonObject, HeldTerms>();
  const keep = ["uuid", ...fieldsNamed(order)];
  const note = (rows: readonly JsonObject[]) => {
    for (const row of rows) {
      const terms = scorer.held(row);
      // Of a record that isn't whole only its place in the order is kept, not its text.
      if (terms) held.set(whole ? row : Object.fromEntries(keep.filter((name) => name in row).map((name) => [name, row[name]!])), terms);
    }
  };
  if (whole) note(await backend.query({ model, where, order: [], paging: { start: 0 } }, ctx));
  else {
    const texts = new Set([...names.map((name) => name.split(".")[0]!), ...fieldsNamed(order)]);
    for await (const rows of pages(backend, ctx, model, where, [...texts], TEXTS, Infinity)) note(rows);
  }

  const matching = applyPaging(applyOrder([...held.keys()], [...order, { property: "uuid", descending: false }]), plan.paging);
  const scores = scorer.scores(matching.map((row) => held.get(row)!));
  const hits = matching.map((row, i) => ({ row, score: scores[i]! })).sort((a, b) => b.score - a.score).slice(0, limit);
  if (whole) return hits;

  // Under the filter again, and with the text it has now: a record may have been changed since.
  const records = new Map<unknown, JsonObject>();
  for (let at = 0; at < hits.length; at += RECORDS) {
    const uuids = hits.slice(at, at + RECORDS).map(({ row }) => String(row.uuid));
    for (const row of await byUuid(backend, ctx, model, plan.where, uuids)) if (scorer.held(row)) records.set(row.uuid, row);
  }
  return hits.flatMap(({ row: { uuid }, score }) => (records.has(uuid) ? [{ row: records.get(uuid)!, score }] : []));
}

/**
 * A condition every record meets that `query` matches, and as few others as the lists can tell: a record without a
 * list yet is always among them. Where every term is required, some of the words are enough, and the longest are
 * likely the rarest. Where any is, none can be left out: a query of too many reads every record, as the common
 * words in it would have it do anyway.
 */
function narrowed(names: readonly string[], query: TextQuery, match: TextSearchOptions["match"]): Expression {
  const lists = names.map(wordListName);
  const terms = query.include.map(textWords).filter((words) => words.length > 0);
  const longest = (words: readonly string[]) => [...new Set(words)].sort((a, b) => b.length - a.length);
  const any = match === "any" && terms.length > 1;
  const words = longest(any ? terms.map((term) => longest(term)[0]!) : terms.flat());
  const unlisted = lists.map((list) => isNull(list));
  // Every record, in a condition that names the lists: a policy that hides one of them refuses the search.
  if (words.length === 0 || (any && words.length > MOST_OF_ANY)) return or(...unlisted, ...lists.map((list) => isNotNull(list)));
  if (any) return or(...unlisted, ...lists.flatMap((list) => words.map((word) => contains(list, word))));
  const most = Math.max(1, Math.floor(MOST_CONDITIONS / lists.length));
  return or(...unlisted, and(...words.slice(0, most).map((word) => or(...lists.map((list) => contains(list, word))))));
}
