/**
 * Ghost's data layer (the publishing + members + newsletter slice), ported to object-repository.
 *
 * Source: https://github.com/TryGhost/Ghost at b7214070d59f11083ff8c1ace978f02ef12dc3eb —
 * ghost/core/server/data/schema/schema.ts (the `as const` table definitions knex-migrator builds) and
 * schema/default-settings/default-settings.json. README.md lists the query code each operation ports.
 *
 * Modeling decisions (README.md has the full pattern table):
 *
 * - Every Ghost primary key is a 24-char hex ObjectId string (`id: { type: 'string', maxlength: 24 }`),
 *   minted by the application (`ObjectId().toHexString()`). It IS the record's `uuid` here — no separate
 *   id column. ObjectIds start with a 4-byte big-endian timestamp, so a lexicographic `ORDER BY id` /
 *   `id < :other` is creation order: Ghost relies on that (members browse `created_at DESC, id DESC`,
 *   the newsletter audience's `id < email.id`, `posts_tags.id` breaking `sort_order` ties). The manager
 *   gets a deterministic ObjectId generator (`objectIds()`) so ids the library mints have the same shape.
 * - Ghost ALSO has a column named `uuid` on posts, members (UNIQUE — the unsubscribe-link key),
 *   newsletters and emails. `uuid` is the library's identity field and cannot be redeclared (see GAP
 *   "identity field name" in app.test.ts and BUG ghost-3), so those columns are `ghost_uuid`.
 * - Ghost's ordered many-to-many tables (`posts_tags`, `posts_authors`, `members_labels`) carry their own
 *   ObjectId and a `sort_order` payload; primary tag/author = the row with the lowest sort_order (ties
 *   broken by the pivot id). They are explicit pivot models with scalar FK columns, exactly as in the
 *   schema. (app.test.ts also shows `relationToMany` — whose stored uuid array is ordered — as an
 *   alternative for the read side.)
 * - `posts_meta` is a 1:1 side table (`post_id UNIQUE`); kept as its own model with a unique scalar FK.
 * - Money is integer minor units + a currency string, as in Ghost (`plan_amount`, `mrr`, `mrr_delta`,
 *   `discount_amount`). No decimal type is needed.
 * - Nullable `dateTime`/`integer` columns (`published_at`, `email_open_rate`, `opened_at`, …) are plain
 *   `date()`/`integer()` that are left ABSENT for NULL and cleared with `unset()`: `date()`/`integer()`
 *   refuse `null` (GAP "nullable columns" in app.test.ts). `isNull()` matches absent on every engine.
 * - `created_at`/`updated_at` are explicit `date()` fields stamped by the application: `timestamps: true`
 *   only knows the camelCase names `createdAt`/`updatedAt` (GAP in app.test.ts). `updated_at` matters —
 *   Ghost uses it for edit-collision detection.
 * - `isIn` validations become `text({ schema: z.enum([...]) })`, so the model type is the literal union.
 * - `settings.value` is Ghost's typed-as-text value (`type` says how to read it: "true"/"false", numbers
 *   and JSON arrays/objects are all strings in the column), exactly as stored.
 * - Unique indexes follow the schema. MySQL's case-insensitive collation makes Ghost's `labels.name`,
 *   `members.email`, `tags.slug` uniques case-insensitive in production; the library's unique is exact,
 *   so the port carries a lower-cased shadow where the application needs ci identity (GAP in app.test.ts).
 */
import { z } from "zod";
import type { RepositoryManager } from "../../repository/RepositoryManager.ts";
import type { Model } from "../../repository/Repository.ts";
import { text, integer, boolean, date } from "../../properties/factories.ts";

// ── ids ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * A Mongo/bson ObjectId hex string: 8 hex digits of seconds since the epoch, then 16 hex digits Ghost's
 * driver fills with a random value + counter (here: a counter, so ids are deterministic).
 */
export function objectId(at: Date | number, counter: number): string {
  const seconds = Math.floor((typeof at === "number" ? at : at.getTime()) / 1000);
  return seconds.toString(16).padStart(8, "0") + counter.toString(16).padStart(16, "0");
}

