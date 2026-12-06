/**
 * A small, deterministic Discourse instance — the state the app.test.ts operations start from.
 *
 * Counters (posts_count, highest_post_number, like_count, reply_count, tag counts, …) are seeded the way
 * Discourse itself would have left them, so the recount operations (reset_highest, update_stats,
 * recalculate_like_counts!, Tag.update_topic_counts) must reproduce them.
 *
 * Users                     Categories (position)                  Topics
 *  1 sam (admin)             1 Uncategorized (0)                    10 Welcome (General, pinned globally)
 *  2 Jörg                    2 General (1)                          11 Login fails on Safari (Bugs) — the busy one
 *  3 eviltrout (moderator)   3 Site Feedback (2)                    12 Dark mode contrast (UX)
 *  4 codinghorror            4   Bugs (3)            ← child of 3   13 App crashes on rotate (Mobile)
 *  5 Ana_Silva               5   UX (4)              ← child of 3   14 Off-topic chatter (General, closed)
 *  6 staged_user (staged)    6     Mobile (5)        ← child of 4   15 a private message
 *                            7 Staff (6, read restricted)           16 unlisted (visible = false)
 *                                                                   17 trashed topic
 *                                                                   18 About the Bugs category (definition topic)
 *
 * Topic 11's posts: #1 OP · #2 · #3 → #1 · #4 → #3 · #5 → #3 · #6 → #4 (trashed) · #7 → #4 · #8 → #5 and
 * quotes #4 · #9 a whisper. post_replies: 101→103, 103→104, 103→105, 104→107, 105→108, 104→108.
 */
import type { DiscourseModels, NotificationData } from "./models.ts";
import { NL, NT, PA, POST_TYPE, REASON, UA } from "./models.ts";

export const utc = (y: number, m: number, d: number, h = 0, min = 0): Date => new Date(Date.UTC(y, m - 1, d, h, min));
/** "Now" for every time-relative operation (pending reminders, update_stats' year/month windows, …). */
export const NOW = utc(2026, 1, 10, 12);

type UserRow = [id: number, username: string, name: string, flags: { admin?: boolean; moderator?: boolean; staged?: boolean }, lastSeen: Date | null];
const USERS: UserRow[] = [
  [1, "sam", "Sam Saffron", { admin: true }, utc(2026, 1, 10)],
  [2, "Jörg", "Jörg Müller", {}, null],
  [3, "eviltrout", "Robin Ward", { moderator: true }, utc(2026, 1, 9)],
  [4, "codinghorror", "Jeff Atwood", {}, utc(2026, 1, 8)],
  [5, "Ana_Silva", "Ana Silva", {}, utc(2026, 1, 7)],
  [6, "staged_user", "Staged", { staged: true }, null]
];

type CategoryRow = [id: number, name: string, slug: string, parent: number | null, position: number, extra?: { read_restricted?: boolean; topic_id?: number }];
const CATEGORIES: CategoryRow[] = [
  [1, "Uncategorized", "uncategorized", null, 0],
  [2, "General", "general", null, 1],
  [3, "Site Feedback", "site-feedback", null, 2],
  [4, "Bugs", "bugs", 3, 3, { topic_id: 18 }],
  [5, "UX", "ux", 3, 4],
  [6, "Mobile", "mobile", 4, 5],
  [7, "Staff", "staff", null, 6, { read_restricted: true }]
];

