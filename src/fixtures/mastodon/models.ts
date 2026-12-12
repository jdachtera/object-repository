/**
 * Mastodon's data layer — the hardest slice of its schema — rebuilt on object-repository's public API.
 *
 * Source: https://github.com/mastodon/mastodon @ 230877f62396a1fdc0b0f71fa6fd56a0f56e1ef8
 * (db/schema.rb, app/models/**, app/lib/**, app/services/**, lib/mastodon/snowflake.rb).
 *
 * Every model is prefixed `ma_` (the engine harness drops `ma_*` tables between cases); the rest of the
 * name is Mastodon's table name.
 *
 * Modeling decisions — each one is a data point of the benchmark, not a silent gloss:
 *
 * - **Snowflake bigint ids.** `statuses`, `accounts` and `media_attachments` default their `id` to
 *   `timestamp_id(...)`: 48 bits of epoch milliseconds shifted left 16 bits plus a 16-bit sequence
 *   (lib/mastodon/snowflake.rb `id_at`). Any id minted after 1970-01-04 is above 2^53, so a JS `number`
 *   cannot hold one exactly, and the library has no 64-bit integer type (`integer()` is a JS number; see
 *   the GAP in app.test.ts). Every id and every foreign key is therefore a **19-digit zero-padded decimal
 *   string** (`sid()`): equal width makes string order equal numeric order on every engine, so
 *   `sort("id", true)`, `lt("id", max_id)` and keyset paging push down unchanged. The app pads at the API
 *   boundary (Mastodon's REST API already serializes ids as strings). The record `uuid` is the same padded
 *   id (a deterministic natural key), and the explicit `id` column mirrors it so queries read like
 *   Mastodon's. Serial tables (`follows`, `favourites`, `notifications`, …) use the same encoding so a
 *   polymorphic `notifications.activity_id` can point at either kind.
 * - **Foreign keys stay scalar columns** (`account_id`, `in_reply_to_id`, `reblog_of_id`, …), not
 *   `relationToOne`: the SQL backends keep relation references in the JSON overflow column, where they
 *   can't carry the compound unique keys Mastodon declares (`(account_id, target_account_id)`,
 *   `(account_id, status_id)`) and filter through JSON extraction. Mastodon's own preloading is
 *   `WHERE id IN (...)` batches, which is what the port does with `inList`.
 * - **Nullable columns.** Mastodon leans on NULL everywhere: `accounts.domain` (NULL = local),
 *   `statuses.in_reply_to_id` / `reblog_of_id` / `uri` / `language`, the tri-state booleans
 *   `statuses.local`, `tags.usable/listable/trendable`, and timestamps (`suspended_at`, `silenced_at`,
 *   `last_status_at`, `mutes.expires_at`, `edited_at`). No factory takes a `nullable` option and
 *   `date()`/`text()` reject null, so `nullable()` below wraps a factory's validator and codec in the
 *   exported `ScalarProperty` class, keeping its stored-type tag (so SQL still builds a real column and
 *   `isNull` pushes down). GAP (same as Zammad's), but cheap.
 * - **`deleted_at` soft delete** (the Discard gem, `default_scope { recent.kept }`) → `softDelete:
 *   { field: "deleted_at" }`. Partial indexes `WHERE deleted_at IS NULL` are declared with `where`
 *   (built on Mongo, skipped elsewhere — they are performance-only).
 * - **Case-insensitive unique keys.** `index_accounts_on_username_and_domain_lower` is
 *   `UNIQUE (lower(username), COALESCE(lower(domain), ''))` and `index_tags_on_name_lower_btree` is
 *   `UNIQUE lower(name)`. There is no expression index, so each table carries a lower-cased shadow
 *   column holding the expression's value (`acct_key`, `name_lower`) with the unique constraint. GAP.
 * - **Partial unique indexes on nullable columns** (`statuses.uri`, `accounts.uri`,
 *   `conversations.parent_status_id`, `conversations.uri`, `media_attachments.shortcode`: `UNIQUE ... WHERE x
 *   IS NOT NULL`) are declared as a plain `unique` index: the library already treats a NULL key as
 *   "not enforced" on every engine (SQL semantics; on Mongo it adds a `$type` partial filter itself). The
 *   literal port — `unique` + `where: isNotNull(x)` — fails to provision on Mongo (bugs.test.ts
 *   mastodon-1), as do Mastodon's non-unique `WHERE x IS NOT NULL` indexes (`in_reply_to_id`,
 *   `group_key`), which are declared without the predicate (it is performance-only). `where: isNull("deleted_at")`
 *   and `where: eq("filtered", false)` build fine; the timeline partial indexes
 *   (`index_statuses_public_20250129`: `… AND (NOT reply OR in_reply_to_account_id = account_id)`) can't be
 *   a Mongo partial filter at all (a column comparison), so they are left out.
 * - **Enums** (`statuses.visibility`, `media_attachments.type`, `accounts.protocol`) stay integer
 *   columns, as in Rails' `enum`; the name ↔ int maps are exported.
 * - **Array columns.** `statuses.ordered_media_attachment_ids bigint[]`, `follows.languages string[]`,
 *   `accounts.also_known_as string[]`, `account_conversations.participant_account_ids/status_ids
 *   bigint[]` → `array<string>()` (padded ids). `accounts.fields jsonb` → `embedded()`.
 * - **Join tables.** `statuses_tags` has a composite primary key `(tag_id, status_id)`: its uuid is
 *   `"<tag_id>:<status_id>"`, so a repeated insert is idempotent.
 * - **Timestamps** are explicit `date()` fields (not `timestamps: true`) because Mastodon derives the
 *   snowflake id from `created_at` and the scenarios pin both.
 */
