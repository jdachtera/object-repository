/**
 * Discourse's queries, replayed on every engine (reference, SQLite, IndexedDB, pg-mem, Postgres, MySQL 8,
 * Mongo). Each case ports one real code path from discourse/discourse (file + method named in its title and
 * comment) against the models in models.ts and the instance in seed.ts, and is labelled:
 *
 * - SUPPORTED — expressible with the public API; `onEveryEngine` holds every engine to the reference, and
 *   the scenario also asserts the answer Discourse itself gives for the seed.
 * - GAP — not expressible (or only with a workaround). The test pins the workaround that DOES work (so the
 *   fixture still exercises the library), and the comment says what is missing and what it costs.
 *
 * Bugs found while porting live in bugs.test.ts (as `it.fails`). Where the natural port hit one of them, the
 * comment here names it (discourse-N) and the case uses the formulation that works.
 */
import { describe, expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import type { Expression } from "../../expressions/Expression.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import type { Repository } from "../../repository/Repository.ts";
import { integer, text } from "../../properties/factories.ts";
import {
  and,
  or,
  eq,
  neq,
  gt,
  gte,
  lt,
  lte,
  between,
  inList,
  notInList,
  isNull,
  isNotNull,
  includesText,
  startsWith,
  contains,
  size
} from "../../expressions/builders.ts";
import { field, add, cond, cmp, allOf, coalesce, dateToString } from "../../expressions/values.ts";
import { inc, unset } from "../../repository/patch.ts";
import { useEngines, onEveryEngine } from "../../testing/engines.testutil.ts";
import { defineDiscourseModels, NL, REASON, POST_TYPE, PA, FLAG_TYPES, UA, UA_ORDER, NT, LIKE_TYPES, type DiscourseModels } from "./models.ts";
import { seedDiscourse, utc, NOW } from "./seed.ts";

const engines = useEngines("dc_");

/** A seeded Discourse on `backend`. */
async function forum(backend: Backend): Promise<{ orm: RepositoryManager; m: DiscourseModels }> {
  const orm = new RepositoryManager({ backend });
  const m = defineDiscourseModels(orm);
  // Settle provisioning before seeding, so a failed index build shows up here (writes wait for it anyway).
  await orm.ready();
  await seedDiscourse(m);
  return { orm, m };
}

/** A second process over the same store (empty identity map), to read back what was really persisted. */
function reopen(backend: Backend): DiscourseModels {
  return defineDiscourseModels(new RepositoryManager({ backend }));
}

type Row = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRepo = Repository<any>;
const iso = (d: unknown): string | null => (d instanceof Date ? d.toISOString() : null);
const ids = (rows: Array<{ id: number }>): number[] => rows.map((r) => r.id);
const sortedIds = (rows: Array<{ id: number }>): number[] => ids(rows).sort((a, b) => a - b);
const num = (v: unknown): number => Number(v);
/**
 * The site settings the ported code reads (config/site_settings.yml): max_category_nesting is raised from its
 * default 2 to its maximum 3 (the seed has a three-level tree); the auto-track threshold is the default (5 min);
 * per_page is lowered from 30 so the small seed pages.
 */
const SETTINGS = { max_category_nesting: 3, default_other_auto_track_topics_after_msecs: 300_000, per_page: 3 };

/** AUTO_INCREMENT stand-in: Discourse gets ids from sequences; the port allocates max(id) + 1 (GAP, see wordpress-16). */
async function nextId(repo: AnyRepo, withDeleted = false): Promise<number> {
  const q = withDeleted ? repo.all().includeDeleted() : repo.all();
  const { maxId } = await q.aggregate((a) => ({ maxId: a.max(field("id")) }));
  return maxId + 1;
}

/**
 * `update_all(flag: true/false)` on a boolean column, ported as read + save. The natural port —
 * `patchWhere(filter, { read: true })` — throws on SQLite (BUG discourse-4), so every boolean `update_all`
 * in this file goes through here: one read plus one write per row instead of one UPDATE.
 */
async function updateAllBoolean(repo: AnyRepo, filter: Expression, fields: Row): Promise<number> {
  const rows = await repo.all().filter(filter).list();
  for (const row of rows) repo.save(Object.assign(row, fields));
  if (rows.length) await repo.persist();
  return rows.length;
}

/** Category.subcategory_ids — the recursive CTE, walked one level per query (GAP: no recursive query). */
async function subcategoryIds(m: DiscourseModels, categoryId: number, maxDepth = SETTINGS.max_category_nesting): Promise<number[]> {
  const out = [categoryId];
  let frontier = [categoryId];
  for (let depth = 1; depth < maxDepth && frontier.length; depth++) {
    frontier = ids(await m.categories.all().filter(inList("parent_category_id", frontier)).list());
    out.push(...frontier);
  }
  return out.sort((a, b) => a - b);
}

/** `Topic.listable_topics` + `visible` + the default scope: what every TopicQuery list starts from. */
const listable = (): Expression => and(neq("archetype", "private_message"), eq("visible", true));

/**
 * `onEveryEngine` minus the named engines, with the harness's contract (each engine held to the reference).
 * Used for exactly one case, which a pg-mem parser failure (BUG discourse-6, pinned in bugs.test.ts) makes
 * unrunnable there.
 */
function onEveryEngineExcept(skip: string[], title: string, scenario: (backend: Backend) => Promise<unknown>): void {
  for (const engine of engines.list.filter((e) => !skip.includes(e.name))) {
    it(`${title} [${engine.name}]`, async (context) => {
      const backend = await engine.open();
      if (!backend) return context.skip();
      const expected = await scenario(engines.reference());
      try {
        expect(await scenario(backend)).toEqual(expected);
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    }, 120_000);
  }
}

describe("discourse", () => {
  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Posting — lib/post_creator.rb, app/models/topic.rb (next_post_number), app/models/post.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — PostCreator#create for a reply (without its surrounding transaction; see the GAP below):
  //   set_reply_info: Post.where(topic_id:, post_number: reply_to_post_number).select(:user_id, :post_type).first
  //   Topic.next_post_number: SELECT coalesce(max(post_number),0) FROM posts WHERE topic_id = ?  (raw SQL —
  //     trashed posts count, so `includeDeleted()`), then UPDATE topics SET highest_staff_post_number =
  //     :highest + 1, highest_post_number = :highest + 1, reply_count = reply_count + 1, posts_count =
  //     posts_count + 1 WHERE id = :topic_id RETURNING highest_post_number   → patch() (returns the row)
  //   save_reply_relationships: post_replies.create + Post.where(id:).update_all("reply_count = reply_count + 1")
  //   update_topic_stats: topic.update_columns(last_posted_at, last_post_user_id, word_count, bumped_at)
  //   track_latest_on_category: Category.where(id:).update_all(latest_post_id:)
  //   track_topic: TopicUser.change(user, topic, posted: true, last_read_post_number:, last_posted_at:)
  //   UserActionManager.post_created: REPLY for the author, RESPONSE for the replied-to author
  onEveryEngine(engines, "PostCreator: reply to a post (next_post_number, reply info, counters, post_replies, topic_users, user_actions)", async (backend) => {
    const { m } = await forum(backend);
    const at = utc(2026, 1, 6, 9);
    const author = 5;
    const topicId = 11;
    const replyTo = 3;
    const raw = "Still broken for me on iOS Safari 17.2";

    const [replied] = await m.posts.all().filter(and(eq("topic_id", topicId), eq("post_number", replyTo))).list();
    const { highest } = await m.posts.all().includeDeleted().filter(eq("topic_id", topicId)).aggregate((a) => ({ highest: a.max("post_number") }));
    const topic = (await m.topics.patch(String(topicId), {
      highest_staff_post_number: highest + 1,
      highest_post_number: highest + 1,
      reply_count: inc(1),
      posts_count: inc(1)
    }))!;
    const postNumber = topic.highest_post_number;
    const id = await nextId(m.posts, true);
    const words = raw.split(/\s+/).length;
    m.posts.save(
      m.posts.createInstance({
        uuid: String(id),
        id,
        topic_id: topicId,
        user_id: author,
        post_number: postNumber,
        reply_to_post_number: replyTo,
        reply_to_user_id: replied!.user_id,
        post_type: POST_TYPE.regular,
        raw,
        cooked: `<p>${raw}</p>`,
        sort_order: postNumber,
        word_count: words,
        created_at: at,
        updated_at: at
      })
    );
    m.postReplies.save(m.postReplies.createInstance({ uuid: `${replied!.id}:${id}`, post_id: replied!.id, reply_post_id: id, created_at: at }));
    await m.posts.persist();
    await m.posts.patchWhere(eq("id", replied!.id), { reply_count: inc(1) });
    await m.topics.patch(String(topicId), { last_posted_at: at, last_post_user_id: author, word_count: (topic.word_count ?? 0) + words, bumped_at: at, updated_at: at });
    await m.categories.patchWhere(eq("id", topic.category_id), { latest_post_id: id });
    // TopicUser.change(posted: true, …) — one update_all with a boolean: read + save (BUG discourse-4 on SQLite).
    const changed = await updateAllBoolean(m.topicUsers, and(eq("topic_id", topicId), eq("user_id", author)), { posted: true, last_read_post_number: postNumber, last_posted_at: at });
    m.userActions.save(m.userActions.createInstance({ action_type: UA.REPLY, user_id: author, acting_user_id: author, target_topic_id: topicId, target_post_id: id, created_at: at }));
    m.userActions.save(m.userActions.createInstance({ action_type: UA.RESPONSE, user_id: replied!.user_id, acting_user_id: author, target_topic_id: topicId, target_post_id: id, created_at: at }));
    await m.userActions.persist();

    const r = reopen(backend);
    const post = (await r.posts.get(String(id)))!;
    const t = (await r.topics.get(String(topicId)))!;
    const result = {
      post: { id: post.id, post_number: post.post_number, reply_to_post_number: post.reply_to_post_number, reply_to_user_id: post.reply_to_user_id, sort_order: post.sort_order },
      topic: { highest: t.highest_post_number, staff: t.highest_staff_post_number, posts: t.posts_count, replies: t.reply_count, words: t.word_count, bumped: iso(t.bumped_at), last_user: t.last_post_user_id },
      repliedReplyCount: (await r.posts.get(String(replied!.id)))!.reply_count,
      categoryLatest: (await r.categories.get(String(topic.category_id)))!.latest_post_id,
      topicUserRowsChanged: changed,
      topicUser: (await r.topicUsers.all().filter(and(eq("topic_id", topicId), eq("user_id", author))).list()).map((tu) => [tu.last_read_post_number, iso(tu.last_posted_at)]),
      actions: (await r.userActions.all().filter(eq("target_post_id", id)).list()).map((a) => [a.action_type, a.user_id]).sort()
    };
    // Discourse: post #10 (the trashed #6 and the whisper #9 still take numbers), 8 public posts.
    expect(result.post.post_number).toBe(10);
    expect(result.topic).toMatchObject({ highest: 10, staff: 10, posts: 8, replies: 6, words: 104 + 8, last_user: 5 });
    expect(result.topicUser).toEqual([[10, at.toISOString()]]);
    expect(result.repliedReplyCount).toBe(3);
    expect(result.categoryLatest).toBe(id);
    return result;
  });

  // SUPPORTED — the post-number race PostCreator guards with DistributedMutex: two creators that read the same
  // max(post_number) both try #10; UNIQUE (topic_id, post_number) refuses the second on every engine. The
  // composite natural key also serves the lookups (Post#reply_to_post, TopicView#get_sort_order).
  // (Which error class is thrown differs per engine — UniqueConstraintError only on the reference/SQLite, see
  // magento's findings — so the port checks only that the write was refused.)
  onEveryEngine(engines, "posts: UNIQUE (topic_id, post_number) refuses a racing duplicate post number", async (backend) => {
    const { m } = await forum(backend);
    const { highest } = await m.posts.all().includeDeleted().filter(eq("topic_id", 11)).aggregate((a) => ({ highest: a.max("post_number") }));
    const draft = (id: number, user: number) =>
      m.posts.createInstance({ uuid: String(id), id, topic_id: 11, user_id: user, post_number: highest + 1, raw: `from ${user}`, cooked: "", sort_order: highest + 1, created_at: NOW });
    m.posts.save(draft(900, 1));
    await m.posts.persist();
    m.posts.save(draft(901, 2));
    let refused = false;
    try {
      await m.posts.persist();
    } catch {
      refused = true;
    }
    const r = reopen(backend);
    const winners = await r.posts.all().filter(and(eq("topic_id", 11), eq("post_number", highest + 1))).list();
    expect(refused).toBe(true);
    return { refused, winners: ids(winners), loserStored: (await r.posts.get("901")) !== null };
  });

  // GAP — PostCreator#create runs everything above inside `Post.transaction` (under DistributedMutex
  // "topic_id_N"), and next_post_number is an `UPDATE … RETURNING` inside it. The natural port — `patch()`
  // inside `orm.transaction` — is refused on the write-batching engines (reference, SQLite, IndexedDB, Mongo:
  // "cannot run inside a transaction on a non-transactional backend") and works only on Postgres/MySQL
  // (pinned below). The portable workaround is read-modify-write `save()`s queued in the transaction: atomic on
  // commit and discarded when PostCreator rolls back (here: a validation error raised after the topic was
  // built), but with no isolation against a concurrent poster — Discourse's mutex has no counterpart.
  onEveryEngine(engines, "GAP: PostCreator in a transaction — new topic + first post as queued saves; a failure rolls everything back", async (backend) => {
    const { orm, m } = await forum(backend);
    const at = utc(2026, 1, 6, 12);
    const create = async (title: string, raw: string) =>
      orm.transaction(async () => {
        const topicId = await nextId(m.topics, true);
        const postId = await nextId(m.posts, true);
        m.topics.save(
          m.topics.createInstance({ uuid: String(topicId), id: topicId, title, category_id: 2, user_id: 4, bumped_at: at, created_at: at, last_posted_at: at, last_post_user_id: 4, highest_post_number: 1, highest_staff_post_number: 1, posts_count: 1, word_count: raw.split(" ").length })
        );
        if (raw.length < 20) throw new Error("Body is too short (minimum is 20 characters)"); // PostCreator#valid? → rollback_from_errors!
        m.posts.save(m.posts.createInstance({ uuid: String(postId), id: postId, topic_id: topicId, user_id: 4, post_number: 1, raw, cooked: `<p>${raw}</p>`, sort_order: 1, created_at: at }));
        const category = (await m.categories.get("2"))!;
        m.categories.save(Object.assign(category, { latest_topic_id: topicId, latest_post_id: postId }));
        m.topicUsers.save(m.topicUsers.createInstance({ topic_id: topicId, user_id: 4, notification_level: NL.watching, notifications_reason_id: REASON.created_topic, posted: true, last_read_post_number: 1 }));
        m.userActions.save(m.userActions.createInstance({ action_type: UA.NEW_TOPIC, user_id: 4, acting_user_id: 4, target_topic_id: topicId, target_post_id: postId, created_at: at }));
        return topicId;
      });
    let error = "";
    try {
      await create("Too short", "hi");
    } catch (e) {
      error = (e as Error).message;
    }
    const before = reopen(backend);
    const afterRollback = { topics: await before.topics.all().count(), latest: (await before.categories.get("2"))!.latest_topic_id ?? null };
    const topicId = await create("Feature: dark mode for the composer", "Please add a dark mode for the composer, it is too bright at night.");
    const r = reopen(backend);
    const committed = {
      topic: (await r.topics.get(String(topicId)))?.title,
      firstPost: (await r.posts.all().filter(eq("topic_id", topicId)).list()).map((p) => p.post_number),
      category: (await r.categories.get("2"))!.latest_topic_id,
      topicUser: (await r.topicUsers.all().filter(eq("topic_id", topicId)).list()).map((tu) => tu.notification_level),
      actions: (await r.userActions.all().filter(eq("target_topic_id", topicId)).list()).map((a) => a.action_type)
    };
    expect(afterRollback).toEqual({ topics: 8, latest: null });
    expect(committed).toEqual({ topic: "Feature: dark mode for the composer", firstPost: [1], category: 19, topicUser: [NL.watching], actions: [UA.NEW_TOPIC] });
    return { error, afterRollback, topicId, committed };
  });

  describe("GAP: next_post_number's UPDATE … RETURNING inside the transaction (natural port)", () => {
    const naturalPort = async (backend: Backend) => {
      const { orm, m } = await forum(backend);
      return orm.transaction(async (tx) => {
        const topics = tx.repository<typeof m.topics>("dc_topics");
        const topic = await topics.patch("11", { highest_post_number: inc(1), posts_count: inc(1) });
        return topic?.highest_post_number;
      });
    };
    it("is refused on the write-batching reference", async () => {
      await expect(naturalPort(engines.reference())).rejects.toThrow(/cannot run inside a transaction on a non-transactional backend/);
    });
    it("works inside a real Postgres transaction", async (context) => {
      const backend = await engines.list.find((e) => e.name === "Postgres")!.open();
      if (!backend) return context.skip();
      expect(await naturalPort(backend)).toBe(9);
    });
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Reading a topic — lib/topic_view.rb, app/models/post.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — TopicView: the post stream for a regular user and for staff (whispers only for staff,
  // trashed posts hidden by the default scope), #filter_posts_paged (OFFSET/LIMIT over sort_order),
  // #filter_posts_near (`reverse_order.where("sort_order < ?").limit(n)` + `where("sort_order >= ?")`),
  // #has_deleted? (`with_deleted.where.not(deleted_at: nil).where("post_number > 1")`),
  // Post#reply_to_post and #reply_notification_target (`user_id <> :user_id`).
  onEveryEngine(engines, "TopicView: post stream, filter_posts_paged, filter_posts_near, has_deleted?, reply_to_post", async (backend) => {
    const { m } = await forum(backend);
    const visibleTypes = (staff: boolean) => (staff ? [POST_TYPE.regular, POST_TYPE.moderator_action, POST_TYPE.small_action, POST_TYPE.whisper] : [POST_TYPE.regular, POST_TYPE.moderator_action, POST_TYPE.small_action]);
    const filtered = (staff: boolean) => m.posts.all().filter(and(eq("topic_id", 11), inList("post_type", visibleTypes(staff))));
    const numbers = (rows: Array<{ post_number: number }>) => rows.map((p) => p.post_number);
    const limit = 3;
    const paged = async (staff: boolean, page: number) => numbers(await filtered(staff).sort("sort_order").slice(limit * (page - 1), limit * page).list());
    const near = async (postNumber: number, lim: number) => {
      const [anchor] = await m.posts.all().includeDeleted().filter(and(eq("topic_id", 11), eq("post_number", postNumber))).list();
      const before = Math.max(1, Math.floor(lim / 4));
      const beforeRows = await filtered(false).filter(lt("sort_order", anchor!.sort_order)).sort("sort_order", true).slice(0, before).list();
      const after = await filtered(false).filter(gte("sort_order", anchor!.sort_order)).sort("sort_order").slice(0, lim - beforeRows.length).list();
      let rows = [...beforeRows, ...after];
      if (rows.length < lim) {
        // "if post_ids.length < @limit": fill from further before the anchor
        const more = await filtered(false).filter(lt("sort_order", anchor!.sort_order)).sort("sort_order", true).slice(beforeRows.length, beforeRows.length + lim - rows.length).list();
        rows = [...rows, ...more];
      }
      return numbers(rows).sort((a, b) => a - b); // filter_posts_by_ids re-reads them in sort_order
    };
    const [post8] = await m.posts.all().filter(and(eq("topic_id", 11), eq("post_number", 8))).list();
    const [replyTo] = await m.posts.all().filter(and(eq("topic_id", 11), eq("post_number", post8!.reply_to_post_number))).list();
    const [post4] = await m.posts.all().filter(and(eq("topic_id", 11), eq("post_number", 4))).list();
    const [target] = await m.posts.all().filter(and(eq("topic_id", 11), eq("post_number", post4!.reply_to_post_number), neq("user_id", post4!.user_id))).list();
    const result = {
      stream: numbers(await filtered(false).sort("sort_order").list()),
      staffStream: numbers(await filtered(true).sort("sort_order").list()),
      page2: await paged(false, 2),
      staffPage3: await paged(true, 3),
      near5: await near(5, 4),
      near8: await near(8, 4),
      hasDeleted: (await m.posts.all().includeDeleted().filter(and(eq("topic_id", 11), isNotNull("deleted_at"), gt("post_number", 1))).count()) > 0,
      replyToPost: replyTo!.id,
      replyNotificationTarget: target!.user_id
    };
    expect(result).toEqual({
      stream: [1, 2, 3, 4, 5, 7, 8],
      staffStream: [1, 2, 3, 4, 5, 7, 8, 9],
      page2: [4, 5, 7],
      staffPage3: [8, 9],
      near5: [4, 5, 7, 8],
      near8: [4, 5, 7, 8],
      hasDeleted: true,
      replyToPost: 105,
      replyNotificationTarget: 2
    });
    return result;
  });

  // GAP — TopicView#get_sort_order's fallback when the post number doesn't exist:
  //   SELECT posts.sort_order FROM posts WHERE posts.topic_id = ? ORDER BY @(post_number - N) LIMIT 1
  // There is no ORDER BY an expression. Workaround: two queries (the nearest at/below N, the nearest above
  // N) and the closer one picked in JS (ties go to the lower number). Raw SQL: trashed posts included.
  onEveryEngine(engines, "GAP: TopicView#get_sort_order — ORDER BY @(post_number - N) as two nearest-neighbour queries", async (backend) => {
    const { m } = await forum(backend);
    const nearest = async (topicId: number, n: number) => {
      const base = m.posts.all().includeDeleted().filter(eq("topic_id", topicId));
      const [below] = await base.filter(lte("post_number", n)).sort("post_number", true).slice(0, 1).list();
      const [above] = await base.filter(gt("post_number", n)).sort("post_number").slice(0, 1).list();
      const pick = !below ? above : !above ? below : n - below.post_number <= above.post_number - n ? below : above;
      return pick?.sort_order ?? null;
    };
    const result = { far: await nearest(11, 30), before: await nearest(11, -4), trashed: await nearest(11, 6), otherTopic: await nearest(12, 100) };
    expect(result).toEqual({ far: 9, before: 1, trashed: 6, otherTopic: 3 });
    return result;
  });

  // GAP — Post#reply_ids: a recursive CTE over post_replies (`WITH RECURSIVE breadcrumb(id, level)`, joined to
  // posts of the same topic, `MIN(level)` per id, and `count = 1` — "ignore posts that aren't replies to exactly
  // one post"), then `Post.secured(guardian)`. No recursive query: walked one level per query (`inList` on
  // post_replies.post_id), plus one `groupBy("reply_post_id")` for the count. Cost: a round trip per reply level
  // (Discourse allows MAX_REPLY_LEVEL = 1000).
  onEveryEngine(engines, "GAP: Post#reply_ids — recursive reply tree as one query per level + a groupBy for 'replies to exactly one post'", async (backend) => {
    const { m } = await forum(backend);
    const replyIds = async (postId: number, topicId: number) => {
      const level = new Map<number, number>();
      let frontier = [postId];
      for (let depth = 1; frontier.length && depth <= 1000; depth++) {
        const edges = await m.postReplies.all().filter(inList("post_id", frontier)).list();
        const candidate = [...new Set(edges.filter((e) => e.post_id !== e.reply_post_id).map((e) => e.reply_post_id))];
        const inTopic = ids(await m.posts.all().includeDeleted().filter(and(inList("id", candidate), eq("topic_id", topicId))).list());
        frontier = inTopic.filter((id) => !level.has(id) && id !== postId);
        for (const id of frontier) level.set(id, depth);
      }
      const all = [...level.keys()];
      const counts = await m.postReplies.all().filter(and(inList("reply_post_id", all), neq("post_id", field("reply_post_id")))).groupBy("reply_post_id", (a) => ({ n: a.count() }));
      const single = new Set(counts.filter((c) => c.n === 1).map((c) => num(c.key))); // Postgres returns integer keys as strings (wordpress-6)
      const secured = new Set(ids(await m.posts.all().filter(and(inList("id", all), neq("post_type", POST_TYPE.whisper))).list()));
      return all.filter((id) => single.has(id) && secured.has(id)).sort((a, b) => a - b).map((id) => ({ id, level: level.get(id)! }));
    };
    const result = { op: await replyIds(101, 11), post3: await replyIds(103, 11), leaf: await replyIds(108, 11) };
    expect(result.op).toEqual([
      { id: 103, level: 1 },
      { id: 104, level: 2 },
      { id: 105, level: 2 },
      { id: 107, level: 3 }
    ]);
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Deleting — lib/post_destroyer.rb, app/models/topic.rb (reset_highest, reset_all_highest!)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — PostDestroyer#perform_delete (a staff trash of a reply) and #recover:
  //   trash!: update_columns(deleted_at:, deleted_by_id:)          → save() of the soft-delete marker
  //   remove_associated_replies: PostReply.where(reply_post_id:).delete_all; each parent's
  //     update_column(:reply_count, p.replies.count)               → remove() each + a count() per parent
  //   remove_associated_notifications: Notification.where(topic_id:, post_number:).delete_all
  //   trash_user_actions: UserAction.where(target_post_id:) → remove_action!
  //   clear_user_posted_flag: unless Post.exists?(topic, user, id <> ?) update_all "posted = false"
  //     (a boolean update_all: read + save, BUG discourse-4 on SQLite)
  //   Topic.reset_highest: highest_(staff_)post_number = COALESCE(MAX(post_number), 0), posts_count = count(*),
  //     word_count = SUM(COALESCE(word_count, 0)), last_posted_at = MAX(created_at), last_post_user_id = the
  //     newest post's user — MAX over a date is BUG redmine-1 on the reference/IndexedDB, so the newest post
  //     is read with ORDER BY created_at DESC LIMIT 1 (which Discourse also does for last_post_user_id);
  //   then UPDATE topic_users SET last_read_post_number = :highest WHERE last_read_post_number > :highest.
  //   PostDestroyer#recover → recover! (restore()) + reset_highest again.
  onEveryEngine(engines, "PostDestroyer: trash a reply (replies, notifications, user actions, posted flag, reset_highest) and recover it", async (backend) => {
    const { m } = await forum(backend);
    const at = utc(2026, 1, 7);
    const resetHighest = async (topicId: number) => {
      const live = m.posts.all().filter(eq("topic_id", topicId));
      const pub = live.filter(notInList("post_type", [POST_TYPE.small_action, POST_TYPE.whisper]));
      const { staff } = await live.filter(neq("post_type", POST_TYPE.small_action)).aggregate((a) => ({ staff: a.max("post_number") }));
      const agg = await pub.aggregate((a) => ({ highest: a.max("post_number"), posts: a.count(), words: a.sum(coalesce(field("word_count"), 0)) }));
      const [newest] = await pub.sort("created_at", true).sort("id", true).slice(0, 1).list();
      const topic = (await m.topics.get(String(topicId)))!;
      await m.topics.patch(String(topicId), {
        highest_staff_post_number: staff,
        highest_post_number: agg.highest,
        posts_count: agg.posts,
        word_count: agg.words,
        ...(newest ? { last_posted_at: newest.created_at } : {}),
        last_post_user_id: newest?.user_id ?? topic.last_post_user_id
      });
      await m.topicUsers.patchWhere(and(eq("topic_id", topicId), gt("last_read_post_number", agg.highest)), { last_read_post_number: agg.highest });
      return agg.highest;
    };
    const destroy = async (postId: number, actor: number) => {
      const post = (await m.posts.get(String(postId)))!;
      m.posts.save(Object.assign(post, { deleted_at: at, deleted_by_id: actor }) as typeof post);
      await m.posts.persist();
      const parents = await m.postReplies.all().filter(eq("reply_post_id", postId)).list();
      for (const pr of parents) m.postReplies.remove(pr);
      await m.postReplies.persist();
      for (const parentId of parents.map((pr) => pr.post_id)) {
        const replyIdsOfParent = (await m.postReplies.all().filter(eq("post_id", parentId)).list()).map((pr) => pr.reply_post_id);
        const count = replyIdsOfParent.length ? await m.posts.all().filter(inList("id", replyIdsOfParent)).count() : 0;
        await m.posts.patch(String(parentId), { reply_count: count });
      }
      for (const n of await m.notifications.all().filter(and(eq("topic_id", post.topic_id), eq("post_number", post.post_number))).list()) m.notifications.remove(n);
      for (const ua of await m.userActions.all().filter(eq("target_post_id", postId)).list()) m.userActions.remove(ua);
      await m.notifications.persist();
      const stillPosted = await m.posts.all().filter(and(eq("topic_id", post.topic_id), eq("user_id", post.user_id), neq("id", postId))).count();
      if (stillPosted === 0) await updateAllBoolean(m.topicUsers, and(eq("topic_id", post.topic_id), eq("user_id", post.user_id)), { posted: false });
      return resetHighest(post.topic_id);
    };
    const snapshot = async (topicId: number) => {
      const r = reopen(backend);
      const t = (await r.topics.get(String(topicId)))!;
      return {
        topic: [t.highest_post_number, t.highest_staff_post_number, t.posts_count, t.word_count, iso(t.last_posted_at), t.last_post_user_id],
        lastRead: (await r.topicUsers.all().filter(eq("topic_id", topicId)).sort("user_id").list()).map((tu) => [tu.user_id, tu.last_read_post_number ?? null, tu.posted])
      };
    };

    const highestAfterDelete = await destroy(108, 1); // Jörg's reply to #5 that also quotes #4
    const r = reopen(backend);
    const afterDelete = {
      ...(await snapshot(11)),
      replyCounts: (await r.posts.all().filter(inList("id", [104, 105])).sort("id").list()).map((p) => p.reply_count),
      postReplies: (await r.postReplies.all().filter(eq("reply_post_id", 108)).count()),
      notifications: await r.notifications.all().filter(and(eq("topic_id", 11), eq("post_number", 8))).count(),
      userActions: await r.userActions.all().filter(eq("target_post_id", 108)).count(),
      stream: (await r.posts.all().filter(eq("topic_id", 11)).sort("post_number").list()).map((p) => p.post_number)
    };
    await destroy(203, 3); // eviltrout's only post in topic 12: clears his `posted` flag
    const topic12 = await snapshot(12);

    await m.posts.restore("108"); // PostDestroyer#recover → recover!
    const highestAfterRecover = await resetHighest(11);
    const afterRecover = await snapshot(11);

    expect(afterDelete.topic).toEqual([7, 9, 6, 95, utc(2026, 1, 4).toISOString(), 1]);
    expect(afterDelete.lastRead).toEqual([[1, 7, true], [2, 5, true], [3, 7, true], [4, 7, true], [5, 7, false]]);
    expect(afterDelete.replyCounts).toEqual([1, 0]);
    expect(topic12.lastRead).toEqual([[1, 2, true], [2, 1, false], [3, 1, false], [4, null, false], [5, 2, true]]);
    expect(afterRecover.topic).toEqual([8, 9, 7, 104, utc(2026, 1, 5, 10).toISOString(), 2]);
    return { highestAfterDelete, afterDelete, topic12, highestAfterRecover, afterRecover };
  });

  // SUPPORTED — Topic.reset_all_highest! (the periodic EnsureDbConsistency job): three GROUP BY topic_id CTEs
  // (X: staff max post_number; Y: public max post_number, count, max(created_at); Z: SUM(COALESCE(word_count,
  // 0))) joined into one UPDATE … WHERE something differs. Ported as groupBy per CTE + a patch per drifted
  // topic. Group keys are Number()-ed (Postgres returns integer keys as strings, wordpress-6); last_posted_at
  // via a sorted read (MAX over a date: redmine-1).
  onEveryEngine(engines, "Topic.reset_all_highest!: grouped recount of every topic's counters, patching only the drifted ones", async (backend) => {
    const { m } = await forum(backend);
    await m.topics.patch("11", { posts_count: 99, highest_post_number: 42 });
    await m.topics.patch("12", { word_count: 0 });
    const live = m.posts.all();
    const publicPosts = live.filter(notInList("post_type", [POST_TYPE.small_action, POST_TYPE.whisper]));
    const X = await live.filter(neq("post_type", POST_TYPE.small_action)).groupBy("topic_id", (a) => ({ staff: a.max("post_number") }));
    const Y = await publicPosts.groupBy("topic_id", (a) => ({ highest: a.max("post_number"), posts: a.count() }));
    const Z = await publicPosts.groupBy("topic_id", (a) => ({ words: a.sum(coalesce(field("word_count"), 0)) }));
    const byTopic = new Map<number, { staff?: number; highest?: number; posts?: number; words?: number }>();
    for (const g of X) byTopic.set(num(g.key), { ...byTopic.get(num(g.key)), staff: g.staff });
    for (const g of Y) byTopic.set(num(g.key), { ...byTopic.get(num(g.key)), highest: g.highest, posts: g.posts });
    for (const g of Z) byTopic.set(num(g.key), { ...byTopic.get(num(g.key)), words: g.words });
    const updated: number[] = [];
    for (const topic of await m.topics.all().filter(inList("id", [...byTopic.keys()])).list()) {
      const x = byTopic.get(topic.id)!;
      if (x.staff === undefined || x.highest === undefined || x.words === undefined) continue;
      if (topic.highest_staff_post_number !== x.staff || topic.highest_post_number !== x.highest || topic.posts_count !== x.posts || topic.word_count !== x.words) {
        await m.topics.patch(topic.uuid, { highest_staff_post_number: x.staff, highest_post_number: x.highest, posts_count: x.posts, word_count: x.words });
        updated.push(topic.id);
      }
    }
    const r = reopen(backend);
    const result = {
      updated: updated.sort((a, b) => a - b),
      counters: (await r.topics.all().includeDeleted().sort("id").list()).map((t) => [t.id, t.highest_post_number, t.highest_staff_post_number, t.posts_count, t.word_count])
    };
    expect(result.updated).toEqual([11, 12]);
    expect(result.counters.find((c) => c[0] === 11)).toEqual([11, 8, 9, 7, 104]);
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Per-user topic state — app/models/topic_user.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — TopicUser.change (`update_all` first; `create_missing_record` when 0 rows changed),
  // .track_visit! (same shape for last_visited_at), .auto_notification (the `notifications_reason_id IS NULL OR
  // (notification_level < :max AND notification_level > :min)` guard), and the RecordNotUnique race that
  // `change` rescues: UNIQUE (user_id, topic_id) refuses a second row for the same pair on every engine.
  onEveryEngine(engines, "TopicUser.change / track_visit! / auto_notification, and the (user_id, topic_id) unique race", async (backend) => {
    const { m } = await forum(backend);
    const change = async (userId: number, topicId: number, attrs: Row) => {
      const a = { ...attrs };
      if (a.notification_level !== undefined) {
        a.notifications_changed_at ??= NOW;
        a.notifications_reason_id ??= REASON.user_changed;
      }
      const rows = await m.topicUsers.patchWhere(and(eq("topic_id", topicId), eq("user_id", userId)), a as never);
      if (rows === 0) {
        if (a.notification_level === undefined) {
          const [uo] = await m.userOptions.all().filter(eq("user_id", userId)).list();
          const autoTrackAfter = uo?.auto_track_topics_after_msecs ?? SETTINGS.default_other_auto_track_topics_after_msecs;
          if (autoTrackAfter >= 0 && autoTrackAfter <= Number(a.total_msecs_viewed ?? 0)) a.notification_level = NL.tracking;
        }
        m.topicUsers.save(m.topicUsers.createInstance({ ...(a as object), user_id: userId, topic_id: topicId, first_visited_at: NOW, last_visited_at: NOW }));
        await m.topicUsers.persist();
      }
      return rows;
    };
    const trackVisit = async (topicId: number, userId: number) => {
      const rows = await m.topicUsers.patchWhere(and(eq("topic_id", topicId), eq("user_id", userId)), { last_visited_at: NOW });
      if (rows === 0) await change(userId, topicId, { last_visited_at: NOW, first_visited_at: NOW });
      return rows;
    };
    const autoNotification = async (userId: number, topicId: number, reason: number, level: number) => {
      const should = await m.topicUsers
        .all()
        .filter(and(eq("user_id", userId), eq("topic_id", topicId), or(isNull("notifications_reason_id"), and(lt("notification_level", level), gt("notification_level", NL.regular)))))
        .count();
      if (should > 0) await change(userId, topicId, { notification_level: level, notifications_reason_id: reason });
      return should > 0;
    };

    const created = await change(6, 14, { notification_level: NL.watching });
    const updated = await change(2, 11, { notification_level: NL.muted });
    const visitNew = await trackVisit(13, 4);
    const visitOld = await trackVisit(11, 4);
    const auto = [
      await autoNotification(5, 11, REASON.created_post, NL.tracking), // reason NULL → changes
      await autoNotification(3, 14, REASON.created_post, NL.tracking), // watching by choice of creation → stays
      await autoNotification(4, 12, REASON.created_post, NL.tracking) // reason NULL → changes
    ];
    let raceRefused = false;
    m.topicUsers.save(m.topicUsers.createInstance({ user_id: 6, topic_id: 14, notification_level: NL.regular }));
    try {
      await m.topicUsers.persist();
    } catch {
      raceRefused = true;
    }
    const r = reopen(backend);
    const row = async (u: number, t: number) =>
      (await r.topicUsers.all().filter(and(eq("user_id", u), eq("topic_id", t))).list()).map((tu) => [tu.notification_level, tu.notifications_reason_id ?? null, iso(tu.notifications_changed_at), iso(tu.first_visited_at)]);
    const result = {
      returned: [created, updated, visitNew, visitOld],
      auto,
      raceRefused,
      rows: { "6/14": await row(6, 14), "2/11": await row(2, 11), "4/13": await row(4, 13), "5/11": await row(5, 11), "3/14": await row(3, 14), "4/12": await row(4, 12) }
    };
    expect(result.returned).toEqual([0, 1, 0, 1]);
    expect(result.auto).toEqual([true, false, true]);
    expect(result.raceRefused).toBe(true);
    expect(result.rows["6/14"]).toEqual([[NL.watching, REASON.user_changed, NOW.toISOString(), NOW.toISOString()]]);
    expect(result.rows["4/13"]).toEqual([[NL.regular, null, null, NOW.toISOString()]]);
    return result;
  });

  // SUPPORTED — TopicUser.update_last_read: one UPDATE … FROM topic_users JOIN topics JOIN user_options with
  //   last_read_post_number = LEAST(CASE WHEN :whisperer THEN highest_staff_post_number ELSE highest_post_number
  //     END, GREATEST(:post_number, tu.last_read_post_number)),
  //   total_msecs_viewed = LEAST(tu.total_msecs_viewed + :msecs, 86400000),
  //   notification_level = CASE WHEN tu.notifications_reason_id IS NULL AND (tu.total_msecs_viewed + :msecs) >
  //     COALESCE(uo.auto_track_topics_after_msecs, :threshold) AND … AND t.archetype = 'regular' THEN :tracking
  //     ELSE tu.notification_level END
  //   RETURNING the old level; and INSERT_TOPIC_USER_SQL when no row exists.
  // The joined values (topic counters, the user's auto-track setting) are read first; the UPDATE itself is one
  // patch whose SET expressions are `cond`/`cmp`/`add`/`coalesce` over the pre-update row — native on SQLite and
  // Mongo, read-modify-write elsewhere. LEAST/GREATEST are nested `cond`s (GREATEST ignores a NULL last_read).
  onEveryEngine(engines, "TopicUser.update_last_read: LEAST/GREATEST/CASE update as one patch of value expressions, insert when absent", async (backend) => {
    const { m } = await forum(backend);
    const updateLastRead = async (userId: number, topicId: number, postNumber: number, msecs: number) => {
      const user = (await m.users.get(String(userId)))!;
      const whisperer = user.admin || user.moderator;
      const topic = (await m.topics.get(String(topicId)))!;
      const [uo] = await m.userOptions.all().filter(eq("user_id", userId)).list();
      const threshold = uo?.auto_track_topics_after_msecs ?? SETTINGS.default_other_auto_track_topics_after_msecs;
      const highest = whisperer ? topic.highest_staff_post_number : topic.highest_post_number;
      const [before] = await m.topicUsers.all().filter(and(eq("topic_id", topicId), eq("user_id", userId))).list();
      if (!before) {
        m.topicUsers.save(m.topicUsers.createInstance({ user_id: userId, topic_id: topicId, last_read_post_number: postNumber, last_visited_at: NOW, first_visited_at: NOW, notification_level: threshold === 0 ? NL.tracking : NL.regular }));
        await m.topicUsers.persist();
        return { inserted: true };
      }
      const greatest = cond(cmp(field("last_read_post_number"), ">", postNumber), field("last_read_post_number"), postNumber);
      const viewed = add(field("total_msecs_viewed"), msecs);
      const autoTrack = allOf(cmp(coalesce(field("notifications_reason_id"), -1), "=", -1), cmp(viewed, ">", threshold));
      await m.topicUsers.patch(before.uuid, {
        last_read_post_number: cond(cmp(greatest, "<", highest), greatest, highest),
        total_msecs_viewed: cond(cmp(viewed, "<", 86_400_000), viewed, 86_400_000),
        notification_level: topic.archetype === "regular" && threshold >= 0 ? cond(autoTrack, NL.tracking, field("notification_level")) : field("notification_level")
      });
      return { inserted: false, oldLevel: before.notification_level };
    };
    const calls = {
      newReader: await updateLastRead(4, 12, 2, 350_000), // reason NULL, 1 000 + 350 000 ms > 300 000 → tracking
      whisperer: await updateLastRead(3, 12, 3, 70_000), // staff: capped by highest_staff_post_number
      capped: await updateLastRead(1, 11, 4, 90_000_000), // GREATEST keeps 9; msecs capped at a day
      backwards: await updateLastRead(2, 11, 2, 1_000), // reading an older post doesn't move last_read back
      insert: await updateLastRead(6, 13, 1, 5_000)
    };
    const r = reopen(backend);
    const rows = async (pairs: Array<[number, number]>) =>
      Promise.all(pairs.map(async ([u, t]) => (await r.topicUsers.all().filter(and(eq("user_id", u), eq("topic_id", t))).list()).map((tu) => [u, t, tu.last_read_post_number ?? null, tu.total_msecs_viewed, tu.notification_level])[0]));
    const result = { calls, rows: await rows([[4, 12], [3, 12], [1, 11], [2, 11], [6, 13]]) };
    expect(result.rows).toEqual([
      [4, 12, 2, 351_000, NL.tracking],
      [3, 12, 3, 130_000, NL.tracking],
      [1, 11, 9, 86_400_000, NL.tracking],
      [2, 11, 5, 61_000, NL.tracking],
      [6, 13, 1, 0, NL.regular]
    ]);
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Topic lists — lib/topic_query.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // GAP — TopicQuery.unread_filter / .new_filter: `LEFT OUTER JOIN topic_users AS tu ON (topics.id = tu.topic_id
  // AND tu.user_id = :user)` then `tu.last_read_post_number < topics.highest_post_number AND tu.notification_level
  // >= :tracking` (unread) and `topics.created_at >= :since AND tu.last_read_post_number IS NULL AND
  // COALESCE(tu.notification_level, :tracking) >= :tracking` (new). A comparison between columns of two tables
  // can't be expressed (no join). Workaround: load the user's topic_users (one query), the candidate topics
  // (`inList`), compare in JS; "new" is an anti-join (`notInList` of the topics the user has a non-new row for).
  // Cost: every topic_users row of the user (Discourse caps unread at 99 for this reason, but scans the index).
  onEveryEngine(engines, "GAP: TopicQuery unread/new — cross-table column comparison as two queries + a JS compare / anti-join", async (backend) => {
    const { m } = await forum(backend);
    const lists = async (userId: number, since: Date) => {
      const tus = await m.topicUsers.all().filter(eq("user_id", userId)).list();
      const tracked = tus.filter((tu) => tu.notification_level >= NL.tracking && tu.last_read_post_number != null);
      const candidates = await m.topics.all().filter(and(listable(), inList("id", tracked.map((tu) => tu.topic_id)))).list();
      const lastRead = new Map(tracked.map((tu) => [tu.topic_id, tu.last_read_post_number]));
      const unread = candidates.filter((t) => lastRead.get(t.id)! < t.highest_post_number);
      const notNew = tus.filter((tu) => tu.last_read_post_number != null || tu.notification_level < NL.tracking).map((tu) => tu.topic_id);
      const fresh = await m.topics.all().filter(and(listable(), gte("created_at", since.getTime()), notInList("id", notNew))).sort("bumped_at", true).sort("id", true).list();
      return { unread: ids(unread).sort((a, b) => a - b), new: ids(fresh) };
    };
    const result = { jorg: await lists(2, utc(2026, 1, 2)), jeff: await lists(4, utc(2026, 1, 1)) };
    expect(result).toEqual({ jorg: { unread: [11], new: [14] }, jeff: { unread: [], new: [13, 10] } });
    return result;
  });

  // SUPPORTED — TopicQuery#list_latest: default_results (listable, visible, the trash hidden) ORDER BY bumped_at
  // DESC with OFFSET paging (per_page), the category filter `topics.category_id IN (Category.subcategory_ids)`
  // minus other categories' definition topics, and prioritize_pinned_topics — which Discourse itself runs as two
  // queries concatenated: pinned (`pinned_globally AND pinned_at IS NOT NULL AND (pinned_at > tu.cleared_pinned_at
  // OR tu.cleared_pinned_at IS NULL)`, ORDER BY pinned_at DESC) + unpinned with offset `page * per_page -
  // pinned.length`. The cleared_pinned_at comparison uses the user's topic_users rows (a lookup, as above).
  // bumped_at ties (11 and 12) get an `id DESC` tie-break; keyset page() over the same order agrees with OFFSET.
  onEveryEngine(engines, "TopicQuery#list_latest: pinned first, bumped_at DESC paging with ties, category + subcategories, keyset agrees", async (backend) => {
    const { m } = await forum(backend);
    const latest = async (userId: number, page: number, categoryId?: number) => {
      let base = m.topics.all().filter(listable());
      if (categoryId !== undefined) {
        const cats = await subcategoryIds(m, categoryId);
        const definitions = (await m.categories.all().filter(and(inList("id", cats), neq("id", categoryId), isNotNull("topic_id"))).list()).map((c) => c.topic_id);
        base = base.filter(and(inList("category_id", cats), notInList("id", definitions)));
      }
      const pinnedCandidates = await base.filter(and(eq("pinned_globally", true), isNotNull("pinned_at"))).sort("pinned_at", true).list();
      const cleared = new Map((await m.topicUsers.all().filter(and(eq("user_id", userId), inList("topic_id", ids(pinnedCandidates)))).list()).map((tu) => [tu.topic_id, tu.cleared_pinned_at]));
      const pinned = pinnedCandidates.filter((t) => {
        const c = cleared.get(t.id);
        return !c || t.pinned_at.getTime() > c.getTime();
      });
      const unpinned = base.filter(notInList("id", ids(pinned))).sort("bumped_at", true).sort("id", true);
      if (page === 0) return ids([...pinned, ...(await unpinned.slice(0, SETTINGS.per_page).list())]).slice(0, SETTINGS.per_page);
      const offset = Math.max(0, page * SETTINGS.per_page - pinned.length);
      return ids(await unpinned.slice(offset, offset + SETTINGS.per_page).list());
    };
    const keyset: number[] = [];
    let cursor: string | null = null;
    do {
      const p = await m.topics.all().filter(listable()).sort("bumped_at", true).sort("id", true).page({ limit: 2, after: cursor });
      keyset.push(...ids(p.items));
      cursor = p.nextCursor;
    } while (cursor);
    const result = {
      jeff: [await latest(4, 0), await latest(4, 1)],
      jorg: [await latest(2, 0), await latest(2, 1)],
      siteFeedback: await latest(2, 0, 3),
      keyset
    };
    expect(result).toEqual({
      jeff: [[10, 13, 12], [11, 14, 18]],
      jorg: [[13, 12, 11], [14, 10, 18]],
      siteFeedback: [13, 12, 11],
      keyset: [13, 12, 11, 14, 10, 18]
    });
    return result;
  });
  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Categories — app/models/category.rb, app/models/concerns/positionable.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // GAP — Category.subcategory_ids (`WITH RECURSIVE subcategories AS (… WHERE depth < :max_category_nesting)`),
  // scope :with_ancestors (`WITH RECURSIVE ancestors(category_id)`), and the parent_category_validator's
  // #height_of_ancestors / #depth_of_descendants (two recursive CTEs with a `CASE WHEN … = :id THEN :max_height`
  // cycle guard): total_depth = height + 1 + depth must stay ≤ max_category_nesting. No recursive query: each is
  // walked one level per query (children in one `inList` per level, ancestors one `get` per level). Cost: up to
  // max_category_nesting round trips (2 by default, 3 at most), so cheap here — unlike Post#reply_ids.
  onEveryEngine(engines, "GAP: Category.subcategory_ids / with_ancestors / nesting validator — recursive CTEs walked a level per query", async (backend) => {
    const { m } = await forum(backend);
    const MAX = SETTINGS.max_category_nesting;
    const withAncestors = async (id: number) => {
      const out = [id];
      let current = await m.categories.get(String(id));
      while (current?.parent_category_id != null && !out.includes(current.parent_category_id)) {
        out.push(current.parent_category_id);
        current = await m.categories.get(String(current.parent_category_id));
      }
      return out.sort((a, b) => a - b);
    };
    const heightOfAncestors = async (id: number, parentId: number) => {
      if (parentId === id) return MAX;
      let frontier: Array<{ pid: number | null; h: number }> = [{ pid: parentId, h: 0 }];
      let max = 0;
      while (frontier.length) {
        const next: typeof frontier = [];
        for (const row of frontier) {
          if (row.pid === null || row.h >= MAX) continue;
          const c = await m.categories.get(String(row.pid));
          if (!c) continue;
          const parent = c.parent_category_id ?? null;
          next.push({ pid: parent, h: parent === id ? MAX : row.h + 1 });
        }
        for (const row of next) max = Math.max(max, row.h);
        frontier = next;
      }
      return max;
    };
    const depthOfDescendants = async (id: number, parentId: number) => {
      if (parentId === id) return MAX;
      let frontier = [{ id, d: 0 }];
      let max = 0;
      while (frontier.length) {
        const open = frontier.filter((row) => row.d < MAX);
        const children = open.length ? await m.categories.all().filter(inList("parent_category_id", open.map((row) => row.id))).list() : [];
        frontier = children.map((c) => ({ id: c.id, d: c.id === parentId ? MAX : open.find((row) => row.id === c.parent_category_id)!.d + 1 }));
        for (const row of frontier) max = Math.max(max, row.d);
      }
      return max;
    };
    const canMove = async (id: number, newParent: number) => (await heightOfAncestors(id, newParent)) + 1 + (await depthOfDescendants(id, newParent)) <= MAX;
    const result = {
      sub3: await subcategoryIds(m, 3),
      sub4: await subcategoryIds(m, 4),
      sub2: await subcategoryIds(m, 2),
      ancestors6: await withAncestors(6),
      moves: {
        "UX under Mobile": await canMove(5, 6), // 3 + 1 + 0 = 4
        "UX under General": await canMove(5, 2), // 1 + 1 + 0
        "Bugs under UX": await canMove(4, 5), // 2 + 1 + 1
        "Mobile under General": await canMove(6, 2),
        "Site Feedback under Mobile (a cycle)": await canMove(3, 6)
      }
    };
    expect(result).toEqual({
      sub3: [3, 4, 5, 6],
      sub4: [4, 6],
      sub2: [2],
      ancestors6: [3, 4, 6],
      moves: { "UX under Mobile": false, "UX under General": true, "Bugs under UX": false, "Mobile under General": true, "Site Feedback under Mobile (a cycle)": false }
    });
    return result;
  });

  // SUPPORTED — Positionable#move_to (`UPDATE categories SET position = position - 1 WHERE position > :current
  // AND position <= :new` or `+ 1 … WHERE position >= :new AND position < :current`, then the moved row),
  // `before_save { self.position ||= self.class.count }`, the category list order (position, id), and
  // Category.find_by_slug_path (each slug looked up under the previous one's id; a top-level slug under
  // `parent_category_id IS NULL`).
  onEveryEngine(engines, "Positionable#move_to, new category position, and Category.find_by_slug_path", async (backend) => {
    const { m } = await forum(backend);
    const count = await m.categories.all().count();
    const moveTo = async (id: number, positionArg: number) => {
      const c = (await m.categories.get(String(id)))!;
      const position = Math.min(Math.max(positionArg, 0), count - 1);
      if (position > c.position) await m.categories.patchWhere(and(gt("position", c.position), lte("position", position)), { position: inc(-1) });
      else if (position < c.position) await m.categories.patchWhere(and(gte("position", position), lt("position", c.position)), { position: inc(1) });
      else return;
      await m.categories.patch(c.uuid, { position });
    };
    const order = async () => ids(await m.categories.all().sort("position").sort("id").list());
    await moveTo(6, 1);
    const afterFirst = await order();
    await moveTo(2, 10); // clamped to count - 1
    const afterSecond = await order();
    const id = await nextId(m.categories);
    m.categories.save(m.categories.createInstance({ uuid: String(id), id, name: "Meta", name_lower: "meta", slug: "meta", parent_key: -1, position: await m.categories.all().count(), user_id: 1, created_at: NOW }));
    await m.categories.persist();
    const findBySlugPath = async (path: string[]) => {
      let parent: number | null = null;
      for (const slug of path.map((s) => s.toLowerCase())) {
        const [c]: Array<{ id: number }> = await m.categories.all().filter(and(eq("slug", slug), parent === null ? isNull("parent_category_id") : eq("parent_category_id", parent))).list();
        if (!c) return null;
        parent = c.id;
      }
      return parent;
    };
    const result = {
      afterFirst,
      afterSecond,
      withNew: await order(),
      slugPaths: [await findBySlugPath(["site-feedback", "bugs", "mobile"]), await findBySlugPath(["Site-Feedback", "UX"]), await findBySlugPath(["bugs"]), await findBySlugPath(["general"])]
    };
    expect(result).toEqual({
      afterFirst: [1, 6, 2, 3, 4, 5, 7],
      afterSecond: [1, 6, 3, 4, 5, 7, 2],
      withNew: [1, 6, 3, 4, 5, 7, 2, 8],
      slugPaths: [6, 5, null, 2]
    });
    return result;
  });

  // GAP — `unique_index_categories_on_name (COALESCE(parent_category_id, '-1'::integer), name) UNIQUE`: an
  // expression index. Declared naturally as a compound unique over (parent_category_id, name), the top-level
  // categories (parent NULL) are not constrained at all — NULLs are distinct on every engine — so two top-level
  // "General" categories are accepted (only children of the same parent collide). Workaround: a `parent_key`
  // shadow column (parent ?? -1) that every write path must maintain, carrying the unique index.
  onEveryEngine(engines, "GAP: UNIQUE (COALESCE(parent_category_id, -1), name) — natural compound index misses top-level duplicates; parent_key shadow works", async (backend) => {
    const { orm, m } = await forum(backend);
    const natural = orm.define({
      name: "dc_categories_natural",
      properties: { name: text(), parent_category_id: integer() },
      indexes: [{ name: "unique_name", fields: ["parent_category_id", "name"], unique: true }]
    });
    await orm.ready();
    const refused = async (write: () => Promise<unknown>) => {
      try {
        await write();
        return false;
      } catch {
        return true;
      }
    };
    natural.save(natural.createInstance({ uuid: "a", name: "General" }));
    await natural.persist();
    const naturalTopLevel = await refused(async () => {
      natural.save(natural.createInstance({ uuid: "b", name: "General" }));
      await natural.persist();
    });
    natural.save(natural.createInstance({ uuid: "c", name: "Bugs", parent_category_id: 3 }));
    await natural.persist();
    const naturalChild = await refused(async () => {
      natural.save(natural.createInstance({ uuid: "d", name: "Bugs", parent_category_id: 3 }));
      await natural.persist();
    });
    const shadowTopLevel = await refused(async () => {
      m.categories.save(m.categories.createInstance({ uuid: "100", id: 100, name: "General", name_lower: "general", slug: "general-2", parent_key: -1, position: 9 }));
      await m.categories.persist();
    });
    const result = { naturalTopLevel, naturalChild, shadowTopLevel, categoryRows: await reopen(backend).categories.all().count() };
    expect(result).toEqual({ naturalTopLevel: false, naturalChild: true, shadowTopLevel: true, categoryRows: 7 });
    return result;
  });

  // SUPPORTED — Category.update_stats: `Topic.select("category_id, COUNT(*) topic_count, SUM(posts_count)
  // post_count").where("topics.id NOT IN (select cc.topic_id from categories cc …)").group(:category_id).visible`
  // LEFT JOINed into `UPDATE categories … WHERE they differ`, then per category `COUNT(*) FILTER (WHERE created_at
  // >= NOW() - INTERVAL '1 year')` / '1 month'. The FILTER counts are one `count()` per window (a
  // `sum(cond(cmp(created_at, ">=", t), 1, 0))` aggregate would be the one-query port, but it reduces to 0 on the
  // reference/IndexedDB — BUG redmine-1).
  onEveryEngine(engines, "Category.update_stats: grouped topic/post counts per category and time-window counts", async (backend) => {
    const { m } = await forum(backend);
    await m.categories.patchWhere(gte("id", 0), { topic_count: 5, post_count: 99 }); // drifted
    const definitionTopics = (await m.categories.all().filter(isNotNull("topic_id")).list()).map((c) => c.topic_id);
    const stats = await m.topics.all().filter(and(eq("visible", true), notInList("id", definitionTopics))).groupBy("category_id", (a) => ({ topics: a.count(), posts: a.sum("posts_count") }));
    const byCategory = new Map(stats.filter((s) => s.key != null).map((s) => [num(s.key), s]));
    const changed: number[] = [];
    for (const c of await m.categories.all().list()) {
      const s = byCategory.get(c.id);
      const [topicCount, postCount] = [s?.topics ?? 0, s?.posts ?? 0];
      const windowed = m.topics.all().filter(and(eq("category_id", c.id), eq("visible", true), ...(c.topic_id != null ? [neq("id", c.topic_id)] : [])));
      const year = await windowed.filter(gte("created_at", NOW.getTime() - 365 * 86_400_000)).count();
      const month = await windowed.filter(gte("created_at", NOW.getTime() - 30 * 86_400_000)).count();
      if (c.topic_count !== topicCount || c.post_count !== postCount) changed.push(c.id);
      await m.categories.patch(c.uuid, { topic_count: topicCount, post_count: postCount, topics_year: year, topics_month: month });
    }
    const r = reopen(backend);
    const result = { changed: changed.sort((a, b) => a - b), rows: (await r.categories.all().sort("id").list()).map((c) => [c.id, c.topic_count, c.post_count, c.topics_year, c.topics_month]) };
    expect(result.rows).toEqual([
      [1, 0, 0, 0, 0],
      [2, 2, 3, 2, 2],
      [3, 0, 0, 0, 0],
      [4, 1, 7, 1, 1],
      [5, 1, 3, 1, 1],
      [6, 1, 1, 1, 1],
      [7, 0, 0, 0, 0]
    ]);
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Tags — app/models/tag.rb, lib/discourse_tagging.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // GAP — `index_tags_on_lower_name (lower((name)::text)) UNIQUE` and every lookup through it
  // (`Tag.where_name` = `lower(tags.name) IN (?)`, `Tag.find_by_name` = `find_by("lower(name) = ?")`). There is
  // no expression index and no case-insensitive equality: a unique `name` alone accepts "Bug" next to "bug" and
  // `eq("name", "BUG")` finds nothing. Workaround: a lower-cased `name_lower` shadow carrying the unique index,
  // maintained by every write path (Discourse has `username_lower` / `name_lower` columns for exactly this on
  // users and categories, but not on tags).
  onEveryEngine(engines, "GAP: tags' lower(name) unique index — case-sensitive unique accepts 'Bug' next to 'bug'; name_lower shadow refuses it", async (backend) => {
    const { orm, m } = await forum(backend);
    const natural = orm.define({ name: "dc_tags_natural", properties: { name: text({ unique: true }) } });
    await orm.ready();
    natural.save(natural.createInstance({ uuid: "1", name: "bug" }));
    await natural.persist();
    let naturalRefused = false;
    try {
      natural.save(natural.createInstance({ uuid: "2", name: "Bug" }));
      await natural.persist();
    } catch {
      naturalRefused = true;
    }
    const naturalLookup = (await natural.all().filter(eq("name", "BUG")).list()).length;
    let shadowRefused = false;
    try {
      m.tags.save(m.tags.createInstance({ uuid: "50", id: 50, name: "Bug", name_lower: "bug", slug: "bug" }));
      await m.tags.persist();
    } catch {
      shadowRefused = true;
    }
    const findByName = async (name: string) => (await m.tags.all().filter(eq("name_lower", name.toLowerCase())).list()).map((t) => t.id);
    const result = { naturalRefused, naturalLookup, shadowRefused, found: [await findByName("BUG"), await findByName("Safari"), await findByName("nope")] };
    expect(result).toEqual({ naturalRefused: false, naturalLookup: 0, shadowRefused: true, found: [[1], [2], []] });
    return result;
  });

  // SUPPORTED — DiscourseTagging.tag_topic_by_names (clean + lower-case the names, `Tag.where_name`, create the
  // missing ones, `topic.tags = tags` replacing the topic_tags join rows), Tag.update_topic_counts
  // (public_topic_count: topic_tags ⋈ topics `deleted_at IS NULL AND archetype <> 'private_message'` ⋈ categories
  // `read_restricted IS NOT TRUE`; pm_topic_count for PMs) as semi-joins + groupBy("tag_id"), the tag search
  // (`starts_with(LOWER(name), LOWER(?))`, exact match first, then count DESC, name) and Tag.top_tags
  // (`ORDER BY sum_topic_count DESC, tag_name ASC`).
  onEveryEngine(engines, "DiscourseTagging.tag_topic_by_names, Tag.update_topic_counts, tag search and top_tags", async (backend) => {
    const { m } = await forum(backend);
    const tagTopicByNames = async (topicId: number, names: string[]) => {
      const cleaned = [...new Set(names.map((n) => n.trim().toLowerCase().replace(/\s+/g, "-")))];
      const tags = await m.tags.all().filter(inList("name_lower", cleaned)).list();
      for (const name of cleaned.filter((n) => !tags.some((t) => t.name_lower === n))) {
        const id = await nextId(m.tags);
        const tag = m.tags.createInstance({ uuid: String(id), id, name, name_lower: name, slug: name, created_at: NOW });
        m.tags.save(tag);
        await m.tags.persist();
        tags.push(tag);
      }
      const current = await m.topicTags.all().filter(eq("topic_id", topicId)).list();
      const wanted = new Set(ids(tags));
      for (const tt of current) if (!wanted.has(tt.tag_id)) m.topicTags.remove(tt);
      for (const tagId of wanted) if (!current.some((tt) => tt.tag_id === tagId)) m.topicTags.save(m.topicTags.createInstance({ uuid: `${topicId}:${tagId}`, topic_id: topicId, tag_id: tagId, created_at: NOW }));
      await m.topicTags.persist();
    };
    const updateTopicCounts = async () => {
      const restricted = ids(await m.categories.all().filter(eq("read_restricted", true)).list());
      const publicTopics = ids(await m.topics.all().filter(and(neq("archetype", "private_message"), notInList("category_id", restricted))).list());
      const pmTopics = ids(await m.topics.all().filter(eq("archetype", "private_message")).list());
      const countBy = async (topicIds: number[]) =>
        new Map((await m.topicTags.all().filter(inList("topic_id", topicIds)).groupBy("tag_id", (a) => ({ n: a.count() }))).map((g) => [num(g.key), g.n]));
      const [pub, pm] = [await countBy(publicTopics), await countBy(pmTopics)];
      for (const tag of await m.tags.all().list()) {
        const next = { public_topic_count: pub.get(tag.id) ?? 0, staff_topic_count: pub.get(tag.id) ?? 0, pm_topic_count: pm.get(tag.id) ?? 0 };
        if (next.public_topic_count !== tag.public_topic_count || next.pm_topic_count !== tag.pm_topic_count) await m.tags.patch(tag.uuid, next);
      }
    };
    await tagTopicByNames(14, ["Safari", "Chrome ", "bug"]);
    await tagTopicByNames(11, ["bug"]);
    await updateTopicCounts();
    const search = async (term: string) => {
      const rows = await m.tags.all().filter(startsWith("name", term, { caseInsensitive: true })).sort("public_topic_count", true).sort("name").list();
      return [...rows.filter((t) => t.name_lower === term.toLowerCase()), ...rows.filter((t) => t.name_lower !== term.toLowerCase())].map((t) => t.name);
    };
    const r = reopen(backend);
    const result = {
      topic14: (await r.topicTags.all().filter(eq("topic_id", 14)).list()).map((tt) => tt.tag_id).sort((a, b) => a - b),
      topic11: (await r.topicTags.all().filter(eq("topic_id", 11)).list()).map((tt) => tt.tag_id).sort((a, b) => a - b),
      counts: (await r.tags.all().sort("id").list()).map((t) => [t.name, t.public_topic_count, t.pm_topic_count]),
      search: [await search("S"), await search("c"), await search("CSS")],
      top: (await r.tags.all().sort("public_topic_count", true).sort("name").slice(0, 3).list()).map((t) => t.name)
    };
    expect(result).toEqual({
      topic14: [1, 2, 6],
      topic11: [1],
      counts: [["bug", 3, 1], ["safari", 1, 0], ["ux", 1, 0], ["css", 1, 0], ["mobile", 1, 0], ["chrome", 1, 0]],
      search: [["safari"], ["chrome", "css"], ["css"]],
      top: ["bug", "chrome", "css"]
    });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Custom fields — app/models/concerns/has_custom_fields.rb (post_custom_fields / topic_custom_fields EAV)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — HasCustomFields:
  //   preload_custom_fields: where(fk IN ids).where(name IN fields).order(:id).pluck(fk, name, value), a repeated
  //     name becoming an array (FieldDescriptor#append_field)
  //   upsert_custom_fields: `_custom_fields.where(name:).update_all(value:)`, `create!` when 0 rows → upsert()
  //   save_custom_fields (in a transaction): an array value replaces every row of that name; nil deletes
  //   create_singular: `INSERT … ON CONFLICT DO NOTHING` (against the partial unique `(post_id) WHERE name =
  //     'notice'`), then `update_all` when nothing was inserted. The partial index can't be declared (BUG
  //     discourse-1: enforced as a full unique on post_id, so no post could have two custom fields), so the
  //     conflict is an existence check — not race-safe.
  onEveryEngine(engines, "HasCustomFields: preload, upsert_custom_fields, save_custom_fields (array field), create_singular", async (backend) => {
    const { orm, m } = await forum(backend);
    const preload = async (postIds: number[], fields: string[]) => {
      const out: Record<number, Record<string, unknown>> = {};
      for (const id of postIds) out[id] = Object.fromEntries(fields.map((f) => [f, null]));
      for (const row of await m.postCustomFields.all().filter(and(inList("post_id", postIds), inList("name", fields))).sort("id").list()) {
        const target = out[row.post_id]!;
        const prev = target[row.name];
        target[row.name] = prev === null ? row.value : Array.isArray(prev) ? [...prev, row.value] : [prev, row.value];
      }
      return out;
    };
    const upsertCustomFields = async (postId: number, fields: Record<string, string>) => {
      for (const [name, value] of Object.entries(fields)) {
        await m.postCustomFields.upsert(and(eq("post_id", postId), eq("name", name)), { set: { value }, setOnInsert: { id: await nextId(m.postCustomFields), post_id: postId, name, created_at: NOW } });
      }
    };
    const saveCustomFields = async (postId: number, fields: Record<string, string | string[] | null>) =>
      orm.transaction(async () => {
        const existing = await m.postCustomFields.all().filter(eq("post_id", postId)).sort("id").list();
        let id = await nextId(m.postCustomFields);
        for (const [name, value] of Object.entries(fields)) {
          const rows = existing.filter((f) => f.name === name);
          if (value === null) for (const row of rows) m.postCustomFields.remove(row);
          else if (Array.isArray(value)) {
            if (JSON.stringify(value) === JSON.stringify(rows.map((f) => f.value))) continue;
            for (const row of rows) m.postCustomFields.remove(row);
            for (const v of value) m.postCustomFields.save(m.postCustomFields.createInstance({ uuid: String(id), id: id++, post_id: postId, name, value: v, created_at: NOW }));
          }
        }
      });
    const createSingular = async (postId: number, name: string, value: string) => {
      const exists = await m.postCustomFields.all().filter(and(eq("post_id", postId), eq("name", name))).count();
      if (exists === 0) {
        const id = await nextId(m.postCustomFields);
        m.postCustomFields.save(m.postCustomFields.createInstance({ uuid: String(id), id, post_id: postId, name, value, created_at: NOW }));
        await m.postCustomFields.persist();
        return 1;
      }
      await m.postCustomFields.patchWhere(and(eq("post_id", postId), eq("name", name)), { value });
      return 0;
    };
    const preloaded = await preload([101, 104, 105], ["notice", "missing uploads"]);
    await upsertCustomFields(101, { action_code_who: "sam" });
    await upsertCustomFields(101, { action_code_who: "jörg" });
    await saveCustomFields(104, { "missing uploads": ["b.png", "c.png"], notice: null });
    const inserted = [await createSingular(103, "notice", '{"type":"new_user"}'), await createSingular(103, "notice", '{"type":"returning_user"}')];
    const r = reopen(backend);
    const rows = async (postId: number) => (await r.postCustomFields.all().filter(eq("post_id", postId)).sort("id").list()).map((f) => [f.name, f.value]);
    const result = { preloaded, inserted, p101: await rows(101), p103: await rows(103), p104: await rows(104) };
    expect(result).toEqual({
      preloaded: {
        101: { notice: '{"type":"new_user"}', "missing uploads": null },
        104: { notice: '{"type":"returning_user","last_posted_at":"2025-06-01T00:00:00Z"}', "missing uploads": ["a.png", "b.png"] },
        105: { notice: null, "missing uploads": null }
      },
      inserted: [1, 0],
      p101: [["notice", '{"type":"new_user"}'], ["action_code_who", "jörg"]],
      p103: [["notice", '{"type":"returning_user"}']],
      p104: [["missing uploads", "b.png"], ["missing uploads", "c.png"]]
    });
    return result;
  });

  // GAP — TopicQuery#apply_ordering for `order=custom_fields.vote_count` (discourse-topic-voting):
  //   ORDER BY (SELECT CASE WHEN EXISTS (… tcf.name = 'vote_count') THEN (SELECT value::integer …) ELSE 0 END) DESC
  // Neither a correlated subquery in ORDER BY nor a CAST exists. Sorting the EAV rows by `value` compares text
  // ("9" > "7" > "12"), which is the wrong order (pinned). Workaround: fetch the listed topics' vote_count rows,
  // parseInt in JS, default 0 — the list can no longer be paged in the database.
  onEveryEngine(engines, "GAP: ORDER BY a custom field cast to integer — text order is wrong; sort in JS", async (backend) => {
    const { m } = await forum(backend);
    const textOrder = (await m.topicCustomFields.all().filter(eq("name", "vote_count")).sort("value", true).list()).map((f) => f.topic_id);
    const topics = await m.topics.all().filter(listable()).list();
    const votes = new Map((await m.topicCustomFields.all().filter(and(eq("name", "vote_count"), inList("topic_id", ids(topics)))).list()).map((f) => [f.topic_id, parseInt(f.value, 10)]));
    const ordered = [...topics].sort((a, b) => (votes.get(b.id) ?? 0) - (votes.get(a.id) ?? 0) || b.id - a.id).map((t) => t.id);
    expect(textOrder).toEqual([13, 11, 12]);
    expect(ordered).toEqual([12, 13, 11, 18, 14, 10]);
    return { textOrder, ordered };
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Activity — app/models/user_action.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — UserAction.log_action! (`find_by` the five identity columns — target_post_id may be NULL, so
  // `find_by(target_post_id: nil)` is `IS NULL` — else create; RecordNotUnique swallowed), .remove_action!,
  // .stats (GROUP BY action_type, sorted by UserAction::ORDER, deleted topics excluded), .stream (action_types
  // IN, ORDER BY created_at DESC, OFFSET/LIMIT), .last_action_in_topic (`order("created_at DESC").pick`).
  // idx_unique_rows spans nullable columns: a row with a NULL part is not constrained (NULLs distinct) — the same
  // on every engine as on Postgres — while a fully non-NULL duplicate is refused.
  onEveryEngine(engines, "UserAction.log_action! / remove_action! / stats / stream / last_action_in_topic, and the NULL-distinct unique key", async (backend) => {
    const { m } = await forum(backend);
    type Hash = { action_type: number; user_id: number; acting_user_id: number; target_topic_id: number; target_post_id: number | null; created_at?: Date };
    const identity = (h: Hash) =>
      and(eq("action_type", h.action_type), eq("user_id", h.user_id), eq("acting_user_id", h.acting_user_id), eq("target_topic_id", h.target_topic_id), h.target_post_id === null ? isNull("target_post_id") : eq("target_post_id", h.target_post_id));
    const logAction = async (h: Hash) => {
      const [existing] = await m.userActions.all().filter(identity(h)).list();
      if (existing) return "existing";
      const { target_post_id, ...rest } = h;
      m.userActions.save(m.userActions.createInstance({ ...rest, ...(target_post_id !== null ? { target_post_id } : {}), created_at: h.created_at ?? NOW }));
      await m.userActions.persist();
      return "created";
    };
    const removeAction = async (h: Hash) => {
      for (const row of await m.userActions.all().filter(identity(h)).list()) m.userActions.remove(row);
      await m.userActions.persist();
    };
    const deletedTopics = ids(await m.topics.all().includeDeleted().filter(isNotNull("deleted_at")).list());
    const stats = async (userId: number) =>
      (await m.userActions.all().filter(and(eq("user_id", userId), notInList("target_topic_id", deletedTopics))).groupBy("action_type", (a) => ({ n: a.count() })))
        .map((g) => [num(g.key), g.n])
        .sort((a, b) => UA_ORDER.indexOf(a[0]!) - UA_ORDER.indexOf(b[0]!));
    const LINKED = 17;
    const logged = [
      await logAction({ action_type: UA.LIKE, user_id: 4, acting_user_id: 4, target_topic_id: 12, target_post_id: 201 }),
      await logAction({ action_type: UA.MENTION, user_id: 4, acting_user_id: 1, target_topic_id: 12, target_post_id: 202 }),
      await logAction({ action_type: LINKED, user_id: 4, acting_user_id: 3, target_topic_id: 11, target_post_id: null }),
      await logAction({ action_type: LINKED, user_id: 4, acting_user_id: 3, target_topic_id: 11, target_post_id: null })
    ];
    const refused = async (row: Hash) => {
      const { target_post_id, ...rest } = row;
      m.userActions.save(m.userActions.createInstance({ ...rest, ...(target_post_id !== null ? { target_post_id } : {}), created_at: NOW }));
      try {
        await m.userActions.persist();
        return false;
      } catch {
        return true;
      }
    };
    const races = {
      nullPart: await refused({ action_type: LINKED, user_id: 4, acting_user_id: 3, target_topic_id: 11, target_post_id: null }),
      allParts: await refused({ action_type: UA.LIKE, user_id: 4, acting_user_id: 4, target_topic_id: 12, target_post_id: 201 })
    };
    const statsBefore = await stats(4);
    await removeAction({ action_type: UA.MENTION, user_id: 4, acting_user_id: 1, target_topic_id: 12, target_post_id: 202 });
    const stream = (await m.userActions.all().filter(and(eq("user_id", 4), inList("action_type", [UA.REPLY, UA.NEW_TOPIC]))).sort("created_at", true).slice(0, 2).list()).map((a) => [a.action_type, a.target_post_id]);
    const [last] = await m.userActions.all().filter(and(eq("user_id", 4), eq("target_topic_id", 11), inList("action_type", [UA.RESPONSE, UA.MENTION, UA.QUOTE]))).sort("created_at", true).slice(0, 1).list();
    const result = { logged, races, statsBefore, statsAfter: await stats(4), stream, lastActionInTopic: last?.target_post_id ?? null };
    expect(result).toEqual({
      logged: ["existing", "created", "created", "existing"],
      races: { nullPart: false, allParts: true },
      statsBefore: [[UA.NEW_TOPIC, 1], [UA.REPLY, 2], [UA.RESPONSE, 2], [UA.LIKE, 1], [UA.WAS_LIKED, 2], [UA.MENTION, 1], [LINKED, 2]],
      statsAfter: [[UA.NEW_TOPIC, 1], [UA.REPLY, 2], [UA.RESPONSE, 2], [UA.LIKE, 1], [UA.WAS_LIKED, 2], [LINKED, 2]],
      stream: [[UA.REPLY, 402], [UA.REPLY, 104]],
      lastActionInTopic: 107
    });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Likes and flags — lib/post_action_creator.rb, lib/post_action_destroyer.rb, app/models/post_action.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — PostActionCreator#create_post_action: revive a trashed, never-reviewed action
  // (`.with_deleted.where.not(deleted_at: nil).where(agreed_at: nil, disagreed_at: nil, deferred_at: nil).first`
  // → `recover!`) or create one; PostAction#update_counters → Post.recalculate_like_counts! (`like_count =
  // (SELECT COUNT(*) … deleted_at IS NULL)`), Topic.recalculate_like_counts! (`SUM(posts.like_count)` over the
  // topic's non-whisper live posts), TopicUser.update_post_action_cache (`liked = EXISTS (…)`, a boolean
  // update — read + save, BUG discourse-4); PostActionDestroyer trashes. idx_unique_actions /
  // idx_unique_flags are partial unique indexes (`WHERE deleted_at IS NULL AND disagreed_at IS NULL AND
  // deferred_at IS NULL [AND post_action_type_id IN (3,4,7,8)]`) that can't be declared (BUG discourse-1), so the
  // port checks them before inserting: a re-flag after a rejected (disagreed) flag is allowed, a second live flag
  // or like is refused.
  onEveryEngine(engines, "likes and flags: create / trash / revive post actions, recount like_count, post action cache, partial-unique checks", async (backend) => {
    const { m } = await forum(backend);
    const recalcPost = async (postId: number) => {
      const n = await m.postActions.all().filter(and(eq("post_id", postId), eq("post_action_type_id", PA.like), isNull("deleted_at"))).count();
      await m.posts.patch(String(postId), { like_count: n });
    };
    const recalcTopic = async (topicId: number) => {
      const { likes } = await m.posts.all().filter(and(eq("topic_id", topicId), neq("post_type", POST_TYPE.whisper))).aggregate((a) => ({ likes: a.sum("like_count") }));
      await m.topics.patch(String(topicId), { like_count: likes });
    };
    const updatePostActionCache = async (userId: number, topicId: number) => {
      const liked = ids(await m.postActions.all().filter(and(eq("user_id", userId), eq("post_action_type_id", PA.like), isNull("deleted_at"))).list().then((pas) => pas.map((pa) => ({ id: pa.post_id }))));
      const state = (await m.posts.all().filter(and(eq("topic_id", topicId), inList("id", liked))).count()) > 0;
      await updateAllBoolean(m.topicUsers, and(eq("user_id", userId), eq("topic_id", topicId), neq("liked", state)), { liked: state });
    };
    const live = (userId: number, postId: number) => and(eq("user_id", userId), eq("post_id", postId), eq("targets_topic", false), isNull("deleted_at"), isNull("disagreed_at"), isNull("deferred_at"));
    const act = async (userId: number, postId: number, type: number, at: Date) => {
      const uniqueScope = FLAG_TYPES.includes(type) ? and(live(userId, postId), inList("post_action_type_id", FLAG_TYPES)) : and(live(userId, postId), eq("post_action_type_id", type));
      if ((await m.postActions.all().filter(uniqueScope).count()) > 0) return "refused"; // RecordNotUnique on idx_unique_actions / idx_unique_flags
      const [trashed] = await m.postActions
        .all()
        .filter(and(eq("post_id", postId), eq("user_id", userId), eq("post_action_type_id", type), isNotNull("deleted_at"), isNull("agreed_at"), isNull("disagreed_at"), isNull("deferred_at")))
        .list();
      let id: number;
      if (trashed) {
        await m.postActions.patch(trashed.uuid, { deleted_at: unset(), deleted_by_id: unset() });
        id = trashed.id;
      } else {
        id = await nextId(m.postActions);
        m.postActions.save(m.postActions.createInstance({ uuid: String(id), id, post_id: postId, user_id: userId, post_action_type_id: type, created_at: at }));
        await m.postActions.persist();
      }
      if (type === PA.like) {
        const post = (await m.posts.get(String(postId)))!;
        await recalcPost(postId);
        await recalcTopic(post.topic_id);
        await updatePostActionCache(userId, post.topic_id);
      }
      return id;
    };
    const unlike = async (userId: number, postId: number, at: Date) => {
      const [pa] = await m.postActions.all().filter(and(eq("user_id", userId), eq("post_id", postId), eq("post_action_type_id", PA.like), isNull("deleted_at"))).list();
      await m.postActions.patch(pa!.uuid, { deleted_at: at, deleted_by_id: userId });
      const post = (await m.posts.get(String(postId)))!;
      await recalcPost(postId);
      await recalcTopic(post.topic_id);
      await updatePostActionCache(userId, post.topic_id);
    };
    const steps = {
      like: await act(5, 104, PA.like, utc(2026, 1, 6)),
      likeAgain: await act(5, 104, PA.like, utc(2026, 1, 6, 1)),
      unlike: await unlike(5, 104, utc(2026, 1, 6, 2)),
      relike: await act(5, 104, PA.like, utc(2026, 1, 6, 3)), // revives the same row
      reviveOld: await act(3, 103, PA.like, utc(2026, 1, 6, 4)), // eviltrout's trashed like (#4)
      reflagAfterRejection: await act(5, 104, PA.spam, utc(2026, 1, 6, 5)),
      secondLiveFlag: await act(5, 104, PA.inappropriate, utc(2026, 1, 6, 6))
    };
    const r = reopen(backend);
    const result = {
      steps,
      likeCounts: (await r.posts.all().filter(inList("id", [101, 103, 104])).sort("id").list()).map((p) => p.like_count),
      topicLikes: (await r.topics.get("11"))!.like_count,
      liked: (await r.topicUsers.all().filter(and(eq("topic_id", 11), inList("user_id", [3, 5]))).sort("user_id").list()).map((tu) => [tu.user_id, tu.liked]),
      actions: (await r.postActions.all().sort("id").list()).map((pa) => [pa.id, pa.post_id, pa.user_id, pa.post_action_type_id, pa.deleted_at != null, pa.disagreed_at != null])
    };
    expect(result).toEqual({
      steps: { like: 7, likeAgain: "refused", unlike: undefined, relike: 7, reviveOld: 4, reflagAfterRejection: 8, secondLiveFlag: "refused" },
      likeCounts: [2, 2, 1],
      topicLikes: 5,
      liked: [[3, true], [5, true]],
      actions: [
        [1, 101, 1, PA.like, false, false],
        [2, 101, 2, PA.like, false, false],
        [3, 103, 5, PA.like, false, false],
        [4, 103, 3, PA.like, false, false],
        [5, 201, 4, PA.like, false, false],
        [6, 104, 5, PA.spam, false, true],
        [7, 104, 5, PA.like, false, false],
        [8, 104, 5, PA.spam, false, false]
      ]
    });
    return result;
  });

  // GAP — hot counters bumped by many concurrent requests: PostTiming.record_new_timing
  // (`Post.where(topic_id:, post_number:).update_all "reads = reads + 1"`) and TopicViewItem.add
  // (`Topic.where(id:).update_all "views = views + 1"`). `inc()` is an atomic UPDATE only on engines with a
  // native patch (SQLite, Mongo); the reference, IndexedDB, Postgres and MySQL read-modify-write (documented),
  // so concurrent increments are lost (5 concurrent readers → 1 on the reference; 2 seen on live Postgres while
  // probing). There is no portable atomic increment.
  describe("GAP: concurrent `reads = reads + 1` increments", () => {
    const fiveReaders = async (backend: Backend) => {
      const { m } = await forum(backend);
      await Promise.all(Array.from({ length: 5 }, () => m.posts.patchWhere(and(eq("topic_id", 11), eq("post_number", 1)), { reads: inc(1) })));
      return (await reopen(backend).posts.get("101"))!.reads;
    };
    it("are lost on the read-modify-write reference", async () => {
      expect(await fiveReaders(engines.reference())).toBeLessThan(5);
    });
    it("all land on SQLite (native UPDATE … SET reads = reads + 1)", async () => {
      expect(await fiveReaders((await engines.list.find((e) => e.name === "SQLite")!.open())!)).toBe(5);
    });
  });
  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Notifications — app/queries/notification/feed.rb, app/models/notification.rb, app/models/user.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — Notification::Feed#counted_rows (`SELECT notification_type, high_priority, read, id >
  // :seen_notification_id AS unseen, COUNT(*), MAX(id) … GROUP BY 1, 2, 3, 4`) and the Counts it feeds
  // (grouped, high_priority, unseen_low_priority, newest_id); Feed#page (`ORDER BY created_at DESC, id DESC` with
  // the keyset `(created_at, id) < (?, ?)`) as `page()`; User#bump_last_seen_notification! (`where("seen_notification_id
  // < ?", newest_id).update_all(…)`) as a conditional patch; Notification.read / .mark_posts_read
  // (`update_all(read: true)`: read + save, BUG discourse-4); Notification.purge_old! (`rank() OVER (PARTITION BY
  // user_id ORDER BY id DESC)`, keep the newest N per user) as a per-user sorted read (windowed() is the direct
  // port, but pg-mem cannot run OVER at all). Ids are past 2^31 (bigint). The group keys are normalised with
  // Boolean()/Number(): the raw keys differ per engine (BUG discourse-5).
  onEveryEngine(engines, "Notification::Feed counts and keyset page, bump_last_seen_notification!, read / mark_posts_read, purge_old!", async (backend) => {
    const { m } = await forum(backend);
    const N0 = 3_000_000_000;
    const counts = async (userId: number) => {
      const user = (await m.users.get(String(userId)))!;
      const rows = (
        await m.notifications
          .all()
          .filter(eq("user_id", userId))
          .groupByMany([field("notification_type"), field("high_priority"), field("read"), cmp(field("id"), ">", user.seen_notification_id)], (a) => ({ count: a.count(), newest: a.max("id") }))
      ).map((g) => ({ type: num(g.key[0]), high: Boolean(g.key[1]), read: Boolean(g.key[2]), unseen: Boolean(g.key[3]), count: g.count, newest: g.newest }));
      const unread = rows.filter((r) => !r.read);
      const sum = (pred: (r: (typeof rows)[number]) => boolean) => unread.filter(pred).reduce((s, r) => s + r.count, 0);
      const grouped: Record<number, number> = {};
      for (const r of unread) grouped[r.type] = (grouped[r.type] ?? 0) + r.count;
      return { grouped, highPriority: sum((r) => r.high), unseenLowPriority: Math.min(sum((r) => r.unseen && !r.high), 99), unseen: sum((r) => r.unseen), newestId: Math.max(...rows.map((r) => r.newest)) };
    };
    const pages: number[][] = [];
    let cursor: string | null = null;
    do {
      const page = await m.notifications.all().filter(eq("user_id", 4)).sort("created_at", true).sort("id", true).page({ limit: 3, after: cursor });
      pages.push(ids(page.items).map((id) => id - N0));
      cursor = page.nextCursor;
    } while (cursor);
    const before = await counts(4);
    const bump = async (userId: number) => {
      const newest = (await counts(userId)).newestId;
      const user = (await m.users.get(String(userId)))!;
      if (newest <= user.seen_notification_id) return false;
      return (await m.users.patch(user.uuid, { seen_notification_id: newest }, { where: lt("seen_notification_id", newest) })) !== null;
    };
    const bumped = [await bump(4), await bump(4)];
    const staleGuard = await m.users.patch("4", { seen_notification_id: N0 + 1 }, { where: lt("seen_notification_id", N0 + 1) }); // a racing older bump loses
    const readIds = await updateAllBoolean(m.notifications, and(inList("id", [N0 + 1, N0 + 2, N0 + 9]), eq("user_id", 4), eq("read", false)), { read: true });
    const markPostsRead = await updateAllBoolean(m.notifications, and(eq("user_id", 4), eq("topic_id", 11), inList("post_number", [3, 5]), eq("read", false)), { read: true });
    const after = await counts(4);
    const MAX_PER_USER = 3;
    for (const g of await m.notifications.all().groupBy("user_id", (a) => ({ n: a.count() }))) {
      if (g.n <= MAX_PER_USER) continue;
      for (const n of await m.notifications.all().filter(eq("user_id", num(g.key))).sort("id", true).slice(MAX_PER_USER).list()) m.notifications.remove(n);
    }
    await m.notifications.persist();
    const r = reopen(backend);
    const result = {
      pages,
      before,
      bumped,
      staleGuard: staleGuard === null,
      seen: (await r.users.get("4"))!.seen_notification_id - N0,
      readIds,
      markPostsRead,
      after,
      kept: (await r.notifications.all().sort("user_id").sort("id").list()).map((n) => [n.user_id, n.id - N0])
    };
    expect(result).toEqual({
      pages: [[7, 5, 6], [4, 3, 2], [1]],
      before: { grouped: { [NT.replied]: 2, [NT.liked]: 1, [NT.private_message]: 1, [NT.mentioned]: 1 }, highPriority: 1, unseenLowPriority: 2, unseen: 3, newestId: N0 + 7 },
      bumped: [true, false],
      staleGuard: true,
      seen: 7,
      readIds: 2,
      markPostsRead: 1,
      after: { grouped: { [NT.private_message]: 1, [NT.mentioned]: 1 }, highPriority: 1, unseenLowPriority: 0, unseen: 0, newestId: N0 + 7 },
      kept: [[2, 8], [2, 9], [3, 10], [4, 5], [4, 6], [4, 7]]
    });
    return result;
  });

  // GAP — Notification.prioritized (the user menu, Notification::Feed#menu):
  //   ORDER BY (high_priority AND NOT read) DESC, (NOT read AND notification_type NOT IN (like types)) DESC, created_at DESC
  // backed by an expression index. There is no ORDER BY an expression: the menu is three bucket queries
  // (high-priority unread; other unread non-likes; the rest) concatenated up to the limit. Cost: up to three
  // round trips, and paging past the first bucket is by hand. (Ties on created_at broken by id DESC.)
  onEveryEngine(engines, "GAP: Notification.prioritized user menu — ORDER BY boolean expressions as three bucket queries", async (backend) => {
    const { m } = await forum(backend);
    const N0 = 3_000_000_000;
    const menu = async (userId: number, limit: number) => {
      const buckets = [
        and(eq("high_priority", true), eq("read", false)),
        and(eq("high_priority", false), eq("read", false), notInList("notification_type", LIKE_TYPES)),
        or(eq("read", true), inList("notification_type", LIKE_TYPES))
      ];
      const out: number[] = [];
      for (const bucket of buckets) {
        if (out.length >= limit) break;
        const rows = await m.notifications.all().filter(and(eq("user_id", userId), bucket)).sort("created_at", true).sort("id", true).slice(0, limit - out.length).list();
        out.push(...ids(rows).map((id) => id - N0));
      }
      return out;
    };
    const result = { jeff: await menu(4, 5), jeffAll: await menu(4, 50), jorg: await menu(2, 5) };
    expect(result).toEqual({ jeff: [4, 7, 5, 1, 6], jeffAll: [4, 7, 5, 1, 6, 3, 2], jorg: [8, 9] });
    return result;
  });

  // SUPPORTED except pg-mem (BUG discourse-6), + GAP — Jobs::UpdateUsername#update_notifications:
  //   UPDATE notifications SET data = (data::jsonb || jsonb_strip_nulls(jsonb_build_object('display_username',
  //   CASE data::jsonb ->> 'display_username' WHEN :old THEN :new END, …)))::json
  //   WHERE data::jsonb ->> 'original_username' = :old OR data::jsonb ->> 'display_username' = :old OR …
  // and #update_post_custom_fields (`UPDATE post_custom_fields SET value = :new WHERE name = 'action_code_who' AND
  // value = :old`). The WHERE is a dotted-path filter into `embedded()` data — supported (Discourse backs it with
  // expression indexes `data::jsonb ->> 'display_username'`), except on pg-mem, which cannot parse the pushed-down
  // `#>` equality (pinned in bugs.test.ts, so this case skips pg-mem). The SET is a GAP: there is no dotted-path
  // update (QUERY_SURFACE §3), so each matching row is read, its data rewritten in JS and saved.
  onEveryEngineExcept(["Postgres (pg-mem)"], "UpdateUsername: find notifications by data.display_username (dotted path) and rewrite the nested key (GAP: read + save)", async (backend) => {
    const { m } = await forum(backend);
    const N0 = 3_000_000_000;
    const keys = ["original_username", "display_username"] as const;
    const rename = async (oldName: string, newName: string) => {
      const rows = await m.notifications.all().filter(or(...keys.map((k) => eq(`data.${k}`, oldName)))).list();
      for (const n of rows) {
        const data = { ...n.data };
        for (const k of keys) if (data[k] === oldName) data[k] = newName;
        m.notifications.save(Object.assign(n, { data }));
      }
      await m.notifications.persist();
      const fields = await m.postCustomFields.patchWhere(and(eq("name", "action_code_who"), eq("value", oldName)), { value: newName });
      return { notifications: ids(rows).map((id) => id - N0).sort((a, b) => a - b), fields };
    };
    const renamed = [await rename("sam", "samsaffron"), await rename("eviltrout", "robin")];
    const r = reopen(backend);
    const result = {
      renamed,
      bySam: ids(await r.notifications.all().filter(eq("data.display_username", "samsaffron")).sort("id").list()).map((id) => id - N0),
      byOriginalPost: ids(await r.notifications.all().filter(gt("data.original_post_id", 104)).sort("id").list()).map((id) => id - N0),
      field105: (await r.postCustomFields.all().filter(eq("post_id", 105)).list()).map((f) => f.value),
      titlesKept: (await r.notifications.get(String(N0 + 2)))!.data.topic_title
    };
    expect(result).toEqual({
      renamed: [{ notifications: [2, 4, 5], fields: 0 }, { notifications: [7], fields: 1 }],
      bySam: [2, 4, 5],
      byOriginalPost: [5, 7, 10],
      field105: ["robin"],
      titlesKept: "Login fails on Safari"
    });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Bookmarks — app/models/bookmark.rb, app/services/{post,topic}_bookmarkable.rb, lib/bookmark_query.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — the polymorphic `(bookmarkable_type, bookmarkable_id)` reference:
  //   idx_bookmarks_user_polymorphic_unique (user_id, bookmarkable_type, bookmarkable_id) refuses a second
  //     bookmark of the same thing
  //   Bookmark.for_user_in_topic: `LEFT JOIN posts ON posts.id = bookmarkable_id AND bookmarkable_type = 'Post'
  //     LEFT JOIN topics ON (topics.id = bookmarkable_id AND type = 'Topic') OR topics.id = posts.topic_id`, live
  //     only → one semi-join per bookmarkable type (a relation names one model, so the type is in every lookup)
  //   scope :pending_reminders (`reminder_at <= ? AND reminder_last_sent_at IS NULL`), #clear_reminder!
  //     (NULLing reminder_set_at, and reminder_at for the clear_reminder preference → unset())
  //   Bookmark.count_per_day (`group("date(created_at)")`) → groupByExpr(dateToString)
  //   PostBookmarkable/TopicBookmarkable.cleanup_deleted (`DELETE … USING topics t, posts p WHERE … AND
  //     (t.deleted_at < :grace OR p.deleted_at < :grace) RETURNING t.id`) → semi-joins over the trash + remove()
  onEveryEngine(engines, "Bookmarks: polymorphic unique, for_user_in_topic, pending reminders, clear_reminder!, count_per_day, cleanup!", async (backend) => {
    const { m } = await forum(backend);
    const B0 = 9_000_000_000;
    const create = async (userId: number, type: "Post" | "Topic", targetId: number, reminder?: Date) => {
      const id = await nextId(m.bookmarks);
      m.bookmarks.save(m.bookmarks.createInstance({ uuid: String(id), id, user_id: userId, bookmarkable_type: type, bookmarkable_id: targetId, ...(reminder ? { reminder_at: reminder, reminder_set_at: NOW } : {}), created_at: NOW, updated_at: NOW }));
      try {
        await m.bookmarks.persist();
        return id - B0;
      } catch {
        return "already_bookmarked";
      }
    };
    const created = [await create(4, "Post", 104, utc(2026, 1, 12)), await create(4, "Post", 103)];
    const forUserInTopic = async (userId: number, topicId: number) => {
      const postMarks = await m.bookmarks.all().filter(and(eq("user_id", userId), eq("bookmarkable_type", "Post"))).list();
      const livePosts = ids(await m.posts.all().filter(and(eq("topic_id", topicId), inList("id", postMarks.map((b) => b.bookmarkable_id)))).list());
      const topicLive = (await m.topics.get(String(topicId))) !== null;
      const topicMarks = topicLive ? await m.bookmarks.all().filter(and(eq("user_id", userId), eq("bookmarkable_type", "Topic"), eq("bookmarkable_id", topicId))).list() : [];
      return [...postMarks.filter((b) => livePosts.includes(b.bookmarkable_id)), ...topicMarks].map((b) => b.id - B0).sort((a, b) => a - b);
    };
    // `with_reminders` (reminder_at IS NOT NULL) is implied by `reminder_at <= ?` and left out: pg-mem returns no
    // rows for `"reminder_at" IS NOT NULL AND "reminder_at" <= $1` over the indexed column (an emulator bug — each
    // half alone works, live Postgres is right).
    const pending = async () => ids(await m.bookmarks.all().filter(and(lte("reminder_at", NOW.getTime()), isNull("reminder_last_sent_at"))).sort("id").list()).map((id) => id - B0);
    const perDay = async (since: Date) =>
      (await m.bookmarks.all().filter(gte("created_at", since.getTime())).groupByExpr(dateToString(field("created_at"), "%Y-%m-%d"), (a) => ({ n: a.count() })))
        .map((g) => [g.key, g.n])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const result: Row = { created, inTopic11: await forUserInTopic(2, 11), inTopic17: await forUserInTopic(2, 17), pendingBefore: await pending(), perDay: await perDay(utc(2025, 12, 11)) };
    await m.bookmarks.patch(String(B0 + 1), { auto_delete_preference: 3 }); // clear_reminder
    for (const b of await m.bookmarks.all().filter(inList("id", [B0 + 1, B0 + 6])).list()) {
      await m.bookmarks.patch(b.uuid, { reminder_last_sent_at: NOW, reminder_set_at: unset(), ...(b.auto_delete_preference === 3 ? { reminder_at: unset() } : {}) });
    }
    result.pendingAfter = await pending();
    const grace = NOW.getTime() - 3 * 86_400_000;
    const trashedTopics = ids(await m.topics.all().includeDeleted().filter(lt("deleted_at", grace)).list());
    const doomedPosts = await m.posts.all().includeDeleted().filter(or(lt("deleted_at", grace), inList("topic_id", trashedTopics))).list();
    const doomed = [
      ...(await m.bookmarks.all().filter(and(eq("bookmarkable_type", "Post"), inList("bookmarkable_id", ids(doomedPosts)))).list()),
      ...(await m.bookmarks.all().filter(and(eq("bookmarkable_type", "Topic"), inList("bookmarkable_id", trashedTopics))).list())
    ];
    for (const b of doomed) m.bookmarks.remove(b);
    await m.bookmarks.persist();
    const r = reopen(backend);
    result.cleanedTopics = [...new Set(doomed.map((b) => (b.bookmarkable_type === "Topic" ? b.bookmarkable_id : doomedPosts.find((p) => p.id === b.bookmarkable_id)!.topic_id)))].sort((a, b) => a - b);
    result.remaining = ids(await r.bookmarks.all().sort("id").list()).map((id) => id - B0);
    result.cleared = (await r.bookmarks.all().filter(inList("id", [B0 + 1, B0 + 6])).sort("id").list()).map((b) => [iso(b.reminder_at), iso(b.reminder_set_at), iso(b.reminder_last_sent_at)]);
    expect(result).toEqual({
      created: [7, "already_bookmarked"],
      inTopic11: [1, 2],
      inTopic17: [],
      pendingBefore: [1, 6],
      perDay: [["2026-01-02", 2], ["2026-01-03", 3], ["2026-01-04", 1], ["2026-01-10", 1]],
      pendingAfter: [],
      cleanedTopics: [11, 17],
      remaining: [1, 2, 3, 6, 7],
      cleared: [[null, null, NOW.toISOString()], [utc(2026, 1, 8).toISOString(), null, NOW.toISOString()]]
    });
    return result;
  });

  // GAP — BookmarkQuery#list_all: `ORDER BY (CASE WHEN bookmarks.pinned THEN 0 ELSE 1 END), bookmarks.reminder_at
  // ASC, bookmarks.updated_at DESC`. On Postgres `reminder_at ASC` puts NULLs LAST, so bookmarks with a reminder
  // come first. The library orders NULLs first ascending (the reference's documented order, which every engine
  // follows), and there is no NULLS LAST / ORDER BY expression: the natural port lists reminder-less bookmarks
  // first (pinned). Workaround: per pinned bucket, the reminder rows then the NULL rows — two queries per bucket,
  // and paging across the seams by hand.
  onEveryEngine(engines, "GAP: BookmarkQuery#list_all order — reminder_at ASC NULLS LAST as bucketed queries (natural order puts NULLs first)", async (backend) => {
    const { m } = await forum(backend);
    const B0 = 9_000_000_000;
    const mine = () => m.bookmarks.all().filter(eq("user_id", 2));
    const natural = ids(await mine().sort("pinned", true).sort("reminder_at").sort("updated_at", true).list()).map((id) => id - B0);
    const workaround: number[] = [];
    for (const pinned of [true, false]) {
      const bucket = mine().filter(eq("pinned", pinned));
      workaround.push(...ids(await bucket.filter(isNotNull("reminder_at")).sort("reminder_at").sort("updated_at", true).list()).map((id) => id - B0));
      workaround.push(...ids(await bucket.filter(isNull("reminder_at")).sort("updated_at", true).list()).map((id) => id - B0));
    }
    expect(natural).toEqual([2, 5, 4, 1, 3]);
    expect(workaround).toEqual([2, 1, 3, 5, 4]);
    return { natural, workaround };
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Users — app/models/user.rb, app/models/user_search.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — case-insensitive usernames the way Discourse does them: a `username_lower` shadow column
  // (User#update_usernames: `username.unicode_normalize!; self.username_lower = username.downcase`) carrying
  // index_users_on_username_lower UNIQUE. User.username_available? / .find_by_username go through it (NFC +
  // downcase in the app, so "JÖRG" and the decomposed "Jörg" find Jörg). UserSearch#search_ids: exact
  // `username_lower = term` first, then `username_lower LIKE 'term%'` (LIKE wildcards escaped — startsWith
  // treats `_` literally) among active, non-staged users, ORDER BY last_seen_at DESC NULLS LAST (the library's
  // DESC order already puts NULLs last).
  onEveryEngine(engines, "Users: username_lower identity (Unicode NFC), username_available?, UserSearch exact + prefix ordered by last_seen_at DESC NULLS LAST", async (backend) => {
    const { m } = await forum(backend);
    const normalize = (u: string) => u.normalize("NFC").toLowerCase();
    const add = async (id: number, username: string, lastSeen?: Date) => {
      m.users.save(m.users.createInstance({ uuid: String(id), id, username, username_lower: normalize(username), name: username, created_at: NOW, ...(lastSeen ? { last_seen_at: lastSeen } : {}) }));
      try {
        await m.users.persist();
        return "created";
      } catch {
        return "taken";
      }
    };
    const added = [await add(7, "samuel", utc(2026, 1, 5)), await add(8, "Sammy"), await add(9, "anaksilva", utc(2026, 1, 9)), await add(10, "SAM")];
    const available = async (u: string) => (await m.users.all().filter(eq("username_lower", normalize(u))).count()) === 0;
    const findByUsername = async (u: string) => (await m.users.all().filter(eq("username_lower", normalize(u))).list()).map((x) => x.id)[0] ?? null;
    const search = async (term: string, includeStaged = false, limit = 20) => {
      const lower = term.toLowerCase();
      const scoped = () => m.users.all().filter(and(eq("active", true), ...(includeStaged ? [] : [eq("staged", false)])));
      const found = ids(await scoped().filter(eq("username_lower", lower)).slice(0, limit).list());
      const rest = await scoped().filter(and(startsWith("username_lower", lower), notInList("id", found))).sort("last_seen_at", true).sort("id").slice(0, limit - found.length).list();
      return [...found, ...ids(rest)];
    };
    const result = {
      added,
      available: [await available("JÖRG"), await available("Jörg"), await available("jorg"), await available("Sam")],
      find: [await findByUsername("CODINGHORROR"), await findByUsername("ana_silva"), await findByUsername("nobody")],
      search: { sam: await search("sam"), s: await search("s", true), ana_: await search("ana_"), e: await search("E"), jorg: await search("JÖRG") }
    };
    expect(result).toEqual({
      added: ["created", "created", "created", "taken"],
      available: [false, false, true, false],
      find: [4, 5, null],
      search: { sam: [1, 7, 8], s: [1, 7, 6, 8], ana_: [5], e: [3], jorg: [2] }
    });
    return result;
  });

  // GAP — Search: the main path is Postgres full text (`post_search_data.search_data @@ to_tsquery(...)`,
  // `ts_rank_cd` relevance, `unaccent`), with ILIKE fallbacks (`posts.raw ILIKE :exact OR topics.title ILIKE
  // :exact`). There is no full-text index or relevance ranking; the ILIKE part ports as a case-insensitive
  // `includesText` (ASCII case folding only — documented) plus a title semi-join, ordered by recency. A
  // non-ASCII term ("über") misses "Über-contrast" that ILIKE finds on Postgres (pinned): Unicode folding would
  // need a folded shadow column or a full scan in JS.
  onEveryEngine(engines, "GAP: Search — ILIKE fallback as case-insensitive includesText + title semi-join; no full text, ASCII-only folding", async (backend) => {
    const { m } = await forum(backend);
    const search = async (term: string) => {
      const topics = await m.topics.all().filter(listable()).list();
      const titleHits = ids(topics.filter((t) => t.title.toLowerCase().includes(term.toLowerCase())));
      const posts = await m.posts
        .all()
        .filter(and(inList("topic_id", ids(topics)), neq("post_type", POST_TYPE.whisper), or(includesText("raw", term, { caseInsensitive: true }), and(inList("topic_id", titleHits), eq("post_number", 1)))))
        .sort("created_at", true)
        .list();
      return ids(posts);
    };
    const result = { safari: await search("SAFARI"), samesite: await search("samesite"), unicode: await search("über"), exactCase: await search("Über") };
    expect(result).toEqual({ safari: [108, 103, 101], samesite: [104], unicode: [], exactCase: [203] });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Reports, long/Unicode text, big ids, embeds, arrays
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — Post.public_posts_count_per_day(start, end, category_id, include_subcategories):
  // `public_posts` (joins(:topic) with the topic default scope, archetype <> private_message) `.where("created_at
  // >= ? AND created_at <= ?").where(post_type: regular)`, optionally `topics.category_id IN
  // (Category.subcategory_ids(id))`, `.group("date(posts.created_at)").count` → a topic semi-join + groupByExpr.
  onEveryEngine(engines, "Post.public_posts_count_per_day: date range + topic semi-join + GROUP BY date(created_at)", async (backend) => {
    const { m } = await forum(backend);
    const perDay = async (start: Date, end: Date, categoryId?: number) => {
      const cats = categoryId !== undefined ? await subcategoryIds(m, categoryId) : null;
      const topicIds = ids(await m.topics.all().filter(and(neq("archetype", "private_message"), ...(cats ? [inList("category_id", cats)] : []))).list());
      return (
        await m.posts
          .all()
          .filter(and(inList("topic_id", topicIds), between("created_at", start.getTime(), end.getTime()), eq("post_type", POST_TYPE.regular)))
          .groupByExpr(dateToString(field("created_at"), "%Y-%m-%d"), (a) => ({ n: a.count() }))
      )
        .map((g) => [g.key, g.n])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    };
    const result = { all: await perDay(utc(2026, 1, 2), utc(2026, 1, 5, 23, 59)), siteFeedback: await perDay(utc(2026, 1, 2), utc(2026, 1, 5, 23, 59), 3) };
    expect(result).toEqual({
      all: [["2026-01-02", 5], ["2026-01-03", 4], ["2026-01-04", 3], ["2026-01-05", 2]],
      siteFeedback: [["2026-01-02", 5], ["2026-01-03", 2], ["2026-01-04", 2], ["2026-01-05", 2]]
    });
    return result;
  });

  // SUPPORTED — posts.raw/cooked are `text`: emoji (ZWJ sequences, flags, skin tones), CJK, RTL Arabic/Hebrew,
  // combining marks, and a ~30,000-character body (max_post_length defaults to 32,000) round-trip byte-exact and
  // are searchable by substring. (Kept under 64 KB of UTF-8: the same body in CJK is refused on MySQL —
  // BUG discourse-7.)
  onEveryEngine(engines, "Unicode and long posts: emoji/CJK/RTL/combining marks and a 30,000-character body round-trip and match", async (backend) => {
    const { m } = await forum(backend);
    const head = "👩‍💻 🇩🇪 👍🏽 日本語のテキスト مرحبا بالعالم שלום café Ελληνικά — ";
    const raw = head + "lorem ipsum dolor sit amet ".repeat(1110);
    m.posts.save(m.posts.createInstance({ uuid: "950", id: 950, topic_id: 13, user_id: 2, post_number: 2, raw, cooked: `<p>${raw}</p>`, sort_order: 2, created_at: NOW }));
    await m.posts.persist();
    const r = reopen(backend);
    const back = (await r.posts.get("950"))!;
    const match = async (needle: string) => ids(await r.posts.all().filter(includesText("raw", needle)).list());
    const result = {
      exact: back.raw === raw,
      length: back.raw.length,
      cookedLength: back.cooked.length,
      emoji: await match("👩‍💻"),
      arabic: await match("مرحبا"),
      combining: await match("café"),
      precomposed: await match("café"),
      prefix: ids(await r.posts.all().filter(startsWith("raw", "👩‍💻 🇩🇪")).list())
    };
    expect(result).toEqual({ exact: true, length: raw.length, cookedLength: raw.length + 7, emoji: [950], arabic: [950], combining: [950], precomposed: [], prefix: [950] });
    return result;
  });

  // SUPPORTED — bigint ids (notifications.id, bookmarks.id, users.seen_notification_id) up to 2^53 - 1:
  // stored, read back, compared, sorted, aggregated and used in IN-lists exactly on every engine (`integer()` is
  // a bigint column on Postgres/MySQL).
  onEveryEngine(engines, "bigint ids up to 2^53 - 1: round-trip, range filter, sort, max, IN", async (backend) => {
    const { m } = await forum(backend);
    const big = [Number.MAX_SAFE_INTEGER, 4_000_000_000_000_000, 2 ** 40 + 7];
    for (const id of big) m.notifications.save(m.notifications.createInstance({ uuid: String(id), id, user_id: 5, notification_type: NT.mentioned, data: {}, created_at: NOW }));
    await m.notifications.persist();
    await m.users.patch("5", { seen_notification_id: Number.MAX_SAFE_INTEGER - 1 });
    const r = reopen(backend);
    const mine = r.notifications.all().filter(eq("user_id", 5));
    const result = {
      sorted: ids(await mine.sort("id", true).list()),
      unseen: ids(await mine.filter(gt("id", (await r.users.get("5"))!.seen_notification_id)).list()),
      inList: ids(await r.notifications.all().filter(inList("id", [4_000_000_000_000_000, 2 ** 40 + 7])).sort("id").list()),
      max: (await mine.aggregate((a) => ({ max: a.max("id") }))).max,
      get: (await r.notifications.get(String(Number.MAX_SAFE_INTEGER)))!.id
    };
    expect(result).toEqual({
      sorted: [Number.MAX_SAFE_INTEGER, 4_000_000_000_000_000, 2 ** 40 + 7],
      unseen: [Number.MAX_SAFE_INTEGER],
      inList: [2 ** 40 + 7, 4_000_000_000_000_000],
      max: Number.MAX_SAFE_INTEGER,
      get: Number.MAX_SAFE_INTEGER
    });
    return result;
  });

  // GAP — ids beyond 2^53 (Postgres bigint goes to 2^63 - 1): there is no bigint property type, and a JS number
  // cannot hold 9007199254740993 (it becomes ...992), so `integer()` silently loses the id before the library
  // sees it. Workaround: the id as a zero-padded 20-digit `text()` key (fixed width, so text order and ranges are
  // numeric order) converted with BigInt in the app — every comparison is then a string comparison.
  onEveryEngine(engines, "GAP: ids beyond 2^53 — no bigint type; zero-padded text keys + BigInt in the app", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const rows = orm.define({ name: "dc_bigint_ids", properties: { key: text({ unique: true }), user_id: integer() } });
    await orm.ready();
    const pad = (n: bigint) => n.toString().padStart(20, "0");
    const values = [2n ** 53n + 1n, 2n ** 63n - 1n, 2n ** 53n + 3n, 42n];
    for (const v of values) rows.save(rows.createInstance({ uuid: v.toString(), key: pad(v), user_id: 1 }));
    await rows.persist();
    const asBig = (list: Array<{ key: string }>) => list.map((x) => BigInt(x.key).toString());
    const result = {
      jsNumberLoses: Number(2n ** 53n + 1n) === Number(2n ** 53n),
      sorted: asBig(await rows.all().sort("key", true).list()),
      above: asBig(await rows.all().filter(gt("key", pad(2n ** 53n))).sort("key").list()),
      exact: asBig(await rows.all().filter(eq("key", pad(2n ** 53n + 1n))).list())
    };
    expect(result).toEqual({
      jsNumberLoses: true,
      sorted: ["9223372036854775807", "9007199254740995", "9007199254740993", "42"],
      above: ["9007199254740993", "9007199254740995", "9223372036854775807"],
      exact: ["9007199254740993"]
    });
    return result;
  });

  // SUPPORTED (via shadow columns / array ops) — TopicEmbed.topic_id_for_embed (`where("lower(embed_url) IN (?)",
  // ["http://key", "https://key"]).min_by(&:id)` after normalize_url: downcase, strip the trailing slash) through
  // an `embed_url_lower` shadow (the expression index is a GAP), and Theme#user_selectable_count
  // (`UserOption.where(theme_ids: [id]).count` — an exact integer[] match) as `size(1)` + `contains(id)`: the
  // natural `eq("theme_ids", [id])` gives different answers on different engines (BUG discourse-3).
  onEveryEngine(engines, "TopicEmbed.topic_id_for_embed (lower(embed_url) via shadow) and Theme#user_selectable_count (exact integer[] match)", async (backend) => {
    const { m } = await forum(backend);
    const topicIdForEmbed = async (url: string) => {
      const key = url.toLowerCase().replace(/\/$/, "").replace(/-+/, "-").trim().replace(/^https?:\/\//, "");
      const rows = await m.topicEmbeds.all().filter(inList("embed_url_lower", [`http://${key}`, `https://${key}`])).sort("id").list();
      return rows[0]?.topic_id ?? null;
    };
    const userSelectableCount = async (themeId: number) => m.userOptions.all().filter(and(size("theme_ids", 1), contains("theme_ids", themeId))).count();
    const result = {
      embeds: [await topicIdForEmbed("HTTP://Blog.Example.com/posts/app-crashes-on-rotate/"), await topicIdForEmbed("https://blog.example.com/posts/other")],
      selectable: [await userSelectableCount(3), await userSelectableCount(5)],
      anyTheme5: (await m.userOptions.all().filter(contains("theme_ids", 5)).list()).map((o) => o.user_id).sort((a, b) => a - b)
    };
    expect(result).toEqual({ embeds: [13, null], selectable: [1, 1], anyTheme5: [4, 5] });
    return result;
  });
});
