/**
 * A small, deterministic Ghost site: three staff users, five tags (one internal `#feature`, one Unicode
 * name), twelve posts/pages in every status (published, draft, scheduled, sent; a page and a post sharing
 * the slug "about"; two posts published in the same second), posts_meta for three, eight members (three
 * imported in the same second, one with email disabled, one Unicode name, one who joined after the
 * newsletter email was created), three labels, three newsletters (one paid-only, one archived), Stripe
 * customers/subscriptions in two currencies with MRR in minor units, the paid-subscription events that
 * produced that MRR, three offers, a handful of settings, and a comment thread with tombstones.
 *
 * Every id is an ObjectId whose timestamp is the row's creation time, as Ghost mints them.
 */
import { objectId, type GhostModels } from "./models.ts";

export const at = (iso: string): Date => new Date(iso);
/** "Now" for the scheduler and the email job. */
export const NOW = at("2024-06-15T12:00:00Z");

const oid = (iso: string, n: number) => objectId(at(iso), n);

/** A deterministic RFC 4122-shaped `uuid` column value derived from a row's ObjectId (all 24 digits kept). */
export const uuidFor = (id: string): string =>
  `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(12, 15)}-8${id.slice(15, 18)}-${id.slice(18, 24)}000000`;

export const ID = {
  owner: oid("2024-01-01T00:00:00Z", 1),
  jamie: oid("2024-01-01T00:00:00Z", 2),
  sam: oid("2024-01-01T00:00:00Z", 3),

  news: oid("2024-01-02T00:00:00Z", 1),
  tech: oid("2024-01-02T00:00:00Z", 2),
  feature: oid("2024-01-02T00:00:00Z", 3),
  podcast: oid("2024-01-02T00:00:00Z", 4),
  cafe: oid("2024-01-02T00:00:00Z", 5),

  about: oid("2024-01-05T00:00:00Z", 1), // page
  welcome: oid("2024-02-01T09:00:00Z", 1),
  aboutPost: oid("2024-02-15T00:00:00Z", 1),
  lexical: oid("2024-03-01T10:00:00Z", 1),
  cafeCulture: oid("2024-03-01T10:00:00Z", 2),
  quarterly: oid("2024-04-10T08:00:00Z", 1),
  membersOnly: oid("2024-05-01T12:00:00Z", 1),
  emailOnly: oid("2024-05-20T07:00:00Z", 1),
  draftIdeas: oid("2024-06-01T00:00:00Z", 1),
  anotherDraft: oid("2024-06-02T00:00:00Z", 1),
  comingSoon: oid("2024-06-03T00:00:00Z", 1),
  later: oid("2024-06-04T00:00:00Z", 1),

  ada: oid("2024-01-10T08:00:00Z", 1),
  bob: oid("2024-02-01T00:00:00Z", 2),
  chloe: oid("2024-02-01T00:00:00Z", 3),
  dan: oid("2024-02-01T00:00:00Z", 4),
  eve: oid("2024-03-05T00:00:00Z", 1),
  finn: oid("2024-04-01T00:00:00Z", 1),
  zoe: oid("2024-05-02T00:00:00Z", 1),
  gus: oid("2024-06-14T00:00:00Z", 1),

  vip: oid("2024-01-03T00:00:00Z", 1),
  beta: oid("2024-01-03T00:00:00Z", 2),
  import: oid("2024-02-01T00:00:00Z", 100),

  weekly: oid("2024-01-01T00:00:00Z", 10),
  premium: oid("2024-01-01T00:00:00Z", 11),
  oldDigest: oid("2024-01-01T00:00:00Z", 12),

  // members_stripe_customers_subscriptions rows (Ghost's own ids; paid-subscription events point at these)
  subAdaOld: oid("2024-01-10T08:00:00Z", 0x7001),
  subAda: oid("2024-03-01T09:00:00Z", 0x7002),
  subFinn: oid("2024-04-01T10:00:00Z", 0x7003),

  spring: oid("2024-01-04T00:00:00Z", 1),
  trial: oid("2024-01-04T00:00:00Z", 2),
  blackFriday: oid("2023-11-20T00:00:00Z", 1),

  c1: oid("2024-02-02T10:00:00Z", 1),
  c2: oid("2024-02-02T10:05:00Z", 1),
  c3: oid("2024-02-02T10:10:00Z", 1),
  c4: oid("2024-02-02T10:15:00Z", 1),
  c5: oid("2024-02-02T11:00:00Z", 1),
  c6: oid("2024-02-02T11:05:00Z", 1),
  c7: oid("2024-02-02T12:00:00Z", 1),
  c8: oid("2024-02-02T13:00:00Z", 1),
  c9: oid("2024-03-02T09:00:00Z", 1)
} as const;

