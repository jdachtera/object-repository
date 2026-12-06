/**
 * Mastodon's write paths, ported onto the models in models.ts — what an application author rebuilding
 * Mastodon's data layer on object-repository would write. Each function names the Ruby it ports
 * (mastodon/mastodon @ 230877f62396a1fdc0b0f71fa6fd56a0f56e1ef8).
 *
 * Conventions:
 * - Time is explicit (`at`, epoch ms) so every engine sees the same snowflake ids and timestamps.
 * - Serial ids (`follows.id`, `favourites.id`, …) come from a per-world counter, the port's stand-in for
 *   the Postgres sequences; snowflake ids come from `snowflakeAt(created_at, sequence)`.
 * - Multi-row writes that Mastodon wraps in `ApplicationRecord.transaction` run in `orm.transaction`
 *   with the tx-scoped repositories (`scoped(tx)`); only `save()` is used inside, because on the
 *   non-transactional engines (in-memory, IndexedDB, Mongo) the manager batches the writes and refuses an
 *   immediately-persisting `patch`. Counter caches run after commit, as Mastodon's
 *   `after_create_commit` / `after_destroy` callbacks do.
 */
import type { RepositoryManager, TransactionScope } from "../../repository/RepositoryManager.ts";
import type { Repository } from "../../repository/Repository.ts";
import { and, eq, inList, isNull, or } from "../../expressions/builders.ts";
import { cmp, coalesce, cond, field, sub } from "../../expressions/values.ts";
import { inc } from "../../repository/patch.ts";
import {
  defineMastodonModels,
  snowflakeAt,
  sid,
  VISIBILITY,
  GROUPABLE_NOTIFICATION_TYPES,
  type MastodonModels,
  type AccountRow,
  type StatusRow,
  type AccountField,
  type Visibility
} from "./models.ts";

export const MIN = 60_000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;
/** The scenarios' epoch: 2026-11-01T12:00:00Z. */
export const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);
export const LOCAL_DOMAIN = "mastodon.local";

export interface World {
  orm: RepositoryManager;
  m: MastodonModels;
  /** Per-table sequences (the stand-in for `<table>_id_seq`). */
  seq: Map<string, number>;
}

export function newWorld(orm: RepositoryManager): World {
  return { orm, m: defineMastodonModels(orm), seq: new Map() };
}

/** `nextval('<table>_id_seq')`, as a padded id. */
export function nextId(world: World, table: string): string {
  const n = (world.seq.get(table) ?? 0) + 1;
  world.seq.set(table, n);
  return sid(n);
}

/** A snowflake id for `at`, with a per-world 16-bit sequence so two rows minted in one ms differ. */
export function nextSnowflake(world: World, at: number): string {
  const n = (world.seq.get("snowflake") ?? 0) + 1;
  world.seq.set("snowflake", n);
  return snowflakeAt(at, n % 65536);
}

/** The tx-scoped repositories of a transaction, shaped like the outer models. */
export function scoped(tx: TransactionScope, m: MastodonModels): MastodonModels {
  const out = {} as Record<string, Repository<any>>; // eslint-disable-line @typescript-eslint/no-explicit-any
  for (const [key, repo] of Object.entries(m)) out[key] = tx.repository(repo.modelName);
  return out as unknown as MastodonModels;
}

// --- accounts ----------------------------------------------------------------------------------

/** The value of `lower(username) || '@' || COALESCE(lower(domain), '')` — the unique expression index. */
export function acctKey(username: string, domain: string | null): string {
  return `${username.toLowerCase()}@${(domain ?? "").toLowerCase()}`;
}

export interface AccountInput {
  username: string;
  domain?: string | null;
  at: number;
  display_name?: string;
  note?: string;
  locked?: boolean;
  discoverable?: boolean | null;
  fields?: AccountField[];
  also_known_as?: string[];
  suspended_at?: Date | null;
  silenced_at?: Date | null;
}

