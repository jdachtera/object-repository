/**
 * Ghost's queries, replayed on every engine (reference, SQLite, IndexedDB, pg-mem, Postgres, MySQL 8, Mongo).
 * Each case ports one real code path from TryGhost/Ghost (file + function named in its comment) against the
 * models in models.ts, the site in seed.ts and the ported service functions in services.ts, and is labelled:
 *
 * - SUPPORTED — expressible with the public API; `onEveryEngine` holds every engine to the reference, and
 *   `expected` (worked out by hand from Ghost's code for the seed) holds the reference to Ghost.
 * - GAP — not expressible (or only with a workaround). The test pins the workaround that DOES work (so the
 *   fixture still exercises the library) and the comment says what is missing and what it costs.
 *
 * Bugs found while porting live in bugs.test.ts (as `it.fails`). Where the natural port hit one, the comment
 * here names it and the case uses the modeling that works on every engine.
 */
import { expect } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import type { Expression } from "../../expressions/Expression.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { text, relationToMany, date } from "../../properties/factories.ts";
import {
  all,
  and,
  or,
  eq,
  neq,
  gt,
  lte,
  inList,
  notInList,
  isNull,
  isNotNull,
  includesText
} from "../../expressions/builders.ts";
import { unset } from "../../repository/patch.ts";
import { useEngines, onEveryEngine } from "../../testing/engines.testutil.ts";
import { defineGhostModels, objectId, objectIds, type GhostModels, type Post, type Member } from "./models.ts";
import { seedSite, NOW, ID, at, uuidFor } from "./seed.ts";
import {
  PUBLIC_POSTS,
  editSettings,
  generateSlug,
  getCurrentMrr,
  getMRR,
  getMrrHistory,
  loadPostRelations,
  memberFilter,
  memberLabels,
  memberNewsletters,
  NotFoundError,
  parseSetting,
  populateDefaults,
  postIdsTagged,
  postIdsWithPrimaryAuthor,
  postIdsWithPrimaryTag,
  postSlugTaken,
  queueBatch,
  selectAudience,
  serializePost,
  slugify,
  unique,
  updateStatusLock,
  type Discount,
  type SettingRow
} from "./services.ts";

const engines = useEngines("gh_");

/** One Ghost case on every engine; `expected` is what Ghost itself answers for the seeded site. */
function ghCase(title: string, expected: unknown, scenario: (backend: Backend) => Promise<unknown>): void {
  onEveryEngine(engines, title, async (backend) => {
    const result = await scenario(backend);
    expect(result).toEqual(expected);
    return result;
  });
}

/** A fresh manager with every model (one Ghost process). Ids the library mints are ObjectIds stamped NOW. */
async function open(backend: Backend) {
  const orm = new RepositoryManager({ backend, generateId: objectIds(NOW) });
  const g = defineGhostModels(orm);
  await orm.ready();
  return { orm, g };
}

/** Define, seed, persist. */
async function site(backend: Backend) {
  const opened = await open(backend);
  seedSite(opened.g);
  await opened.g.posts.persist();
  return opened;
}

const ms = (d: Date) => d.getTime();
const MINUTE = 60_000;
const byCode = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const label = (id: string) => (Object.entries(ID).find(([, v]) => v === id)?.[0] ?? id) as string;