type PostSeed = {
  id: string;
  title: string;
  slug: string;
  status: "published" | "draft" | "scheduled" | "sent";
  type?: "post" | "page";
  published_at?: string;
  updated_at: string;
  featured?: boolean;
  visibility?: string;
  tags: string[];
  authors: string[];
  newsletter_id?: string;
};

export const POSTS: PostSeed[] = [
  { id: ID.about, title: "About", slug: "about", type: "page", status: "published", published_at: "2024-01-05T00:00:00Z", updated_at: "2024-01-05T00:00:00Z", tags: [], authors: [ID.owner] },
  { id: ID.welcome, title: "Welcome to Ghost", slug: "welcome", status: "published", featured: true, published_at: "2024-02-01T09:00:00Z", updated_at: "2024-02-01T09:00:00Z", tags: [ID.news, ID.tech], authors: [ID.owner] },
  { id: ID.aboutPost, title: "About", slug: "about", status: "published", published_at: "2024-02-15T00:00:00Z", updated_at: "2024-02-15T00:00:00Z", tags: [], authors: [ID.owner] },
  // published in the same second (Ghost's DATETIME columns have second precision): prev/next ties
  { id: ID.lexical, title: "Lexical deep dive", slug: "lexical-deep-dive", status: "published", published_at: "2024-03-01T10:00:00Z", updated_at: "2024-03-01T10:00:00Z", tags: [ID.feature, ID.tech], authors: [ID.jamie, ID.sam] },
  { id: ID.cafeCulture, title: "Café culture ☕", slug: "cafe-culture", status: "published", published_at: "2024-03-01T10:00:00Z", updated_at: "2024-03-01T10:00:00Z", tags: [ID.cafe, ID.news], authors: [ID.sam] },
  { id: ID.quarterly, title: "Quarterly news", slug: "quarterly-news", status: "published", featured: true, published_at: "2024-04-10T08:00:00Z", updated_at: "2024-04-10T08:00:00Z", tags: [ID.news], authors: [ID.jamie, ID.owner] },
  { id: ID.membersOnly, title: "Members only", slug: "members-only", status: "published", visibility: "members", published_at: "2024-05-01T12:00:00Z", updated_at: "2024-05-01T12:00:00Z", tags: [ID.tech, ID.news], authors: [ID.owner] },
  { id: ID.emailOnly, title: "Email only issue", slug: "email-only-issue", status: "sent", published_at: "2024-05-20T07:00:00Z", updated_at: "2024-05-20T07:00:00Z", tags: [ID.news], authors: [ID.jamie], newsletter_id: ID.weekly },
  { id: ID.draftIdeas, title: "Draft ideas", slug: "draft-ideas", status: "draft", updated_at: "2024-06-10T00:00:00Z", tags: [ID.tech], authors: [ID.jamie] },
  { id: ID.anotherDraft, title: "Another draft", slug: "another-draft", status: "draft", updated_at: "2024-06-12T00:00:00Z", tags: [], authors: [ID.sam] },
  { id: ID.comingSoon, title: "Coming soon", slug: "coming-soon", status: "scheduled", published_at: "2024-06-15T12:03:00Z", updated_at: "2024-06-14T00:00:00Z", tags: [ID.podcast], authors: [ID.owner] },
  { id: ID.later, title: "Later", slug: "later", status: "scheduled", published_at: "2024-07-01T00:00:00Z", updated_at: "2024-06-13T00:00:00Z", tags: [ID.news], authors: [ID.owner] }
];

type MemberSeed = {
  id: string;
  email: string;
  name: string;
  status: "free" | "paid" | "comped";
  created_at: string;
  labels: string[];
  newsletters: string[];
  email_disabled?: boolean;
  email_open_rate?: number;
};