/** Account.create! (local, via the registration form) or ActivityPub::ProcessAccountService (remote). */
export async function createAccount(world: World, input: AccountInput): Promise<AccountRow> {
  const { accounts } = world.m;
  const id = nextSnowflake(world, input.at);
  const domain = input.domain ?? null;
  const created = new Date(input.at);
  const account = accounts.createInstance({
    uuid: id,
    id,
    username: input.username,
    domain,
    acct_key: acctKey(input.username, domain),
    username_lower: input.username.toLowerCase(),
    display_name: input.display_name ?? "",
    note: input.note ?? "",
    uri: domain === null ? null : `https://${domain}/users/${input.username}`,
    url: domain === null ? `https://${LOCAL_DOMAIN}/@${input.username}` : `https://${domain}/@${input.username}`,
    locked: input.locked ?? false,
    discoverable: input.discoverable ?? null,
    fields: input.fields ?? [],
    also_known_as: input.also_known_as ?? [],
    suspended_at: input.suspended_at ?? null,
    silenced_at: input.silenced_at ?? null,
    created_at: created,
    updated_at: created
  });
  accounts.save(account);
  await accounts.persist();
  return account;
}

/** Account::FinderConcern.find_remote — `with_username(username).with_domain(domain).order(id: :asc).take`. */
export async function findRemote(world: World, username: string, domain: string | null): Promise<AccountRow | null> {
  const [hit] = await world.m.accounts.all().filter(eq("acct_key", acctKey(username, domain))).sort("id").slice(0, 1).list();
  return hit ?? null;
}

// --- counters (Account::Counters, Status#increment_count!) --------------------------------------

export type AccountCounter = "statuses_count" | "following_count" | "followers_count";

/**
 * Account::Counters#update_count! — Mastodon runs one statement:
 *
 *   INSERT INTO account_stats (account_id, <key>, last_status_at) VALUES (...)
 *   ON CONFLICT (account_id) DO UPDATE SET <key> = account_stats.<key> + <value>, updated_at = now(),
 *     last_status_at = GREATEST(account_stats.last_status_at, <status_created_at>)
 *
 * The library's `upsert` can't increment (its `set` is a plain assignment) and `patch` can't insert, so
 * the port creates the row if it is missing, then applies an atomic `patch` with an `inc` and a
 * `cond` for GREATEST. Two statements instead of one: a concurrent first insert for the same account
 * would collide on the natural uuid and be overwritten (the in-memory store last-writer-wins). GAP.
 */
export async function updateAccountCount(world: World, accountId: string, key: AccountCounter, value: number, at: number, statusCreatedAt?: number): Promise<void> {
  const stats = world.m.accountStats;
  if (!(await stats.get(accountId))) {
    stats.save(stats.createInstance({ uuid: accountId, account_id: accountId, last_status_at: null, created_at: new Date(at), updated_at: new Date(at) }));
    await stats.persist();
  }
  const spec: Record<string, unknown> = { [key]: inc(value), updated_at: new Date(at) };
  if (key === "statuses_count" && value > 0 && statusCreatedAt !== undefined) {
    const t = Math.min(statusCreatedAt, at); // `status_created_at = now if nil or in the future`
    // GREATEST(last_status_at, t) — NULL-safe: coalesce(NULL, 0) < t. (A plain `cmp(field, "=", null)`
    // test disagrees across engines — bugs.test.ts mastodon-4.)
    spec.last_status_at = cond(cmp(coalesce(field("last_status_at"), 0), "<", t), t, field("last_status_at"));
  }
  await stats.patch(accountId, spec as never);
}

export type StatusCounter = "replies_count" | "reblogs_count" | "favourites_count";

/** Ensure the status_stats row exists (`def status_stat; super || build_status_stat; end`). */
async function statusStat(world: World, statusId: string, at: number) {
  const stats = world.m.statusStats;
  const existing = await stats.get(statusId);
  if (existing) return existing;
  const row = stats.createInstance({ uuid: statusId, status_id: statusId, untrusted_favourites_count: null, untrusted_reblogs_count: null, created_at: new Date(at), updated_at: new Date(at) });
  stats.save(row);
  await stats.persist();
  return row;
}

/** Status#increment_count! (`update_status_stat!(key => public_send(key) + 1)`), done atomically. */
export async function incrementStatusCount(world: World, statusId: string, key: StatusCounter, at: number): Promise<void> {
  await statusStat(world, statusId, at);
  await world.m.statusStats.patch(statusId, { [key]: inc(1), updated_at: new Date(at) } as never);
}

