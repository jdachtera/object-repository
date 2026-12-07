/**
 * Discourse's data layer, ported to object-repository.
 *
 * Source: https://github.com/discourse/discourse at b69b9c02e63f78d44c1598919081d0e6406abf4f — the
 * "== Schema Information" annotations at the bottom of app/models/{user,user_option,category,topic,post,
 * post_reply,post_action,topic_user,user_action,notification,tag,topic_tag,post_custom_field,
 * topic_custom_field,bookmark,topic_embed}.rb.
 *
 * Modeling decisions (see README.md for the full pattern table):
 *
 * - Every Discourse table has an integer (or bigint) `id` primary key. It is kept as an `integer()` column —
 *   Discourse orders by it (`ORDER BY id`, `notifications.id > seen_notification_id`), and ordering the
 *   decimal string `uuid` would put "10" before "9" — and the record's `uuid` is that id in decimal, assigned
 *   by the application (there is no AUTO_INCREMENT; the port allocates `max(id) + 1`, see app.test.ts).
 *   `post_replies` has no id (composite key), so its uuid is the natural key `"post_id:reply_post_id"`.
 * - `deleted_at` (Trashable: `default_scope { where(deleted_at: nil) }`, `with_deleted`, `trash!`,
 *   `recover!`) is the library's soft delete with the marker renamed to `deleted_at` on topics and posts.
 *   `post_actions.deleted_at` stays a plain `date()` column: PostActionCreator reads trashed rows to revive
 *   them, and the column takes part in a partial unique index (see below).
 * - `username_lower` / `categories.name_lower` are Discourse's own case-folded shadow columns and are kept
 *   as such (they carry the unique index). `tags` has no such column in Discourse — it has an *expression*
 *   unique index on `lower(name)` — so the port adds `name_lower` (GAP: no expression index). Likewise
 *   `categories`' `UNIQUE (COALESCE(parent_category_id, -1), name)` becomes a shadow `parent_key` column
 *   (GAP), and `topic_embeds`' `lower(embed_url)` index becomes `embed_url_lower`.
 * - Partial unique indexes (`post_custom_fields (post_id) UNIQUE WHERE name = 'notice'`,
 *   `post_actions (user_id, post_action_type_id, post_id, targets_topic) UNIQUE WHERE deleted_at IS NULL
 *   AND disagreed_at IS NULL AND deferred_at IS NULL`) are NOT declared: the library enforces a partial
 *   unique index as a full one on every engine but Mongo (BUG discourse-1 in bugs.test.ts, now fixed: the key
 *   is held only where `where` matches, on every engine), which would refuse a second custom field on any
 *   post and a re-flag after a rejected flag. The application checks them before inserting instead; they
 *   could now be declared. `topics.external_id UNIQUE WHERE external_id IS NOT NULL` is declared as
 *   a plain unique index: NULLs are distinct on every engine, which is exactly that predicate.
 * - `notifications.data` is a JSON string in Discourse that it queries with `data::jsonb ->> 'key'`
 *   (and indexes by expression); it is `embedded()` here so the dotted path is queryable.
 * - `user_options.theme_ids` (`integer[]`) is a native `array()`.
 * - Nullable `datetime` columns are `date()`; "set to NULL" is `unset()` (the `date()` codec refuses null).
 */