export const MEMBERS: MemberSeed[] = [
  { id: ID.ada, email: "ada@example.com", name: "Ada Lovelace", status: "paid", created_at: "2024-01-10T08:00:00Z", labels: [ID.vip], newsletters: [ID.weekly, ID.premium], email_open_rate: 80 },
  // imported together: same created_at, ids ordered by the import counter
  { id: ID.bob, email: "bob@example.com", name: "Bob Stone", status: "free", created_at: "2024-02-01T00:00:00Z", labels: [ID.import], newsletters: [ID.weekly] },
  { id: ID.chloe, email: "chloe@example.com", name: "Chloé Martin", status: "free", created_at: "2024-02-01T00:00:00Z", labels: [ID.import, ID.beta], newsletters: [ID.weekly], email_disabled: true },
  { id: ID.dan, email: "dan@example.com", name: "Dan Brown", status: "free", created_at: "2024-02-01T00:00:00Z", labels: [ID.import], newsletters: [], email_open_rate: 20 },
  { id: ID.eve, email: "eve@example.com", name: "Eve Adams", status: "comped", created_at: "2024-03-05T00:00:00Z", labels: [ID.vip, ID.beta], newsletters: [ID.weekly, ID.premium], email_open_rate: 55 },
  { id: ID.finn, email: "finn@example.org", name: "Finn Kowalski", status: "paid", created_at: "2024-04-01T00:00:00Z", labels: [], newsletters: [ID.premium, ID.oldDigest] },
  { id: ID.zoe, email: "zoe@example.org", name: "Zoë Ångström", status: "free", created_at: "2024-05-02T00:00:00Z", labels: [ID.beta], newsletters: [ID.weekly] },
  { id: ID.gus, email: "gus@example.org", name: "Gus Grant", status: "free", created_at: "2024-06-14T00:00:00Z", labels: [], newsletters: [ID.weekly] }
];

/** The comment thread on "Welcome to Ghost" (and one on "Café culture"). */
export const COMMENTS = [
  { id: ID.c1, post: ID.welcome, member: ID.ada, status: "published", created_at: "2024-02-02T10:00:00Z" },
  { id: ID.c2, post: ID.welcome, member: ID.bob, parent: ID.c1, status: "deleted", created_at: "2024-02-02T10:05:00Z" },
  { id: ID.c3, post: ID.welcome, member: ID.chloe, parent: ID.c1, in_reply_to: ID.c2, status: "published", created_at: "2024-02-02T10:10:00Z" },
  { id: ID.c4, post: ID.welcome, member: ID.eve, parent: ID.c1, status: "hidden", created_at: "2024-02-02T10:15:00Z" },
  { id: ID.c5, post: ID.welcome, member: ID.finn, status: "deleted", created_at: "2024-02-02T11:00:00Z" },
  { id: ID.c6, post: ID.welcome, member: ID.ada, parent: ID.c5, status: "published", created_at: "2024-02-02T11:05:00Z" },
  { id: ID.c7, post: ID.welcome, member: ID.zoe, status: "hidden", created_at: "2024-02-02T12:00:00Z" },
  { id: ID.c8, post: ID.welcome, member: ID.eve, status: "published", pinned_at: "2024-02-03T00:00:00Z", created_at: "2024-02-02T13:00:00Z" },
  { id: ID.c9, post: ID.cafeCulture, member: ID.bob, status: "published", created_at: "2024-03-02T09:00:00Z" }
] as const;