/** Status#decrement_count! — `[count - 1, 0].max`, as a server-side `CASE`. */
export async function decrementStatusCount(world: World, statusId: string, key: StatusCounter, at: number): Promise<void> {
  await statusStat(world, statusId, at);
  await world.m.statusStats.patch(statusId, { [key]: cond(cmp(field(key), ">", 0), sub(field(key), 1), 0), updated_at: new Date(at) } as never);
}

// --- tags (Tag.find_or_create_by_names, HashtagNormalizer) ------------------------------------

/**
 * HashtagNormalizer#normalize: `remove_invalid_characters(ascii_folding(lowercase(cjk_width(str))))`.
 * ASCIIFolding is approximated by stripping combining marks after NFKD (é → e) plus the Latin letters
 * that don't decompose (ø → o, ß → ss, …), which is what it does for Latin text.
 */
export function normalizeHashtag(raw: string): string {
  const nfkc = raw.normalize("NFKC").toLowerCase();
  const ascii: Record<string, string> = { "ø": "o", "æ": "ae", "œ": "oe", "ß": "ss", "đ": "d", "ł": "l", "þ": "th" };
  const folded = nfkc
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[øæœßđłþ]/g, (c) => ascii[c]!)
    .normalize("NFC");
  return folded.replace(/[^\p{L}\p{N}็-๎_·・‌]/gu, "");
}