interface TopicSeed {
  id: number;
  title: string;
  category_id?: number;
  user_id: number;
  created: Date;
  bumped: Date;
  archetype?: string;
  visible?: boolean;
  closed?: boolean;
  pinned?: Date;
  deleted?: Date;
}
const TOPICS: TopicSeed[] = [
  { id: 10, title: "Welcome to the forum", category_id: 2, user_id: 1, created: utc(2026, 1, 1), bumped: utc(2026, 1, 1), pinned: utc(2026, 1, 1, 12) },
  { id: 11, title: "Login fails on Safari", category_id: 4, user_id: 4, created: utc(2026, 1, 2), bumped: utc(2026, 1, 5, 10) },
  { id: 12, title: "Dark mode contrast", category_id: 5, user_id: 5, created: utc(2026, 1, 2, 6), bumped: utc(2026, 1, 5, 10) }, // bumped_at ties with 11
  { id: 13, title: "App crashes on rotate", category_id: 6, user_id: 2, created: utc(2026, 1, 4), bumped: utc(2026, 1, 6) },
  { id: 14, title: "Off-topic chatter", category_id: 2, user_id: 3, created: utc(2026, 1, 3), bumped: utc(2026, 1, 3, 9), closed: true },
  { id: 15, title: "A private message", user_id: 1, created: utc(2026, 1, 3), bumped: utc(2026, 1, 7), archetype: "private_message" },
  { id: 16, title: "Unlisted topic", category_id: 2, user_id: 2, created: utc(2026, 1, 4), bumped: utc(2026, 1, 8), visible: false },
  { id: 17, title: "Trashed topic", category_id: 2, user_id: 3, created: utc(2026, 1, 4), bumped: utc(2026, 1, 9), deleted: utc(2026, 1, 4, 18) },
  { id: 18, title: "About the Bugs category", category_id: 4, user_id: 1, created: utc(2025, 12, 1), bumped: utc(2025, 12, 1) }
];

interface PostSeed {
  id: number;
  topic_id: number;
  post_number: number;
  user_id: number;
  created: Date;
  reply_to?: number;
  post_type?: number;
  deleted?: Date;
  words?: number;
  raw?: string;
}
const POSTS: PostSeed[] = [
  { id: 1001, topic_id: 10, post_number: 1, user_id: 1, created: utc(2026, 1, 1), words: 40 },
  { id: 101, topic_id: 11, post_number: 1, user_id: 4, created: utc(2026, 1, 2), words: 30, raw: "Login fails on Safari 17 with a 403 after the redirect." },
  { id: 102, topic_id: 11, post_number: 2, user_id: 1, created: utc(2026, 1, 2, 1), words: 12, raw: "Can you share the console output?" },
  { id: 103, topic_id: 11, post_number: 3, user_id: 2, created: utc(2026, 1, 2, 2), reply_to: 1, words: 20, raw: "Same here — Safari blocks the third-party cookie." },
  { id: 104, topic_id: 11, post_number: 4, user_id: 4, created: utc(2026, 1, 2, 3), reply_to: 3, words: 8, raw: "Confirmed, the SameSite attribute is missing." },
  { id: 105, topic_id: 11, post_number: 5, user_id: 3, created: utc(2026, 1, 3), reply_to: 3, words: 15, raw: "Workaround: enable cross-site tracking for now." },
  { id: 106, topic_id: 11, post_number: 6, user_id: 5, created: utc(2026, 1, 3, 1), reply_to: 4, words: 5, deleted: utc(2026, 1, 3, 2), raw: "spam" },
  { id: 107, topic_id: 11, post_number: 7, user_id: 1, created: utc(2026, 1, 4), reply_to: 4, words: 10, raw: "Fixed in the latest build, please retry." },
  { id: 108, topic_id: 11, post_number: 8, user_id: 2, created: utc(2026, 1, 5, 10), reply_to: 5, words: 9, raw: "Works now on SAFARI, thanks!" },
  { id: 109, topic_id: 11, post_number: 9, user_id: 3, created: utc(2026, 1, 5, 11), post_type: POST_TYPE.whisper, words: 4, raw: "staff: close this?" },
  { id: 201, topic_id: 12, post_number: 1, user_id: 5, created: utc(2026, 1, 2, 6), words: 25, raw: "The contrast of muted text in dark mode is too low." },
  { id: 202, topic_id: 12, post_number: 2, user_id: 1, created: utc(2026, 1, 3, 6), reply_to: 1, words: 7 },
  { id: 203, topic_id: 12, post_number: 3, user_id: 3, created: utc(2026, 1, 5, 10), words: 6, raw: "Über-contrast mode in the theme settings helps." },
  { id: 301, topic_id: 13, post_number: 1, user_id: 2, created: utc(2026, 1, 4), words: 18 },
  { id: 401, topic_id: 14, post_number: 1, user_id: 3, created: utc(2026, 1, 3), words: 9 },
  { id: 402, topic_id: 14, post_number: 2, user_id: 4, created: utc(2026, 1, 3, 9), words: 3 },
  { id: 501, topic_id: 15, post_number: 1, user_id: 1, created: utc(2026, 1, 3), words: 11 },
  { id: 502, topic_id: 15, post_number: 2, user_id: 2, created: utc(2026, 1, 7), words: 4 },
  { id: 601, topic_id: 16, post_number: 1, user_id: 2, created: utc(2026, 1, 4), words: 5 },
  { id: 701, topic_id: 17, post_number: 1, user_id: 3, created: utc(2026, 1, 4), words: 5, deleted: utc(2026, 1, 4, 18) },
  { id: 1801, topic_id: 18, post_number: 1, user_id: 1, created: utc(2025, 12, 1), words: 20 }
];
export const POST_REPLIES: Array<[number, number]> = [
  [101, 103],
  [103, 104],
  [103, 105],
  [104, 107],
  [105, 108],
  [104, 108]
];

