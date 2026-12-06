/**
 * Ghost's query code, ported onto the models in models.ts. Each function names the Ghost function it
 * stands for. These are the application's own building blocks — what an author rebuilding Ghost on this
 * library would write — and app.test.ts runs them on every engine.
 */
import type { Expression } from "../../expressions/Expression.ts";
import { and, eq, gte, inList, lt, neq, notInList, all } from "../../expressions/builders.ts";
import { dateToString, field } from "../../expressions/values.ts";
import type { GhostModels, Post, Tag, User, Member } from "./models.ts";

export const unique = <T>(values: T[]): T[] => [...new Set(values)];
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// ── slugs (models/base/plugins/generate-slug.js) ─────────────────────────────────────────────────

/** `security.string.safe` (@tryghost/string slugify): strip accents, lower-case, non-alphanumerics → "-". */
export function slugify(input: string): string {
  return input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** urlUtils.getProtectedSlugs() (+ Tag.protectedSlugs = ['new'] for tags). */
const PROTECTED_SLUGS = ["ghost", "rss", "amp"];

/**
 * `generateSlug(Model, base, options)`: slugify, cut to 185, suffix a protected slug with the model name,
 * then probe `findOne({ slug })` and append -2, -3, … until free.
 */
export async function generateSlug(base: string, baseName: string, taken: (slug: string) => Promise<boolean>, extraProtected: string[] = []): Promise<string> {
  let slug = slugify(base).slice(0, 185);
  if (baseName === "tag" && /^#/.test(base)) slug = `hash-${slug}`;
  if ([...PROTECTED_SLUGS, ...extraProtected].includes(slug)) slug = `${slug}-${baseName}`;
  if (!slug) slug = baseName;
  let candidate = slug;
  for (let tries = 2; await taken(candidate); tries++) candidate = `${slug}-${tries}`;
  return candidate;
}

/** Post.findOne({ slug, status: 'all' }) — Ghost's slug check spans posts AND pages. */
export const postSlugTaken = (g: GhostModels) => async (slug: string) => (await g.posts.all().filter(eq("slug", slug)).count()) > 0;

// ── posts: relations and NQL relation filters (models/post.js, models/relations/authors.js) ──────

export interface PostRelations {
  tags: Tag[];
  authors: User[];
}

/**
 * Bookshelf eager-load of `tags` / `authors`: `belongsToMany(...).withPivot(['sort_order', 'id'])
 * .query('orderBy', 'sort_order', 'ASC').query('orderBy', 'posts_tags.id', 'ASC')` — one pivot query and
 * one target query per relation for the whole page of posts.
 */
export async function loadPostRelations(g: GhostModels, postIds: string[]): Promise<Map<string, PostRelations>> {
  const out = new Map<string, PostRelations>(postIds.map((id) => [id, { tags: [], authors: [] }]));
  if (!postIds.length) return out;
  const tagPivots = await g.postsTags.all().filter(inList("post_id", postIds)).sort("sort_order").sort("uuid").list();
  const authorPivots = await g.postsAuthors.all().filter(inList("post_id", postIds)).sort("sort_order").sort("uuid").list();
  const tags = new Map((await g.tags.getMany(unique(tagPivots.map((p) => p.tag_id)))).map((t) => [t.uuid, t]));
  const authors = new Map((await g.users.getMany(unique(authorPivots.map((p) => p.author_id)))).map((u) => [u.uuid, u]));
  for (const pivot of tagPivots) {
    const tag = tags.get(pivot.tag_id);
    if (tag) out.get(pivot.post_id)!.tags.push(tag);
  }
  for (const pivot of authorPivots) {
    const author = authors.get(pivot.author_id);
    if (author) out.get(pivot.post_id)!.authors.push(author);
  }
  return out;
}

/** Post#serialize: `primary_tag` is the first tag if it is public, else null; `primary_author` the first author. */
export function serializePost(post: Post, rel: PostRelations) {
  const first = rel.tags[0];
  return {
    slug: post.slug,
    tags: rel.tags.map((t) => t.slug),
    primary_tag: first && first.visibility === "public" ? first.slug : null,
    authors: rel.authors.map((a) => a.slug),
    primary_author: rel.authors[0]?.slug ?? null
  };
}

/** NQL `tag:[a,b]` → `posts.id IN (SELECT post_id FROM posts_tags JOIN tags … WHERE tags.slug IN (a,b))`. */
export async function postIdsTagged(g: GhostModels, slugs: string[]): Promise<string[]> {
  const tagIds = await g.tags.all().filter(inList("slug", slugs)).listUuids();
  const pivots = await g.postsTags.all().filter(inList("tag_id", tagIds)).select({ post_id: true });
  return unique(pivots.map((p) => p.post_id));
}

/** NQL `primary_tag:x` → aliasWith condition `posts_tags.sort_order:0+tags.visibility:public+tags.slug:x`. */
export async function postIdsWithPrimaryTag(g: GhostModels, slug: string): Promise<string[]> {
  const tagIds = await g.tags.all().filter(and(eq("slug", slug), eq("visibility", "public"))).listUuids();
  const pivots = await g.postsTags.all().filter(and(inList("tag_id", tagIds), eq("sort_order", 0))).select({ post_id: true });
  return unique(pivots.map((p) => p.post_id));
}

/** NQL `primary_author:x` → `posts_authors.sort_order:0+authors.visibility:public+authors.slug:x`. */
export async function postIdsWithPrimaryAuthor(g: GhostModels, slug: string): Promise<string[]> {
  const userIds = await g.users.all().filter(and(eq("slug", slug), eq("visibility", "public"))).listUuids();
  const pivots = await g.postsAuthors.all().filter(and(inList("author_id", userIds), eq("sort_order", 0))).select({ post_id: true });
  return unique(pivots.map((p) => p.post_id));
}

/** Content API context: `publishedForPublic` (enforced) + `postsByDefault` (type:post). */
export const PUBLIC_POSTS: Expression = and(eq("type", "post"), eq("status", "published"));

// ── settings (models/settings.js) ────────────────────────────────────────────────────────────────

export interface SettingRow {
  key: string;
  group: string;
  type: "array" | "string" | "number" | "boolean" | "object";
  value?: string;
  flags?: string;
}

/** Settings#parse + the settings cache's typed read: "true"/"false"/"0"/"1" → boolean, JSON for array/object. */
export function parseSetting(row: { type: string; value?: string }): unknown {
  if (row.value === undefined) return null;
  switch (row.type) {
    case "boolean":
      return row.value === "1" || row.value === "0" ? row.value === "1" : JSON.parse(row.value);
    case "number":
      return Number(row.value);
    case "array":
    case "object":
      return JSON.parse(row.value);
    default:
      return row.value;
  }
}

/** Settings.populateDefaults: read every key, batch-insert the defaults that are missing (new ObjectIds). */
export async function populateDefaults(g: GhostModels, defaults: SettingRow[], now: Date, mint: () => string): Promise<string[]> {
  const used = new Set((await g.settings.all().select({ key: true })).map((r) => r.key));
  const missing = defaults.filter((d) => !used.has(d.key));
  for (const d of missing) g.settings.save(g.settings.createInstance({ uuid: mint(), ...d, created_at: now, updated_at: now }));
  if (missing.length) await g.settings.persist();
  return missing.map((d) => d.key).sort(byCode);
}

export class NotFoundError extends Error {}

/**
 * Settings.edit(data): per item, `Settings.forge({ key }).fetch()`; NotFound if absent; objects are
 * JSON-stringified, booleans become "true"/"false" (Settings#format); saved only `if (setting.hasChanged())`.
 * Returns the keys actually written.
 */
export async function editSettings(g: GhostModels, items: Array<{ key: string; value: unknown }>, now: Date): Promise<string[]> {
  const changed: string[] = [];
  for (const item of items) {
    const [setting] = await g.settings.all().filter(eq("key", item.key)).list();
    if (!setting) throw new NotFoundError(`Unable to find setting to update: ${item.key}`);
    const value = typeof item.value === "object" && item.value !== null ? JSON.stringify(item.value) : typeof item.value === "boolean" ? String(item.value) : String(item.value);
    if (setting.value === value) continue;
    g.settings.save({ ...setting, value, updated_at: now });
    changed.push(item.key);
  }
  if (changed.length) await g.settings.persist();
  return changed;
}

// ── members (members-api/repositories/member-repository.js, models/member.js, models/label.js) ──

/** Member NQL subset the port needs: `status:x`, `status:-x`, `label:x`, `label:[a,b]`, `subscribed:true|false`, joined with `+`. */
export async function memberFilter(g: GhostModels, nql: string): Promise<Expression> {
  if (nql === "all" || nql === "") return all();
  const parts: Expression[] = [];
  for (const clause of nql.split("+")) {
    const [key, raw] = clause.split(/:(.*)/s) as [string, string];
    const negate = raw.startsWith("-");
    const value = negate ? raw.slice(1) : raw;
    const values = value.startsWith("[") ? value.slice(1, -1).split(",") : [value];
    if (key === "status") parts.push(negate ? notInList("status", values) : inList("status", values));
    else if (key === "label") {
      const labelIds = await g.labels.all().filter(inList("slug", values)).listUuids();
      const ids = unique((await g.membersLabels.all().filter(inList("label_id", labelIds)).select({ member_id: true })).map((r) => r.member_id));
      parts.push(negate ? notInList("uuid", ids) : inList("uuid", ids));
    } else if (key === "subscribed") {
      const ids = await subscribedMemberIds(g);
      parts.push(value === "true" ? inList("uuid", ids) : notInList("uuid", ids));
    } else throw new Error(`memberFilter: unsupported clause ${clause}`);
  }
  return parts.length === 1 ? parts[0]! : and(...parts);
}

/** `subscribed:true` → `members.id IN (SELECT member_id FROM members_newsletters JOIN newsletters … WHERE newsletters.status = 'active')`. */
export async function subscribedMemberIds(g: GhostModels): Promise<string[]> {
  const active = await g.newsletters.all().filter(eq("status", "active")).listUuids();
  return unique((await g.membersNewsletters.all().filter(inList("newsletter_id", active)).select({ member_id: true })).map((r) => r.member_id));
}

/** Members' labels in `members_labels.sort_order` order (Member#labels relation). */
export async function memberLabels(g: GhostModels, memberId: string): Promise<string[]> {
  const pivots = await g.membersLabels.all().filter(eq("member_id", memberId)).sort("sort_order").sort("uuid").list();
  return (await g.labels.getMany(pivots.map((p) => p.label_id))).map((l) => l.name);
}

/** Member#newsletters: `belongsToMany(...).query('orderBy', 'newsletters.sort_order', 'ASC')` — ordered by the TARGET's column. */
export async function memberNewsletters(g: GhostModels, memberId: string): Promise<string[]> {
  const ids = (await g.membersNewsletters.all().filter(eq("member_id", memberId)).select({ newsletter_id: true })).map((r) => r.newsletter_id);
  const rows = await g.newsletters.all().filter(inList("uuid", ids)).sort("sort_order").sort("created_at").sort("uuid").list();
  return rows.map((n) => n.slug);
}

// ── money (members-api/repositories/linked-subscription.ts, stats/mrr-stats-service.js) ──────────

export type Discount = { forever: boolean; end: string | null; off: { type: "percent"; percent: number } | { type: "amount"; amount: number } };

/** getMRR: monthly recurring revenue in minor units — 0 while trialing/canceled, floor(year/12), forever discounts applied. */
export function getMRR(o: { interval: "day" | "week" | "month" | "year"; amount: number | null; status?: string | null; canceled?: boolean; discount?: Discount | null }): number | undefined {
  if ((o.status && ["trialing", "incomplete", "incomplete_expired", "canceled"].includes(o.status)) || o.canceled) return 0;
  if (o.amount === null) return undefined;
  const d = o.discount;
  const charged =
    d?.forever && d.end === null ? (d.off.type === "amount" ? Math.max(0, o.amount - d.off.amount) : Math.round((o.amount * (100 - d.off.percent)) / 100)) : o.amount;
  switch (o.interval) {
    case "year":
      return Math.floor(charged / 12);
    case "month":
      return charged;
    case "week":
      return charged * 4;
    case "day":
      return charged * 30;
  }
}

/** MrrStatsService.getCurrentMrr: `SELECT plan_currency AS currency, SUM(mrr) … GROUP BY plan_currency ORDER BY currency` (+ usd placeholder). */
export async function getCurrentMrr(g: GhostModels): Promise<Array<{ currency: string; mrr: number }>> {
  const rows = (await g.subscriptions.all().groupBy("plan_currency", (a) => ({ mrr: a.sum("mrr") })))
    .map((r) => ({ currency: String(r.key), mrr: r.mrr }))
    .sort((a, b) => byCode(a.currency, b.currency));
  return rows.length ? rows : [{ currency: "usd", mrr: 0 }];
}

/**
 * MrrStatsService.getHistory: current totals, then `SUM(mrr_delta) … WHERE created_at >= :from GROUP BY
 * CAST(DATE(created_at) AS CHAR), currency`, walked backwards from today.
 */
export async function getMrrHistory(g: GhostModels, from: Date, today: string) {
  const totals = await getCurrentMrr(g);
  const deltas = (
    await g.paidSubscriptionEvents
      .all()
      .filter(gte("created_at", from.getTime()))
      .groupByMany([dateToString(field("created_at"), "%Y-%m-%d"), field("currency")], (a) => ({ delta: a.sum("mrr_delta") }))
  ).map((r) => ({ date: String(r.key[0]), currency: String(r.key[1]), delta: r.delta }));
  deltas.sort((a, b) => byCode(a.date, b.date) || byCode(a.currency, b.currency));
  const current: Record<string, number> = Object.fromEntries(totals.map((t) => [t.currency, t.mrr]));
  const results: Array<{ date: string; mrr: number; currency: string }> = [];
  for (let i = deltas.length - 1; i >= 0; i--) {
    const row = deltas[i]!;
    if (current[row.currency] === undefined || row.date > today) continue;
    results.unshift({ date: row.date, mrr: Math.max(0, current[row.currency]!), currency: row.currency });
    current[row.currency] = current[row.currency]! - row.delta;
  }
  const oldest = deltas.length ? new Date(Date.parse(`${deltas[0]!.date}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : today;
  for (let i = totals.length - 1; i >= 0; i--) results.unshift({ date: oldest, mrr: Math.max(0, current[totals[i]!.currency]!), currency: totals[i]!.currency });
  return { data: results, totals };
}

// ── email (email-service/batch-sending-service.js, email-segmenter.js, recipient-preparation.ts) ─

/**
 * EmailSegmenter.getMemberFilterForSegment + #selectPreparationAudience + selectPreparationCandidates:
 * `newsletters.id:N + email_disabled:0 + <recipient filter> + <status:-free if paid newsletter> +
 * <segment> + id:<email.id>` ordered `id DESC`, de-duplicated.
 */
export async function selectAudience(
  g: GhostModels,
  email: { uuid: string; recipient_filter?: string },
  newsletter: { uuid: string; visibility: string },
  segment: string | null
): Promise<string[]> {
  const subscribers = (await g.membersNewsletters.all().filter(eq("newsletter_id", newsletter.uuid)).select({ member_id: true })).map((r) => r.member_id);
  const parts: Expression[] = [inList("uuid", unique(subscribers)), eq("email_disabled", false), lt("uuid", email.uuid)];
  const recipients = email.recipient_filter ?? "all";
  if (recipients === "none") throw new Error("Cannot send email to 'none' recipient filter");
  if (recipients !== "all") parts.push(await memberFilter(g, recipients));
  if (newsletter.visibility === "paid") parts.push(neq("status", "free"));
  else if (newsletter.visibility !== "members") throw new Error(`Unexpected newsletter visibility ${newsletter.visibility}`);
  if (segment) parts.push(await memberFilter(g, segment));
  const rows = await g.members.all().filter(and(...parts)).sort("uuid", true).select({ uuid: true });
  return unique(rows.map((r) => r.uuid));
}

/** BatchSendingService.createBatch: one email_batches row + its email_recipients rows, in one transaction. */
export function queueBatch(g: GhostModels, email: { uuid: string }, segment: string | null, members: Member[], batchId: string, mint: () => string, now: Date): void {
  g.emailBatches.save(
    g.emailBatches.createInstance({ uuid: batchId, email_id: email.uuid, status: "pending", recipient_count: members.length, created_at: now, updated_at: now, ...(segment ? { member_segment: segment } : {}) })
  );
  for (const m of members) {
    g.emailRecipients.save(
      g.emailRecipients.createInstance({ uuid: mint(), email_id: email.uuid, member_id: m.uuid, batch_id: batchId, member_uuid: m.ghost_uuid, member_email: m.email, ...(m.name ? { member_name: m.name } : {}) })
    );
  }
}

/** BatchSendingService.updateStatusLock: `SELECT … FOR UPDATE`, then set status only if it is one of `allowed`. */
export async function updateStatusLock(g: GhostModels, batchId: string, status: "submitting", allowed: string[], now: Date) {
  return g.emailBatches.patch(batchId, { status, updated_at: now }, { where: inList("status", allowed) });
}

/** A typed id-map helper for results: `{ [uuid]: label }`. */
export const names = <T extends { uuid: string }>(rows: T[], label: (row: T) => string): Record<string, string> => Object.fromEntries(rows.map((r) => [r.uuid, label(r)]));