/** A deterministic `generateId` for the manager: ObjectIds stamped `at`, counting up from `start`. */
export function objectIds(at: Date, start = 0x9000): () => string {
  let counter = start;
  return () => objectId(at, counter++);
}

// ── enums (schema.ts `validations: { isIn: [...] }`) ─────────────────────────────────────────────

export const POST_STATUS = ["published", "draft", "scheduled", "sent"] as const;
export const POST_TYPE = ["post", "page"] as const;
export const MEMBER_STATUS = ["free", "paid", "comped", "gift"] as const;
export const SETTING_TYPE = ["array", "string", "number", "boolean", "object"] as const;
export const EMAIL_STATUS = ["pending", "submitting", "submitted", "failed"] as const;
export const COMMENT_STATUS = ["published", "hidden", "deleted"] as const;

export function defineGhostModels(orm: RepositoryManager) {
  // ── publishing ────────────────────────────────────────────────────────────────────────────────

  const users = orm.define({
    name: "gh_users",
    properties: {
      name: text(),
      slug: text({ unique: true }),
      email: text({ unique: true }),
      status: text({ schema: z.enum(["active", "inactive", "locked", "warn-1", "warn-2", "warn-3", "warn-4"]), default: "active" }),
      visibility: text({ default: "public" }),
      created_at: date()
    }
  });

  const posts = orm.define({
    name: "gh_posts",
    properties: {
      ghost_uuid: text({ index: true }), // posts.uuid (index, not unique)
      title: text(),
      slug: text(),
      lexical: text(), // longtext (1,000,000,000) — the editor document
      html: text(), // longtext
      plaintext: text(), // longtext
      feature_image: text(),
      featured: boolean({ default: false }),
      type: text({ schema: z.enum(POST_TYPE), default: "post" }),
      status: text({ schema: z.enum(POST_STATUS), default: "draft" }),
      visibility: text({ default: "public" }), // public | members | paid | tiers
      email_recipient_filter: text({ default: "all" }),
      custom_excerpt: text(),
      newsletter_id: text(),
      created_at: date(),
      updated_at: date(),
      published_at: date() // NULL for drafts → absent
    },
    indexes: [
      { name: "type_status_updated_at", fields: ["type", "status", "updated_at"] },
      { name: "slug_type", fields: ["slug", "type"], unique: true }, // '@@UNIQUE_CONSTRAINTS@@': [['slug', 'type']]
      { name: "published_at", fields: ["published_at"] }
    ]
  });

  const postsMeta = orm.define({
    name: "gh_posts_meta",
    properties: {
      post_id: text({ unique: true }),
      og_title: text(),
      meta_title: text(),
      meta_description: text(),
      email_subject: text(),
      frontmatter: text(),
      email_only: boolean({ default: false })
    }
  });

  const tags = orm.define({
    name: "gh_tags",
    properties: {
      name: text(),
      slug: text({ unique: true }),
      description: text(),
      parent_id: text(),
      visibility: text({ schema: z.enum(["public", "internal"]), default: "public" }),
      created_at: date()
    }
  });

  /** `posts_tags` — ordered many-to-many; `'@@INDEXES@@': [['post_id', 'tag_id']]`. */
  const postsTags = orm.define({
    name: "gh_posts_tags",
    properties: { post_id: text(), tag_id: text(), sort_order: integer({ default: 0 }) },
    indexes: [{ name: "post_tag", fields: ["post_id", "tag_id"] }, { name: "tag", fields: ["tag_id"] }]
  });

  const postsAuthors = orm.define({
    name: "gh_posts_authors",
    properties: { post_id: text(), author_id: text(), sort_order: integer({ default: 0 }) },
    indexes: [{ name: "post", fields: ["post_id"] }, { name: "author", fields: ["author_id"] }]
  });

  const settings = orm.define({
    name: "gh_settings",
    properties: {
      // schema.ts lists 11 groups in `isIn`, but default-settings.json files settings under 24 groups
      // ("firstpromoter", "donations", …) and that is what production rows hold — so plain text.
      group: text({ default: "core" }),
      key: text({ unique: true }),
      value: text(), // nullable text — absent for NULL
      type: text({ schema: z.enum(SETTING_TYPE) }),
      flags: text(), // "PUBLIC", "RO", "PUBLIC,RO" or NULL
      created_at: date(),
      updated_at: date()
    }
  });

  // ── members ───────────────────────────────────────────────────────────────────────────────────

  const members = orm.define({
    name: "gh_members",
    properties: {
      ghost_uuid: text({ unique: true }), // members.uuid UNIQUE
      transient_id: text({ unique: true }),
      email: text({ unique: true }),
      status: text({ schema: z.enum(MEMBER_STATUS), default: "free" }),
      name: text(),
      note: text(),
      email_disabled: boolean({ default: false }),
      email_count: integer({ default: 0 }),
      email_opened_count: integer({ default: 0 }),
      email_open_rate: integer(), // nullable, index
      last_seen_at: date(),
      created_at: date(),
      updated_at: date()
    },
    indexes: [
      { name: "email_open_rate", fields: ["email_open_rate"] },
      { name: "created_at_id", fields: ["created_at", "uuid"] },
      { name: "status_email_disabled", fields: ["status", "email_disabled"] }
    ]
  });

  const labels = orm.define({
    name: "gh_labels",
    properties: { name: text({ unique: true }), slug: text({ unique: true }), created_at: date() }
  });

  const membersLabels = orm.define({
    name: "gh_members_labels",
    properties: { member_id: text(), label_id: text(), sort_order: integer({ default: 0 }) },
    indexes: [{ name: "member", fields: ["member_id"] }, { name: "label", fields: ["label_id"] }]
  });

  const newsletters = orm.define({
    name: "gh_newsletters",
    properties: {
      ghost_uuid: text({ unique: true }),
      name: text({ unique: true }),
      slug: text({ unique: true }),
      status: text({ schema: z.enum(["active", "archived"]), default: "active" }),
      visibility: text({ default: "members" }), // members | paid
      subscribe_on_signup: boolean({ default: true }),
      sort_order: integer({ default: 0 }),
      sender_email: text(),
      created_at: date()
    }
  });

  const membersNewsletters = orm.define({
    name: "gh_members_newsletters",
    properties: { member_id: text(), newsletter_id: text() },
    indexes: [
      { name: "newsletter_member", fields: ["newsletter_id", "member_id"] },
      { name: "member_newsletter", fields: ["member_id", "newsletter_id"] }
    ]
  });

  const stripeCustomers = orm.define({
    name: "gh_members_stripe_customers",
    properties: { member_id: text({ index: true }), customer_id: text({ unique: true }), name: text(), email: text(), created_at: date() }
  });

  /** `members_stripe_customers_subscriptions` — money as integer minor units + currency. */
  const subscriptions = orm.define({
    name: "gh_members_stripe_customers_subscriptions",
    properties: {
      customer_id: text({ index: true }),
      subscription_id: text({ unique: true }),
      stripe_price_id: text({ index: true, default: "" }),
      status: text(),
      cancel_at_period_end: boolean({ default: false }),
      current_period_end: date(),
      start_date: date(),
      mrr: integer({ default: 0 }),
      offer_id: text(),
      plan_id: text(),
      plan_nickname: text(),
      plan_interval: text(),
      plan_amount: integer(),
      plan_currency: text(),
      created_at: date(),
      updated_at: date()
    }
  });

  const paidSubscriptionEvents = orm.define({
    name: "gh_members_paid_subscription_events",
    properties: {
      type: text(),
      member_id: text({ index: true }),
      subscription_id: text(),
      from_plan: text(),
      to_plan: text(),
      currency: text(),
      source: text({ schema: z.enum(["stripe"]), default: "stripe" }),
      mrr_delta: integer(), // signed
      created_at: date()
    }
  });

  const offers = orm.define({
    name: "gh_offers",
    properties: {
      active: boolean({ default: true }),
      name: text({ unique: true }),
      code: text({ unique: true }),
      product_id: text(),
      stripe_coupon_id: text({ unique: true }),
      interval: text({ schema: z.enum(["month", "year"]) }),
      currency: text(),
      discount_type: text({ schema: z.enum(["percent", "amount", "trial"]) }),
      discount_amount: integer(),
      duration: text({ schema: z.enum(["trial", "once", "repeating", "forever"]) }),
      duration_in_months: integer(),
      redemption_type: text({ schema: z.enum(["signup", "retention"]), default: "signup" }),
      created_at: date()
    }
  });

  // ── email ─────────────────────────────────────────────────────────────────────────────────────

  const emails = orm.define({
    name: "gh_emails",
    properties: {
      post_id: text({ unique: true }),
      ghost_uuid: text(),
      status: text({ schema: z.enum(EMAIL_STATUS), default: "pending" }),
      recipient_filter: text(),
      email_count: integer({ default: 0 }),
      delivered_count: integer({ default: 0 }),
      opened_count: integer({ default: 0 }),
      failed_count: integer({ default: 0 }),
      subject: text(),
      track_opens: boolean({ default: false }),
      newsletter_id: text(),
      submitted_at: date(),
      created_at: date()
    }
  });

  const emailBatches = orm.define({
    name: "gh_email_batches",
    properties: {
      email_id: text({ index: true }),
      status: text({ schema: z.enum(EMAIL_STATUS), default: "pending" }),
      member_segment: text(),
      recipient_count: integer(),
      fallback_sending_domain: boolean({ default: false }),
      created_at: date(),
      updated_at: date()
    }
  });

  const emailRecipients = orm.define({
    name: "gh_email_recipients",
    properties: {
      email_id: text(),
      member_id: text(),
      batch_id: text({ index: true }),
      processed_at: date(),
      delivered_at: date(),
      opened_at: date(),
      failed_at: date(),
      member_uuid: text(),
      member_email: text(),
      member_name: text()
    },
    indexes: [
      { name: "email_member_email", fields: ["email_id", "member_email"] },
      { name: "email_delivered", fields: ["email_id", "delivered_at"] },
      { name: "email_opened", fields: ["email_id", "opened_at"] },
      { name: "email_failed", fields: ["email_id", "failed_at"] },
      { name: "member_opened_email", fields: ["member_id", "opened_at", "email_id"] }
    ]
  });

  // ── comments (a two-level tree: parent_id = the top-level comment, in_reply_to_id = the reply) ──

  const comments = orm.define({
    name: "gh_comments",
    properties: {
      post_id: text(),
      member_id: text(),
      parent_id: text(),
      in_reply_to_id: text(),
      status: text({ schema: z.enum(COMMENT_STATUS), default: "published" }),
      html: text(),
      pinned_at: date(),
      created_at: date()
    },
    indexes: [
      { name: "post_parent_pinned", fields: ["post_id", "parent_id", "pinned_at"] },
      { name: "in_reply_to_status", fields: ["in_reply_to_id", "status"] },
      { name: "parent_reply_status", fields: ["parent_id", "in_reply_to_id", "status"] }
    ]
  });

  return {
    users,
    posts,
    postsMeta,
    tags,
    postsTags,
    postsAuthors,
    settings,
    members,
    labels,
    membersLabels,
    newsletters,
    membersNewsletters,
    stripeCustomers,
    subscriptions,
    paidSubscriptionEvents,
    offers,
    emails,
    emailBatches,
    emailRecipients,
    comments
  };
}

export type GhostModels = ReturnType<typeof defineGhostModels>;
export type Post = Model<GhostModels["posts"]>;
export type Tag = Model<GhostModels["tags"]>;
export type User = Model<GhostModels["users"]>;
export type Member = Model<GhostModels["members"]>;
export type Label = Model<GhostModels["labels"]>;
export type Newsletter = Model<GhostModels["newsletters"]>;
export type Subscription = Model<GhostModels["subscriptions"]>;
export type Comment = Model<GhostModels["comments"]>;