/** Tag.find_or_create_by_names — `matching_name(name).first || create!(name:, display_name:)`. */
export async function findOrCreateTags(world: World, rawNames: string[], at: number): Promise<Array<{ id: string; name: string }>> {
  const { tags } = world.m;
  const seen = new Map<string, string>();
  for (const raw of rawNames) {
    const name = normalizeHashtag(raw);
    if (!seen.has(name)) seen.set(name, raw);
  }
  const out: Array<{ id: string; name: string }> = [];
  for (const [name, display] of seen) {
    const [existing] = await tags.all().filter(eq("name_lower", name.toLowerCase())).list();
    if (existing) {
      out.push({ id: existing.id, name: existing.name });
      continue;
    }
    const id = nextId(world, "tags");
    tags.save(
      tags.createInstance({
        uuid: id,
        id,
        name,
        name_lower: name.toLowerCase(),
        name_length: [...name].length,
        display_name: display.replace(/^#/, ""),
        usable: null,
        listable: null,
        trendable: null,
        last_status_at: null,
        created_at: new Date(at)
      })
    );
    await tags.persist();
    out.push({ id, name });
  }
  return out;
}

// --- statuses (PostStatusService, Status callbacks) --------------------------------------------

export interface PostInput {
  text: string;
  at: number;
  visibility?: Visibility;
  inReplyTo?: StatusRow;
  mentions?: AccountRow[];
  tags?: string[];
  /** Ids of the author's unattached media (PostStatusService#validate_media!), in the requested order. */
  mediaIds?: string[];
  language?: string | null;
  spoiler_text?: string;
  sensitive?: boolean;
  /** For a remote status: its ActivityPub id. */
  uri?: string;
}

/**
 * PostStatusService#process_status! plus the Status callbacks that shape the row:
 * - `around_create Mastodon::Snowflake::Callbacks` — the id is minted from `created_at`;
 * - `set_conversation` — a reply inherits the thread's conversation and `in_reply_to_account_id`
 *   (`carried_over_reply_to_account_id`); a top-level status builds a new Conversation, and
 *   `update_conversation` records it as the conversation's parent;
 * - `set_local` / `store_uri`;
 * - ProcessMentionsService / ProcessHashtagsService / the media attachment `UPDATE`s.
 * The rows are written in one `orm.transaction` (Mastodon: `ApplicationRecord.transaction { @status.save! }`);
 * the counter caches run after commit (`after_create_commit :increment_counter_caches`).
 */
export async function postStatus(world: World, author: AccountRow, input: PostInput): Promise<StatusRow> {
  const { m, orm } = world;
  const id = nextSnowflake(world, input.at);
  const created = new Date(input.at);
  const local = author.domain === null;
  const visibility = VISIBILITY[input.visibility ?? (author.locked ? "private" : "public")];

  // set_conversation
  let thread = input.inReplyTo ?? null;
  if (thread?.reblog_of_id) thread = await m.statuses.get(thread.reblog_of_id); // `self.thread = thread.reblog if thread&.reblog?`
  let conversationId: string;
  let newConversation = false;
  let inReplyToAccountId: string | null = null;
  if (thread) {
    inReplyToAccountId = thread.account_id === author.id && thread.reply ? thread.in_reply_to_account_id : thread.account_id;
    conversationId = thread.conversation_id ?? nextId(world, "conversations");
    newConversation = thread.conversation_id === null;
  } else {
    conversationId = nextId(world, "conversations");
    newConversation = true;
  }

  // PostStatusService#validate_media! — the author's unattached media, in the requested order.
  const mediaIds = (input.mediaIds ?? []).slice(0, 4);
  const media = mediaIds.length
    ? await m.mediaAttachments.all().filter(and(eq("account_id", author.id), isNull("status_id"), inList("id", mediaIds))).list()
    : [];
  if (media.length !== mediaIds.length) throw new Error("media_attachments.validations.not_found");
  const tagRows = await findOrCreateTags(world, input.tags ?? [], input.at);

  const status = m.statuses.createInstance({
    uuid: id,
    id,
    account_id: author.id,
    in_reply_to_id: thread?.id ?? null,
    in_reply_to_account_id: inReplyToAccountId,
    reblog_of_id: null,
    conversation_id: conversationId,
    visibility,
    reply: thread !== null,
    sensitive: input.sensitive ?? false,
    local,
    text: input.text,
    spoiler_text: input.spoiler_text ?? "",
    language: input.language === undefined ? "en" : input.language,
    uri: input.uri ?? (local ? `https://${LOCAL_DOMAIN}/users/${author.username}/statuses/${BigInt(id)}` : null),
    url: null,
    ordered_media_attachment_ids: mediaIds.length ? mediaIds : null,
    poll_id: null,
    trendable: null,
    created_at: created,
    updated_at: created,
    edited_at: null
  });
  const mentionIds = (input.mentions ?? []).map(() => nextId(world, "mentions"));

  await orm.transaction(async (tx) => {
    const t = scoped(tx, m);
    if (newConversation) {
      t.conversations.save(
        t.conversations.createInstance({
          uuid: conversationId,
          id: conversationId,
          // update_conversation: `conversation.update!(parent_status: self, parent_account: account)`
          parent_status_id: thread ? null : id,
          parent_account_id: thread ? null : author.id,
          uri: null,
          created_at: created
        })
      );
    }
    t.statuses.save(status);
    (input.mentions ?? []).forEach((target, i) => {
      t.mentions.save(t.mentions.createInstance({ uuid: mentionIds[i]!, id: mentionIds[i]!, account_id: target.id, status_id: id, silent: false, created_at: created }));
    });
    for (const tag of tagRows) {
      t.statusesTags.save(t.statusesTags.createInstance({ uuid: `${tag.id}:${id}`, tag_id: tag.id, status_id: id }));
    }
    for (const row of media) {
      row.status_id = id; // `media_attachments: @media` → UPDATE media_attachments SET status_id
      t.mediaAttachments.save(row);
    }
  });

  // ProcessMentionsService → LocalNotificationWorker(mentioned_account_id, mention.id, 'Mention', 'mention')
  for (const [i, target] of (input.mentions ?? []).entries()) {
    if (target.domain === null) await notify(world, target.id, "mention", { type: "Mention", id: mentionIds[i]!, account_id: author.id, at: input.at });
  }

  // after_create_commit :increment_counter_caches
  if (visibility !== VISIBILITY.direct) {
    await updateAccountCount(world, author.id, "statuses_count", 1, input.at, input.at);
    if (thread && (visibility === VISIBILITY.public || visibility === VISIBILITY.unlisted)) {
      await incrementStatusCount(world, thread.id, "replies_count", input.at);
    }
  }
  return status;
}

/**
 * ReblogService#call — `reblog = account.statuses.find_by(reblog: reblogged_status)` (idempotent; the
 * model validates `:reblog, uniqueness: { scope: :account }`), then `account.statuses.create!(reblog:,
 * text: '', visibility:)`; `set_reblog` resolves a reblog of a reblog to the original.
 */
export async function reblog(world: World, account: AccountRow, target: StatusRow, at: number, visibility: Visibility = "public"): Promise<StatusRow> {
  const { m } = world;
  const original = target.reblog_of_id ? (await m.statuses.get(target.reblog_of_id))! : target;
  const [existing] = await m.statuses.all().filter(and(eq("account_id", account.id), eq("reblog_of_id", original.id))).list();
  if (existing) return existing;
  const id = nextSnowflake(world, at);
  const vis = original.visibility === VISIBILITY.private || original.visibility === VISIBILITY.direct ? original.visibility : VISIBILITY[visibility];
  const row = m.statuses.createInstance({
    uuid: id,
    id,
    account_id: account.id,
    in_reply_to_id: null,
    in_reply_to_account_id: null,
    reblog_of_id: original.id,
    conversation_id: null,
    visibility: vis,
    reply: false,
    local: account.domain === null,
    text: "",
    language: null,
    uri: account.domain === null ? `https://${LOCAL_DOMAIN}/users/${account.username}/statuses/${BigInt(id)}/activity` : null,
    ordered_media_attachment_ids: null,
    created_at: new Date(at),
    updated_at: new Date(at),
    edited_at: null
  });
  m.statuses.save(row);
  await m.statuses.persist();
  await updateAccountCount(world, account.id, "statuses_count", 1, at, at);
  await incrementStatusCount(world, original.id, "reblogs_count", at);
  await notify(world, original.account_id, "reblog", { type: "Status", id, account_id: account.id, at }, original.id);
  return row;
}

// --- favourites --------------------------------------------------------------------------------

/** FavouriteService#call — find_by, else create! + increment counter + notify. */
export async function favourite(world: World, account: AccountRow, status: StatusRow, at: number): Promise<string> {
  const { m } = world;
  const proper = status.reblog_of_id ? (await m.statuses.get(status.reblog_of_id))! : status; // `self.status = status.reblog if status&.reblog?`
  const [existing] = await m.favourites.all().filter(and(eq("account_id", account.id), eq("status_id", proper.id))).list();
  if (existing) return existing.id;
  const id = nextId(world, "favourites");
  m.favourites.save(m.favourites.createInstance({ uuid: id, id, account_id: account.id, status_id: proper.id, created_at: new Date(at) }));
  await m.favourites.persist();
  await incrementStatusCount(world, proper.id, "favourites_count", at);
  await notify(world, proper.account_id, "favourite", { type: "Favourite", id, account_id: account.id, at }, proper.id);
  return id;
}

/** UnfavouriteService#call — `favourite.destroy!` (+ `after_destroy :decrement_cache_counters`). */
export async function unfavourite(world: World, account: AccountRow, status: StatusRow, at: number): Promise<void> {
  const { m } = world;
  const [fav] = await m.favourites.all().filter(and(eq("account_id", account.id), eq("status_id", status.id))).list();
  if (!fav) return;
  m.favourites.remove(fav);
  await m.favourites.persist();
  await decrementStatusCount(world, status.id, "favourites_count", at);
}

// --- notifications (NotifyService, Notification::Groups#set_group_key!) ------------------------

export interface Activity {
  type: "Status" | "Favourite" | "Follow" | "FollowRequest" | "Mention";
  id: string;
  /** The activity's author (`set_from_account`). */
  account_id: string;
  at: number;
}

/**
 * NotifyService#call for a local recipient: drop it when the recipient blocks the sender or mutes their
 * notifications (`drop?`), else create it; groupable types get `set_group_key!`'s
 * `"<type>-<target_status_id>-<hour_bucket>"` (the redis "previous bucket" reuse is not modeled).
 */
export async function notify(world: World, recipientId: string, type: string, activity: Activity, targetStatusId?: string): Promise<string | null> {
  const { m } = world;
  if (recipientId === activity.account_id) return null;
  const [block] = await m.blocks.all().filter(and(eq("account_id", recipientId), eq("target_account_id", activity.account_id))).list();
  if (block) return null;
  const [mute] = await m.mutes.all().filter(and(eq("account_id", recipientId), eq("target_account_id", activity.account_id), eq("hide_notifications", true))).list();
  if (mute) return null;
  const id = nextId(world, "notifications");
  let groupKey: string | null = null;
  if ((GROUPABLE_NOTIFICATION_TYPES as readonly string[]).includes(type)) {
    const prefix = type === "favourite" || type === "reblog" ? `${type}-${targetStatusId ? BigInt(targetStatusId) : ""}` : type;
    groupKey = `${prefix}-${Math.floor(activity.at / HOUR)}`;
  }
  m.notifications.save(
    m.notifications.createInstance({
      uuid: id,
      id,
      account_id: recipientId,
      activity_id: activity.id,
      activity_type: activity.type,
      type,
      from_account_id: activity.account_id,
      group_key: groupKey,
      filtered: false,
      created_at: new Date(activity.at)
    })
  );
  await m.notifications.persist();
  return id;
}

// --- relationships (Account::Interactions) -----------------------------------------------------

/**
 * Account::Interactions#follow! — `active_relationships.create_with(...).find_or_create_by!(target_account:)`,
 * then the changed attributes are saved; `after_create :increment_cache_counters`.
 */
export async function follow(
  world: World,
  account: AccountRow,
  target: AccountRow,
  at: number,
  options: { reblogs?: boolean; notify?: boolean; languages?: string[] | null; silent?: boolean } = {}
): Promise<string> {
  const { m } = world;
  const [existing] = await m.follows.all().filter(and(eq("account_id", account.id), eq("target_account_id", target.id))).list();
  if (existing) {
    if (options.reblogs !== undefined) existing.show_reblogs = options.reblogs;
    if (options.notify !== undefined) existing.notify = options.notify;
    if (options.languages !== undefined) existing.languages = options.languages;
    existing.updated_at = new Date(at);
    m.follows.save(existing);
    await m.follows.persist();
    return existing.id;
  }
  const id = nextId(world, "follows");
  m.follows.save(
    m.follows.createInstance({
      uuid: id,
      id,
      account_id: account.id,
      target_account_id: target.id,
      show_reblogs: options.reblogs ?? true,
      notify: options.notify ?? false,
      languages: options.languages ?? null,
      uri: null,
      created_at: new Date(at),
      updated_at: new Date(at)
    })
  );
  await m.follows.persist();
  await updateAccountCount(world, account.id, "following_count", 1, at);
  await updateAccountCount(world, target.id, "followers_count", 1, at);
  // FollowService#direct_follow! → LocalNotificationWorker(target, follow.id, 'Follow', 'follow')
  if (target.domain === null && !options.silent) await notify(world, target.id, "follow", { type: "Follow", id, account_id: account.id, at });
  return id;
}

/** Account::Interactions#unfollow! — `follow&.destroy` (+ `after_destroy :decrement_cache_counters`). */
export async function unfollow(world: World, account: AccountRow, target: AccountRow, at: number): Promise<boolean> {
  const { m } = world;
  const [row] = await m.follows.all().filter(and(eq("account_id", account.id), eq("target_account_id", target.id))).list();
  if (!row) return false;
  m.follows.remove(row);
  await m.follows.persist();
  await updateAccountCount(world, account.id, "following_count", -1, at);
  await updateAccountCount(world, target.id, "followers_count", -1, at);
  return true;
}

/** Account::Interactions#request_follow! — same find_or_create_by! on follow_requests. */
export async function requestFollow(world: World, account: AccountRow, target: AccountRow, at: number): Promise<string> {
  const { m } = world;
  const [existing] = await m.followRequests.all().filter(and(eq("account_id", account.id), eq("target_account_id", target.id))).list();
  if (existing) return existing.id;
  const id = nextId(world, "follow_requests");
  m.followRequests.save(
    m.followRequests.createInstance({ uuid: id, id, account_id: account.id, target_account_id: target.id, languages: null, uri: null, created_at: new Date(at), updated_at: new Date(at) })
  );
  await m.followRequests.persist();
  await notify(world, target.id, "follow_request", { type: "FollowRequest", id, account_id: account.id, at });
  return id;
}

/** Either side of a relationship pair, for the `(account_id, target_account_id) IN` style lookups. */
export function pair(accountId: string, targetId: string) {
  return and(eq("account_id", accountId), eq("target_account_id", targetId));
}

/** `account_id = a AND target_account_id = b` OR the reverse — used by BlockService. */
export function eitherWay(a: string, b: string) {
  return or(pair(a, b), pair(b, a));
}

export { sid };