/** Did the store refuse this write? (the error class differs per engine) */
async function outcome(write: () => Promise<unknown>): Promise<"accepted" | "rejected"> {
  try {
    await write();
    return "accepted";
  } catch {
    return "rejected";
  }
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// posts — models/post.js, models/relations/authors.js, frontend/helpers/prev_post.js, posts-public
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED · Content API `GET /posts/?filter=tag:[news,tech]&limit=3&page=2&include=tags,authors`.
// Post.filterTransforms: `publishedForPublic` enforces status:published and `postsByDefault` adds type:post;
// `tag:[…]` is filterRelations' manyToMany expansion (posts.id IN (SELECT post_id FROM posts_tags JOIN tags …
// WHERE tags.slug IN (…))) — here a semi-join: tags → pivots → `inList("uuid", ids)`. orderDefaultOptions
// is `status ASC, published_at DESC, updated_at DESC, id DESC` (status is constant here); "Lexical deep dive" and "Café culture" share
// published_at AND updated_at, so the ObjectId decides (time-ordered: the later one first). The eager-load
// is `withPivot(['sort_order','id']).orderBy('sort_order').orderBy('posts_tags.id')`, primary_tag = tags[0]
// if public (lexical's first tag is the internal #feature, so its primary_tag is null).
ghCase(
  "SUPPORTED Content API posts.browse — tag:[news,tech] semi-join, published_at/updated_at/id DESC, page 2, ordered tags/authors, primary_tag",
  {
    meta: { total: 5, pages: 2 },
    page1: ["members-only", "quarterly-news", "cafe-culture"],
    page2: [
      { slug: "lexical-deep-dive", tags: ["hash-feature", "tech"], primary_tag: null, authors: ["jamie", "sam"], primary_author: "jamie" },
      { slug: "welcome", tags: ["news", "tech"], primary_tag: "news", authors: ["ghost-owner"], primary_author: "ghost-owner" }
    ],
    featured: ["quarterly-news", "welcome"]
  },
  async (backend) => {
    const { g } = await site(backend);
    const where = and(PUBLIC_POSTS, inList("uuid", await postIdsTagged(g, ["news", "tech"])));
    const ordered = () => g.posts.all().filter(where).sort("published_at", true).sort("updated_at", true).sort("uuid", true);
    const total = await g.posts.all().filter(where).count();
    const page1 = await ordered().slice(0, 3).list();
    const page2 = await ordered().slice(3, 6).list();
    const rel = await loadPostRelations(g, page2.map((p) => p.uuid));
    const featured = await ordered().filter(eq("featured", true)).list();
    return {
      meta: { total, pages: Math.ceil(total / 3) },
      page1: page1.map((p) => p.slug),
      page2: page2.map((p) => serializePost(p, rel.get(p.uuid)!)),
      featured: featured.map((p) => p.slug)
    };
  }
);

/**
 * `{{#prev_post}}` / `{{#next_post}}` (frontend/helpers/prev_post.js buildApiOptions): `filter:
 * slug:-<slug>+published_at:<=|>'<YYYY-MM-DD HH:mm:ss>'[+primary_tag:<x>]`, `order: published_at desc|asc`,
 * `limit: 1`. The timestamp is formatted to the second.
 */
async function prevNext(g: GhostModels, post: Post, name: "prev_post" | "next_post", within?: "primary_tag" | "primary_author"): Promise<string | null> {
  const seconds = Math.floor(ms(post.published_at) / 1000) * 1000;
  const parts = [PUBLIC_POSTS, neq("slug", post.slug), name === "prev_post" ? lte("published_at", seconds) : gt("published_at", seconds)];
  if (within) {
    const rel = (await loadPostRelations(g, [post.uuid])).get(post.uuid)!;
    const primary = serializePost(post, rel)[within];
    if (primary) parts.push(inList("uuid", within === "primary_tag" ? await postIdsWithPrimaryTag(g, primary) : await postIdsWithPrimaryAuthor(g, primary)));
  }
  const [row] = await g.posts.all().filter(and(...parts)).sort("published_at", name === "prev_post").slice(0, 1).list();
  return row?.slug ?? null;
}

// SUPPORTED · prev/next helpers incl. `{{#prev_post in="primary_tag"}}` — `primary_tag:x` is aliasWith's
// condition `posts_tags.sort_order:0+tags.visibility:public+tags.slug:x` (a semi-join on the pivot's
// sort_order 0 row). Two posts published in the same second point at each other as "prev" and both skip
// each other as "next" — that is Ghost's own behaviour (no id tie-break, second-precision timestamps).
ghCase(
  "SUPPORTED prev_post/next_post — published_at ranges to the second, slug exclusion, in=primary_tag / primary_author",
  {
    prevQuarterlyInTag: "welcome",
    nextWelcomeInTag: "quarterly-news",
    prevCafe: "lexical-deep-dive",
    prevLexical: "cafe-culture",
    nextLexical: "quarterly-news",
    nextCafe: "quarterly-news",
    prevWelcome: null,
    nextMembersOnly: null,
    prevMembersOnlyInAuthor: "about"
  },
  async (backend) => {
    const { g } = await site(backend);
    const post = async (id: string) => (await g.posts.get(id))!;
    return {
      prevQuarterlyInTag: await prevNext(g, await post(ID.quarterly), "prev_post", "primary_tag"),
      nextWelcomeInTag: await prevNext(g, await post(ID.welcome), "next_post", "primary_tag"),
      prevCafe: await prevNext(g, await post(ID.cafeCulture), "prev_post"),
      prevLexical: await prevNext(g, await post(ID.lexical), "prev_post"),
      nextLexical: await prevNext(g, await post(ID.lexical), "next_post"),
      nextCafe: await prevNext(g, await post(ID.cafeCulture), "next_post"),
      prevWelcome: await prevNext(g, await post(ID.welcome), "prev_post"),
      nextMembersOnly: await prevNext(g, await post(ID.membersOnly), "next_post"),
      prevMembersOnlyInAuthor: await prevNext(g, await post(ID.membersOnly), "prev_post", "primary_author")
    };
  }
);

// GAP · Admin posts list, Post.orderDefaultRaw():
//   CASE WHEN status = 'scheduled' THEN 1 WHEN status = 'draft' THEN 2 ELSE 3 END ASC,
//   CASE WHEN status != 'draft' THEN published_at END DESC, updated_at DESC, id DESC
// Missing: ORDER BY a value expression (`sort()` takes a field name only; `cond`/`switchExpr` exist for
// select/aggregate but not for ordering). Workaround pinned: one query per CASE bucket, each with its own
// plain sort, and LIMIT/OFFSET split across the buckets by hand from per-bucket counts — 3 counts + up to 3
// queries per page instead of one, and keyset paging across the seams is the application's problem.
ghCase(
  "GAP admin posts browse — ORDER BY CASE status …: three bucket queries + offset split by hand",
  {
    page1: ["later", "coming-soon", "another-draft", "draft-ideas"],
    page2: ["email-only-issue", "members-only", "quarterly-news", "cafe-culture"],
    page3: ["lexical-deep-dive", "about", "welcome"]
  },
  async (backend) => {
    const { g } = await site(backend);
    type Q = ReturnType<typeof g.posts.all>;
    const base = eq("type", "post");
    const buckets: Array<{ where: Expression; order: (q: Q) => Q }> = [
      { where: eq("status", "scheduled"), order: (q) => q.sort("published_at", true).sort("updated_at", true).sort("uuid", true) },
      { where: eq("status", "draft"), order: (q) => q.sort("updated_at", true).sort("uuid", true) },
      { where: notInList("status", ["scheduled", "draft"]), order: (q) => q.sort("published_at", true).sort("updated_at", true).sort("uuid", true) }
    ];
    const page = async (limit: number, n: number) => {
      let offset = (n - 1) * limit;
      let remaining = limit;
      const out: string[] = [];
      for (const bucket of buckets) {
        if (!remaining) break;
        const count = await g.posts.all().filter(and(base, bucket.where)).count();
        if (offset >= count) {
          offset -= count;
          continue;
        }
        const rows = await bucket.order(g.posts.all().filter(and(base, bucket.where))).slice(offset, offset + remaining).list();
        out.push(...rows.map((r) => r.slug));
        remaining -= rows.length;
        offset = 0;
      }
      return out;
    };
    return { page1: await page(4, 1), page2: await page(4, 2), page3: await page(4, 3) };
  }
);

// SUPPORTED · Post#onSaving → generateSlug(Post, title, { status: 'all' }) (base/plugins/generate-slug.js):
// slugify, protected slugs get "-post", then `Post.findOne({ slug, status: 'all' })` probes and appends -2,
// -3 (the port probes posts and pages alike). The table constraint is `'@@UNIQUE_CONSTRAINTS@@': [['slug', 'type']]` (a compound unique
// index here), so an imported page may share a post's slug while a second post with that slug is refused.
ghCase(
  "SUPPORTED generateSlug + UNIQUE (slug, type) — -2/-3 suffixes across posts and pages, protected slugs, Unicode titles",
  { slugs: ["welcome-2", "welcome-3", "about-2", "rss-post", "cafe-culture-2", "post"], duplicatePost: "rejected", samePageSlug: "accepted" },
  async (backend) => {
    const { g } = await site(backend);
    const slugs: string[] = [];
    for (const title of ["Welcome", "Welcome", "About", "RSS", "Café culture ☕", "   "]) {
      const slug = await generateSlug(title, "post", postSlugTaken(g));
      g.posts.save(g.posts.createInstance({ title, slug, status: "draft", created_at: NOW, updated_at: NOW }));
      await g.posts.persist();
      slugs.push(slug);
    }
    const duplicatePost = await outcome(async () => {
      g.posts.save(g.posts.createInstance({ title: "Dup", slug: "welcome", type: "post", created_at: NOW, updated_at: NOW }));
      await g.posts.persist();
    });
    const samePageSlug = await outcome(async () => {
      g.posts.save(g.posts.createInstance({ title: "Welcome page", slug: "welcome", type: "page", created_at: NOW, updated_at: NOW }));
      await g.posts.persist();
    });
    return { slugs, duplicatePost, samePageSlug };
  }
);

// SUPPORTED · posts.lexical / html / plaintext are LONGTEXT (maxlength 1,000,000,000). A ~55 KB lexical
// document full of multi-byte text (umlauts, CJK, Arabic, ZWJ emoji sequences, flags, combining marks)
// round-trips byte-exact and is searchable. Kept under 64 KB of UTF-8 on purpose: over that, MySQL refuses
// the row ("Data too long for column 'lexical'") — BUG ghost-4 in bugs.test.ts.
ghCase(
  "SUPPORTED long Unicode lexical/html/plaintext (< 64 KB) — byte-exact round trip + substring search",
  { underMysqlTextLimit: true, lexicalSame: true, htmlSame: true, plaintextSame: true, found: ["unicode-essay"] },
  async (backend) => {
    const { orm, g } = await site(backend);
    const children: Array<{ type: string; children: Array<{ type: string; text: string }> }> = [];
    const paragraph = (i: number) => `Absatz ${i}: Grüße aus Köln 👩‍👩‍👧 — 東京の朝 — مرحبا بالعالم — e\u0301 — 🇯🇵 ${i % 7 === 0 ? "needle🦄" : ""}`;
    let lexical = "";
    for (let i = 0; Buffer.byteLength(lexical, "utf8") < 55_000; i++) {
      children.push({ type: "paragraph", children: [{ type: "text", text: paragraph(i) }] });
      lexical = JSON.stringify({ root: { type: "root", children } });
    }
    const html = children.map((c) => `<p>${c.children[0]!.text}</p>`).join("");
    const plaintext = children.map((c) => c.children[0]!.text).join("\n\n");
    const id = objectId(NOW, 0xe55a);
    g.posts.save(g.posts.createInstance({ uuid: id, title: "Unicode essay", slug: "unicode-essay", lexical, html, plaintext, created_at: NOW, updated_at: NOW }));
    await g.posts.persist();
    void orm;
    const fresh = await open(backend); // a new process: no identity-map shortcut
    const row = (await fresh.g.posts.get(id))!;
    // searched in `html` (no newlines): pg-mem's LIKE does not match across "\n" — an emulator quirk, see README
    const found = await fresh.g.posts.all().filter(includesText("html", "needle🦄")).list();
    return {
      underMysqlTextLimit: Math.max(Buffer.byteLength(lexical), Buffer.byteLength(html), Buffer.byteLength(plaintext)) < 65_535,
      lexicalSame: row.lexical === lexical,
      htmlSame: row.html === html,
      plaintextSame: row.plaintext === plaintext,
      found: found.map((p) => p.slug)
    };
  }
);

// SUPPORTED · posts_meta is a 1:1 side table (`post_id UNIQUE`, Post#posts_meta = hasOne). Post#onSaving:
// "Attach id to update existing posts_meta entry … Don't create new posts_meta entry if post meta is empty" —
// an `upsert` keyed on post_id, skipped when every value is empty. Post.filterRelations makes every meta
// column filterable as a oneToOne LEFT JOIN, so `meta_title:null` also matches posts with NO meta row: an
// anti-join (`notInList` of the post ids whose meta_title is set).
ghCase(
  "SUPPORTED posts_meta 1:1 — upsert by post_id, empty meta not created, meta_title:null as a LEFT JOIN anti-join, email_only:true",
  {
    meta: [
      ["cafe-culture", null, "Coffee"],
      ["email-only-issue", null, null],
      ["quarterly-news", "Q2 news", null],
      ["welcome", "Welcome back", "Hello, world"]
    ],
    metaTitleNull: ["about", "cafe-culture", "lexical-deep-dive", "members-only"],
    emailOnly: ["email-only-issue"]
  },
  async (backend) => {
    const { g } = await site(backend);
    const saveMeta = async (postId: string, data: { meta_title?: string; og_title?: string }) => {
      if (!Object.values(data).some((v) => !!v)) return; // hasNoData → no posts_meta row
      await g.postsMeta.upsert(eq("post_id", postId), { set: data, setOnInsert: { post_id: postId } });
    };
    await saveMeta(ID.welcome, { meta_title: "Welcome back" });
    await saveMeta(ID.cafeCulture, { og_title: "Coffee" });
    await saveMeta(ID.lexical, { meta_title: "", og_title: "" });
    const slugOf = new Map((await g.posts.all().list()).map((p) => [p.uuid, p.slug]));
    const meta = (await g.postsMeta.all().list())
      .map((m) => [slugOf.get(m.post_id)!, m.meta_title ?? null, m.og_title ?? null] as const)
      .sort((a, b) => byCode(a[0], b[0]));
    const withTitle = (await g.postsMeta.all().filter(isNotNull("meta_title")).select({ post_id: true })).map((r) => r.post_id);
    const metaTitleNull = (await g.posts.all().filter(and(PUBLIC_POSTS, notInList("uuid", withTitle))).list()).map((p) => p.slug).sort(byCode);
    const emailOnlyIds = (await g.postsMeta.all().filter(eq("email_only", true)).select({ post_id: true })).map((r) => r.post_id);
    const emailOnly = (await g.posts.getMany(emailOnlyIds)).map((p) => p.slug);
    return { meta, metaTitleNull, emailOnly };
  }
);

// GAP · Tag.countRelations().posts: `count__posts` = COUNT(DISTINCT posts.id) over posts ⋈ posts_tags (public
// context: type post + status published) — SUPPORTED as a semi-join + `groupBy("tag_id", countDistinct)`.
// The GAP is the Tags API `order=count.posts DESC`: ordering one table by an aggregate of another (a join or
// correlated subquery in ORDER BY). Workaround pinned: compute the counts, sort in the app (tie → name), so
// the tag list can't be paged in the database.
ghCase(
  "GAP tags browse order=count.posts DESC — counts via groupBy/countDistinct (SUPPORTED), ordering in the app",
  {
    public: [["news", 4], ["tech", 3], ["hash-feature", 1], ["cafe", 1], ["podcast", 0]],
    admin: [["news", 6], ["tech", 4], ["hash-feature", 1], ["cafe", 1], ["podcast", 1]]
  },
  async (backend) => {
    const { g } = await site(backend);
    const tags = await g.tags.all().list();
    const ranked = async (postIds: string[] | null) => {
      const pivots = postIds ? g.postsTags.all().filter(inList("post_id", postIds)) : g.postsTags.all();
      const counts = new Map((await pivots.groupBy("tag_id", (a) => ({ posts: a.countDistinct("post_id") }))).map((r) => [r.key, r.posts]));
      return tags
        .map((t) => ({ slug: t.slug, name: t.name, posts: counts.get(t.uuid) ?? 0 }))
        .sort((a, b) => b.posts - a.posts || byCode(a.name, b.name))
        .map((t) => [t.slug, t.posts]);
    };
    return { public: await ranked(await g.posts.all().filter(PUBLIC_POSTS).listUuids()), admin: await ranked(null) };
  }
);

/**
 * Post#onSaving's tag handling + bookshelf-relations: dedupe the incoming tags by
 * `name.toLocaleLowerCase()` (first wins), slugify (generateSlug skipDuplicateChecks), match existing tags
 * by slug, create the rest (a `#name` is internal), then rewrite posts_tags: drop removed rows, renumber
 * kept rows' sort_order, insert new rows. One transaction.
 */
async function editPostTags(orm: RepositoryManager, g: GhostModels, postId: string, names: string[]) {
  const seen = new Set<string>();
  const wanted = names.filter((n) => {
    const key = n.toLocaleLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const slugs = await Promise.all(wanted.map((n) => generateSlug(n, "tag", async () => false)));
  const existing = new Map((await g.tags.all().filter(inList("slug", slugs)).list()).map((t) => [t.slug, t]));
  const pivots = await g.postsTags.all().filter(eq("post_id", postId)).list();
  await orm.transaction(async () => {
    const tagIds = wanted.map((name, i) => {
      const found = existing.get(slugs[i]!);
      if (found) return found.uuid;
      const tag = g.tags.createInstance({ name, slug: slugs[i]!, visibility: name.startsWith("#") ? "internal" : "public", created_at: NOW });
      g.tags.save(tag);
      return tag.uuid;
    });
    for (const pivot of pivots) if (!tagIds.includes(pivot.tag_id)) g.postsTags.remove(pivot);
    tagIds.forEach((tagId, sort_order) => {
      const kept = pivots.find((p) => p.tag_id === tagId);
      g.postsTags.save(kept ? { ...kept, sort_order } : g.postsTags.createInstance({ post_id: postId, tag_id: tagId, sort_order }));
    });
  });
}

// SUPPORTED · editing a post's tags (Post#onSaving + bookshelf-relations), then Tag.destroy
// (`lockLinkedForUpdate` + `tag.related('posts').detach()` + `tag.destroy()` in transactionLockingLinked).
// Detaching does NOT renumber the survivors: a post whose first tag was deleted keeps sort_order 1.. — its
// serialized primary_tag is tags[0] (by sort_order), but the `primary_tag:` FILTER (sort_order:0) no longer
// matches it. That inconsistency is Ghost's own and the port reproduces it.
ghCase(
  "SUPPORTED post tags edit (ci dedupe, create, reorder) + Tag.destroy detach in a transaction — primary_tag shifts, filter doesn't",
  {
    afterEdit: { slug: "welcome", tags: ["tech", "news", "ghost-6", "hash-hidden"], primary_tag: "tech", authors: ["ghost-owner"], primary_author: "ghost-owner" },
    afterDestroy: {
      welcome: ["news", "ghost-6", "hash-hidden"],
      welcomePrimary: "news",
      membersOnlyPrimary: "news",
      lexicalPrimary: null
    },
    primaryTagNewsFilter: ["quarterly-news"],
    techPivots: 0,
    tags: ["cafe", "ghost-6", "hash-feature", "hash-hidden", "news", "podcast"]
  },
  async (backend) => {
    const { orm, g } = await site(backend);
    await editPostTags(orm, g, ID.welcome, ["Tech", "news", "NEWS", "Ghost 6", "#Hidden"]);
    const serialize = async (id: string) => {
      const post = (await g.posts.get(id))!;
      return serializePost(post, (await loadPostRelations(g, [id])).get(id)!);
    };
    const afterEdit = await serialize(ID.welcome);
    // Tag.destroy
    const doomed = await g.postsTags.all().filter(eq("tag_id", ID.tech)).list();
    await orm.transaction(async () => {
      for (const pivot of doomed) g.postsTags.remove(pivot);
      g.tags.remove((await g.tags.get(ID.tech))!);
    });
    const welcome = await serialize(ID.welcome);
    const primaryTagNewsFilter = (await g.posts.getMany(await postIdsWithPrimaryTag(g, "news"))).filter((p) => p.status === "published" && p.type === "post").map((p) => p.slug);
    return {
      afterEdit,
      afterDestroy: {
        welcome: welcome.tags,
        welcomePrimary: welcome.primary_tag,
        membersOnlyPrimary: (await serialize(ID.membersOnly)).primary_tag,
        lexicalPrimary: (await serialize(ID.lexical)).primary_tag
      },
      primaryTagNewsFilter,
      techPivots: await g.postsTags.all().filter(eq("tag_id", ID.tech)).count(),
      tags: (await g.tags.all().sort("slug").list()).map((t) => t.slug)
    };
  }
);

// SUPPORTED · Post.reassignByAuthor (relations/authors.js), run when a staff user is deleted: on posts where
// the user is PRIMARY (sort_order 0) and the owner is a co-author, delete the user's row and make the owner
// sort_order 0; where the owner isn't a co-author, swap author_id to the owner; then delete the user's
// remaining (secondary) rows. Ghost runs several `UPDATE … WHERE post_id IN (…)` in one transaction; the
// portable port reads first and queues saves/removes in `orm.transaction` (atomic on commit). The
// set-based `patchWhere` is the natural port of those UPDATEs but is refused inside `transaction()` on the
// write-batching engines (reference, IndexedDB, Mongo) — the known GAP (discourse-13), not re-pinned here.
ghCase(
  "SUPPORTED reassignByAuthor — ordered posts_authors surgery (primary swap / owner promotion) in one transaction",
  {
    authors: { "draft-ideas": ["ghost-owner"], "email-only-issue": ["ghost-owner"], "lexical-deep-dive": ["ghost-owner", "sam"], "quarterly-news": ["ghost-owner"] },
    jamieRows: 0,
    users: ["ghost-owner", "sam"],
    primaryAuthorOwner: ["about", "email-only-issue", "lexical-deep-dive", "members-only", "quarterly-news", "welcome"]
  },
  async (backend) => {
    const { orm, g } = await site(backend);
    const affected = unique((await g.postsAuthors.all().filter(eq("author_id", ID.jamie)).list()).map((r) => r.post_id));
    await orm.transaction(async () => {
      const authorsPosts = await g.postsAuthors.all().filter(eq("author_id", ID.jamie)).list();
      const ownersPosts = await g.postsAuthors.all().filter(and(inList("post_id", authorsPosts.map((r) => r.post_id)), eq("author_id", ID.owner))).list();
      const withOwner = new Set(authorsPosts.filter((r) => r.sort_order === 0 && ownersPosts.some((o) => o.post_id === r.post_id)).map((r) => r.post_id));
      for (const row of authorsPosts) {
        if (row.sort_order === 0 && !withOwner.has(row.post_id)) g.postsAuthors.save({ ...row, author_id: ID.owner });
        else g.postsAuthors.remove(row);
      }
      for (const row of ownersPosts) if (withOwner.has(row.post_id)) g.postsAuthors.save({ ...row, sort_order: 0 });
      g.users.remove((await g.users.get(ID.jamie))!);
    });
    const rel = await loadPostRelations(g, affected);
    const posts = await g.posts.getMany(affected);
    const authors = Object.fromEntries(posts.map((p) => [p.slug, rel.get(p.uuid)!.authors.map((a) => a.slug)]).sort((a, b) => byCode(a[0] as string, b[0] as string)));
    const primary = (await g.posts.getMany(await postIdsWithPrimaryAuthor(g, "ghost-owner"))).filter((p) => p.type === "post" && ["published", "sent"].includes(p.status));
    return {
      authors,
      jamieRows: await g.postsAuthors.all().filter(eq("author_id", ID.jamie)).count(),
      users: (await g.users.all().sort("slug").list()).map((u) => u.slug),
      primaryAuthorOwner: primary.map((p) => p.slug).sort(byCode)
    };
  }
);

// SUPPORTED · post scheduling (services/posts/post-scheduling.js publishNow) + edit-collision detection:
// read the post, NO_OP unless it is still `scheduled` and within `publishAPostBySchedulerToleranceInMinutes`
// (5) of now, then edit `{ status: 'published', updated_at: <the read's updated_at> }` — Ghost's edit refuses
// a save whose updated_at no longer matches the row (UpdateCollisionError, "Someone else is editing this
// post"). That is a conditional patch: `patch(id, set, { where: status = scheduled AND updated_at = seen })`,
// resolving null when another writer got there first.
ghCase(
  "SUPPORTED post scheduling publishNow — due window, guarded patch on status + updated_at (collision detection)",
  {
    due: ["coming-soon"],
    first: "published",
    second: "NO_OP",
    tooEarly: "NO_OP",
    editorA: "saved",
    editorB: "UpdateCollisionError",
    final: [["coming-soon", "published", "Coming soon"], ["later", "scheduled", "Later (edited by A)"]]
  },
  async (backend) => {
    const { g } = await site(backend);
    const TOLERANCE = 5 * MINUTE;
    const due = await g.posts.all().filter(and(eq("status", "scheduled"), lte("published_at", ms(NOW) + TOLERANCE))).sort("published_at").list();
    const publishNow = async (id: string) => {
      const pre = await g.posts.get(id);
      if (!pre || pre.status !== "scheduled") return "NO_OP";
      if (ms(pre.published_at) - ms(NOW) > TOLERANCE) return "NO_OP";
      const done = await g.posts.patch(id, { status: "published", updated_at: NOW }, { where: and(eq("status", "scheduled"), eq("updated_at", ms(pre.updated_at))) });
      return done ? done.status : "UpdateCollisionError";
    };
    const first = await publishNow(ID.comingSoon);
    const second = await publishNow(ID.comingSoon);
    const tooEarly = await publishNow(ID.later);
    // two editors open "Later"; A saves first, B's save carries the stale updated_at
    const seenByA = (await g.posts.get(ID.later))!.updated_at;
    const seenByB = seenByA;
    const save = async (seen: Date, title: string, at_: Date) =>
      (await g.posts.patch(ID.later, { title, updated_at: at_ }, { where: eq("updated_at", ms(seen)) })) ? "saved" : "UpdateCollisionError";
    const editorA = await save(seenByA, "Later (edited by A)", new Date(ms(NOW) + MINUTE));
    const editorB = await save(seenByB, "Later (edited by B)", new Date(ms(NOW) + 2 * MINUTE));
    const final = (await g.posts.getMany([ID.comingSoon, ID.later])).map((p) => [p.slug, p.status, p.title]);
    return { due: due.map((p) => p.slug), first, second, tooEarly, editorA, editorB, final };
  }
);

// SUPPORTED (modeling alternative) · the read side of an ordered many-to-many as a `relationToMany`: the
// stored uuid array keeps its order on every engine, so `post.tags` comes back in sort_order order and
// tags[0] is the primary tag; `tag:[news,tech]` is a relation-path filter (`inList("tags.slug", …)`) the
// library rewrites into a semi-join. Not used for the main models because (a) `primary_tag:x` needs "the
// FIRST element is x", and there is no array-index path (QUERY_SURFACE §4), and (b) the pivot has its own id
// and payload. (This case filters only on slugs that exist; a target side that matches nothing threw on Mongo
// until ghost-2 was fixed, and is covered there.)
ghCase(
  "SUPPORTED relationToMany as ordered m2m — array order survives every engine, tags.slug relation filter, reorder",
  {
    loaded: [["p1", ["cafe", "news"]], ["p2", ["tech"]], ["p3", []]],
    newsOrTechPublished: ["p1"],
    reordered: ["news", "cafe", "tech"],
    countTech: 2
  },
  async (backend) => {
    type AltTag = { uuid: string; slug: string };
    const define = (orm: RepositoryManager) => {
      const tags = orm.define({ name: "gh_alt_tags", properties: { slug: text({ unique: true }) } });
      const posts = orm.define({ name: "gh_alt_posts", properties: { title: text(), status: text(), tags: relationToMany<AltTag>({ model: "gh_alt_tags" }) } });
      return { tags, posts };
    };
    const orm = new RepositoryManager({ backend, generateId: objectIds(NOW) });
    const { tags, posts } = define(orm);
    await orm.ready();
    const [news, tech, cafe] = ["news", "tech", "cafe"].map((slug, i) => tags.createInstance({ uuid: objectId(NOW, 0xa1 + i), slug }));
    tags.save(news!).save(tech!).save(cafe!);
    posts.save(posts.createInstance({ uuid: objectId(NOW, 1), title: "p1", status: "published", tags: [cafe!, news!] }));
    posts.save(posts.createInstance({ uuid: objectId(NOW, 2), title: "p2", status: "draft", tags: [tech!] }));
    posts.save(posts.createInstance({ uuid: objectId(NOW, 3), title: "p3", status: "published", tags: [] }));
    await posts.persist();
    const again = new RepositoryManager({ backend });
    const fresh = define(again);
    const loaded = (await fresh.posts.all().sort("title").list()).map((p) => [p.title, p.tags.map((t) => t.slug)]);
    const newsOrTechPublished = (await fresh.posts.all().filter(and(inList("tags.slug", ["news", "tech"]), eq("status", "published"))).list()).map((p) => p.title);
    const p1 = (await fresh.posts.get(objectId(NOW, 1)))!;
    fresh.posts.save({ ...p1, tags: [p1.tags[1]!, p1.tags[0]!, (await fresh.tags.get(objectId(NOW, 0xa2)))!] });
    await fresh.posts.persist();
    const third = define(new RepositoryManager({ backend }));
    const reordered = (await third.posts.get(objectId(NOW, 1)))!.tags.map((t) => t.slug);
    const countTech = await third.posts.all().filter(eq("tags.slug", "tech")).count();
    return { loaded, newsOrTechPublished, reordered, countTech };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// settings — models/settings.js, data/schema/default-settings
// ═════════════════════════════════════════════════════════════════════════════════════════════════

const DEFAULT_SETTINGS: SettingRow[] = [
  { group: "site", key: "title", type: "string", value: "Ghost", flags: "PUBLIC" },
  { group: "site", key: "description", type: "string", value: "Thoughts, stories and ideas", flags: "PUBLIC" },
  { group: "private", key: "is_private", type: "boolean", value: "false" },
  { group: "members", key: "members_support_address", type: "string", value: "noreply", flags: "PUBLIC,RO" },
  { group: "labs", key: "labs", type: "object", value: "{}" },
  { group: "portal", key: "portal_plans", type: "array", value: '["free"]' },
  { group: "comments", key: "comments_enabled", type: "string", value: "all" },
  { group: "donations", key: "donations_suggested_amount", type: "number", value: "500" },
  { group: "security", key: "require_email_mfa", type: "boolean", value: "false" }
];

// SUPPORTED · Settings.populateDefaults (insert the missing keys of default-settings.json with fresh
// ObjectIds, never touch existing ones), Settings.edit (fetch by unique `key`; NotFound for an unknown key;
// objects JSON-stringified, booleans "true"/"false"; saved only when changed), the typed read (Settings#parse:
// value is TEXT, `type` says how to read it), and the public settings (`flags` "PUBLIC" / "PUBLIC,RO" —
// a substring match on a comma list) and a group browse.
ghCase(
  "SUPPORTED settings — populateDefaults, edit by key (typed text values, only-if-changed, NotFound), PUBLIC flags, group",
  {
    inserted: ["comments_enabled", "donations_suggested_amount", "require_email_mfa"],
    insertedIdsAreObjectIds: true,
    changed: ["title", "is_private", "labs"],
    unknown: "NotFound",
    settings: [
      ["comments_enabled", "string", "all", true],
      ["description", "string", "Thoughts, stories and ideas", false],
      ["donations_suggested_amount", "number", 500, true],
      ["is_private", "boolean", true, true],
      ["labs", "object", { members: true }, true],
      ["members_support_address", "string", "noreply", false],
      ["portal_plans", "array", ["free"], false],
      ["require_email_mfa", "boolean", false, true],
      ["title", "string", "Renamed", true]
    ],
    public: ["description", "members_support_address", "title"],
    site: ["description", "title"]
  },
  async (backend) => {
    const { g } = await site(backend);
    const mint = objectIds(NOW, 0x5e00);
    const inserted = await populateDefaults(g, DEFAULT_SETTINGS, NOW, mint);
    const insertedIds = await g.settings.all().filter(inList("key", inserted)).listUuids();
    const changed = await editSettings(
      g,
      [
        { key: "title", value: "Renamed" },
        { key: "is_private", value: true },
        { key: "labs", value: { members: true } },
        { key: "description", value: "Thoughts, stories and ideas" }
      ],
      NOW
    );
    let unknown = "saved";
    try {
      await editSettings(g, [{ key: "no_such_setting", value: 1 }], NOW);
    } catch (error) {
      unknown = error instanceof NotFoundError ? "NotFound" : String(error);
    }
    const t0 = ms(at("2024-01-01T00:00:00Z"));
    const settings = (await g.settings.all().sort("key").list()).map((s) => [s.key, s.type, parseSetting(s), ms(s.updated_at) > t0]);
    const pub = (await g.settings.all().filter(includesText("flags", "PUBLIC")).sort("key").list()).map((s) => s.key);
    const siteGroup = (await g.settings.all().filter(eq("group", "site")).sort("key").list()).map((s) => s.key);
    const hex = Math.floor(ms(NOW) / 1000).toString(16);
    return { inserted, insertedIdsAreObjectIds: insertedIds.length === 3 && insertedIds.every((id) => /^[0-9a-f]{24}$/.test(id) && id.startsWith(hex)), changed, unknown, settings, public: pub, site: siteGroup };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// members — members-api/repositories/member-repository.js, models/member.js, models/label.js
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * MemberRepository.create + Member#onSaving: labels given as strings or `{name}` are trimmed, nameless ones
 * dropped, deduped by `name.toLowerCase()` (first wins), and matched case-insensitively against existing
 * labels (Label.findCandidatesByName reads candidates; the comparison is in JS); new labels get a slug from
 * generateSlug(Label, name). Unless `subscribed: false`, the member joins getSubscribeOnSignupNewsletters()
 * (`status:active+subscribe_on_signup:true+visibility:members`). Member, labels and pivots: one transaction.
 */
async function createMember(orm: RepositoryManager, g: GhostModels, data: { email: string; name?: string; labels?: Array<string | { name: string }>; subscribed?: boolean }) {
  const seen = new Set<string>();
  const wanted = (data.labels ?? [])
    .map((l) => (typeof l === "string" ? l : l.name).trim())
    .filter((name) => {
      if (!name || seen.has(name.toLowerCase())) return false;
      seen.add(name.toLowerCase());
      return true;
    });
  const candidates = await g.labels.all().list();
  const byName = new Map(candidates.map((l) => [l.name.toLowerCase(), l]));
  const newsletters = data.subscribed === false ? [] : await g.newsletters.all().filter(and(eq("status", "active"), eq("subscribe_on_signup", true), eq("visibility", "members"))).sort("sort_order").list();
  const labelSlugTaken = async (slug: string) => (await g.labels.all().filter(eq("slug", slug)).count()) > 0;
  const newSlugs = new Map<string, string>();
  for (const name of wanted) if (!byName.has(name.toLowerCase())) newSlugs.set(name, await generateSlug(name, "label", labelSlugTaken));
  return orm.transaction(async () => {
    const member = g.members.createInstance({ email: data.email, ...(data.name ? { name: data.name } : {}), transient_id: `transient-${data.email}`, status: "free", created_at: NOW, updated_at: NOW });
    g.members.save({ ...member, ghost_uuid: uuidFor(member.uuid) });
    wanted.forEach((name, sort_order) => {
      let labelRow = byName.get(name.toLowerCase());
      if (!labelRow) {
        labelRow = g.labels.createInstance({ name, slug: newSlugs.get(name)!, created_at: NOW });
        g.labels.save(labelRow);
      }
      g.membersLabels.save(g.membersLabels.createInstance({ member_id: member.uuid, label_id: labelRow.uuid, sort_order }));
    });
    for (const n of newsletters) g.membersNewsletters.save(g.membersNewsletters.createInstance({ member_id: member.uuid, newsletter_id: n.uuid }));
    return member.uuid;
  });
}

// SUPPORTED · member signup with labels (case-insensitive reuse, first-wins dedupe, new label slugs) and the
// subscribe-on-signup newsletters, atomically.
ghCase(
  "SUPPORTED MemberRepository.create — labels matched case-insensitively + new label slugs + default newsletters, one transaction",
  {
    hana: { labels: ["VIP", "beta", "New label"], newsletters: ["weekly"], status: "free" },
    ivan: { labels: ["New label", "Café crowd"], newsletters: [], status: "free" },
    labels: [["beta", "beta"], ["cafe-crowd", "Café crowd"], ["import-2024-02", "Import 2024-02"], ["new-label", "New label"], ["vip", "VIP"]]
  },
  async (backend) => {
    const { orm, g } = await site(backend);
    const hana = await createMember(orm, g, { email: "hana@example.com", name: "Hana", labels: ["vip", " Beta ", "New label", "new LABEL", ""] });
    const ivan = await createMember(orm, g, { email: "ivan@example.com", labels: [{ name: "NEW LABEL" }, "Café crowd"], subscribed: false });
    const describe = async (id: string) => ({ labels: await memberLabels(g, id), newsletters: await memberNewsletters(g, id), status: (await g.members.get(id))!.status });
    return {
      hana: await describe(hana),
      ivan: await describe(ivan),
      labels: (await g.labels.all().sort("slug").list()).map((l) => [l.slug, l.name])
    };
  }
);

// GAP · case-/accent-insensitive identity. Ghost runs on MySQL with a `_ci` collation, so `labels.name`
// UNIQUE refuses "vip" next to "VIP", `members.email` UNIQUE refuses "ADA@example.com" next to
// "ada@example.com", and the members search (`name LIKE '%zoe%'`) finds "Zoë Ångström". The library's
// unique indexes and equality are exact, and `includesText({ caseInsensitive })` folds ASCII only
// (documented). Pinned: the natural declarations accept both duplicates and the search misses; the
// workaround that works everywhere is a lower-cased shadow column carrying the unique index (every write
// path must maintain it) and, for accent folding, filtering a folded copy in the app (a full scan).
ghCase(
  "GAP case-insensitive unique (labels.name, members.email) and accent-insensitive search — shadow column / app-side fold",
  { labelDuplicate: "accepted", emailDuplicate: "accepted", shadowDuplicate: "rejected", searchAngstrom: [], foldedSearchAngstrom: ["zoe@example.org"] },
  async (backend) => {
    const { orm, g } = await site(backend);
    const ci = orm.define({ name: "gh_ci_labels", properties: { name: text(), name_lower: text({ unique: true }) } });
    await orm.ready();
    const labelDuplicate = await outcome(async () => {
      g.labels.save(g.labels.createInstance({ name: "vip", slug: "vip-2", created_at: NOW }));
      await g.labels.persist();
    });
    const emailDuplicate = await outcome(async () => {
      g.members.save(g.members.createInstance({ email: "ADA@example.com", transient_id: "t-ada2", ghost_uuid: uuidFor(objectId(NOW, 0xada)), created_at: NOW, updated_at: NOW }));
      await g.members.persist();
    });
    ci.save(ci.createInstance({ name: "VIP", name_lower: "vip" }));
    await ci.persist();
    const shadowDuplicate = await outcome(async () => {
      ci.save(ci.createInstance({ name: "vip", name_lower: "vip" }));
      await ci.persist();
    });
    // Member.searchQuery for "angstrom": MySQL's utf8mb4 _ci collation folds Å→A, ö→o, so Ghost finds "Zoë Ångström"
    const q = "angstrom";
    const searchAngstrom = (await g.members.all().filter(or(includesText("name", q, { caseInsensitive: true }), includesText("email", q, { caseInsensitive: true }))).list()).map((m) => m.email);
    const fold = (s: string) => s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const foldedSearchAngstrom = (await g.members.all().select({ email: true, name: true })).filter((m) => fold(m.name ?? "").includes(q) || fold(m.email).includes(q)).map((m) => m.email);
    return { labelDuplicate, emailDuplicate, shadowDuplicate, searchAngstrom, foldedSearchAngstrom };
  }
);

/** Members browse default order (`created_at DESC, id DESC`, see Member's deferred-join comment). */
const membersOrder = (g: GhostModels, where: Expression) => g.members.all().filter(where).sort("created_at", true).sort("uuid", true);

// SUPPORTED · Admin members list: `filter=label:[vip,beta]+status:-free`, `subscribed:true|false` (members
// with/without an ACTIVE newsletter — Finn counts: his archived digest doesn't matter, his premium does),
// `search=` (Member.searchQuery: name/email LIKE, ASCII case folding), default order created_at DESC, id DESC
// with three members imported in the same second (the ObjectId breaks the tie), offset paging + total.
// The port pages with OFFSET, as Ghost does. (Keyset `page()` over this exact order duplicated and dropped
// members on Mongo until ghost-1 was fixed; that pin covers it.)
ghCase(
  "SUPPORTED members browse — label/status NQL semi-joins, subscribed:true/false, ci search, created_at DESC + id DESC ties, offset page",
  {
    vipOrBetaNotFree: ["Eve Adams", "Ada Lovelace"],
    subscribed: ["Gus Grant", "Zoë Ångström", "Finn Kowalski", "Eve Adams", "Chloé Martin", "Bob Stone", "Ada Lovelace"],
    unsubscribed: ["Dan Brown"],
    searchAn: ["Gus Grant", "Dan Brown"],
    page2: ["Eve Adams", "Dan Brown", "Chloé Martin"],
    total: 8
  },
  async (backend) => {
    const { g } = await site(backend);
    const names = (rows: Member[]) => rows.map((m) => m.name ?? m.email);
    const allMembers = all();
    return {
      vipOrBetaNotFree: names(await membersOrder(g, await memberFilter(g, "label:[vip,beta]+status:-free")).list()),
      subscribed: names(await membersOrder(g, await memberFilter(g, "subscribed:true")).list()),
      unsubscribed: names(await membersOrder(g, await memberFilter(g, "subscribed:false")).list()),
      searchAn: names(await membersOrder(g, or(includesText("name", "AN", { caseInsensitive: true }), includesText("email", "AN", { caseInsensitive: true }))).list()),
      page2: names(await membersOrder(g, allMembers).slice(3, 6).list()),
      total: await g.members.all().count()
    };
  }
);

// GAP · `order=email_open_rate asc` → Member.orderRawQuery: `email_open_rate IS NOT NULL DESC,
// email_open_rate ASC` (members never sent enough tracked email have NULL and go last either way). The
// library orders NULL first ascending and last descending (fixed, matching MySQL) — no NULLS LAST and no
// ORDER BY expression. DESC needs nothing; ASC is pinned as two queries (non-null ascending, then the nulls).
ghCase(
  "GAP members order email_open_rate ASC NULLS LAST — DESC native, ASC as two queries (natural ASC puts NULLs first)",
  {
    desc: ["Ada Lovelace", "Eve Adams", "Dan Brown", "Gus Grant", "Zoë Ångström", "Finn Kowalski", "Chloé Martin", "Bob Stone"],
    ascNatural: ["Gus Grant", "Zoë Ångström", "Finn Kowalski", "Chloé Martin", "Bob Stone", "Dan Brown", "Eve Adams", "Ada Lovelace"],
    ascGhost: ["Dan Brown", "Eve Adams", "Ada Lovelace", "Gus Grant", "Zoë Ångström", "Finn Kowalski", "Chloé Martin", "Bob Stone"]
  },
  async (backend) => {
    const { g } = await site(backend);
    const names = (rows: Member[]) => rows.map((m) => m.name!);
    const desc = names(await g.members.all().sort("email_open_rate", true).sort("uuid", true).list());
    const ascNatural = names(await g.members.all().sort("email_open_rate").sort("uuid", true).list());
    const ascGhost = [
      ...names(await g.members.all().filter(isNotNull("email_open_rate")).sort("email_open_rate").sort("uuid", true).list()),
      ...names(await g.members.all().filter(isNull("email_open_rate")).sort("uuid", true).list())
    ];
    return { desc, ascNatural, ascGhost };
  }
);

// SUPPORTED · MemberRepository.bulkEdit (`addLabel` / `unsubscribe` / `removeLabel` over a filter): resolve the
// filter to ids, sort them, and per chunk of BULK_EDIT_CHUNK_SIZE run a transaction — addLabel reads the
// existing (member,label) pivots and inserts only the missing ones (successful = added + already had it);
// unsubscribe deletes members_newsletters rows of one newsletter; removeLabel deletes the label's pivots.
// Chunk size 2 here so the chunking actually happens.
ghCase(
  "SUPPORTED members bulkEdit — addLabel/unsubscribe/removeLabel over NQL filters, chunked transactions",
  {
    addLabel: { successful: 3, added: 2 },
    unsubscribed: 4,
    removedLabels: 2,
    vip: ["ada@example.com", "chloe@example.com", "eve@example.com", "zoe@example.org"],
    weekly: ["bob@example.com", "gus@example.org"],
    beta: ["eve@example.com"],
    chloeLabels: ["Import 2024-02", "VIP"]
  },
  async (backend) => {
    const { orm, g } = await site(backend);
    const CHUNK = 2;
    const select = async (nql: string) => (await g.members.all().filter(await memberFilter(g, nql)).listUuids()).sort(byCode);
    const chunks = <T>(xs: T[]) => Array.from({ length: Math.ceil(xs.length / CHUNK) }, (_, i) => xs.slice(i * CHUNK, i * CHUNK + CHUNK));
    let successful = 0;
    let added = 0;
    for (const chunk of chunks(await select("label:beta"))) {
      await orm.transaction(async () => {
        const have = new Set((await g.membersLabels.all().filter(and(eq("label_id", ID.vip), inList("member_id", chunk))).list()).map((r) => r.member_id));
        for (const id of chunk) if (!have.has(id)) g.membersLabels.save(g.membersLabels.createInstance({ member_id: id, label_id: ID.vip }));
        added += chunk.length - have.size;
        successful += chunk.length;
      });
    }
    let unsubscribed = 0;
    for (const chunk of chunks(await select("label:vip"))) {
      await orm.transaction(async () => {
        const rows = await g.membersNewsletters.all().filter(and(eq("newsletter_id", ID.weekly), inList("member_id", chunk))).list();
        for (const row of rows) g.membersNewsletters.remove(row);
        unsubscribed += rows.length;
      });
    }
    let removedLabels = 0;
    for (const chunk of chunks(await select("status:free"))) {
      await orm.transaction(async () => {
        const rows = await g.membersLabels.all().filter(and(eq("label_id", ID.beta), inList("member_id", chunk))).list();
        for (const row of rows) g.membersLabels.remove(row);
        removedLabels += rows.length;
      });
    }
    const emails = async (nql: string) => (await g.members.getMany(await select(nql))).map((m) => m.email).sort(byCode);
    const weeklyIds = (await g.membersNewsletters.all().filter(eq("newsletter_id", ID.weekly)).select({ member_id: true })).map((r) => r.member_id);
    return {
      addLabel: { successful, added },
      unsubscribed,
      removedLabels,
      vip: await emails("label:vip"),
      weekly: (await g.members.getMany(weeklyIds)).map((m) => m.email).sort(byCode),
      beta: await emails("label:beta"),
      chloeLabels: await memberLabels(g, ID.chloe)
    };
  }
);

// SUPPORTED · MemberRepository.destroy({ cancelStripeSubscriptions: true }): each non-canceled Stripe
// subscription is `_StripeCustomerSubscription.upsert({ status, mrr: 0 }, { subscription_id })` (an upsert
// keyed on the unique subscription_id) and gets a paid-subscription event with `mrr_delta: -mrr`; then the
// member row is destroyed in a transaction and the schema's ON DELETE rules do the rest — cascade
// members_labels, members_newsletters, members_stripe_customers (→ their subscriptions by customer_id),
// members_paid_subscription_events; SET NULL comments.member_id. No FK cascades in the library, so the port
// queues those deletes/updates itself inside the transaction. MRR then drops the member's revenue AND its
// history (the events cascade too), exactly as Ghost's stats do.
ghCase(
  "SUPPORTED member destroy — cancel subscriptions (upsert by subscription_id, negative mrr_delta), cascade + SET NULL in a transaction, MRR after",
  {
    leftovers: { labels: 0, newsletters: 0, customers: 0, subscriptions: 0, events: 0 },
    commentsByAda: [["c1", null], ["c6", null]],
    mrr: [{ currency: "eur", mrr: 416 }],
    history: [{ date: "2024-03-31", mrr: 0, currency: "eur" }, { date: "2024-04-01", mrr: 416, currency: "eur" }]
  },
  async (backend) => {
    const { orm, g } = await site(backend);
    const customers = await g.stripeCustomers.all().filter(eq("member_id", ID.ada)).list();
    const subs = await g.subscriptions.all().filter(inList("customer_id", customers.map((c) => c.customer_id))).list();
    for (const sub of subs.filter((s) => s.status !== "canceled")) {
      await g.subscriptions.upsert(eq("subscription_id", sub.subscription_id), { set: { status: "canceled", mrr: 0 } });
      g.paidSubscriptionEvents.save(g.paidSubscriptionEvents.createInstance({ member_id: ID.ada, source: "stripe", subscription_id: sub.uuid, from_plan: sub.plan_id, currency: sub.plan_currency, mrr_delta: -sub.mrr, created_at: NOW }));
      await g.paidSubscriptionEvents.persist();
    }
    await orm.transaction(async () => {
      // ON DELETE CASCADE / SET NULL, done by the application
      for (const row of await g.membersLabels.all().filter(eq("member_id", ID.ada)).list()) g.membersLabels.remove(row);
      for (const row of await g.membersNewsletters.all().filter(eq("member_id", ID.ada)).list()) g.membersNewsletters.remove(row);
      for (const row of await g.subscriptions.all().filter(inList("customer_id", customers.map((c) => c.customer_id))).list()) g.subscriptions.remove(row);
      for (const row of customers) g.stripeCustomers.remove(row);
      for (const row of await g.paidSubscriptionEvents.all().filter(eq("member_id", ID.ada)).list()) g.paidSubscriptionEvents.remove(row);
      for (const comment of await g.comments.all().filter(eq("member_id", ID.ada)).list()) {
        const { member_id: _gone, ...rest } = comment;
        g.comments.save(rest as typeof comment);
      }
      g.members.remove((await g.members.get(ID.ada))!);
    });
    const ofAda = eq("member_id", ID.ada);
    return {
      leftovers: {
        labels: await g.membersLabels.all().filter(ofAda).count(),
        newsletters: await g.membersNewsletters.all().filter(ofAda).count(),
        customers: await g.stripeCustomers.all().filter(ofAda).count(),
        subscriptions: await g.subscriptions.all().filter(eq("customer_id", "cus_ada")).count(),
        events: await g.paidSubscriptionEvents.all().filter(ofAda).count()
      },
      commentsByAda: (await g.comments.getMany([ID.c1, ID.c6])).map((c) => [label(c.uuid), c.member_id ?? null]),
      mrr: await getCurrentMrr(g),
      history: (await getMrrHistory(g, at("2024-01-01T00:00:00Z"), "2024-06-15")).data
    };
  }
);

/** The Stripe subscription a webhook describes (SubscriptionDescription, linked-subscription.ts). */
interface Description {
  id: string;
  customerId: string;
  status: string;
  cancelAtPeriodEnd: boolean;
  price: { id: string; interval: "month" | "year"; amount: number; currency: string; nickname: string };
  discount: Discount | null;
  startDate: Date;
  currentPeriodEnd: Date;
}

/**
 * MemberRepository.linkSubscription (in `_Member.transaction`): the member and its customer must exist; the
 * row is subscriptionRow(description) — mrr = getMRR(...) — added or edited by the unique subscription_id; a
 * new one records a `created` paid-subscription event with mrr_delta = mrr; a change of mrr/plan/status/
 * cancel flag records an event typed by getStatus() (`canceled` when cancel_at_period_end) with the delta;
 * and the member becomes `paid` while a subscription is active.
 */
async function linkSubscription(orm: RepositoryManager, g: GhostModels, memberId: string, d: Description, now: Date) {
  return orm.transaction(async (tx) => {
    const members = tx.repository<GhostModels["members"]>("gh_members");
    const customers = tx.repository<GhostModels["stripeCustomers"]>("gh_members_stripe_customers");
    const subs = tx.repository<GhostModels["subscriptions"]>("gh_members_stripe_customers_subscriptions");
    const events = tx.repository<GhostModels["paidSubscriptionEvents"]>("gh_members_paid_subscription_events");
    const member = await members.get(memberId);
    if (!member) throw new Error("NotFound: member");
    const [customer] = await customers.all().filter(and(eq("member_id", memberId), eq("customer_id", d.customerId))).list();
    if (!customer) throw new Error("NotFound: subscription customer");
    const [existing] = await subs.all().filter(eq("subscription_id", d.id)).list();
    const row = {
      customer_id: d.customerId,
      subscription_id: d.id,
      status: d.status,
      cancel_at_period_end: d.cancelAtPeriodEnd,
      current_period_end: d.currentPeriodEnd,
      start_date: d.startDate,
      stripe_price_id: d.price.id,
      plan_id: d.price.id,
      plan_nickname: d.price.nickname,
      plan_interval: d.price.interval,
      plan_amount: d.price.amount,
      plan_currency: d.price.currency,
      mrr: getMRR({ interval: d.price.interval, amount: d.price.amount, status: d.status, canceled: d.cancelAtPeriodEnd, discount: d.discount })!,
      updated_at: now
    };
    const statusOf = (s: { status: string; cancel_at_period_end: boolean }) =>
      s.status === "canceled" ? "expired" : s.cancel_at_period_end ? "canceled" : ["active", "trialing", "unpaid", "past_due"].includes(s.status) ? "active" : "inactive";
    if (existing) {
      subs.save({ ...existing, ...row });
      if (existing.mrr !== row.mrr || existing.plan_id !== row.plan_id || existing.status !== row.status || existing.cancel_at_period_end !== row.cancel_at_period_end) {
        const [from, to] = [statusOf(existing), statusOf(row)];
        const type = from === to ? "updated" : from === "canceled" && to === "active" ? "reactivated" : to;
        events.save(events.createInstance({ member_id: memberId, source: "stripe", type, subscription_id: existing.uuid, from_plan: existing.plan_id, to_plan: row.plan_id, currency: row.plan_currency, mrr_delta: row.mrr - existing.mrr, created_at: now }));
      }
    } else {
      const created = subs.createInstance({ ...row, created_at: now });
      subs.save(created);
      events.save(events.createInstance({ member_id: memberId, source: "stripe", type: "created", subscription_id: created.uuid, to_plan: row.plan_id, currency: row.plan_currency, mrr_delta: row.mrr, created_at: now }));
    }
    if (["active", "trialing", "unpaid", "past_due"].includes(d.status) && member.status !== "paid") members.save({ ...member, status: "paid", updated_at: now });
  });
}

// SUPPORTED · Stripe webhook → linkSubscription for Bob: a yearly $60.00 price with a forever 25% coupon —
// getMRR: round(6000 × 75 / 100) = 4500, floor(4500 / 12) = 375 cents/month — then the same subscription set
// to cancel at period end (mrr 0, a `canceled` event of −375). Money is integer minor units end to end, the
// writes go through the transaction scope's repositories (`tx.repository(...)`, interactive on SQL).
ghCase(
  "SUPPORTED linkSubscription — getMRR in integer cents (yearly ÷12, forever percent coupon), add-or-edit by subscription_id, mrr_delta events, member → paid",
  {
    afterLink: { mrr: [{ currency: "eur", mrr: 416 }, { currency: "usd", mrr: 875 }], status: "paid" },
    subscription: ["active", true, 0, 6000, "year", "usd"],
    events: [["created", 375], ["canceled", -375]],
    status: "paid",
    mrr: [{ currency: "eur", mrr: 416 }, { currency: "usd", mrr: 500 }]
  },
  async (backend) => {
    const { orm, g } = await site(backend);
    g.stripeCustomers.save(g.stripeCustomers.createInstance({ member_id: ID.bob, customer_id: "cus_bob", email: "bob@example.com", created_at: NOW }));
    await g.stripeCustomers.persist();
    const d: Description = {
      id: "sub_bob",
      customerId: "cus_bob",
      status: "active",
      cancelAtPeriodEnd: false,
      price: { id: "price_usd_6000_y", interval: "year", amount: 6000, currency: "usd", nickname: "Yearly" },
      discount: { forever: true, end: null, off: { type: "percent", percent: 25 } },
      startDate: NOW,
      currentPeriodEnd: new Date(ms(NOW) + 365 * 86_400_000)
    };
    await linkSubscription(orm, g, ID.bob, d, NOW);
    // Read back through a NEW manager: the outer `g.members` still holds Bob's pre-transaction instance in its
    // identity map, so `g.members.get(ID.bob)` would say "free" — and saving that instance would undo the
    // transaction's write (BUG ghost-6 in bugs.test.ts).
    const reader = async () => (await open(backend)).g;
    const afterLink = { mrr: await getCurrentMrr(g), status: (await (await reader()).members.get(ID.bob))!.status };
    await linkSubscription(orm, g, ID.bob, { ...d, cancelAtPeriodEnd: true }, new Date(ms(NOW) + MINUTE));
    const [sub] = await g.subscriptions.all().filter(eq("subscription_id", "sub_bob")).list();
    const events = await g.paidSubscriptionEvents.all().filter(eq("member_id", ID.bob)).sort("created_at").list();
    return {
      afterLink,
      subscription: [sub!.status, sub!.cancel_at_period_end, sub!.mrr, sub!.plan_amount, sub!.plan_interval, sub!.plan_currency],
      events: events.map((e) => [e.type, e.mrr_delta]),
      status: (await (await reader()).members.get(ID.bob))!.status,
      mrr: await getCurrentMrr(g)
    };
  }
);

// SUPPORTED · MrrStatsService.getCurrentMrr (`SUM(mrr) GROUP BY plan_currency ORDER BY currency`, a usd
// placeholder when empty) and getHistory (`SUM(mrr_delta) … WHERE created_at >= :from GROUP BY
// CAST(DATE(created_at) AS CHAR), currency`, walked backwards from the totals) — `groupBy` + `groupByMany`
// with a UTC `dateToString` day key, signed integer deltas summed exactly on every engine.
ghCase(
  "SUPPORTED MRR stats — SUM(mrr) GROUP BY currency + daily signed mrr_delta history (groupByMany on a date bucket)",
  {
    totals: [{ currency: "eur", mrr: 416 }, { currency: "usd", mrr: 500 }],
    history: [
      { date: "2024-01-09", mrr: 0, currency: "eur" },
      { date: "2024-01-09", mrr: 0, currency: "usd" },
      { date: "2024-01-10", mrr: 700, currency: "usd" },
      { date: "2024-03-01", mrr: 500, currency: "usd" },
      { date: "2024-04-01", mrr: 416, currency: "eur" }
    ],
    historyFromMarch15: [
      { date: "2024-03-31", mrr: 0, currency: "eur" },
      { date: "2024-03-31", mrr: 500, currency: "usd" },
      { date: "2024-04-01", mrr: 416, currency: "eur" }
    ],
    planAmountTotal: 6200,
    emptyPlaceholder: [{ currency: "usd", mrr: 0 }]
  },
  async (backend) => {
    const { g } = await site(backend);
    const totals = await getCurrentMrr(g);
    const history = (await getMrrHistory(g, at("2024-01-01T00:00:00Z"), "2024-06-15")).data;
    const historyFromMarch15 = (await getMrrHistory(g, at("2024-03-15T00:00:00Z"), "2024-06-15")).data;
    const { planAmountTotal } = await g.subscriptions.all().aggregate((a) => ({ planAmountTotal: a.sum("plan_amount") }));
    for (const sub of await g.subscriptions.all().list()) g.subscriptions.remove(sub);
    await g.subscriptions.persist();
    return { totals, history, historyFromMarch15, planAmountTotal, emptyPlaceholder: await getCurrentMrr(g) };
  }
);

// SUPPORTED · offers (models/offer.js + offers service): the Offers list filters `status:active` (the `active`
// boolean), lookup by the unique `code`, discounts in integer minor units or percent, `stripe_coupon_id`
// UNIQUE but NULL for trial offers (two trials without a coupon must coexist — NULLs/absent values are
// distinct on every engine), and redemption counts (from subscriptions.offer_id — offer_redemptions itself is
// outside the slice).
ghCase(
  "SUPPORTED offers — active filter, unique code lookup, money/percent display, nullable unique coupon id, redemption counts",
  {
    active: ["spring24", "trial7"],
    lookup: "Spring sale",
    display: { bf23: "$3.00 off", spring24: "20% off", trial7: "7 days free" },
    redemptions: [["Spring sale", 1]],
    duplicateCode: "rejected",
    secondTrialWithoutCoupon: "accepted"
  },
  async (backend) => {
    const { g } = await site(backend);
    const active = (await g.offers.all().filter(eq("active", true)).sort("created_at").sort("uuid").list()).map((o) => o.code);
    const [found] = await g.offers.all().filter(eq("code", "spring24")).list();
    const display = Object.fromEntries(
      (await g.offers.all().sort("code").list()).map((o) => [
        o.code,
        o.discount_type === "percent" ? `${o.discount_amount}% off` : o.discount_type === "amount" ? `$${(o.discount_amount / 100).toFixed(2)} off` : `${o.discount_amount} days free`
      ])
    );
    const counts = await g.subscriptions.all().filter(isNotNull("offer_id")).groupBy("offer_id", (a) => ({ n: a.count() }));
    const offerNames = new Map((await g.offers.all().list()).map((o) => [o.uuid, o.name]));
    const duplicateCode = await outcome(async () => {
      g.offers.save(g.offers.createInstance({ name: "Spring again", code: "spring24", interval: "month", discount_type: "percent", discount_amount: 10, duration: "once", created_at: NOW }));
      await g.offers.persist();
    });
    const secondTrialWithoutCoupon = await outcome(async () => {
      g.offers.save(g.offers.createInstance({ name: "Free fortnight", code: "trial14", interval: "month", discount_type: "trial", discount_amount: 14, duration: "trial", created_at: NOW }));
      await g.offers.persist();
    });
    return {
      active,
      lookup: found?.name,
      display,
      redemptions: counts.map((c) => [offerNames.get(String(c.key)), c.n]),
      duplicateCode,
      secondTrialWithoutCoupon
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// newsletters + email — models/newsletter.js, services/email-service, services/email-analytics
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED · Newsletter.getNextAvailableSortOrder (`filter: status:active, order: sort_order DESC, limit 1`
// → +1), the newsletters browse order (`sort_order ASC, created_at ASC, id ASC`), a member's newsletters
// ordered by the TARGET's sort_order (Member#newsletters `orderBy('newsletters.sort_order')` — pivot ids +
// a sorted target query), unique names, and getSubscribeOnSignupNewsletters.
ghCase(
  "SUPPORTED newsletters — next sort_order, browse order with ties, member newsletters by newsletters.sort_order, signup defaults",
  {
    next: 2,
    order: ["weekly", "premium", "old-digest", "podcast-digest"],
    finn: ["premium", "old-digest"],
    duplicateName: "rejected",
    onSignup: ["weekly", "podcast-digest"]
  },
  async (backend) => {
    const { g } = await site(backend);
    const [last] = await g.newsletters.all().filter(eq("status", "active")).sort("sort_order", true).slice(0, 1).list();
    const next = last ? last.sort_order + 1 : 0;
    const slug = await generateSlug("Podcast digest", "newsletter", async (s) => (await g.newsletters.all().filter(eq("slug", s)).count()) > 0);
    const created = g.newsletters.createInstance({ name: "Podcast digest", slug, sort_order: next, created_at: NOW });
    g.newsletters.save({ ...created, ghost_uuid: uuidFor(created.uuid) });
    await g.newsletters.persist();
    const duplicateName = await outcome(async () => {
      const dup = g.newsletters.createInstance({ name: "Weekly", slug: "weekly-2", created_at: NOW });
      g.newsletters.save({ ...dup, ghost_uuid: uuidFor(dup.uuid) });
      await g.newsletters.persist();
    });
    const order = (await g.newsletters.all().sort("sort_order").sort("created_at").sort("uuid").list()).map((n) => n.slug);
    const onSignup = (await g.newsletters.all().filter(and(eq("status", "active"), eq("subscribe_on_signup", true), eq("visibility", "members"))).sort("sort_order").list()).map((n) => n.slug);
    return { next, order, finn: await memberNewsletters(g, ID.finn), duplicateName, onSignup };
  }
);

// SUPPORTED · sending a newsletter (BatchSendingService): the audience per segment is
// EmailSegmenter.getMemberFilterForSegment — `newsletters.id:<n>+email_disabled:0+<recipient_filter>
// [+status:-free for a paid newsletter][+<segment>]` — plus `id:<'email.id'` ("members who join after the
// email was created don't receive it": an ObjectId string comparison that relies on ids being time-ordered),
// ordered `id DESC` and de-duplicated (selectPreparationCandidates). Each page of up to the provider's
// maximum becomes createBatch (an email_batches row + its email_recipients rows, one transaction);
// #lockBatch is updateStatusLock (`SELECT … FOR UPDATE`, set `submitting` only from pending/failed) — a
// guarded patch; #markBatchProcessed is `EmailRecipient.where({ batch_id }).save({ processed_at })` —
// patchWhere; getBatchMembers reads a batch's recipients back.
ghCase(
  "SUPPORTED email batching — segment audience (semi-joins, id < email.id ObjectId order, id DESC), batches+recipients in a transaction, status lock, processed_at",
  {
    weeklyAudience: ["zoe@example.org", "eve@example.com", "bob@example.com", "ada@example.com"],
    premiumVipAudience: ["eve@example.com", "ada@example.com"],
    batches: [
      ["weekly", null, 3, "submitted"],
      ["weekly", null, 1, "submitting"],
      ["premium", "status:-free", 2, "pending"]
    ],
    locks: { first: "submitting", again: null, retryFailed: "submitting" },
    processed: 3,
    b1Members: [["bob@example.com", "Bob Stone"], ["eve@example.com", "Eve Adams"], ["zoe@example.org", "Zoë Ångström"]],
    emailCounts: [4, 2]
  },
  async (backend) => {
    const { orm, g } = await site(backend);
    const BATCH_SIZE = 3; // MailgunEmailProvider.getMaximumRecipients() is 1000
    const mint = objectIds(NOW, 0xb000);
    const emailAt = at("2024-06-01T00:00:00Z");
    const e1 = g.emails.createInstance({ uuid: objectId(emailAt, 0xe1), post_id: ID.quarterly, recipient_filter: "all", newsletter_id: ID.weekly, submitted_at: emailAt, created_at: emailAt });
    const e2 = g.emails.createInstance({ uuid: objectId(emailAt, 0xe2), post_id: ID.membersOnly, recipient_filter: "label:vip", newsletter_id: ID.premium, submitted_at: emailAt, created_at: emailAt });
    g.emails.save(e1).save(e2);
    await g.emails.persist();
    const plan: Array<{ email: typeof e1; segments: Array<string | null> }> = [
      { email: e1, segments: [null] },
      { email: e2, segments: ["status:-free"] }
    ];
    const audiences: string[][] = [];
    const batchIds: string[] = [];
    for (const { email, segments } of plan) {
      const newsletter = (await g.newsletters.get(email.newsletter_id!))!;
      let total = 0;
      for (const segment of segments) {
        const ids = await selectAudience(g, email, newsletter, segment);
        const members = await g.members.getMany(ids);
        audiences.push(members.map((m) => m.email));
        for (let i = 0; i < members.length; i += BATCH_SIZE) {
          const batchId = mint();
          batchIds.push(batchId);
          await orm.transaction(async () => queueBatch(g, email, segment, members.slice(i, i + BATCH_SIZE), batchId, mint, NOW));
        }
        total += members.length;
      }
      await g.emails.patch(email.uuid, { email_count: total });
    }
    const [b1, b2] = batchIds as [string, string];
    const first = (await updateStatusLock(g, b1, "submitting", ["pending", "failed"], NOW))?.status ?? null;
    const again = (await updateStatusLock(g, b1, "submitting", ["pending", "failed"], NOW))?.status ?? null;
    await g.emailBatches.patch(b1, { status: "submitted" });
    await updateStatusLock(g, b2, "submitting", ["pending", "failed"], NOW);
    await g.emailBatches.patch(b2, { status: "failed" });
    const retryFailed = (await updateStatusLock(g, b2, "submitting", ["pending", "failed"], NOW))?.status ?? null;
    const processed = await g.emailRecipients.patchWhere(eq("batch_id", b1), { processed_at: NOW });
    const newsletterOf = new Map([[e1.uuid, "weekly"], [e2.uuid, "premium"]]);
    const batches = (await g.emailBatches.getMany(batchIds)).map((b) => [newsletterOf.get(b.email_id), b.member_segment ?? null, b.recipient_count, b.status]);
    const b1Members = (await g.emailRecipients.all().filter(eq("batch_id", b1)).list())
      .map((r) => [r.member_email, r.member_name ?? null])
      .sort((a, b) => byCode(a[0]!, b[0]!));
    const emailCounts = (await g.emails.getMany([e1.uuid, e2.uuid])).map((e) => e.email_count);
    return { weeklyAudience: audiences[0], premiumVipAudience: audiences[1], batches, locks: { first, again, retryFailed }, processed, b1Members, emailCounts };
  }
);

// SUPPORTED · email analytics (newsletter-email-event-storage.js + email-analytics/lib/queries.ts):
// handleDelivered/handleOpened/handlePermanentFailed are `UPDATE email_recipients SET x_at = ? WHERE id = ?
// AND x_at IS NULL` (out-of-order protection: the first timestamp wins, rowCount 0 for the repeat) — a
// guarded patch; aggregateEmailStats counts `delivered_at/failed_at/opened_at IS NOT NULL` per email;
// aggregateMemberStatsBatch is `COUNT(*)`, `SUM(CASE WHEN opened_at IS NOT NULL …)` and `SUM(CASE WHEN
// emails.track_opens …)` GROUP BY member_id over email_recipients ⋈ emails, then one `UPDATE members SET
// … = CASE id WHEN … END` — here: the join becomes a semi-join (tracked email ids), each CASE sum a filtered
// `groupBy` count, the CASE-per-id update one patch per member (NULL rate → `unset()`); the open rate needs
// ≥ 5 tracked emails. The suppression handler sets `email_disabled: true` —
// written here with save(); the natural `patch()` of a boolean throws on SQLite (BUG ghost-5).
ghCase(
  "SUPPORTED email analytics — first-event-wins guarded patches, per-email counts, per-member stats batch (semi-join + conditional sums), suppression",
  {
    eventRows: [1, 1, 1, 1, 0, 1, 0],
    emailStats: { delivered_count: 2, failed_count: 1, opened_count: 2 },
    members: { ada: [6, 3, 60], bob: [3, 1, null], dan: [0, 0, null], zoe: [1, 0, null] },
    zoeDisabled: true
  },
  async (backend) => {
    const { g } = await site(backend);
    const day = (n: number) => at(`2024-05-0${n}T00:00:00Z`);
    const emails = [1, 2, 3, 4, 5, 6].map((n) =>
      g.emails.createInstance({ uuid: objectId(day(n), 0xee), post_id: objectId(day(n), 0xf0), track_opens: n !== 6, recipient_filter: "all", submitted_at: day(n), created_at: day(n) })
    );
    for (const e of emails) g.emails.save(e);
    const [t1, t2, t3, t4, t5, u1] = emails;
    const rec = (email: { uuid: string }, member: string, extra: { opened_at?: Date; delivered_at?: Date } = {}) => {
      const row = g.emailRecipients.createInstance({ email_id: email.uuid, member_id: member, batch_id: "batch", member_uuid: uuidFor(member), member_email: member, ...extra });
      g.emailRecipients.save(row);
      return row.uuid;
    };
    const t1Ada = rec(t1!, ID.ada);
    const t1Bob = rec(t1!, ID.bob);
    const t1Zoe = rec(t1!, ID.zoe);
    for (const e of [t2!, t3!]) rec(e, ID.ada, { delivered_at: e.created_at, opened_at: e.created_at });
    for (const e of [t4!, t5!, u1!]) rec(e, ID.ada, { delivered_at: e.created_at });
    for (const e of [t2!, t3!]) rec(e, ID.bob, { delivered_at: e.created_at });
    await g.emailRecipients.persist();

    const firstWins = async (id: string, column: "delivered_at" | "opened_at" | "failed_at", when: Date) =>
      (await g.emailRecipients.patch(id, { [column]: when } as Partial<Record<typeof column, Date>>, { where: isNull(column) })) ? 1 : 0;
    const t = (h: number) => new Date(ms(day(1)) + h * 3_600_000);
    const eventRows = [
      await firstWins(t1Ada, "delivered_at", t(1)),
      await firstWins(t1Bob, "delivered_at", t(1)),
      await firstWins(t1Ada, "opened_at", t(2)),
      await firstWins(t1Bob, "opened_at", t(3)),
      await firstWins(t1Ada, "delivered_at", t(0)), // an earlier delivered event arriving late: ignored
      await firstWins(t1Zoe, "failed_at", t(1)),
      await firstWins(t1Zoe, "failed_at", t(2))
    ];

    // aggregateEmailStats(t1)
    const countWhere = (column: "delivered_at" | "failed_at" | "opened_at") => g.emailRecipients.all().filter(and(eq("email_id", t1!.uuid), isNotNull(column))).count();
    const stats = { delivered_count: await countWhere("delivered_at"), failed_count: await countWhere("failed_at"), opened_count: await countWhere("opened_at") };
    await g.emails.patch(t1!.uuid, stats);
    const emailStats = await g.emails.get(t1!.uuid).then((e) => ({ delivered_count: e!.delivered_count, failed_count: e!.failed_count, opened_count: e!.opened_count }));

    // aggregateMemberStatsBatch([ada, bob, dan, zoe])
    const memberIds = [ID.ada, ID.bob, ID.dan, ID.zoe];
    const tracked = await g.emails.all().filter(eq("track_opens", true)).listUuids();
    const counts = new Map((await g.emailRecipients.all().filter(inList("member_id", memberIds)).groupBy("member_id", (a) => ({ email_count: a.count() }))).map((r) => [r.key, r.email_count]));
    // SUM(CASE WHEN opened_at IS NOT NULL THEN 1 ELSE 0 END) as `a.sum(cond(cmp(field("opened_at"), ">", 0), 1, 0))`
    // is right on every pushed-down engine but 0 on the reference and IndexedDB (BUG ghost-7), so the opened
    // count is a second, filtered groupBy.
    const opened = new Map((await g.emailRecipients.all().filter(and(inList("member_id", memberIds), isNotNull("opened_at"))).groupBy("member_id", (a) => ({ n: a.count() }))).map((r) => [r.key, r.n]));
    const trackedCounts = new Map((await g.emailRecipients.all().filter(and(inList("member_id", memberIds), inList("email_id", tracked))).groupBy("member_id", (a) => ({ n: a.count() }))).map((r) => [r.key, r.n]));
    for (const id of memberIds) {
      const trackedN = trackedCounts.get(id) ?? 0;
      const openedN = opened.get(id) ?? 0;
      const rate = trackedN >= 5 ? Math.round((openedN / trackedN) * 100) : null;
      await g.members.patch(id, { email_count: counts.get(id) ?? 0, email_opened_count: openedN, email_open_rate: rate === null ? unset() : rate });
    }
    // EmailSuppressedEvent → memberRepository.update({ email_disabled: true })
    const zoe = (await g.members.get(ID.zoe))!;
    g.members.save({ ...zoe, email_disabled: true });
    await g.members.persist();

    const fresh = await open(backend);
    const stat = async (id: string) => {
      const m = (await fresh.g.members.get(id))!;
      return [m.email_count, m.email_opened_count, m.email_open_rate ?? null];
    };
    return {
      eventRows,
      emailStats,
      members: { ada: await stat(ID.ada), bob: await stat(ID.bob), dan: await stat(ID.dan), zoe: await stat(ID.zoe) },
      zoeDisabled: (await fresh.g.members.get(ID.zoe))!.email_disabled
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// comments — models/comment.js, services/comments
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * getDisplayableCommentIdsQuery's `WITH RECURSIVE displayable_comment_paths`: every comment whose status is
 * not excluded, plus every comment on the path from one of those up through `in_reply_to_id` (else
 * `parent_id`) — so a deleted/hidden comment stays as a tombstone while a visible reply hangs off it. No
 * recursive query in the library: walk up one level per query.
 */
async function displayableCommentIds(g: GhostModels, postId: string, excluded: string[]): Promise<string[]> {
  const visible = await g.comments.all().filter(and(eq("post_id", postId), notInList("status", excluded))).list();
  const found = new Set(visible.map((c) => c.uuid));
  let frontier = visible;
  while (frontier.length) {
    const up = unique(frontier.map((c) => c.in_reply_to_id ?? c.parent_id).filter((id): id is string => !!id && !found.has(id)));
    if (!up.length) break;
    frontier = await g.comments.all().filter(and(inList("uuid", up), eq("post_id", postId))).list();
    for (const c of frontier) found.add(c.uuid);
  }
  return [...found];
}

// GAP · the comments thread (comment.js): the displayable set is a WITH RECURSIVE CTE (tombstones kept when a
// visible descendant needs them) — pinned as a level-per-query walk; `count__replies` (`COUNT(r.id) WHERE
// r.parent_id = comments.id AND r.status NOT IN (…)`) and `count__direct_replies` (parent_id with
// in_reply_to_id NULL + in_reply_to_id) are SUPPORTED as `groupBy` over a `notInList`; top-level order with
// `pinnedFirst` for members is `CASE WHEN status = 'published' THEN pinned_at END DESC, created_at DESC`
// (an ORDER BY expression — pinned as two queries) and replies load `created_at ASC`.
ghCase(
  "GAP comments thread — recursive displayable tombstones as a level walk, reply counts via groupBy, pinned-first CASE order as two queries",
  {
    displayable: ["c1", "c2", "c3", "c5", "c6", "c8"],
    displayableAdmin: ["c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8"],
    topLevel: ["c8", "c5", "c1"],
    repliesOfC1: ["c2", "c3"],
    replies: { c1: 1, c5: 1, c8: 0 },
    repliesAdmin: { c1: 2, c5: 1, c8: 0 },
    directReplies: { c1: 0, c2: 1, c5: 1 }
  },
  async (backend) => {
    const { g } = await site(backend);
    const member = ["hidden", "deleted"];
    const admin = ["deleted"];
    const shown = await displayableCommentIds(g, ID.welcome, member);
    const shownAdmin = await displayableCommentIds(g, ID.welcome, admin);
    const top = and(inList("uuid", shown), isNull("parent_id"));
    const topLevel = [
      ...(await g.comments.all().filter(and(top, eq("status", "published"), isNotNull("pinned_at"))).sort("pinned_at", true).sort("created_at", true).list()),
      ...(await g.comments.all().filter(and(top, or(neq("status", "published"), isNull("pinned_at")))).sort("created_at", true).list())
    ];
    const repliesOfC1 = await g.comments.all().filter(and(inList("uuid", shown), eq("parent_id", ID.c1))).sort("created_at").sort("uuid").list();
    const replyCounts = async (excluded: string[], parents: string[]) => {
      const rows = await g.comments.all().filter(and(inList("parent_id", parents), notInList("status", excluded))).groupBy("parent_id", (a) => ({ n: a.count() }));
      const byParent = new Map(rows.map((r) => [r.key, r.n]));
      return Object.fromEntries(parents.map((p) => [label(p), byParent.get(p) ?? 0]));
    };
    const direct = async (ids: string[]) => {
      const viaParent = new Map((await g.comments.all().filter(and(inList("parent_id", ids), isNull("in_reply_to_id"), notInList("status", member))).groupBy("parent_id", (a) => ({ n: a.count() }))).map((r) => [r.key, r.n]));
      const viaReply = new Map((await g.comments.all().filter(and(inList("in_reply_to_id", ids), notInList("status", member))).groupBy("in_reply_to_id", (a) => ({ n: a.count() }))).map((r) => [r.key, r.n]));
      return Object.fromEntries(ids.map((id) => [label(id), (viaParent.get(id) ?? 0) + (viaReply.get(id) ?? 0)]));
    };
    return {
      displayable: shown.map(label).sort(byCode),
      displayableAdmin: shownAdmin.map(label).sort(byCode),
      topLevel: topLevel.map((c) => label(c.uuid)),
      repliesOfC1: repliesOfC1.map((c) => label(c.uuid)),
      replies: await replyCounts(member, [ID.c1, ID.c5, ID.c8]),
      repliesAdmin: await replyCounts(admin, [ID.c1, ID.c5, ID.c8]),
      directReplies: await direct([ID.c1, ID.c2, ID.c5])
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// schema conventions
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// GAP · nullable columns. Most of Ghost's dateTime/integer columns are `nullable: true` and Ghost writes NULL
// into them: the editor saves a draft with `published_at: null`, aggregateMemberStatsBatch writes
// `email_open_rate = NULL` under 5 tracked emails, `email_recipients.opened_at` starts NULL. `date()` and
// `integer()` refuse `null` (no `nullable` option). Workaround pinned (used throughout this fixture): leave
// the field absent for NULL and clear it with `unset()`; `isNull()` matches absent on every engine and
// `sort(desc)` puts absent last. The cost: the model type says `Date`/`number` where the value may be
// `undefined`, and `{ ...row, published_at: null }` — the shape Ghost's API hands around — can't be saved.
ghCase(
  "GAP nullable columns — published_at: null refused by date(); absent + unset() + isNull() is the workaround",
  { nullRefused: "rejected", unpublished: ["another-draft", "draft-ideas", "lexical-deep-dive"], stillNullAfterReload: true },
  async (backend) => {
    const { g } = await site(backend);
    const nullRefused = await outcome(async () => {
      g.posts.save(g.posts.createInstance({ title: "x", slug: "x", published_at: null as unknown as Date, created_at: NOW, updated_at: NOW }));
      await g.posts.persist();
    });
    await g.posts.patch(ID.lexical, { status: "draft", published_at: unset(), updated_at: NOW });
    const unpublished = (await g.posts.all().filter(and(eq("type", "post"), isNull("published_at"))).sort("slug").list()).map((p) => p.slug);
    const fresh = await open(backend);
    return { nullRefused, unpublished, stillNullAfterReload: (await fresh.g.posts.get(ID.lexical))!.published_at === undefined };
  }
);

// GAP · column naming. (1) Ghost has its own `uuid` columns (members.uuid UNIQUE — the key of every
// unsubscribe/preferences link and `email_recipients.member_uuid`; posts.uuid; newsletters.uuid) and the
// library's identity field is `uuid`. `define()` refuses a `uuid` property on every engine (BUG ghost-3: it
// used to break table creation on Postgres/MySQL and silently alias the identity elsewhere); the port renames
// the column `ghost_uuid`. (2) Ghost's audit columns are snake_case (`created_at`/`updated_at`), but
// `timestamps: true` only manages camelCase `createdAt`/`updatedAt` (not configurable), so the port declares
// them as plain `date()`s and the application stamps them on every save and patch.
ghCase(
  "GAP column naming — Ghost's own `uuid` column renamed ghost_uuid (unsubscribe link lookup), snake_case timestamps stamped by the app",
  { unsubscribeLookup: "zoe@example.org", recipientJoin: "Zoë Ångström", timestampFields: ["createdAt", "updatedAt"], snakeCaseManaged: false },
  async (backend) => {
    const { orm, g } = await site(backend);
    const [byUuid] = await g.members.all().filter(eq("ghost_uuid", uuidFor(ID.zoe))).list();
    g.emailRecipients.save(g.emailRecipients.createInstance({ email_id: "e", member_id: ID.zoe, batch_id: "b", member_uuid: byUuid!.ghost_uuid, member_email: byUuid!.email }));
    await g.emailRecipients.persist();
    const [recipient] = await g.emailRecipients.all().filter(eq("member_email", "zoe@example.org")).list();
    const [joined] = await g.members.all().filter(eq("ghost_uuid", recipient!.member_uuid)).list();
    const stamped = orm.define({ name: "gh_stamped", timestamps: true, properties: { note: text(), created_at: date() } });
    await orm.ready();
    const row = stamped.createInstance({ note: "x" });
    stamped.save(row);
    await stamped.persist();
    const reread = (await stamped.all().list())[0] as Record<string, unknown>;
    return {
      unsubscribeLookup: byUuid?.email,
      recipientJoin: joined?.name,
      timestampFields: Object.keys(reread).filter((k) => /^(created|updated)/i.test(k) && reread[k] instanceof Date).sort(),
      snakeCaseManaged: reread.created_at instanceof Date
    };
  }
);
