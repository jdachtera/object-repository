/**
 * Joins, phase 2, on every engine: a correlated `existsIn` (the other model's field compared with this
 * record's, `outer(…)`), sorting and filtering by another model's aggregate (`relatedCount`, …) with the
 * sort and offset paging in the store, and `having` on grouped aggregates.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, nullable, text } from "../properties/factories.js";
import { and, eq, existsIn, gte, notExistsIn, compare } from "../expressions/builders.js";
import { field, outer, relatedCount, relatedMax, relatedSum } from "../expressions/values.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("jn_");

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const topics = orm.define({ name: "jn_topics", properties: { tid: integer(), title: text(), highest: integer() } });
  const reads = orm.define({ name: "jn_reads", properties: { topic: integer(), user: integer(), last_read: nullable(integer()), level: integer() } });
  const tags = orm.define({ name: "jn_tags", properties: { name: text() } });
  const tagged = orm.define({ name: "jn_tagged", properties: { tag: text(), post: integer(), words: integer() }, softDelete: true });
  await orm.ready();
  for (const [tid, highest] of [[10, 5], [11, 8], [12, 3], [13, 1]] as const) topics.save(topics.createInstance({ uuid: `t${tid}`, tid, title: `topic ${tid}`, highest }));
  const readRows: Array<[number, number, number | null, number]> = [
    [10, 2, 5, 2], // read to the end
    [11, 2, 4, 2], // unread posts: 4 < 8
    [12, 2, null, 2], // never read
    [11, 3, 1, 1], // another user
    [13, 2, 0, 0] // muted
  ];
  readRows.forEach(([topic, user, last_read, level], i) => reads.save(reads.createInstance({ uuid: `r${i}`, topic, user, last_read, level })));
  for (const name of ["news", "tech", "cafe", "empty"]) tags.save(tags.createInstance({ uuid: name, name }));
  const taggedRows: Array<[string, number, number]> = [["news", 1, 100], ["news", 2, 50], ["news", 3, 10], ["tech", 1, 100], ["tech", 4, 300], ["cafe", 5, 20]];
  taggedRows.forEach(([tag, post, words], i) => tagged.save(tagged.createInstance({ uuid: `g${i}`, tag, post, words })));
  tagged.save(tagged.createInstance({ uuid: "gx", tag: "cafe", post: 6, words: 999 }));
  await topics.persist();
  tagged.remove((await tagged.get("gx"))!); // soft-deleted: counted nowhere
  await tagged.persist();

  const tids = async (q: ReturnType<typeof topics.all>) => (await q.sort("tid").list()).map((t) => t.tid);
  const tracked = and(eq("user", 2), gte("level", 2));
  const unreadTopics = existsIn("jn_reads", { tid: "topic" }, and(tracked, compare(field("last_read"), "<", outer("highest"))));
  const correlated = {
    unread: await tids(topics.all().filter(unreadTopics)),
    readUp: await tids(topics.all().filter(notExistsIn("jn_reads", { tid: "topic" }, and(eq("user", 2), compare(field("last_read"), "<", outer("highest")))))),
    count: await topics.all().filter(unreadTopics).count()
  };

  const byPosts = relatedCount("jn_tagged", { on: { uuid: "tag" } });
  const names = async (q: ReturnType<typeof tags.all>) => (await q.list()).map((t) => t.name);
  const aggregates = {
    byCount: await names(tags.all().sort(byPosts, { descending: true }).sort("name")),
    firstTwo: await names(tags.all().sort(byPosts, { descending: true }).sort("name").slice(0, 2)),
    words: await names(tags.all().sort(relatedSum("jn_tagged", field("words"), { on: { uuid: "tag" } }), { descending: true }).sort("name")),
    longestNull: await names(tags.all().sort(relatedMax("jn_tagged", field("words"), { on: { uuid: "tag" }, where: gte("words", 60) }), { nulls: "last" }).sort("name")),
    busy: await names(tags.all().filter(compare(byPosts, ">=", 2)).sort("name")),
    selected: (await tags.all().sort(byPosts, { descending: true }).sort("name").select({ name: true })).map((t) => t.name),
    uuids: await tags.all().sort(byPosts, { descending: true }).sort("name").listUuids(),
    pagingRefused: await tags.all().sort(byPosts).page({ limit: 2 }).then(() => "paged", (error: Error) => (/keyset/.test(error.message) ? "refused" : error.message))
  };

  const groups = (await tagged.all().groupBy("tag", (a) => ({ n: a.count(), words: a.sum("words") }), { having: gte("n", 2) })).sort((l, r) => String(l.key).localeCompare(String(r.key)));
  return { correlated, aggregates, having: groups };
}

describe("joins, phase 2", () => {
  onEveryEngine(engines, "correlated existsIn, related aggregates, having", scenario);

  it("the reference's answers", async () => {
    expect(await scenario(engines.reference())).toEqual({
      correlated: { unread: [11], readUp: [10, 12], count: 1 },
      aggregates: {
        byCount: ["news", "tech", "cafe", "empty"],
        firstTwo: ["news", "tech"],
        words: ["tech", "news", "cafe", "empty"],
        longestNull: ["news", "tech", "cafe", "empty"],
        busy: ["news", "tech"],
        selected: ["news", "tech", "cafe", "empty"],
        uuids: ["news", "tech", "cafe", "empty"],
        pagingRefused: "refused"
      },
      having: [
        { key: "news", n: 3, words: 160 },
        { key: "tech", n: 2, words: 400 }
      ]
    });
  });

  it("refuses outer() in a condition that isn't a value comparison", async () => {
    const orm = new RepositoryManager({ backend: engines.reference() });
    const topics = orm.define({ name: "jn_topics", properties: { tid: integer(), highest: integer() } });
    orm.define({ name: "jn_reads", properties: { topic: integer(), last_read: integer() } });
    await orm.ready();
    const filter = existsIn("jn_reads", { tid: "topic" }, { serialize: () => ({ type: "any", property: "x", predicate: { type: "expr", left: { type: "outer", path: "highest" }, comparator: "=", right: { type: "lit", value: 1 } } }) } as never);
    await expect(topics.all().filter(filter).list()).rejects.toThrow(/can only compare value expressions/);
  });
});
