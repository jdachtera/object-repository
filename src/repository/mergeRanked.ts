/** The rank that counts half as much as the first (reciprocal rank fusion's usual constant). */
const RANK_OFFSET = 60;

/**
 * One ranking of several lists of hits of the same model, each best first: what `search()` and `nearest()` found
 * for one question, say. Their scores don't compare (a word score, a cosine), so a record counts by its place
 * in each list it is in: `1 / (60 + place)`, summed (reciprocal rank fusion). That sum is the score of the
 * result; ties go to what the earlier list has first.
 *
 *   const [byText, byVector] = await Promise.all([
 *     chunks.all().search(question, { fields: ["content"], index: "content_text", match: "any", limit: 50 }),
 *     chunks.all().nearest("embedding", questionVector, { limit: 50 })
 *   ]);
 *   const best = mergeRanked([byText, byVector], { limit: 10 });
 */
export function mergeRanked<T extends { uuid: string }>(
  lists: ReadonlyArray<ReadonlyArray<{ record: T; score: number }>>,
  options: { limit?: number } = {}
): Array<{ record: T; score: number }> {
  const merged = new Map<string, { record: T; score: number }>();
  for (const list of lists) {
    list.forEach(({ record }, at) => {
      const hit = merged.get(record.uuid) ?? { record, score: 0 };
      hit.score += 1 / (RANK_OFFSET + at + 1);
      merged.set(record.uuid, hit);
    });
  }
  return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, options.limit);
}