/** Queue the whole site on `g` (the caller persists). */
export function seedSite(g: GhostModels): void {
  const t0 = at("2024-01-01T00:00:00Z");

  for (const [id, name, slug, email] of [
    [ID.owner, "Ghost Owner", "ghost-owner", "owner@site.test"],
    [ID.jamie, "Jamie Larson", "jamie", "jamie@site.test"],
    [ID.sam, "Sam Ōno", "sam", "sam@site.test"]
  ] as const) {
    g.users.save(g.users.createInstance({ uuid: id, name, slug, email, created_at: t0 }));
  }

  for (const [id, name, slug, visibility] of [
    [ID.news, "News", "news", "public"],
    [ID.tech, "Tech", "tech", "public"],
    [ID.feature, "#feature", "hash-feature", "internal"],
    [ID.podcast, "Podcast", "podcast", "public"],
    [ID.cafe, "Café", "cafe", "public"]
  ] as const) {
    g.tags.save(g.tags.createInstance({ uuid: id, name, slug, visibility, created_at: at("2024-01-02T00:00:00Z") }));
  }

  let pivot = 0;
  for (const p of POSTS) {
    const created = at(p.published_at ?? p.updated_at);
    g.posts.save(
      g.posts.createInstance({
        uuid: p.id,
        ghost_uuid: uuidFor(p.id),
        title: p.title,
        slug: p.slug,
        type: p.type ?? "post",
        status: p.status,
        featured: p.featured ?? false,
        visibility: p.visibility ?? "public",
        lexical: JSON.stringify({ root: { children: [{ type: "paragraph", text: p.title }] } }),
        html: `<p>${p.title}</p>`,
        plaintext: p.title,
        created_at: created,
        updated_at: at(p.updated_at),
        ...(p.published_at ? { published_at: at(p.published_at) } : {}),
        ...(p.newsletter_id ? { newsletter_id: p.newsletter_id } : {})
      })
    );
    // pivot ids are minted in attach order, so `posts_tags.id` breaks sort_order ties the way Ghost's does
    p.tags.forEach((tag, i) =>
      g.postsTags.save(g.postsTags.createInstance({ uuid: objectId(created, 0x1000 + pivot++), post_id: p.id, tag_id: tag, sort_order: i }))
    );
    p.authors.forEach((author, i) =>
      g.postsAuthors.save(g.postsAuthors.createInstance({ uuid: objectId(created, 0x2000 + pivot++), post_id: p.id, author_id: author, sort_order: i }))
    );
  }

  g.postsMeta.save(g.postsMeta.createInstance({ uuid: objectId(at("2024-02-01T09:00:00Z"), 0x3001), post_id: ID.welcome, meta_title: "Welcome!", og_title: "Hello, world" }));
  g.postsMeta.save(g.postsMeta.createInstance({ uuid: objectId(at("2024-04-10T08:00:00Z"), 0x3002), post_id: ID.quarterly, meta_title: "Q2 news" }));
  g.postsMeta.save(g.postsMeta.createInstance({ uuid: objectId(at("2024-05-20T07:00:00Z"), 0x3003), post_id: ID.emailOnly, email_subject: "Issue #1", email_only: true }));

  for (const [id, name, slug] of [
    [ID.vip, "VIP", "vip"],
    [ID.beta, "beta", "beta"],
    [ID.import, "Import 2024-02", "import-2024-02"]
  ] as const) {
    g.labels.save(g.labels.createInstance({ uuid: id, name, slug, created_at: at("2024-01-03T00:00:00Z") }));
  }

  for (const [id, name, slug, status, visibility, sort_order, subscribe_on_signup] of [
    [ID.weekly, "Weekly", "weekly", "active", "members", 0, true],
    [ID.premium, "Premium", "premium", "active", "paid", 1, false],
    [ID.oldDigest, "Old digest", "old-digest", "archived", "members", 2, true]
  ] as const) {
    g.newsletters.save(
      g.newsletters.createInstance({ uuid: id, ghost_uuid: uuidFor(id), name, slug, status, visibility, sort_order, subscribe_on_signup, created_at: t0 })
    );
  }

  let m = 0;
  for (const member of MEMBERS) {
    const created = at(member.created_at);
    g.members.save(
      g.members.createInstance({
        uuid: member.id,
        ghost_uuid: uuidFor(member.id),
        transient_id: `transient-${member.email}`,
        email: member.email,
        name: member.name,
        status: member.status,
        email_disabled: member.email_disabled ?? false,
        created_at: created,
        updated_at: created,
        ...(member.email_open_rate !== undefined ? { email_open_rate: member.email_open_rate } : {})
      })
    );
    member.labels.forEach((label, i) =>
      g.membersLabels.save(g.membersLabels.createInstance({ uuid: objectId(created, 0x4000 + m++), member_id: member.id, label_id: label, sort_order: i }))
    );
    member.newsletters.forEach((newsletter) =>
      g.membersNewsletters.save(g.membersNewsletters.createInstance({ uuid: objectId(created, 0x5000 + m++), member_id: member.id, newsletter_id: newsletter }))
    );
  }

  g.stripeCustomers.save(g.stripeCustomers.createInstance({ uuid: objectId(at("2024-01-10T08:00:00Z"), 0x6001), member_id: ID.ada, customer_id: "cus_ada", email: "ada@example.com", created_at: at("2024-01-10T08:00:00Z") }));
  g.stripeCustomers.save(g.stripeCustomers.createInstance({ uuid: objectId(at("2024-04-01T00:00:00Z"), 0x6002), member_id: ID.finn, customer_id: "cus_finn", email: "finn@example.org", created_at: at("2024-04-01T00:00:00Z") }));

  const sub = (uuid: string, s: Partial<Parameters<GhostModels["subscriptions"]["createInstance"]>[0]>) =>
    g.subscriptions.save(g.subscriptions.createInstance({ uuid, ...s }));
  sub(ID.subAdaOld, { customer_id: "cus_ada", subscription_id: "sub_ada_old", stripe_price_id: "price_usd_700", status: "canceled", plan_id: "price_usd_700", plan_nickname: "Monthly", plan_interval: "month", plan_amount: 700, plan_currency: "usd", mrr: 0, start_date: at("2024-01-10T08:00:00Z"), current_period_end: at("2024-03-01T09:00:00Z"), created_at: at("2024-01-10T08:00:00Z") });
  sub(ID.subAda, { customer_id: "cus_ada", subscription_id: "sub_ada", stripe_price_id: "price_usd_500", status: "active", plan_id: "price_usd_500", plan_nickname: "Monthly", plan_interval: "month", plan_amount: 500, plan_currency: "usd", mrr: 500, offer_id: ID.spring, start_date: at("2024-03-01T09:00:00Z"), current_period_end: at("2024-07-01T09:00:00Z"), created_at: at("2024-03-01T09:00:00Z") });
  sub(ID.subFinn, { customer_id: "cus_finn", subscription_id: "sub_finn", stripe_price_id: "price_eur_5000_y", status: "active", plan_id: "price_eur_5000_y", plan_nickname: "Yearly", plan_interval: "year", plan_amount: 5000, plan_currency: "eur", mrr: 416, start_date: at("2024-04-01T10:00:00Z"), current_period_end: at("2025-04-01T10:00:00Z"), created_at: at("2024-04-01T10:00:00Z") });

  for (const [n, member, subscription, type, currency, mrr_delta, iso] of [
    [1, ID.ada, ID.subAdaOld, "created", "usd", 700, "2024-01-10T08:00:00Z"],
    [2, ID.ada, ID.subAdaOld, "canceled", "usd", -700, "2024-03-01T09:00:00Z"],
    [3, ID.ada, ID.subAda, "created", "usd", 500, "2024-03-01T09:00:00Z"],
    [4, ID.finn, ID.subFinn, "created", "eur", 416, "2024-04-01T10:00:00Z"]
  ] as const) {
    g.paidSubscriptionEvents.save(
      g.paidSubscriptionEvents.createInstance({ uuid: objectId(at(iso), 0x8000 + n), member_id: member, subscription_id: subscription, type, currency, mrr_delta, created_at: at(iso) })
    );
  }

  g.offers.save(g.offers.createInstance({ uuid: ID.spring, name: "Spring sale", code: "spring24", interval: "month", currency: "usd", discount_type: "percent", discount_amount: 20, duration: "once", stripe_coupon_id: "coupon_spring", created_at: at("2024-01-04T00:00:00Z") }));
  g.offers.save(g.offers.createInstance({ uuid: ID.trial, name: "Free week", code: "trial7", interval: "month", discount_type: "trial", discount_amount: 7, duration: "trial", created_at: at("2024-01-04T00:00:00Z") }));
  g.offers.save(g.offers.createInstance({ uuid: ID.blackFriday, name: "Black Friday", code: "bf23", interval: "year", currency: "usd", discount_type: "amount", discount_amount: 300, duration: "once", active: false, stripe_coupon_id: "coupon_bf", created_at: at("2023-11-20T00:00:00Z") }));

  let s = 0;
  for (const [group, key, type, value, flags] of [
    ["site", "title", "string", "My Ghost", "PUBLIC"],
    ["site", "description", "string", "Thoughts, stories and ideas", "PUBLIC"],
    ["private", "is_private", "boolean", "false", null],
    ["members", "members_support_address", "string", "noreply", "PUBLIC,RO"],
    ["labs", "labs", "object", "{}", null],
    ["portal", "portal_plans", "array", '["free"]', null]
  ] as const) {
    g.settings.save(
      g.settings.createInstance({ uuid: objectId(t0, 0xa000 + s++), group, key, type, value, ...(flags ? { flags } : {}), created_at: t0, updated_at: t0 })
    );
  }

  for (const c of COMMENTS) {
    const parent = "parent" in c ? c.parent : undefined;
    const inReplyTo = "in_reply_to" in c ? c.in_reply_to : undefined;
    const pinned = "pinned_at" in c ? c.pinned_at : undefined;
    g.comments.save(
      g.comments.createInstance({
        uuid: c.id,
        post_id: c.post,
        member_id: c.member,
        status: c.status,
        html: `<p>comment ${c.id.slice(-2)}</p>`,
        created_at: at(c.created_at),
        ...(parent ? { parent_id: parent } : {}),
        ...(inReplyTo ? { in_reply_to_id: inReplyTo } : {}),
        ...(pinned ? { pinned_at: at(pinned) } : {})
      })
    );
  }
}