import type { RepositoryManager } from "../../repository/RepositoryManager.ts";
import type { Model } from "../../repository/Repository.ts";
import type { JsonValue } from "../../core/types.ts";
import { ScalarProperty } from "../../properties/ScalarProperty.ts";
import { text, integer, boolean, date, json, array, embedded } from "../../properties/factories.ts";
import { eq, isNull } from "../../expressions/builders.ts";

// --- ids ---------------------------------------------------------------------------------------

/** Width of a padded id: a signed bigint has at most 19 decimal digits. */
export const ID_DIGITS = 19;

/** A bigint id in the port's stored form: a 19-digit, zero-padded decimal string. */
export function sid(value: bigint | number | string): string {
  const n = BigInt(value);
  if (n < 0n || n > 9223372036854775807n) throw new RangeError(`id out of bigint range: ${value}`);
  return n.toString().padStart(ID_DIGITS, "0");
}

/** The id in Mastodon's API form (no padding). */
export function apiId(stored: string): string {
  return BigInt(stored).toString();
}

/**
 * Mastodon::Snowflake.id_at(timestamp, with_random: false), plus an explicit 16-bit `sequence` in place
 * of the random/sequence part: `(ms << 16) + sequence`.
 */
export function snowflakeAt(ms: number, sequence = 0): string {
  return sid((BigInt(ms) << 16n) + BigInt(sequence));
}

/** Mastodon::Snowflake.to_time — the epoch milliseconds a snowflake id was minted at. */
export function snowflakeTime(stored: string): number {
  return Number(BigInt(stored) >> 16n);
}

// --- nullable scalars -------------------------------------------------------------------------

/**
 * Make a factory's property nullable: null passes validation and the codec, every other value goes to
 * the wrapped property. The stored-type tag is kept, so the SQL backends build the same typed column.
 */
export function nullable<R, S extends JsonValue>(
  base: ScalarProperty<R, S>,
  options: { index?: boolean; unique?: boolean } = {}
): ScalarProperty<R | null, S | null> {
  return new ScalarProperty<R | null, S | null>({
    schema: {
      "~standard": {
        version: 1,
        vendor: "mastodon-fixture",
        validate: (value) => {
          if (value === null) return { value: null };
          return base.schema["~standard"].validate(value) as { value: R } | { issues: Array<{ message: string }> };
        }
      }
    },
    codec: {
      encode: (value) => (value === null ? null : base.codec.encode(value)),
      decode: (stored) => (stored === null || stored === undefined ? null : base.codec.decode(stored))
    },
    type: base.type,
    index: options.index,
    unique: options.unique
  });
}

// --- enums -------------------------------------------------------------------------------------

/** Status::Visibility — `enum :visibility, { public: 0, unlisted: 1, private: 2, direct: 3, limited: 4 }`. */
export const VISIBILITY = { public: 0, unlisted: 1, private: 2, direct: 3, limited: 4 } as const;
export type Visibility = keyof typeof VISIBILITY;