/** post_actions: [id, post_id, user_id, type, extra] */
const POST_ACTIONS: Array<[number, number, number, number, { deleted?: Date; disagreed?: Date }?]> = [
  [1, 101, 1, PA.like],
  [2, 101, 2, PA.like],
  [3, 103, 5, PA.like],
  [4, 103, 3, PA.like, { deleted: utc(2026, 1, 3) }], // un-liked: trashed
  [5, 201, 4, PA.like],
  [6, 104, 5, PA.spam, { disagreed: utc(2026, 1, 4) }] // a rejected flag
];

/** topic_users: [user, topic, level, last_read, posted, extra] */
const TOPIC_USERS: Array<[number, number, number, number | null, boolean, { cleared_pinned_at?: Date; reason?: number; msecs?: number }?]> = [
  [1, 10, NL.watching, 1, true, { reason: REASON.created_topic }],
  [1, 11, NL.tracking, 9, true, { reason: REASON.created_post }],
  [1, 12, NL.tracking, 2, true],
  [1, 15, NL.watching, 2, true],
  [2, 10, NL.regular, 1, false, { cleared_pinned_at: utc(2026, 1, 2) }],
  [2, 11, NL.tracking, 5, true, { reason: REASON.created_post }],
  [2, 12, NL.regular, 1, false],
  [2, 13, NL.watching, 1, true, { reason: REASON.created_topic }],
  [2, 15, NL.watching, 1, true],
  [3, 11, NL.tracking, 9, true],
  [3, 12, NL.tracking, 1, true],
  [3, 14, NL.watching, 2, true, { reason: REASON.created_topic }],
  [4, 11, NL.watching, 8, true, { reason: REASON.created_topic }],
  [4, 14, NL.tracking, 2, true],
  [4, 12, NL.regular, null, false, { msecs: 1000 }],
  [5, 11, NL.tracking, 8, false],
  [5, 12, NL.watching, 3, true, { reason: REASON.created_topic }]
];