import type { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { text, integer, float, boolean, date, array, embedded } from "../../properties/factories.ts";

/** TopicUser.notification_levels / NotificationLevels.topic_levels. */
export const NL = { muted: 0, regular: 1, tracking: 2, watching: 3 } as const;
/** TopicUser.notification_reasons. */
export const REASON = { created_topic: 1, user_changed: 2, user_interacted: 3, created_post: 4, auto_watch: 5 } as const;
/** Post.types. */
export const POST_TYPE = { regular: 1, moderator_action: 2, small_action: 3, whisper: 4 } as const;
/** PostActionType ids (like, and the flag types `idx_unique_flags` covers: ARRAY[3, 4, 7, 8]). */
export const PA = { like: 2, off_topic: 3, inappropriate: 4, notify_moderators: 7, spam: 8 } as const;
export const FLAG_TYPES: number[] = [PA.off_topic, PA.inappropriate, PA.notify_moderators, PA.spam];
/** UserAction action types. */
export const UA = { LIKE: 1, WAS_LIKED: 2, NEW_TOPIC: 4, REPLY: 5, RESPONSE: 6, MENTION: 7, QUOTE: 9, EDIT: 11 } as const;
/** UserAction::ORDER — the display order of UserAction.stats. */
export const UA_ORDER = [13, 12, UA.NEW_TOPIC, UA.REPLY, UA.RESPONSE, UA.LIKE, UA.WAS_LIKED, UA.MENTION, UA.QUOTE, UA.EDIT, 15, 16, 17];
/** Notification.types (the ones the port uses). */
export const NT = { mentioned: 1, replied: 2, quoted: 3, liked: 5, private_message: 6, liked_consolidated: 19, bookmark_reminder: 24, reaction: 25 } as const;
/** Notification.like_types — deprioritized in the user menu. */
export const LIKE_TYPES = [NT.liked, NT.liked_consolidated, NT.reaction];

export interface NotificationData {
  topic_title?: string;
  display_username?: string;
  original_post_id?: number;
  original_username?: string;
  bookmarkable_type?: string;
  bookmarkable_id?: number;
  count?: number;
}

export function defineDiscourseModels(orm: RepositoryManager) {
  const users = orm.define({
    name: "dc_users",
    properties: {
      id: integer({ unique: true }),
      username: text({ unique: true }),
      username_lower: text({ unique: true }), // Discourse's own case-folded key (User#update_usernames)
      name: text(),
      active: boolean({ default: true }),
      admin: boolean({ default: false }),
      moderator: boolean({ default: false }),
      staged: boolean({ default: false }),
      trust_level: integer({ default: 1 }),
      last_seen_at: date(),
      last_posted_at: date(),
      created_at: date(),
      seen_notification_id: integer({ default: 0 }) // bigint
    }
  });

  const userOptions = orm.define({
    name: "dc_user_options",
    properties: {
      user_id: integer({ unique: true }), // the primary key in Discourse
      theme_ids: array<number>({ default: () => [] }),
      notification_level_when_replying: integer(),
      auto_track_topics_after_msecs: integer(),
      email_level: integer({ default: 1 }),
      timezone: text()
    }
  });

  const categories = orm.define({
    name: "dc_categories",
    properties: {
      id: integer({ unique: true }),
      name: text(),
      name_lower: text(),
      slug: text(),
      parent_category_id: integer(),
      // COALESCE(parent_category_id, -1): the shadow the expression unique index needs (GAP).
      parent_key: integer(),
      position: integer(),
      topic_count: integer({ default: 0 }),
      post_count: integer({ default: 0 }),
      topics_year: integer({ default: 0 }),
      topics_month: integer({ default: 0 }),
      latest_post_id: integer(),
      latest_topic_id: integer(),
      topic_id: integer(), // the "About the X category" definition topic
      read_restricted: boolean({ default: false }),
      sort_order: text(),
      user_id: integer(),
      created_at: date()
    },
    indexes: [
      { name: "unique_name", fields: ["parent_key", "name"], unique: true },
      { name: "slug", fields: ["parent_key", "slug"] },
      { name: "position", fields: ["position"] }
    ]
  });

  const topics = orm.define({
    name: "dc_topics",
    softDelete: { field: "deleted_at" },
    properties: {
      id: integer({ unique: true }),
      title: text(),
      slug: text(),
      category_id: integer(),
      user_id: integer(),
      archetype: text({ default: "regular" }), // regular | private_message | banner
      visible: boolean({ default: true }),
      closed: boolean({ default: false }),
      archived: boolean({ default: false }),
      pinned_at: date(),
      pinned_globally: boolean({ default: false }),
      bumped_at: date(),
      created_at: date(),
      updated_at: date(),
      last_posted_at: date(),
      last_post_user_id: integer(),
      highest_post_number: integer({ default: 0 }),
      highest_staff_post_number: integer({ default: 0 }),
      posts_count: integer({ default: 0 }),
      reply_count: integer({ default: 0 }),
      like_count: integer({ default: 0 }),
      views: integer({ default: 0 }),
      word_count: integer(),
      percent_rank: float({ default: 1.0 }),
      score: float(),
      external_id: text(),
      deleted_by_id: integer()
    },
    indexes: [
      // index_topics_on_external_id: UNIQUE WHERE external_id IS NOT NULL — NULLs are distinct everywhere.
      { name: "external_id", fields: ["external_id"], unique: true },
      { name: "front_page", fields: ["visible", "archetype", "category_id", "id"] },
      { name: "bumped_at", fields: [{ path: "bumped_at", descending: true }] }
    ]
  });

  const posts = orm.define({
    name: "dc_posts",
    softDelete: { field: "deleted_at" },
    properties: {
      id: integer({ unique: true }),
      topic_id: integer(),
      user_id: integer(),
      post_number: integer(),
      reply_to_post_number: integer(),
      reply_to_user_id: integer(),
      post_type: integer({ default: POST_TYPE.regular }),
      raw: text(),
      cooked: text(),
      sort_order: integer(),
      like_count: integer({ default: 0 }),
      reply_count: integer({ default: 0 }),
      quote_count: integer({ default: 0 }),
      reads: integer({ default: 0 }),
      word_count: integer(),
      hidden: boolean({ default: false }),
      wiki: boolean({ default: false }),
      user_deleted: boolean({ default: false }),
      version: integer({ default: 1 }),
      created_at: date(),
      updated_at: date(),
      deleted_by_id: integer()
    },
    indexes: [
      { name: "topic_post_number", fields: ["topic_id", "post_number"], unique: true },
      { name: "topic_reply_to", fields: ["topic_id", "reply_to_post_number"] },
      { name: "topic_sort_order", fields: ["topic_id", "sort_order"] },
      { name: "user_created", fields: ["user_id", "created_at"] }
    ]
  });

  const postReplies = orm.define({
    name: "dc_post_replies",
    properties: { post_id: integer(), reply_post_id: integer(), created_at: date() },
    indexes: [
      { name: "pair", fields: ["post_id", "reply_post_id"], unique: true },
      { name: "reply_post_id", fields: ["reply_post_id"] }
    ]
  });

  const postActions = orm.define({
    name: "dc_post_actions",
    properties: {
      id: integer({ unique: true }),
      post_id: integer(),
      user_id: integer(),
      post_action_type_id: integer(),
      targets_topic: boolean({ default: false }),
      staff_took_action: boolean({ default: false }),
      deleted_at: date(),
      deleted_by_id: integer(),
      agreed_at: date(),
      disagreed_at: date(),
      deferred_at: date(),
      created_at: date()
    },
    // idx_unique_actions / idx_unique_flags are partial unique indexes: not declared (BUG discourse-1).
    indexes: [
      { name: "post_id", fields: ["post_id"] },
      { name: "user_type", fields: ["user_id", "post_action_type_id"] }
    ]
  });

  const topicUsers = orm.define({
    name: "dc_topic_users",
    properties: {
      topic_id: integer(),
      user_id: integer(),
      notification_level: integer({ default: NL.regular }),
      notifications_reason_id: integer(),
      notifications_changed_at: date(),
      last_read_post_number: integer(),
      last_emailed_post_number: integer(),
      posted: boolean({ default: false }),
      liked: boolean({ default: false }),
      bookmarked: boolean({ default: false }),
      total_msecs_viewed: integer({ default: 0 }),
      first_visited_at: date(),
      last_visited_at: date(),
      last_posted_at: date(),
      cleared_pinned_at: date()
    },
    indexes: [
      { name: "user_topic", fields: ["user_id", "topic_id"], unique: true },
      { name: "topic_level", fields: ["topic_id", "notification_level"] }
    ]
  });

  const userActions = orm.define({
    name: "dc_user_actions",
    properties: {
      action_type: integer(),
      user_id: integer(),
      acting_user_id: integer(),
      target_topic_id: integer(),
      target_post_id: integer(),
      target_user_id: integer(),
      created_at: date()
    },
    indexes: [
      // idx_unique_rows — over nullable columns: a row with a NULL part is not constrained (NULLs distinct).
      { name: "unique_rows", fields: ["action_type", "user_id", "target_topic_id", "target_post_id", "acting_user_id"], unique: true },
      { name: "user_created_type", fields: ["user_id", "created_at", "action_type"] }
    ]
  });

  const notifications = orm.define({
    name: "dc_notifications",
    properties: {
      id: integer({ unique: true }), // bigint
      user_id: integer(),
      notification_type: integer(),
      topic_id: integer(),
      post_number: integer(),
      data: embedded<NotificationData>({ default: () => ({}) }),
      read: boolean({ default: false }),
      high_priority: boolean({ default: false }),
      created_at: date()
    },
    indexes: [
      { name: "user_created", fields: ["user_id", "created_at"] },
      { name: "topic_post_number", fields: ["topic_id", "post_number"] }
    ]
  });

  const tags = orm.define({
    name: "dc_tags",
    properties: {
      id: integer({ unique: true }),
      name: text({ unique: true }),
      name_lower: text({ unique: true }), // index_tags_on_lower_name is an expression index (GAP): shadow column
      slug: text(),
      public_topic_count: integer({ default: 0 }),
      staff_topic_count: integer({ default: 0 }),
      pm_topic_count: integer({ default: 0 }),
      created_at: date()
    }
  });

  const topicTags = orm.define({
    name: "dc_topic_tags",
    properties: { topic_id: integer(), tag_id: integer(), created_at: date() },
    indexes: [
      { name: "topic_tag", fields: ["topic_id", "tag_id"], unique: true },
      { name: "tag_topic", fields: ["tag_id", "topic_id"], unique: true }
    ]
  });

  const postCustomFields = orm.define({
    name: "dc_post_custom_fields",
    properties: { id: integer({ unique: true }), post_id: integer(), name: text(), value: text(), created_at: date() },
    // the four `(post_id) UNIQUE WHERE name = '…'` partial indexes: not declared (BUG discourse-1).
    indexes: [{ name: "post_name", fields: ["post_id", "name"] }]
  });

  const topicCustomFields = orm.define({
    name: "dc_topic_custom_fields",
    properties: { id: integer({ unique: true }), topic_id: integer(), name: text(), value: text(), created_at: date() },
    indexes: [{ name: "topic_name", fields: ["topic_id", "name"] }]
  });

  const bookmarks = orm.define({
    name: "dc_bookmarks",
    properties: {
      id: integer({ unique: true }), // bigint
      user_id: integer(),
      bookmarkable_type: text(), // "Post" | "Topic" — polymorphic
      bookmarkable_id: integer(),
      name: text(),
      pinned: boolean({ default: false }),
      reminder_at: date(),
      reminder_set_at: date(),
      reminder_last_sent_at: date(),
      auto_delete_preference: integer({ default: 0 }),
      created_at: date(),
      updated_at: date()
    },
    indexes: [
      { name: "user_polymorphic_unique", fields: ["user_id", "bookmarkable_type", "bookmarkable_id"], unique: true },
      { name: "reminder_at", fields: ["reminder_at"] }
    ]
  });

  const topicEmbeds = orm.define({
    name: "dc_topic_embeds",
    properties: {
      id: integer({ unique: true }),
      topic_id: integer(),
      post_id: integer(),
      embed_url: text({ unique: true, length: 1000 }), // string(1000) UNIQUE
      embed_url_lower: text(), // index_topic_embeds_on_lower_embed_url is an expression index (GAP)
      content_sha1: text(),
      created_at: date()
    },
    indexes: [{ name: "embed_url_lower", fields: ["embed_url_lower"] }]
  });

  return {
    users,
    userOptions,
    categories,
    topics,
    posts,
    postReplies,
    postActions,
    topicUsers,
    userActions,
    notifications,
    tags,
    topicTags,
    postCustomFields,
    topicCustomFields,
    bookmarks,
    topicEmbeds
  };
}

export type DiscourseModels = ReturnType<typeof defineDiscourseModels>;