/** MediaAttachment `enum :type, { image: 0, gifv: 1, video: 2, unknown: 3, audio: 4 }`. */
export const MEDIA_TYPE = { image: 0, gifv: 1, video: 2, unknown: 3, audio: 4 } as const;

/** Notification::Groups::GROUPABLE_NOTIFICATION_TYPES. */
export const GROUPABLE_NOTIFICATION_TYPES = ["favourite", "reblog", "follow", "admin.sign_up"] as const;

/** Notification::TYPES (the baseline subset this slice produces). */
export const NOTIFICATION_TYPES = ["mention", "status", "reblog", "follow", "follow_request", "favourite", "poll", "update"] as const;

/** `accounts.fields` jsonb element (Account::Field). */
export interface AccountField {
  name: string;
  value: string;
  verified_at: string | null;
}

// --- the slice ---------------------------------------------------------------------------------

export function defineMastodonModels(orm: RepositoryManager) {
  const accounts = orm.define({
    name: "ma_accounts",
    properties: {
      id: text({ unique: true }),
      username: text(),
      /** NULL for a local account (`scope :local, -> { where(domain: nil) }`). */
      domain: nullable(text()),
      /** Shadow of `lower(username) || '@' || COALESCE(lower(domain), '')` — the unique expression index. */
      acct_key: text({ unique: true }),
      /** Shadow of `lower(username)` for `with_username` / `matches_username` (`lower(username) LIKE ...`). */
      username_lower: text({ index: true }),
      display_name: text({ default: "" }),
      note: text({ default: "" }),
      uri: nullable(text()),
      url: nullable(text()),
      locked: boolean({ default: false }),
      memorial: boolean({ default: false }),
      discoverable: nullable(boolean()),
      /** `enum :protocol, { ostatus: 0, activitypub: 1 }`. */
      protocol: integer({ default: 1 }),
      fields: embedded<AccountField[]>({ default: () => [] }),
      also_known_as: array<string>({ default: () => [] }),
      moved_to_account_id: nullable(text()),
      suspended_at: nullable(date()),
      silenced_at: nullable(date()),
      created_at: date(),
      updated_at: date()
    },
    indexes: [
      { name: "index_accounts_on_domain_and_id", fields: ["domain", "id"] },
      { name: "index_accounts_on_uri", fields: ["uri"], unique: true }
    ]
  });

  const accountStats = orm.define({
    name: "ma_account_stats",
    properties: {
      account_id: text({ unique: true }),
      statuses_count: integer({ default: 0 }),
      following_count: integer({ default: 0 }),
      followers_count: integer({ default: 0 }),
      last_status_at: nullable(date()),
      created_at: date(),
      updated_at: date()
    },
    indexes: [{ name: "index_account_stats_on_last_status_at_and_account_id", fields: [{ path: "last_status_at", descending: true }, "account_id"] }]
  });

  const statuses = orm.define({
    name: "ma_statuses",
    softDelete: { field: "deleted_at" },
    properties: {
      id: text({ unique: true }),
      account_id: text({ index: true }),
      in_reply_to_id: nullable(text()),
      in_reply_to_account_id: nullable(text()),
      reblog_of_id: nullable(text()),
      conversation_id: nullable(text(), { index: true }),
      /** Status::Visibility enum int. */
      visibility: integer({ default: VISIBILITY.public }),
      reply: boolean({ default: false }),
      sensitive: boolean({ default: false }),
      /** Tri-state: `scope :local, -> { where(local: true).or(where(uri: nil)) }`. */
      local: nullable(boolean()),
      text: text({ default: "" }),
      spoiler_text: text({ default: "" }),
      language: nullable(text()),
      uri: nullable(text()),
      url: nullable(text()),
      /** `bigint[]`, NULL for statuses created before the column existed. */
      ordered_media_attachment_ids: nullable(array<string>()),
      poll_id: nullable(text()),
      trendable: nullable(boolean()),
      created_at: date(),
      updated_at: date(),
      edited_at: nullable(date())
    },
    indexes: [
      {
        name: "index_statuses_20190820",
        fields: ["account_id", { path: "id", descending: true }, "visibility", "updated_at"],
        where: isNull("deleted_at")
      },
      { name: "index_statuses_on_in_reply_to_id", fields: ["in_reply_to_id"] },
      { name: "index_statuses_on_reblog_of_id_and_account_id", fields: ["reblog_of_id", "account_id"] },
      { name: "index_statuses_on_uri", fields: ["uri"], unique: true }
    ]
  });

  const statusStats = orm.define({
    name: "ma_status_stats",
    properties: {
      status_id: text({ unique: true }),
      replies_count: integer({ default: 0 }),
      reblogs_count: integer({ default: 0 }),
      favourites_count: integer({ default: 0 }),
      untrusted_favourites_count: nullable(integer()),
      untrusted_reblogs_count: nullable(integer()),
      created_at: date(),
      updated_at: date()
    }
  });

  /** follows and follow_requests share their shape (FollowRequest#authorize! copies one into the other). */
  const followProperties = () => ({
    id: text({ unique: true }),
    account_id: text(),
    target_account_id: text(),
    show_reblogs: boolean({ default: true }),
    notify: boolean({ default: false }),
    languages: nullable(array<string>()),
    uri: nullable(text()),
    created_at: date(),
    updated_at: date()
  });

  const follows = orm.define({
    name: "ma_follows",
    properties: followProperties(),
    indexes: [
      { name: "index_follows_on_account_id_and_target_account_id", fields: ["account_id", "target_account_id"], unique: true },
      { name: "index_follows_on_target_account_id_and_account_id", fields: ["target_account_id", "account_id"] }
    ]
  });

  const followRequests = orm.define({
    name: "ma_follow_requests",
    properties: followProperties(),
    indexes: [
      { name: "index_follow_requests_on_account_id_and_target_account_id", fields: ["account_id", "target_account_id"], unique: true }
    ]
  });

  const blocks = orm.define({
    name: "ma_blocks",
    properties: {
      id: text({ unique: true }),
      account_id: text(),
      target_account_id: text({ index: true }),
      uri: nullable(text()),
      created_at: date()
    },
    indexes: [{ name: "index_blocks_on_account_id_and_target_account_id", fields: ["account_id", "target_account_id"], unique: true }]
  });

  const mutes = orm.define({
    name: "ma_mutes",
    properties: {
      id: text({ unique: true }),
      account_id: text(),
      target_account_id: text({ index: true }),
      hide_notifications: boolean({ default: true }),
      expires_at: nullable(date()),
      created_at: date()
    },
    indexes: [{ name: "index_mutes_on_account_id_and_target_account_id", fields: ["account_id", "target_account_id"], unique: true }]
  });

  const favourites = orm.define({
    name: "ma_favourites",
    properties: {
      id: text({ unique: true }),
      account_id: text(),
      status_id: text({ index: true }),
      created_at: date()
    },
    indexes: [
      { name: "index_favourites_on_account_id_and_id", fields: ["account_id", "id"] },
      { name: "index_favourites_on_account_id_and_status_id", fields: ["account_id", "status_id"], unique: true }
    ]
  });

  const mentions = orm.define({
    name: "ma_mentions",
    properties: {
      id: text({ unique: true }),
      account_id: text(),
      status_id: text({ index: true }),
      silent: boolean({ default: false }),
      created_at: date()
    },
    indexes: [{ name: "index_mentions_on_account_id_and_status_id", fields: ["account_id", "status_id"], unique: true }]
  });

  const notifications = orm.define({
    name: "ma_notifications",
    properties: {
      id: text({ unique: true }),
      account_id: text(),
      /** Polymorphic `belongs_to :activity` — `activity_type` names the model, `activity_id` its id. */
      activity_id: text(),
      activity_type: text(),
      type: text(),
      from_account_id: text({ index: true }),
      group_key: nullable(text()),
      filtered: boolean({ default: false }),
      created_at: date()
    },
    indexes: [
      { name: "index_notifications_on_account_id_and_id_and_type", fields: ["account_id", { path: "id", descending: true }, "type"] },
      { name: "index_notifications_on_filtered", fields: ["account_id", { path: "id", descending: true }, "type"], where: eq("filtered", false) },
      { name: "index_notifications_on_account_id_and_group_key", fields: ["account_id", "group_key"] },
      { name: "index_notifications_on_activity_id_and_activity_type", fields: ["activity_id", "activity_type"] }
    ]
  });

  const tags = orm.define({
    name: "ma_tags",
    properties: {
      id: text({ unique: true }),
      /** HashtagNormalizer output (NFKC, downcased, ASCII-folded). */
      name: text(),
      /** Shadow of `lower(name)` — `index_tags_on_name_lower_btree` UNIQUE. */
      name_lower: text({ unique: true }),
      /** Shadow of `LENGTH(name)` for `scope :by_name_length` (`ORDER BY LENGTH(name), name`). */
      name_length: integer(),
      display_name: nullable(text()),
      usable: nullable(boolean()),
      listable: nullable(boolean()),
      trendable: nullable(boolean()),
      last_status_at: nullable(date()),
      created_at: date()
    }
  });

  const statusesTags = orm.define({
    name: "ma_statuses_tags",
    properties: {
      status_id: text({ index: true }),
      tag_id: text()
    },
    indexes: [{ name: "statuses_tags_pkey", fields: ["tag_id", "status_id"], unique: true }]
  });

  const conversations = orm.define({
    name: "ma_conversations",
    properties: {
      id: text({ unique: true }),
      parent_status_id: nullable(text()),
      parent_account_id: nullable(text()),
      uri: nullable(text()),
      created_at: date()
    },
    indexes: [
      { name: "index_conversations_on_parent_status_id", fields: ["parent_status_id"], unique: true },
      { name: "index_conversations_on_uri", fields: ["uri"], unique: true }
    ]
  });

  const accountConversations = orm.define({
    name: "ma_account_conversations",
    properties: {
      id: text({ unique: true }),
      account_id: text(),
      conversation_id: text({ index: true }),
      /** `bigint[]`, sorted (`participant_account_ids=` sorts) — part of the unique key. */
      participant_account_ids: array<string>({ default: () => [] }),
      /** Sanitised by a `before_validation` that sorts it; `last_status_id` is its last element. */
      participant_key: text(),
      status_ids: array<string>({ default: () => [] }),
      last_status_id: nullable(text()),
      unread: boolean({ default: false }),
      lock_version: integer({ default: 0 })
    },
    indexes: [{ name: "index_unique_conversations", fields: ["account_id", "conversation_id", "participant_key"], unique: true }]
  });

  const mediaAttachments = orm.define({
    name: "ma_media_attachments",
    properties: {
      id: text({ unique: true }),
      account_id: nullable(text()),
      status_id: nullable(text(), { index: true }),
      /** MediaAttachment type enum int. */
      type: integer({ default: MEDIA_TYPE.image }),
      description: nullable(text()),
      shortcode: nullable(text()),
      file_meta: json<Record<string, JsonValue>>({ default: () => ({}) }),
      created_at: date()
    },
    indexes: [{ name: "index_media_attachments_on_shortcode", fields: ["shortcode"], unique: true }]
  });

  return {
    accounts,
    accountStats,
    statuses,
    statusStats,
    follows,
    followRequests,
    blocks,
    mutes,
    favourites,
    mentions,
    notifications,
    tags,
    statusesTags,
    conversations,
    accountConversations,
    mediaAttachments
  };
}

export type MastodonModels = ReturnType<typeof defineMastodonModels>;

/**
 * A model's instance type. `Model<typeof repo>` (the README's way to name it) resolves to `never` for a
 * repository defined with `softDelete` or `timestamps` (bugs.test.ts mastodon-9), so the row types are
 * read off `get()` instead.
 */
export type RowOf<R extends { get(uuid: string): Promise<unknown> }> = NonNullable<Awaited<ReturnType<R["get"]>>>;
export type AccountRow = Model<MastodonModels["accounts"]>;
export type StatusRow = RowOf<MastodonModels["statuses"]>;
export type NotificationRow = Model<MastodonModels["notifications"]>;
export type TagRow = Model<MastodonModels["tags"]>;

/**
 * The soft-delete marker of a status. `softDelete: { field: "deleted_at" }` stores and reads the marker
 * as `deleted_at`, but the model type still calls it `deletedAt` (bugs.test.ts mastodon-9b).
 */
export function deletedAt(row: StatusRow): Date | null {
  return (row as unknown as { deleted_at?: Date | null }).deleted_at ?? null;
}