/** notifications for codinghorror (4) and Jörg (2): ids past 2^31, as on a large instance. */
const N0 = 3_000_000_000;
type NotificationRow = [id: number, user: number, type: number, topic: number | null, post_number: number | null, read: boolean, created: Date, data: NotificationData];
const NOTIFICATIONS: NotificationRow[] = [
  [N0 + 1, 4, NT.replied, 11, 3, false, utc(2026, 1, 2, 2), { topic_title: "Login fails on Safari", display_username: "Jörg", original_post_id: 103 }],
  [N0 + 2, 4, NT.liked, 11, 1, false, utc(2026, 1, 2, 5), { topic_title: "Login fails on Safari", display_username: "sam" }],
  [N0 + 3, 4, NT.liked, 11, 1, true, utc(2026, 1, 2, 6), { topic_title: "Login fails on Safari", display_username: "Jörg" }],
  [N0 + 4, 4, NT.private_message, 15, 1, false, utc(2026, 1, 3), { topic_title: "A private message", display_username: "sam" }],
  [N0 + 5, 4, NT.mentioned, 12, 2, false, utc(2026, 1, 5, 10), { topic_title: "Dark mode contrast", display_username: "sam", original_post_id: 202 }],
  [N0 + 6, 4, NT.bookmark_reminder, 11, 4, true, utc(2026, 1, 4), { bookmarkable_type: "Post", bookmarkable_id: 104, display_username: "codinghorror" }],
  [N0 + 7, 4, NT.replied, 11, 5, false, utc(2026, 1, 5, 10), { topic_title: "Login fails on Safari", display_username: "eviltrout", original_post_id: 105 }],
  [N0 + 8, 2, NT.replied, 11, 4, false, utc(2026, 1, 2, 3), { topic_title: "Login fails on Safari", display_username: "codinghorror", original_post_id: 104 }],
  [N0 + 9, 2, NT.liked, 11, 3, true, utc(2026, 1, 2, 4), { topic_title: "Login fails on Safari", display_username: "Ana_Silva" }],
  [N0 + 10, 3, NT.replied, 11, 8, false, utc(2026, 1, 5, 10), { topic_title: "Login fails on Safari", display_username: "Jörg", original_post_id: 108 }]
];

/** bookmarks: [id, user, type, target id, pinned, reminder_at, created] */
type BookmarkRow = [id: number, user: number, type: "Post" | "Topic", target: number, pinned: boolean, reminder: Date | null, created: Date];
const BOOKMARKS: BookmarkRow[] = [
  [9_000_000_001, 2, "Post", 104, false, utc(2026, 1, 9), utc(2026, 1, 2, 4)],
  [9_000_000_002, 2, "Topic", 11, true, null, utc(2026, 1, 2, 5)],
  [9_000_000_003, 2, "Post", 201, false, utc(2026, 2, 1), utc(2026, 1, 3, 1)],
  [9_000_000_004, 2, "Post", 106, false, null, utc(2026, 1, 3, 1)], // the trashed post
  [9_000_000_005, 2, "Topic", 17, false, null, utc(2026, 1, 4, 12)], // the trashed topic
  [9_000_000_006, 4, "Post", 103, false, utc(2026, 1, 8), utc(2026, 1, 3, 2)]
];

const TAGS: Array<[number, string]> = [
  [1, "bug"],
  [2, "safari"],
  [3, "ux"],
  [4, "css"],
  [5, "mobile"]
];
const TOPIC_TAGS: Array<[number, number]> = [
  [11, 1],
  [11, 2],
  [12, 3],
  [12, 4],
  [13, 1],
  [13, 5],
  [15, 1], // a PM: pm_topic_count
  [17, 1] // the trashed topic: not counted
];

/** custom fields: [id, owner id, name, value] */
const POST_CUSTOM_FIELDS: Array<[number, number, string, string]> = [
  [1, 101, "notice", '{"type":"new_user"}'],
  [2, 104, "missing uploads", "a.png"],
  [3, 104, "missing uploads", "b.png"], // an array-typed field: one row per element
  [4, 104, "notice", '{"type":"returning_user","last_posted_at":"2025-06-01T00:00:00Z"}'],
  [5, 105, "action_code_who", "eviltrout"]
];
const TOPIC_CUSTOM_FIELDS: Array<[number, number, string, string]> = [
  [1, 11, "accepted_answer_post_id", "107"], // discourse-solved
  [2, 11, "vote_count", "7"], // discourse-topic-voting
  [3, 12, "vote_count", "12"],
  [4, 13, "vote_count", "9"]
];

export async function seedDiscourse(m: DiscourseModels): Promise<void> {
  for (const [id, username, name, flags, lastSeen] of USERS) {
    m.users.save(
      m.users.createInstance({
        uuid: String(id),
        id,
        username,
        username_lower: username.normalize("NFC").toLowerCase(),
        name,
        admin: flags.admin ?? false,
        moderator: flags.moderator ?? false,
        staged: flags.staged ?? false,
        trust_level: id === 1 ? 4 : 1,
        created_at: utc(2025, 6, id),
        ...(lastSeen ? { last_seen_at: lastSeen } : {}),
        seen_notification_id: id === 4 ? N0 + 2 : 0
      })
    );
    m.userOptions.save(
      m.userOptions.createInstance({
        uuid: String(id),
        user_id: id,
        theme_ids: id === 2 ? [3] : id === 4 ? [3, 5] : id === 5 ? [5] : [],
        ...(id === 3 ? { auto_track_topics_after_msecs: 60_000 } : {}),
        ...(id === 4 ? { notification_level_when_replying: NL.watching } : {})
      })
    );
  }

  for (const [id, name, slug, parent, position, extra] of CATEGORIES) {
    m.categories.save(
      m.categories.createInstance({
        uuid: String(id),
        id,
        name,
        name_lower: name.toLowerCase(),
        slug,
        ...(parent !== null ? { parent_category_id: parent } : {}),
        parent_key: parent ?? -1,
        position,
        read_restricted: extra?.read_restricted ?? false,
        ...(extra?.topic_id ? { topic_id: extra.topic_id } : {}),
        user_id: 1,
        created_at: utc(2025, 1, 1)
      })
    );
  }

  // Counters as Discourse leaves them: public = not whisper/small_action, not trashed.
  const publicPosts = (topicId: number) => POSTS.filter((p) => p.topic_id === topicId && !p.deleted && (p.post_type ?? 1) === POST_TYPE.regular);
  for (const t of TOPICS) {
    const pub = publicPosts(t.id);
    const staff = POSTS.filter((p) => p.topic_id === t.id && !p.deleted && (p.post_type ?? 1) !== POST_TYPE.small_action);
    const last = [...pub].sort((a, b) => b.created.getTime() - a.created.getTime())[0];
    const likes = POST_ACTIONS.filter(([, postId, , type, x]) => type === PA.like && !x?.deleted && pub.some((p) => p.id === postId)).length;
    m.topics.save(
      m.topics.createInstance({
        uuid: String(t.id),
        id: t.id,
        title: t.title,
        slug: t.title.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
        ...(t.category_id ? { category_id: t.category_id } : {}),
        user_id: t.user_id,
        archetype: t.archetype ?? "regular",
        visible: t.visible ?? true,
        closed: t.closed ?? false,
        ...(t.pinned ? { pinned_at: t.pinned, pinned_globally: true } : {}),
        bumped_at: t.bumped,
        created_at: t.created,
        updated_at: t.bumped,
        ...(last ? { last_posted_at: last.created, last_post_user_id: last.user_id } : {}),
        highest_post_number: Math.max(0, ...pub.map((p) => p.post_number)),
        highest_staff_post_number: Math.max(0, ...staff.map((p) => p.post_number)),
        posts_count: pub.length,
        reply_count: pub.filter((p) => p.reply_to !== undefined).length,
        like_count: likes,
        views: t.id * 10,
        word_count: pub.reduce((s, p) => s + (p.words ?? 0), 0),
        ...(t.deleted ? { deleted_at: t.deleted, deleted_by_id: 1 } : {})
      } as never)
    );
  }

  for (const p of POSTS) {
    const replyTo = p.reply_to !== undefined ? POSTS.find((q) => q.topic_id === p.topic_id && q.post_number === p.reply_to) : undefined;
    const likes = POST_ACTIONS.filter(([, postId, , type, x]) => postId === p.id && type === PA.like && !x?.deleted).length;
    const replies = POST_REPLIES.filter(([from, to]) => from === p.id && !POSTS.find((q) => q.id === to)?.deleted).length;
    m.posts.save(
      m.posts.createInstance({
        uuid: String(p.id),
        id: p.id,
        topic_id: p.topic_id,
        user_id: p.user_id,
        post_number: p.post_number,
        ...(p.reply_to !== undefined ? { reply_to_post_number: p.reply_to, reply_to_user_id: replyTo!.user_id } : {}),
        post_type: p.post_type ?? POST_TYPE.regular,
        raw: p.raw ?? `Post ${p.post_number} of topic ${p.topic_id}`,
        cooked: `<p>${p.raw ?? `Post ${p.post_number} of topic ${p.topic_id}`}</p>`,
        sort_order: p.post_number,
        like_count: likes,
        reply_count: replies,
        word_count: p.words ?? 0,
        created_at: p.created,
        updated_at: p.created,
        ...(p.deleted ? { deleted_at: p.deleted, deleted_by_id: 1 } : {})
      } as never)
    );
  }

  for (const [from, to] of POST_REPLIES) {
    m.postReplies.save(m.postReplies.createInstance({ uuid: `${from}:${to}`, post_id: from, reply_post_id: to, created_at: utc(2026, 1, 3) }));
  }

  for (const [id, postId, userId, type, extra] of POST_ACTIONS) {
    m.postActions.save(
      m.postActions.createInstance({
        uuid: String(id),
        id,
        post_id: postId,
        user_id: userId,
        post_action_type_id: type,
        created_at: utc(2026, 1, 2, id),
        ...(extra?.deleted ? { deleted_at: extra.deleted, deleted_by_id: userId } : {}),
        ...(extra?.disagreed ? { disagreed_at: extra.disagreed } : {})
      })
    );
  }

  let tuId = 0;
  for (const [userId, topicId, level, lastRead, posted, extra] of TOPIC_USERS) {
    m.topicUsers.save(
      m.topicUsers.createInstance({
        uuid: `tu${++tuId}`,
        user_id: userId,
        topic_id: topicId,
        notification_level: level,
        ...(lastRead !== null ? { last_read_post_number: lastRead } : {}),
        posted,
        liked: POST_ACTIONS.some(([, postId, u, type, x]) => u === userId && type === PA.like && !x?.deleted && POSTS.find((p) => p.id === postId)?.topic_id === topicId),
        total_msecs_viewed: extra?.msecs ?? 60_000,
        ...(extra?.reason ? { notifications_reason_id: extra.reason } : {}),
        ...(extra?.cleared_pinned_at ? { cleared_pinned_at: extra.cleared_pinned_at } : {}),
        first_visited_at: utc(2026, 1, 2),
        last_visited_at: utc(2026, 1, 5)
      })
    );
  }

  // user_actions as UserActionManager logs them: NEW_TOPIC / REPLY / RESPONSE / LIKE / WAS_LIKED.
  let uaId = 0;
  const ua = (action_type: number, user_id: number, acting_user_id: number, target_topic_id: number, target_post_id: number, created_at: Date) =>
    m.userActions.save(m.userActions.createInstance({ uuid: `ua${++uaId}`, action_type, user_id, acting_user_id, target_topic_id, target_post_id, created_at }));
  for (const t of TOPICS.filter((t) => t.archetype !== "private_message")) {
    const op = POSTS.find((p) => p.topic_id === t.id && p.post_number === 1)!;
    ua(UA.NEW_TOPIC, t.user_id, t.user_id, t.id, op.id, t.created);
  }
  for (const p of POSTS.filter((p) => p.post_number > 1 && p.topic_id !== 15 && (p.post_type ?? 1) === POST_TYPE.regular && !p.deleted)) {
    ua(UA.REPLY, p.user_id, p.user_id, p.topic_id, p.id, p.created);
    if (p.reply_to !== undefined) {
      const target = POSTS.find((q) => q.topic_id === p.topic_id && q.post_number === p.reply_to)!;
      if (target.user_id !== p.user_id) ua(UA.RESPONSE, target.user_id, p.user_id, p.topic_id, p.id, p.created);
    }
  }
  for (const [id, postId, userId, type, extra] of POST_ACTIONS) {
    if (type !== PA.like || extra?.deleted) continue;
    const post = POSTS.find((p) => p.id === postId)!;
    ua(UA.LIKE, userId, userId, post.topic_id, postId, utc(2026, 1, 2, id));
    ua(UA.WAS_LIKED, post.user_id, userId, post.topic_id, postId, utc(2026, 1, 2, id));
  }

  for (const [id, userId, type, topicId, postNumber, read, created, data] of NOTIFICATIONS) {
    m.notifications.save(
      m.notifications.createInstance({
        uuid: String(id),
        id,
        user_id: userId,
        notification_type: type,
        ...(topicId !== null ? { topic_id: topicId } : {}),
        ...(postNumber !== null ? { post_number: postNumber } : {}),
        data,
        read,
        high_priority: type === NT.private_message || type === NT.bookmark_reminder,
        created_at: created
      })
    );
  }

  for (const [id, userId, type, target, pinned, reminder, created] of BOOKMARKS) {
    m.bookmarks.save(
      m.bookmarks.createInstance({
        uuid: String(id),
        id,
        user_id: userId,
        bookmarkable_type: type,
        bookmarkable_id: target,
        pinned,
        ...(reminder ? { reminder_at: reminder, reminder_set_at: created } : {}),
        created_at: created,
        updated_at: created
      })
    );
  }

  for (const [id, name] of TAGS) {
    const tagged = TOPIC_TAGS.filter(([, tagId]) => tagId === id).map(([topicId]) => TOPICS.find((t) => t.id === topicId)!);
    m.tags.save(
      m.tags.createInstance({
        uuid: String(id),
        id,
        name,
        name_lower: name.toLowerCase(),
        slug: name,
        public_topic_count: tagged.filter((t) => !t.deleted && t.archetype !== "private_message").length,
        staff_topic_count: tagged.filter((t) => !t.deleted && t.archetype !== "private_message").length,
        pm_topic_count: tagged.filter((t) => !t.deleted && t.archetype === "private_message").length,
        created_at: utc(2025, 12, id)
      })
    );
  }
  for (const [topicId, tagId] of TOPIC_TAGS) {
    m.topicTags.save(m.topicTags.createInstance({ uuid: `${topicId}:${tagId}`, topic_id: topicId, tag_id: tagId, created_at: utc(2026, 1, 2) }));
  }

  for (const [id, postId, name, value] of POST_CUSTOM_FIELDS) {
    m.postCustomFields.save(m.postCustomFields.createInstance({ uuid: String(id), id, post_id: postId, name, value, created_at: utc(2026, 1, 2) }));
  }
  for (const [id, topicId, name, value] of TOPIC_CUSTOM_FIELDS) {
    m.topicCustomFields.save(m.topicCustomFields.createInstance({ uuid: String(id), id, topic_id: topicId, name, value, created_at: utc(2026, 1, 2) }));
  }

  const embedUrl = "https://blog.example.com/posts/app-crashes-on-rotate";
  m.topicEmbeds.save(
    m.topicEmbeds.createInstance({ uuid: "1", id: 1, topic_id: 13, post_id: 301, embed_url: embedUrl, embed_url_lower: embedUrl.toLowerCase(), created_at: utc(2026, 1, 4) })
  );

  // One flush for the whole instance (every model shares the backend's unit of work).
  await m.users.persist();
}
