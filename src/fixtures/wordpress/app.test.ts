/**
 * WordPress core's queries, replayed on every engine (reference, SQLite, IndexedDB, pg-mem, Postgres,
 * MySQL 8, Mongo). Each case ports one real code path from wordpress-develop (file + function named
 * in its title/comment) against the models in models.ts and the site in seed.ts, and is labelled:
 *
 * - SUPPORTED — expressible with the public API; `onEveryEngine` holds every engine to the reference.
 * - GAP — not expressible (or only with a workaround). The test pins the workaround that DOES work
 *   (so the fixture still exercises the library) and the comment says what is missing and what the
 *   workaround costs. Implement the feature and the workaround can be replaced.
 *
 * Bugs found while porting live in bugs.test.ts (as `it.fails`). Where the natural modeling hit one of
 * them, the comment here points at it and the case uses the modeling that works.
 */
import { expect } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import type { Expression } from "../../expressions/Expression.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { integer, text } from "../../properties/factories.ts";
import {
  and,
  or,
  not,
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
  startsWith,
  includesText
} from "../../expressions/builders.ts";
import { field, year, month, dayOfMonth, cond, cmp } from "../../expressions/values.ts";
import { inc } from "../../repository/patch.ts";
import { useEngines, onEveryEngine } from "../../testing/engines.testutil.ts";
import { defineWordPressModels, type WordPressModels, type Post } from "./models.ts";
import { seedSite, NOW, local, gmt, serializeCaps } from "./seed.ts";

const engines = useEngines("wp_");

/**
 * One WordPress case on every engine. `expected` is what WordPress itself returns for the seeded site
 * (checked against the real query code by hand), so the reference is held to the application's
 * semantics and every engine to the reference.
 */
function wpCase(title: string, expected: unknown, scenario: (backend: Backend) => Promise<unknown>): void {
  onEveryEngine(engines, title, async (backend) => {
    const result = await scenario(backend);
    expect(result).toEqual(expected);
    return result;
  });
}

/** A fresh manager on `backend` with every model defined (one PHP request, in WordPress terms). */
async function open(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const wp = defineWordPressModels(orm);
  await orm.ready();
  return { orm, wp };
}

/** Define, seed, persist. */
async function site(backend: Backend) {
  const opened = await open(backend);
  seedSite(opened.wp);
  await opened.wp.posts.persist();
  return opened;
}

const ids = (rows: Array<{ ID: number }>) => rows.map((row) => row.ID);
const sortedIds = (rows: Array<{ ID: number }>) => ids(rows).sort((a, b) => a - b);
const numeric = (a: number, b: number) => a - b;
const ms = (date: Date) => date.getTime();

/** `$wpdb->get_col( "SELECT post_id FROM postmeta WHERE …" )` — the meta side of a semi-join. */
async function metaPostIds(wp: WordPressModels, where: Expression): Promise<number[]> {
  const rows = await wp.postmeta.all().filter(where).select({ post_id: true });
  return [...new Set(rows.map((row) => row.post_id))].sort(numeric);
}

/** `SELECT object_id FROM term_relationships WHERE term_taxonomy_id IN (…)`. */
async function objectIds(wp: WordPressModels, ttIds: number[]): Promise<number[]> {
  const rows = await wp.termRelationships.all().filter(inList("term_taxonomy_id", ttIds)).select({ object_id: true });
  return [...new Set(rows.map((row) => row.object_id))].sort(numeric);
}

const publishedPosts = and(eq("post_type", "post"), eq("post_status", "publish"));

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// options — wp-includes/option.php
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED · wp_load_alloptions(): "SELECT option_name, option_value FROM $wpdb->options WHERE autoload
// IN ( 'yes', 'on', 'auto-on', 'auto' )" (wp_autoload_values_to_autoload()).
wpCase(
  "SUPPORTED options: wp_load_alloptions() — autoload IN ('yes','on','auto-on','auto')",
  [
    ["active_plugins", "a:1:{i:0;s:19:\"akismet/akismet.php\";}"],
    ["blogdescription", "Just another WordPress site"],
    ["blogname", "My Blog"],
    ["cron", "a:0:{}"],
    ["gmt_offset", "1"],
    ["home", "https://example.org"],
    ["siteurl", "https://example.org"]
  ],
  async (backend) => {
    const { wp } = await site(backend);
    const rows = await wp.options.all().filter(inList("autoload", ["yes", "on", "auto-on", "auto"])).list();
    return rows.map((row) => [row.option_name, row.option_value]).sort();
  }
);

// SUPPORTED · add_option() writes "INSERT INTO options (option_name, option_value, autoload) VALUES (…)
// ON DUPLICATE KEY UPDATE option_name = VALUES(option_name), option_value = …, autoload = …"; update_option()
// updates by option_name. `upsert` keyed on the unique option_name is the same write; a plain second
// insert of an existing name is refused by the UNIQUE KEY option_name on every engine.
// (The uuid of an upserted row is NOT returned here: a uuid given in `setOnInsert` is dropped on SQLite and
// Mongo — BUG in bugs.test.ts — so this port lets the store mint it.)
wpCase(
  "SUPPORTED options: add_option/update_option — upsert on the unique option_name",
  {
    duplicate: "rejected",
    rows: [
      ["blogname", "Renamed blog", "on", 3],
      ["home", "https://example.org", "yes", 2],
      ["my_plugin_version", "1.1.0", "off", 901]
    ]
  },
  async (backend) => {
    const { wp } = await site(backend);
    const upsertOption = (option_id: number, option_name: string, option_value: string, autoload: string) =>
      wp.options.upsert(eq("option_name", option_name), { set: { option_value, autoload }, setOnInsert: { option_id, option_name } });
    await upsertOption(900, "blogname", "Renamed blog", "on"); // existing → update in place
    await upsertOption(901, "my_plugin_version", "1.0.0", "off"); // new → insert
    await upsertOption(902, "my_plugin_version", "1.1.0", "off"); // again → update (option_id 901 kept)
    let duplicate = "accepted";
    try {
      wp.options.save(wp.options.createInstance({ uuid: "dup-home", option_id: 903, option_name: "home", option_value: "https://evil.example" }));
      await wp.options.persist();
    } catch {
      duplicate = "rejected";
    }
    const rows = await wp.options.all().filter(inList("option_name", ["blogname", "my_plugin_version", "home"])).sort("option_name").list();
    return { duplicate, rows: rows.map((row) => [row.option_name, row.option_value, row.autoload, row.option_id]) };
  }
);

// GAP · delete_expired_transients(): one statement —
//   DELETE a, b FROM options a, options b
//   WHERE a.option_name LIKE '\_transient\_%' AND a.option_name NOT LIKE '\_transient\_timeout\_%'
//     AND b.option_name = CONCAT( '_transient_timeout_', SUBSTRING( a.option_name, 12 ) )
//     AND b.option_value < time()
// Missing: a self-join (or correlated subquery), string functions in a join key, a text→number cast in a
// comparison, and a set-based delete (there is `patchWhere` but no `removeWhere`). Workaround pinned below:
// read every `_transient_timeout_*` row into the app, cast in JS, then load and `remove()` each expired
// pair — O(timeouts) rows over the wire instead of one statement. What does work natively: `startsWith`
// treats `_` literally (WordPress needs `$wpdb->esc_like()` for that), so the decoy is not matched.
wpCase(
  "GAP options: delete_expired_transients() — self-join delete, pinned two-step workaround",
  [
    "_transient_doing_cron",
    "_transient_theme_roots",
    "_transient_timeout_orphan",
    "_transient_timeout_theme_roots",
    "xtransientxdecoy"
  ],
  async (backend) => {
    const { wp } = await site(backend);
    const timeouts = await wp.options.all().filter(startsWith("option_name", "_transient_timeout_")).list();
    const expired = timeouts.filter((row) => Number(row.option_value) < NOW).map((row) => row.option_name.slice("_transient_timeout_".length));
    const pairs = await wp.options
      .all()
      .filter(inList("option_name", expired.flatMap((name) => [`_transient_${name}`, `_transient_timeout_${name}`])))
      .list();
    // WordPress deletes a timeout only together with its transient (the join): an orphaned timeout stays.
    const withValue = new Set(pairs.filter((row) => !row.option_name.startsWith("_transient_timeout_")).map((row) => row.option_name.slice("_transient_".length)));
    for (const row of pairs) {
      const name = row.option_name.replace(/^_transient_(timeout_)?/, "");
      if (withValue.has(name)) wp.options.remove(row);
    }
    await wp.options.persist();
    const left = await wp.options.all().filter(or(startsWith("option_name", "_transient_"), includesText("option_name", "transient"))).list();
    return left.map((row) => row.option_name).sort();
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// posts — wp-includes/class-wp-query.php, post.php, general-template.php
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED · the main blog loop, WP_Query::get_posts(): "WHERE post_type = 'post' AND post_status =
// 'publish' ORDER BY post_date DESC LIMIT 3, 3" with SQL_CALC_FOUND_ROWS / found_posts. Posts 12 and 13
// share a post_date: WordPress leaves that tie to MySQL; the port adds the ID DESC tiebreak (as
// wp_get_post_revisions does) so pages are deterministic — and keyset `page()` walks the same order.
wpCase(
  "SUPPORTED WP_Query main loop: ORDER BY post_date DESC, ID DESC, offset paging + found_posts, keyset agrees",
  { offsetPages: [[16, 18, 19], [13, 12, 11], [10]], found_posts: 7, max_num_pages: 3 },
  async (backend) => {
    const { wp } = await site(backend);
    const loop = wp.posts.all().filter(publishedPosts).sort("post_date", true).sort("ID", true);
    const offsetPages = [ids(await loop.slice(0, 3).list()), ids(await loop.slice(3, 6).list()), ids(await loop.slice(6, 9).list())];
    const found_posts = await loop.count();
    const keysetPages: number[][] = [];
    let page = await loop.page({ limit: 3 });
    keysetPages.push(ids(page.items));
    while (page.hasMore) {
      page = await loop.page({ limit: 3, after: page.nextCursor });
      keysetPages.push(ids(page.items));
    }
    expect(keysetPages).toEqual(offsetPages.filter((p) => p.length));
    return { offsetPages, found_posts, max_num_pages: Math.ceil(found_posts / 3) };
  }
);

// SUPPORTED · wp_count_posts( 'post', 'readable' ): "SELECT post_status, COUNT(*) FROM posts WHERE
// post_type = %s AND post_status != 'private' UNION ALL … post_status = 'private' AND post_author = %d …
// GROUP BY post_status". The UNION ALL of two disjoint filters is an OR; the GROUP BY pushes down.
wpCase(
  "SUPPORTED wp_count_posts(): GROUP BY post_status, with the 'readable' private-posts rule",
  {
    everything: [["draft", 1], ["future", 1], ["private", 1], ["publish", 7]],
    readableByAuthor3: [["draft", 1], ["future", 1], ["publish", 7]],
    readableByAuthor2: [["draft", 1], ["future", 1], ["private", 1], ["publish", 7]]
  },
  async (backend) => {
    const { wp } = await site(backend);
    const count = async (filter: Expression) =>
      (await wp.posts.all().filter(filter).groupBy("post_status", (a) => ({ num_posts: a.count() }))).map((row) => [row.key, row.num_posts]).sort();
    const everything = await count(eq("post_type", "post"));
    const readableByAuthor3 = await count(
      and(eq("post_type", "post"), or(neq("post_status", "private"), and(eq("post_status", "private"), eq("post_author", 3))))
    );
    const readableByAuthor2 = await count(
      and(eq("post_type", "post"), or(neq("post_status", "private"), and(eq("post_status", "private"), eq("post_author", 2))))
    );
    return { everything, readableByAuthor3, readableByAuthor2 };
  }
);

// SUPPORTED · WP_Query::parse_search(), s = "world -plugins": per term "(post_title LIKE %s OR
// post_excerpt LIKE %s OR post_content LIKE %s)", an excluded term "(… NOT LIKE … AND …)", terms ANDed.
// MySQL's default collation makes LIKE case-insensitive; `includesText(…, { caseInsensitive })` matches
// that for ASCII (non-ASCII folding is the next GAP).
wpCase(
  "SUPPORTED WP_Query search: s='world -plugins' — LIKE across title/excerpt/content, exclusion",
  { hits: [18, 19, 13, 10], both: [11, 13, 18, 19] },
  async (backend) => {
    const { wp } = await site(backend);
    const columns = ["post_title", "post_excerpt", "post_content"];
    const like = (term: string) => or(...columns.map((c) => includesText(c, term, { caseInsensitive: true })));
    const notLike = (term: string) => and(...columns.map((c) => not(includesText(c, term, { caseInsensitive: true }))));
    const search = (s: string) =>
      and(...s.split(/\s+/).map((term) => (term.startsWith("-") ? notLike(term.slice(1)) : like(term))));
    const hits = await wp.posts.all().filter(and(publishedPosts, search("world -plugins"))).sort("post_date", true).list();
    const both = await wp.posts.all().filter(and(publishedPosts, search("WORLD news"))).list();
    return { hits: ids(hits), both: sortedIds(both) };
  }
);

// GAP · WP_Query::parse_search_order(): a multi-term search is ordered by relevance —
//   ORDER BY (CASE WHEN post_title LIKE '%world news%' THEN 1 WHEN post_title LIKE '%world%' AND
//   post_title LIKE '%news%' THEN 2 WHEN … OR … THEN 3 WHEN post_excerpt LIKE '%world news%' THEN 4
//   WHEN post_content LIKE '%world news%' THEN 5 ELSE 6 END), post_date DESC
// Missing: `sort()` takes field names only (no ORDER BY <expression>), and value expressions have no
// LIKE/text predicate to rank with (`cond(cmp(…))` compares, it cannot match a substring). Workaround
// pinned: fetch the whole match set, rank in JS, then page in JS — every match crosses the wire before
// the first page is cut, instead of LIMIT 10 in the database.
wpCase(
  "GAP WP_Query search relevance: ORDER BY CASE … LIKE … END — ranked in JS over the full match set",
  { byDateOnly: [18, 19, 13, 11], byRelevance: [[19, 1], [18, 3], [13, 5], [11, 6]] },
  async (backend) => {
    const { wp } = await site(backend);
    const ci = { caseInsensitive: true };
    const terms = ["world", "news"];
    const matchAll = and(...terms.map((t) => or(...["post_title", "post_excerpt", "post_content"].map((c) => includesText(c, t, ci)))));
    const matches = await wp.posts.all().filter(and(publishedPosts, matchAll)).sort("post_date", true).list();
    const lower = (s: string) => s.toLowerCase();
    const rank = (p: Post) => {
      const title = lower(p.post_title);
      if (title.includes("world news")) return 1;
      if (terms.every((t) => title.includes(t))) return 2;
      if (terms.some((t) => title.includes(t))) return 3;
      if (lower(p.post_excerpt).includes("world news")) return 4;
      if (lower(p.post_content).includes("world news")) return 5;
      return 6;
    };
    const relevance = [...matches].sort((a, b) => rank(a) - rank(b) || b.post_date.getTime() - a.post_date.getTime());
    return { byDateOnly: ids(matches), byRelevance: relevance.map((p) => [p.ID, rank(p)]) };
  }
);

// GAP · Unicode case/accent folding. On MySQL's utf8mb4_unicode_520_ci a WordPress search for "CAFÉ" finds
// "Café culture", and "Muller" finds "Jürgen Müller" (WP_User_Query search: display_name LIKE). The
// ORM's case-insensitive match folds ASCII only (documented), on every engine alike — so non-ASCII sites
// lose search. Workaround pinned: fold in JS over the candidate set (or keep a folded shadow column, as
// models.ts does for user_login_key) — again every candidate row crosses the wire.
wpCase(
  "GAP Unicode case-insensitive search: ASCII-only folding; folded in JS as the workaround",
  { ormPosts: [], ormUsers: [], jsPosts: [16], jsUsers: [2] },
  async (backend) => {
    const { wp } = await site(backend);
    const ci = { caseInsensitive: true };
    const ormPosts = await wp.posts.all().filter(and(publishedPosts, includesText("post_title", "CAFÉ", ci))).list();
    const ormUsers = await wp.users.all().filter(includesText("display_name", "MÜLLER", ci)).list();
    const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
    const jsPosts = (await wp.posts.all().filter(publishedPosts).list()).filter((p) => fold(p.post_title).includes(fold("CAFÉ")));
    const jsUsers = (await wp.users.all().list()).filter((u) => fold(u.display_name).includes(fold("Muller")));
    return { ormPosts: ids(ormPosts), ormUsers: ids(ormUsers), jsPosts: sortedIds(jsPosts), jsUsers: sortedIds(jsUsers) };
  }
);

// SUPPORTED · wp_get_archives( 'type=monthly' ): "SELECT YEAR(post_date) AS year, MONTH(post_date) AS
// month, count(ID) as posts FROM posts WHERE post_type = 'post' AND post_status = 'publish' GROUP BY
// YEAR(post_date), MONTH(post_date) ORDER BY post_date DESC" (+ yearly, daily). post_date is the LOCAL
// wall clock — post 18 is 1 March locally but 29 February in GMT, and the archive must say March.
// Plus WP_Date_Query ranges ('after'/'before', inclusive) and the zero-date draft (post_date_gmt =
// '0000-00-00 00:00:00', an absent field here).
wpCase(
  "SUPPORTED archives + date_query: GROUP BY YEAR/MONTH(post_date), local vs GMT, inclusive ranges, zero GMT date",
  {
    monthly: [[[2024, 3], 2], [[2024, 2], 3], [[2024, 1], 2]],
    monthlyGmt: [[[2024, 3], 1], [[2024, 2], 4], [[2024, 1], 2]],
    yearly: [[2024, 7]],
    daily: [
      [[2024, 3, 3], 1],
      [[2024, 3, 1], 1],
      [[2024, 2, 29], 1],
      [[2024, 2, 10], 2],
      [[2024, 1, 5], 1],
      [[2024, 1, 20], 1]
    ],
    february: [12, 13, 19],
    beforeFeb: [10, 11],
    gmtWindow: [18, 19],
    neverPublished: [14, 25]
  },
  async (backend) => {
    const { wp } = await site(backend);
    const published = wp.posts.all().filter(publishedPosts);
    const byKey = (rows: Array<{ key: unknown; posts: number }>) => rows.map((r) => [r.key, r.posts]).sort((a, b) => String(b[0]).localeCompare(String(a[0])));
    const monthly = byKey(await published.groupByMany([year(field("post_date")), month(field("post_date"))], (a) => ({ posts: a.count() })));
    const monthlyGmt = byKey(await published.groupByMany([year(field("post_date_gmt")), month(field("post_date_gmt"))], (a) => ({ posts: a.count() })));
    const yearly = byKey(await published.groupByExpr(year(field("post_date")), (a) => ({ posts: a.count() })));
    const daily = byKey(
      await published.groupByMany([year(field("post_date")), month(field("post_date")), dayOfMonth(field("post_date"))], (a) => ({ posts: a.count() }))
    );
    // `ms()`: the builders fold a Date comparand to epoch ms at runtime, but their types refuse a Date
    // (BUG, bugs.test.ts) — so the port passes the stored form itself.
    const february = await published.filter(between("post_date", ms(local("2024-02-01 00:00:00")), ms(local("2024-02-29 23:59:59")))).sort("ID").list();
    const beforeFeb = await published.filter(lt("post_date", ms(local("2024-02-01 00:00:00")))).sort("ID").list();
    const gmtWindow = await published
      .filter(and(gte("post_date_gmt", ms(gmt("2024-02-29 23:00:00"))), lte("post_date_gmt", ms(gmt("2024-03-01 01:00:00")))))
      .sort("ID")
      .list();
    const neverPublished = await wp.posts.all().filter(isNull("post_date_gmt")).sort("ID").list();
    return { monthly, monthlyGmt, yearly, daily, february: ids(february), beforeFeb: ids(beforeFeb), gmtWindow: ids(gmtWindow), neverPublished: ids(neverPublished) };
  }
);

// SUPPORTED · the page tree. get_post_ancestors() walks post_parent one get_post() at a time; get_pages(
// child_of, sort_column 'menu_order, post_title' ) collects descendants (get_page_children); moving a page
// is one post_parent write; wp_delete_post() of a hierarchical post re-points its children:
// "UPDATE posts SET post_parent = <its parent> WHERE post_parent = <id> AND post_type = 'page'".
// No recursive CTE: the subtree is fetched one level per query (post_parent IN (…)), as WordPress's own
// fill_descendants() does for comments.
wpCase(
  "SUPPORTED page tree: ancestors, child_of subtree (menu_order, post_title), move, re-parent on delete",
  {
    before: { ancestorsOf23: [22, 20], subtreeOf20: [[22, 1], [21, 1], [23, 2]], subtreeOf24: [] },
    moved: { ancestorsOf23: [22, 24], subtreeOf24: [[22, 1], [23, 2]] },
    reparented: 1,
    roots: [20, 24, 21]
  },
  async (backend) => {
    const { wp } = await site(backend);
    const ancestors = async (id: number) => {
      const out: number[] = [];
      let current = await wp.posts.get(String(id));
      while (current && current.post_parent && !out.includes(current.post_parent)) {
        out.push(current.post_parent);
        current = await wp.posts.get(String(current.post_parent));
      }
      return out;
    };
    const subtree = async (root: number): Promise<Array<[number, number]>> => {
      const out: Array<[number, number]> = [];
      let level = [root];
      for (let depth = 1; level.length; depth++) {
        const children = await wp.posts
          .all()
          .filter(and(eq("post_type", "page"), eq("post_status", "publish"), inList("post_parent", level)))
          .sort("menu_order")
          .sort("post_title")
          .list();
        out.push(...children.map((c) => [c.ID, depth] as [number, number]));
        level = ids(children);
      }
      return out;
    };
    const before = { ancestorsOf23: await ancestors(23), subtreeOf20: await subtree(20), subtreeOf24: await subtree(24) };
    await wp.posts.patch("22", { post_parent: 24 }); // drag "Jobs" (and Engineering with it) under "Contact"
    const moved = { ancestorsOf23: await ancestors(23), subtreeOf24: await subtree(24) };
    const reparented = await wp.posts.patchWhere(and(eq("post_parent", 20), eq("post_type", "page")), { post_parent: 0 });
    const roots = await wp.posts.all().filter(and(eq("post_type", "page"), eq("post_parent", 0))).sort("menu_order").sort("post_title").list();
    return { before, moved, reparented, roots: ids(roots) };
  }
);

// SUPPORTED · one table, many post types. wp_get_post_revisions(): get_children( post_parent, post_type
// 'revision', post_status 'inherit', orderby 'date ID', order DESC ); get_attached_media( 'image' ) and
// wp_post_mime_type_where(): "post_mime_type LIKE 'image/%'"; wp_count_attachments(): "SELECT
// post_mime_type, COUNT(*) … WHERE post_type = 'attachment' GROUP BY post_mime_type".
wpCase(
  "SUPPORTED revisions + attachments: post_type polymorphism, mime-prefix LIKE, GROUP BY post_mime_type",
  {
    revisions: [31, 30],
    attachedImages: [40],
    allImages: [40, 41],
    byMime: [["application/pdf", 1], ["image/jpeg", 1], ["image/png", 1], ["video/mp4", 1]],
    types: ["attachment", "nav_menu_item", "page", "post", "revision"]
  },
  async (backend) => {
    const { wp } = await site(backend);
    const revisions = await wp.posts
      .all()
      .filter(and(eq("post_parent", 10), eq("post_type", "revision"), eq("post_status", "inherit")))
      .sort("post_date", true)
      .sort("ID", true)
      .list();
    const attachedImages = await wp.posts
      .all()
      .filter(and(eq("post_parent", 10), eq("post_type", "attachment"), startsWith("post_mime_type", "image/")))
      .list();
    const allImages = await wp.posts.all().filter(and(eq("post_type", "attachment"), startsWith("post_mime_type", "image/"))).sort("ID").list();
    const byMime = await wp.posts.all().filter(eq("post_type", "attachment")).groupBy("post_mime_type", (a) => ({ n: a.count() }));
    const types = (await wp.posts.all().distinct("post_type")).sort();
    return {
      revisions: ids(revisions),
      attachedImages: ids(attachedImages),
      allImages: ids(allImages),
      byMime: byMime.map((r) => [r.key, r.n]).sort(),
      types
    };
  }
);

// SUPPORTED · Trash as a soft delete. wp_trash_post() sets post_status 'trash' and stores the old status in
// _wp_trash_meta_status/_time; wp_untrash_post() restores it; wp_scheduled_delete() force-deletes posts
// trashed more than EMPTY_TRASH_DAYS ago. With `softDelete` the marker hides a post from every read,
// restore() brings it back with its status untouched (no _wp_trash_meta_status needed), and the purge is
// includeDeleted() + a date filter + remove({ hard: true }).
wpCase(
  "SUPPORTED trash: wp_trash_post / wp_untrash_post / wp_scheduled_delete via soft delete",
  {
    initially: [10, 11, 12, 13, 16, 18, 19],
    afterTrash: [10, 11, 12, 13, 19],
    trashView: [16, 18],
    getTrashed: true,
    restoredStatus: "publish",
    afterUntrash: [10, 11, 12, 13, 16, 19],
    purged: [18],
    stillThere: [16]
  },
  async (backend) => {
    const { wp } = await site(backend);
    const visible = async () => sortedIds(await wp.posts.all().filter(publishedPosts).list());
    const initially = await visible();
    wp.posts.remove((await wp.posts.get("16"))!); // trashed now
    // trashed 40 days ago (an import of an old trash): the marker is an ordinary date field
    const old = (await wp.posts.get("18"))!;
    wp.posts.save({ ...old, trashed_at: new Date((NOW - 40 * 86_400) * 1000) } as Post);
    await wp.posts.persist();
    const afterTrash = await visible();
    const trashView = sortedIds(await wp.posts.all().includeDeleted().filter(isNotNull("trashed_at")).list());
    const getTrashed = (await wp.posts.get("16")) === null;
    const restored = await wp.posts.restore("16");
    const afterUntrash = await visible();
    const cutoff = (NOW - 30 * 86_400) * 1000; // epoch ms: the stored form of the trashed_at date
    const purge = await wp.posts.all().includeDeleted().filter(lt("trashed_at", cutoff)).list();
    for (const p of purge) wp.posts.remove(p, { hard: true });
    await wp.posts.persist();
    const stillThere = sortedIds(await wp.posts.all().includeDeleted().filter(inList("ID", [16, 18])).list());
    return { initially, afterTrash, trashView, getTrashed, restoredStatus: restored?.post_status, afterUntrash, purged: ids(purge), stillThere };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// post meta (EAV) — wp-includes/meta.php, class-wp-meta-query.php
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED · update_meta_cache(): "SELECT post_id, meta_key, meta_value FROM postmeta WHERE post_id IN
// (…) ORDER BY meta_id ASC" — every value of a multi-valued key, in insertion order; get_post_meta(
// $id, $key, true ) is the first. meta_key is nullable (`default NULL`): an IS NULL lookup finds the row.
wpCase(
  "SUPPORTED update_meta_cache(): post_id IN (…) ORDER BY meta_id — multi-valued keys, NULL meta_key",
  {
    cache: {
      "12": { rating: ["7"], color: ["blue"], size: ["L"], "(null)": ["orphan value"] },
      "16": { color: ["blue"], size: ["M"], tag_note: ["first", "second"], price: ["19.99"] }
    },
    single: "first",
    nullKey: [[1021, 12]]
  },
  async (backend) => {
    const { wp } = await site(backend);
    const rows = await wp.postmeta.all().filter(inList("post_id", [16, 12])).sort("meta_id").list();
    const cache: Record<number, Record<string, string[]>> = {};
    for (const row of rows) {
      const key = row.meta_key ?? "(null)";
      ((cache[row.post_id] ??= {})[key] ??= []).push(row.meta_value);
    }
    const nullKey = await wp.postmeta.all().filter(isNull("meta_key")).list();
    return { cache, single: cache[16]!.tag_note![0], nullKey: nullKey.map((r) => [r.meta_id, r.post_id]) };
  }
);

// SUPPORTED · the meta write paths. add_metadata( $unique = true ): "SELECT COUNT(*) FROM postmeta WHERE
// meta_key = %s AND post_id = %d" then INSERT; update_metadata(): "SELECT meta_id … WHERE meta_key AND
// post_id", none → add_metadata(), else "UPDATE postmeta SET meta_value WHERE post_id AND meta_key";
// delete_metadata(): select the meta_ids, then "DELETE FROM postmeta WHERE meta_id IN (…)".
// The "does it exist" probe is a count, exactly as WordPress does it (non-atomic in both). One semantic
// difference, consistent on every engine: `patchWhere` counts rows the UPDATE matched, so re-writing the
// same value returns 1 where WordPress's `$wpdb->update()` reports 0 affected rows (and returns false).
wpCase(
  "SUPPORTED add/update/delete_post_meta: unique add, update-or-add, delete by key",
  {
    results: {
      addUniqueExisting: false,
      addUniqueNew: true,
      addDuplicateAllowed: true,
      updateExisting: true,
      updateSameValue: true,
      updateMissing: true,
      updateMultiValued: true,
      deleted: 3
    },
    left: [
      [10, "_edit_lock", "1704448800:1"],
      [10, "_thumbnail_id", "40"],
      [10, "rating", "9"],
      [10, "color", "blue"],
      [11, "rating", "10"],
      [11, "color", "purple"],
      [11, "featured", "1"],
      [16, "color", "blue"],
      [16, "size", "M"],
      [16, "price", "19.99"],
      [10, "subtitle", "Hi"],
      [11, "mood", "happy"]
    ]
  },
  async (backend) => {
    const { wp } = await site(backend);
    let nextMeta = 5000;
    const addMeta = async (post_id: number, meta_key: string, meta_value: string, unique: boolean) => {
      if (unique && (await wp.postmeta.all().filter(and(eq("meta_key", meta_key), eq("post_id", post_id))).count())) return false;
      wp.postmeta.save(wp.postmeta.createInstance({ uuid: String(nextMeta), meta_id: nextMeta++, post_id, meta_key, meta_value }));
      await wp.postmeta.persist();
      return true;
    };
    const updateMeta = async (post_id: number, meta_key: string, meta_value: string) => {
      const where = and(eq("meta_key", meta_key), eq("post_id", post_id));
      if (!(await wp.postmeta.all().filter(where).count())) return addMeta(post_id, meta_key, meta_value, false);
      return (await wp.postmeta.patchWhere(where, { meta_value })) > 0;
    };
    const deleteMeta = async (post_id: number, meta_key: string) => {
      const rows = await wp.postmeta.all().filter(and(eq("meta_key", meta_key), eq("post_id", post_id))).list();
      for (const row of rows) wp.postmeta.remove(row);
      await wp.postmeta.persist();
      return rows.length;
    };
    const results = {
      addUniqueExisting: await addMeta(10, "color", "green", true),
      addUniqueNew: await addMeta(10, "subtitle", "Hi", true),
      addDuplicateAllowed: await addMeta(16, "tag_note", "third", false),
      updateExisting: await updateMeta(11, "color", "purple"),
      updateSameValue: await updateMeta(11, "color", "purple"), // WordPress: false (0 affected rows)
      updateMissing: await updateMeta(11, "mood", "happy"),
      updateMultiValued: await updateMeta(16, "tag_note", "all"),
      deleted: await deleteMeta(16, "tag_note")
    };
    const left = await wp.postmeta.all().filter(inList("post_id", [10, 11, 16])).sort("meta_id").list();
    return { results, left: left.map((r) => [r.post_id, r.meta_key, r.meta_value]) };
  }
);

/** A WP_Meta_Query clause / nested query (class-wp-meta-query.php), CHAR comparisons only. */
type MetaClause = { key: string; value?: string | string[]; compare?: string };
type MetaQuery = { relation: "AND" | "OR"; clauses: Array<MetaClause | MetaQuery> };

/**
 * WP_Meta_Query::get_sql() as a filter on wp_posts: every clause becomes an IN-list of the post ids its
 * JOINed meta rows match (NOT EXISTS: a NOT IN of the ids that have the key), AND/OR nest as and()/or().
 * A clause's key and value conditions must hold on the SAME meta row (one JOIN alias), which is why each
 * clause is a single postmeta query rather than two independent relation filters.
 */
async function metaQueryFilter(wp: WordPressModels, query: MetaQuery): Promise<Expression> {
  const parts = await Promise.all(query.clauses.map((c) => ("clauses" in c ? metaQueryFilter(wp, c) : metaClauseFilter(wp, c))));
  return query.relation === "OR" ? or(...parts) : and(...parts);
}

async function metaClauseFilter(wp: WordPressModels, clause: MetaClause): Promise<Expression> {
  const compare = clause.compare ?? (Array.isArray(clause.value) ? "IN" : "=");
  const key = eq("meta_key", clause.key);
  if (compare === "NOT EXISTS") return notInList("ID", await metaPostIds(wp, key));
  if (compare === "EXISTS" || clause.value === undefined) return inList("ID", await metaPostIds(wp, key));
  const v = clause.value;
  const one = Array.isArray(v) ? v[0]! : v;
  const value: Record<string, () => Expression> = {
    "=": () => eq("meta_value", one),
    "!=": () => neq("meta_value", one),
    IN: () => inList("meta_value", v as string[]),
    "NOT IN": () => notInList("meta_value", v as string[]),
    LIKE: () => includesText("meta_value", one, { caseInsensitive: true }),
    "NOT LIKE": () => not(includesText("meta_value", one, { caseInsensitive: true }))
  };
  return inList("ID", await metaPostIds(wp, and(key, value[compare]!())));
}

// SUPPORTED · WP_Meta_Query nested relations — one JOIN alias per clause, "mt1.meta_key = 'size' AND
// mt1.meta_value = 'L'", NOT EXISTS as "LEFT JOIN … mt2.post_id IS NULL", AND/OR nesting, IN / LIKE / !=.
// There is no join or correlated EXISTS in the query language, so each clause is a semi-join: one
// postmeta query → an IN-list of post ids (NOT EXISTS → NOT IN), which then pushes down on wp_posts.
// Costs one round trip per clause and unbounded IN-lists on large sites; correct on every engine.
wpCase(
  "SUPPORTED WP_Meta_Query: nested AND/OR, =, !=, IN, LIKE, EXISTS, NOT EXISTS — semi-join per clause",
  {
    nested: [10, 12, 16],
    inList: [11, 13],
    like: [10, 12, 16],
    notEqual: [11, 13],
    exists: [10, 12],
    notInValues: [13]
  },
  async (backend) => {
    const { wp } = await site(backend);
    const run = async (query: MetaQuery) =>
      sortedIds(await wp.posts.all().filter(and(publishedPosts, await metaQueryFilter(wp, query))).list());
    return {
      // color = blue OR ( size = L AND featured NOT EXISTS )
      nested: await run({
        relation: "OR",
        clauses: [
          { key: "color", value: "blue" },
          { relation: "AND", clauses: [{ key: "size", value: "L" }, { key: "featured", compare: "NOT EXISTS" }] }
        ]
      }),
      inList: await run({ relation: "AND", clauses: [{ key: "color", value: ["red", "green"] }] }),
      like: await run({ relation: "AND", clauses: [{ key: "color", value: "BLU", compare: "LIKE" }] }),
      // != in a JOINed clause: posts that HAVE a color whose value differs (not posts lacking a color)
      notEqual: await run({ relation: "AND", clauses: [{ key: "color", value: "blue", compare: "!=" }] }),
      exists: await run({ relation: "AND", clauses: [{ key: "rating", compare: "EXISTS" }, { key: "featured", compare: "NOT EXISTS" }] }),
      notInValues: await run({ relation: "AND", clauses: [{ key: "color", value: ["blue", "red"], compare: "NOT IN" }] })
    };
  }
);

// GAP · meta_query type => 'NUMERIC' / 'DECIMAL(10,2)' / 'DATE' and orderby meta_value_num:
//   "CAST(mt1.meta_value AS SIGNED) >= '9'" … "ORDER BY mt1.meta_value+0 DESC"
// meta_value is longtext; there is no CAST in the expression language, and a text comparison is
// lexicographic — "10" < "9" — so the faithful text query returns the wrong posts. Nor can wp_posts be
// sorted by a joined column. Workaround pinned: an app-maintained numeric shadow column (meta_value_num,
// written on every add/update_post_meta), filtered and sorted on the META side, then the post ids are
// intersected with the post-side filter in a second query. Costs: a denormalized column the app must
// keep in sync, and a sort-then-filter that can't page in the database when the post-side filter drops rows.
wpCase(
  "GAP meta_query NUMERIC/DECIMAL/DATE cast + orderby meta_value_num — numeric shadow column workaround",
  { asText: [10], orderedByRating: [[13, 100], [11, 10], [10, 9]], priced: [16, 19], pricedAsText: [], eventsIn2024: [11, 13] },
  async (backend) => {
    const { wp } = await site(backend);
    const asText = await metaPostIds(wp, and(eq("meta_key", "rating"), gte("meta_value", "9")));
    const asNumber = await wp.postmeta
      .all()
      .filter(and(eq("meta_key", "rating"), gte("meta_value_num", 9)))
      .sort("meta_value_num", true)
      .select({ post_id: true, meta_value_num: true });
    const published = new Set(ids(await wp.posts.all().filter(and(publishedPosts, inList("ID", asNumber.map((r) => r.post_id)))).list()));
    const orderedByRating = asNumber.filter((r) => published.has(r.post_id)).map((r) => [r.post_id, r.meta_value_num]);
    // DECIMAL(10,2): price BETWEEN 5 AND 20
    const priced = await metaPostIds(wp, and(eq("meta_key", "price"), between("meta_value_num", 5, 20)));
    const pricedAsText = await metaPostIds(wp, and(eq("meta_key", "price"), between("meta_value", "5", "20")));
    // type => 'DATE': "CAST(meta_value AS DATE) BETWEEN '2024-01-01' AND '2024-12-31'". For well-formed ISO
    // dates (what the block editor and most plugins write) the text order IS the date order, so this one
    // works as a plain text range on every engine; a value MySQL's CAST would accept but that isn't
    // zero-padded ("2024-5-1") would not be found.
    [[11, "2024-05-01"], [13, "2024-12-31"], [18, "2025-01-15"]].forEach(([post_id, meta_value], i) =>
      wp.postmeta.save(wp.postmeta.createInstance({ uuid: String(7000 + i), meta_id: 7000 + i, post_id: Number(post_id), meta_key: "event_date", meta_value: String(meta_value) }))
    );
    await wp.postmeta.persist();
    const eventsIn2024 = await metaPostIds(wp, and(eq("meta_key", "event_date"), between("meta_value", "2024-01-01", "2024-12-31")));
    return { asText, orderedByRating, priced, pricedAsText, eventsIn2024 };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// taxonomy — wp-includes/taxonomy.php, class-wp-tax-query.php, class-wp-term-query.php
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED · wp_insert_term(): term_exists( $slug, $taxonomy ) is "SELECT tt.term_id, tt.term_taxonomy_id
// FROM terms AS t INNER JOIN term_taxonomy AS tt ON t.term_id = tt.term_id WHERE t.slug = %s AND
// tt.taxonomy = %s" — a two-step here (terms by slug → term_taxonomy by term_id IN + taxonomy); the
// insert then relies on UNIQUE KEY term_id_taxonomy (term_id, taxonomy), a compound unique index that
// every engine enforces (declared over the integer term_id column — over a relation it is silently not
// built on Postgres/MySQL, BUG in bugs.test.ts). The same term_id may still appear in another taxonomy.
wpCase(
  "SUPPORTED wp_insert_term(): term_exists() join + compound UNIQUE (term_id, taxonomy)",
  {
    newsInCategory: [[2, 102]],
    newsInTags: [],
    politicsBefore: [],
    insertPolitics: "inserted",
    politicsAfter: [[10, 110]],
    duplicate: "rejected",
    sameTermOtherTaxonomy: "inserted"
  },
  async (backend) => {
    const { wp } = await site(backend);
    const termExists = async (slug: string, taxonomy: string) => {
      const termIds = (await wp.terms.all().filter(eq("slug", slug)).select({ term_id: true })).map((t) => t.term_id);
      const tt = await wp.termTaxonomy.all().filter(and(inList("term_id", termIds), eq("taxonomy", taxonomy))).list();
      return tt.map((row) => [row.term_id, row.term_taxonomy_id]);
    };
    const insertTT = async (uuid: string, term_taxonomy_id: number, term_id: number, taxonomy: string) => {
      try {
        wp.termTaxonomy.save(wp.termTaxonomy.createInstance({ uuid, term_taxonomy_id, term_id, taxonomy }));
        await wp.termTaxonomy.persist();
        return "inserted";
      } catch {
        return "rejected";
      }
    };
    const politics = wp.terms.createInstance({ uuid: "10", term_id: 10, name: "Politics", slug: "politics" });
    wp.terms.save(politics);
    await wp.terms.persist();
    return {
      newsInCategory: await termExists("news", "category"),
      newsInTags: await termExists("news", "post_tag"),
      politicsBefore: await termExists("politics", "category"),
      insertPolitics: await insertTT("110", 110, 10, "category"),
      politicsAfter: await termExists("politics", "category"),
      duplicate: await insertTT("111", 111, 10, "category"),
      sameTermOtherTaxonomy: await insertTT("112", 112, 10, "post_tag")
    };
  }
);

// SUPPORTED · get_terms( taxonomy 'category', orderby 'name' ): "SELECT t.*, tt.* FROM terms AS t INNER
// JOIN term_taxonomy AS tt ON t.term_id = tt.term_id WHERE tt.taxonomy IN ('category') ORDER BY t.name
// ASC" + update_termmeta_cache. The join is the eager-loaded `term` relation (batched: one uuid IN query);
// the ORDER BY on the joined name is applied on the terms side (filter by the term ids, sort there).
// _get_term_hierarchy() builds parent → children from tt.parent, and get_term_children() walks it.
wpCase(
  "SUPPORTED get_terms(): terms ⋈ term_taxonomy (eager relation), ORDER BY t.name, hierarchy, termmeta",
  {
    joined: [
      [101, "Uncategorized", "uncategorized", 0],
      [102, "News", "news", 0],
      [103, "World", "world", 2],
      [104, "Europe", "europe", 3],
      [105, "Sports", "sports", 0]
    ],
    byName: ["Europe", "News", "Sports", "Uncategorized", "World"],
    hierarchy: [[2, [3]], [3, [4]]],
    childrenOfNews: [3, 4],
    termmeta: [[2, "color", "#ff0000"], [5, "order", "3"]]
  },
  async (backend) => {
    const { wp } = await site(backend);
    const tts = await wp.termTaxonomy.all().filter(eq("taxonomy", "category")).list();
    const joined = tts.map((tt) => [tt.term_taxonomy_id, tt.term?.name ?? null, tt.term?.slug ?? null, tt.parent]).sort((a, b) => Number(a[0]) - Number(b[0]));
    const byName = await wp.terms.all().filter(inList("term_id", tts.map((tt) => tt.term_id))).sort("name").list();
    const children = new Map<number, number[]>();
    for (const tt of [...tts].sort((a, b) => a.term_id - b.term_id)) if (tt.parent > 0) children.set(tt.parent, [...(children.get(tt.parent) ?? []), tt.term_id]);
    const descendants = (termId: number): number[] => (children.get(termId) ?? []).flatMap((child) => [child, ...descendants(child)]);
    const termmeta = await wp.termmeta.all().filter(inList("term_id", [2, 5])).sort("meta_id").list();
    return {
      joined,
      byName: byName.map((t) => t.name),
      hierarchy: [...children.entries()],
      childrenOfNews: descendants(2),
      termmeta: termmeta.map((m) => [m.term_id, m.meta_key, m.meta_value])
    };
  }
);

// SUPPORTED · wp_set_object_terms() / wp_get_object_terms( orderby 'term_order' ). term_relationships is
// the pivot with a payload (term_order), PRIMARY KEY (object_id, term_taxonomy_id): the uuid IS that
// composite key, so re-linking an existing pair is the same record (WordPress SELECTs before INSERT). A
// relationToMany has no payload column, hence an explicit pivot model. Replacing a post's tags removes
// the dropped links (wp_remove_object_terms) and re-sequences term_order.
wpCase(
  "SUPPORTED wp_set/get_object_terms(): pivot with composite key + term_order, replace semantics",
  {
    before: ["food", "travel", "featured"],
    categoriesOf16: ["Europe"],
    after: ["featured", "travel"],
    links: [["16:104", 0], ["16:106", 1], ["16:108", 2]],
    names: ["Europe", "featured", "travel"]
  },
  async (backend) => {
    const { wp } = await site(backend);
    const objectTerms = async (objectId: number, taxonomy: string) => {
      const links = await wp.termRelationships.all().filter(eq("object_id", objectId)).sort("term_order").sort("term_taxonomy_id").list();
      const tts = await wp.termTaxonomy.getMany(links.map((l) => String(l.term_taxonomy_id)));
      return tts.filter((tt) => tt.taxonomy === taxonomy).map((tt) => tt.term!.name);
    };
    const setObjectTerms = async (objectId: number, ttIds: number[], taxonomy: string) => {
      const current = await wp.termRelationships.all().filter(eq("object_id", objectId)).list();
      const inTaxonomy = new Set((await wp.termTaxonomy.all().filter(eq("taxonomy", taxonomy)).select({ term_taxonomy_id: true })).map((t) => t.term_taxonomy_id));
      for (const link of current) if (inTaxonomy.has(link.term_taxonomy_id) && !ttIds.includes(link.term_taxonomy_id)) wp.termRelationships.remove(link);
      ttIds.forEach((tt, i) =>
        wp.termRelationships.save(wp.termRelationships.createInstance({ uuid: `${objectId}:${tt}`, object_id: objectId, term_taxonomy_id: tt, term_order: i + 1 }))
      );
      await wp.termRelationships.persist();
    };
    const before = await objectTerms(16, "post_tag");
    const categoriesOf16 = await objectTerms(16, "category");
    await setObjectTerms(16, [106, 108], "post_tag"); // featured, travel — drops food
    await setObjectTerms(16, [106, 108], "post_tag"); // idempotent: the composite key makes it the same rows
    const after = await objectTerms(16, "post_tag");
    const links = await wp.termRelationships.all().filter(eq("object_id", 16)).sort("term_taxonomy_id").list();
    // wp_get_object_terms( [13, 16], [ 'category', 'post_tag' ], orderby 'name' ): distinct terms by name
    const ttIds = [...new Set((await wp.termRelationships.all().filter(inList("object_id", [13, 16])).select({ term_taxonomy_id: true })).map((l) => l.term_taxonomy_id))];
    const tts = await wp.termTaxonomy.all().filter(and(inList("term_taxonomy_id", ttIds), inList("taxonomy", ["category", "post_tag"]))).list();
    const names = (await wp.terms.all().filter(inList("term_id", tts.map((t) => t.term_id))).sort("name").list()).map((t) => t.name);
    return { before, categoriesOf16, after, links: links.map((l) => [l.uuid, l.term_order]), names };
  }
);

// SUPPORTED · _update_post_term_count(): per term "SELECT COUNT(*) FROM term_relationships, posts WHERE
// posts.ID = term_relationships.object_id AND post_status IN ('publish') AND post_type IN ('post') AND
// term_taxonomy_id = %d", written to term_taxonomy.count. Here: the published post ids, then ONE
// GROUP BY term_taxonomy_id over the pivot (pushed down), then a patch per term. _pad_term_counts() adds
// descendants' objects for hierarchical get_terms( pad_counts ); wp_set_object_terms() on publish
// bumps a single count — an atomic `inc`.
wpCase(
  "SUPPORTED term counts: _update_post_term_count via GROUP BY, _pad_term_counts, atomic inc",
  {
    stored: [[101, 2], [102, 2], [103, 1], [104, 2], [105, 1], [106, 2], [108, 1], [109, 1]],
    padded: 5,
    europeAfterBump: 3
  },
  async (backend) => {
    const { wp } = await site(backend);
    const published = ids(await wp.posts.all().filter(publishedPosts).list());
    const tts = await wp.termTaxonomy.all().filter(inList("taxonomy", ["category", "post_tag"])).list();
    const counts = await wp.termRelationships
      .all()
      .filter(and(inList("object_id", published), inList("term_taxonomy_id", tts.map((t) => t.term_taxonomy_id))))
      .groupBy("term_taxonomy_id", (a) => ({ count: a.count() }));
    // Number(): a GROUP BY key over an integer() column comes back as a string on Postgres (BUG in bugs.test.ts).
    const byTT = new Map(counts.map((c) => [Number(c.key), c.count]));
    for (const tt of tts) await wp.termTaxonomy.patch(tt.uuid, { count: byTT.get(tt.term_taxonomy_id) ?? 0 });
    const stored = (await wp.termTaxonomy.all().filter(inList("taxonomy", ["category", "post_tag"])).sort("term_taxonomy_id").list()).map((t) => [t.term_taxonomy_id, t.count]);
    // pad_counts: News (term 2) counts distinct published objects across its whole subtree
    const subtreeTT = (await wp.termTaxonomy.all().filter(and(eq("taxonomy", "category"), inList("term_id", [2, 3, 4]))).list()).map((t) => t.term_taxonomy_id);
    const padded = (await wp.termRelationships.all().filter(and(inList("term_taxonomy_id", subtreeTT), inList("object_id", published))).aggregate((a) => ({ n: a.countDistinct("object_id") }))).n;
    // publish post 10 into Europe: link + bump
    wp.termRelationships.save(wp.termRelationships.createInstance({ uuid: "10:104", object_id: 10, term_taxonomy_id: 104 }));
    await wp.termRelationships.persist();
    const bumped = await wp.termTaxonomy.patch("104", { count: inc(1) });
    return { stored, padded, europeAfterBump: bumped?.count };
  }
);

// SUPPORTED · WP_Tax_Query::get_sql_for_clause(): operator IN ("LEFT JOIN term_relationships … WHERE
// term_taxonomy_id IN (…)") with include_children (get_term_children() expands the term list), NOT IN
// ("ID NOT IN ( SELECT object_id FROM term_relationships WHERE term_taxonomy_id IN (…) )"), AND ("( SELECT
// COUNT(1) FROM term_relationships WHERE term_taxonomy_id IN (…) AND object_id = posts.ID ) = N"), EXISTS
// (a correlated subquery joined to term_taxonomy.taxonomy). Each becomes an IN / NOT IN list of object
// ids; AND is a GROUP BY object_id with a per-group count compared to N in the app (no HAVING).
wpCase(
  "SUPPORTED WP_Tax_Query: IN + include_children, AND (GROUP BY object_id = N), NOT IN, EXISTS, nested",
  {
    newsWithChildren: [11, 12, 13, 16, 18],
    newsOnly: [11, 18],
    featuredAndFood: [16],
    notEurope: [10, 11, 12, 18, 19],
    hasAnyTag: [13, 16],
    nested: [11, 12, 18]
  },
  async (backend) => {
    const { wp } = await site(backend);
    const categoryTree = await wp.termTaxonomy.all().filter(eq("taxonomy", "category")).list();
    const childrenOf = (termId: number): number[] =>
      categoryTree.filter((t) => t.parent === termId).flatMap((t) => [t.term_id, ...childrenOf(t.term_id)]);
    const ttFor = (termIds: number[]) => categoryTree.filter((t) => termIds.includes(t.term_id)).map((t) => t.term_taxonomy_id);
    const posts = async (filter: Expression) => sortedIds(await wp.posts.all().filter(and(publishedPosts, filter)).list());

    const newsWithChildren = inList("ID", await objectIds(wp, ttFor([2, ...childrenOf(2)])));
    const newsOnly = inList("ID", await objectIds(wp, ttFor([2])));
    const groups = await wp.termRelationships.all().filter(inList("term_taxonomy_id", [106, 109])).groupBy("object_id", (a) => ({ n: a.count() }));
    const featuredAndFood = inList("ID", groups.filter((g) => g.n === 2).map((g) => Number(g.key))); // Number(): BUG, string keys on Postgres
    const notEurope = notInList("ID", await objectIds(wp, [104]));
    const tagTT = (await wp.termTaxonomy.all().filter(eq("taxonomy", "post_tag")).select({ term_taxonomy_id: true })).map((t) => t.term_taxonomy_id);
    const hasAnyTag = inList("ID", await objectIds(wp, tagTT));
    const notFeatured = notInList("ID", await objectIds(wp, [106]));
    return {
      newsWithChildren: await posts(newsWithChildren),
      newsOnly: await posts(newsOnly),
      featuredAndFood: await posts(featuredAndFood),
      notEurope: await posts(notEurope),
      hasAnyTag: await posts(hasAnyTag),
      nested: await posts(and(newsWithChildren, notFeatured))
    };
  }
);

// SUPPORTED · wp_get_nav_menu_items(): the menu's items are nav_menu_item posts linked to the nav_menu term
// (tax_query) ordered by menu_order ASC; wp_setup_nav_menu_item() then resolves each item's polymorphic
// target from its meta — _menu_item_type 'post_type' → a post, 'taxonomy' → a term, 'custom' → a URL —
// and _menu_item_menu_item_parent builds the tree. A relation can name only one target model, so the
// reference is (type, id) in meta and the app dispatches: one batched getMany per target kind.
wpCase(
  "SUPPORTED nav menu items: polymorphic (type, object_id) targets resolved per kind, ORDER BY menu_order",
  [
    [50, 1, "post_type", "About", 0],
    [52, 2, "custom", "Docs <https://developer.wordpress.org/>", 0],
    [51, 3, "taxonomy", "News", 0],
    [53, 4, "post_type", "Jobs", 50]
  ],
  async (backend) => {
    const { wp } = await site(backend);
    const items = await wp.posts
      .all()
      .filter(and(eq("post_type", "nav_menu_item"), eq("post_status", "publish"), inList("ID", await objectIds(wp, [107]))))
      .sort("menu_order")
      .list();
    const meta = await wp.postmeta.all().filter(and(inList("post_id", ids(items)), startsWith("meta_key", "_menu_item_"))).sort("meta_id").list();
    const m = (id: number, key: string) => meta.find((row) => row.post_id === id && row.meta_key === key)?.meta_value ?? "";
    const targets = (kind: string) => items.filter((i) => m(i.ID, "_menu_item_type") === kind).map((i) => m(i.ID, "_menu_item_object_id"));
    const postsById = new Map((await wp.posts.getMany(targets("post_type"))).map((p) => [String(p.ID), p.post_title]));
    const termsById = new Map((await wp.terms.getMany(targets("taxonomy"))).map((t) => [String(t.term_id), t.name]));
    return items.map((item) => {
      const type = m(item.ID, "_menu_item_type");
      const id = m(item.ID, "_menu_item_object_id");
      const label = type === "post_type" ? postsById.get(id) : type === "taxonomy" ? termsById.get(id) : `${item.post_title} <${m(item.ID, "_menu_item_url")}>`;
      return [item.ID, item.menu_order, type, label, Number(m(item.ID, "_menu_item_menu_item_parent"))];
    });
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// comments — wp-includes/class-wp-comment-query.php, comment.php, wp-admin/includes/comment.php
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED · get_comments( post_id, status 'approve', hierarchical 'threaded', orderby comment_date_gmt
// ASC ): top level "comment_parent = 0 AND comment_approved = '1' AND comment_type NOT IN ('note',
// 'reaction')" ordered by comment_date_gmt, comment_ID; then WP_Comment_Query::fill_descendants() fetches
// "an entire level of the descendant tree at a time" with parent__in, and threads them. 100 and 103 share a
// date (ID decides); the pending reply 108 is not threaded in.
wpCase(
  "SUPPORTED threaded comments: fill_descendants() level by level, tie on comment_date_gmt → comment_ID",
  [
    { id: 100, replies: [{ id: 101, replies: [{ id: 102, replies: [] }] }] },
    { id: 103, replies: [] },
    { id: 107, replies: [] }
  ],
  async (backend) => {
    const { wp } = await site(backend);
    const visible = and(eq("comment_post_ID", 10), eq("comment_approved", "1"), notInList("comment_type", ["note", "reaction"]));
    const top = await wp.comments.all().filter(and(visible, eq("comment_parent", 0))).sort("comment_date_gmt").sort("comment_ID").list();
    const children = new Map<number, number[]>();
    let level = top.map((c) => c.comment_ID);
    while (level.length) {
      const next = await wp.comments.all().filter(and(visible, inList("comment_parent", level))).sort("comment_date_gmt").sort("comment_ID").list();
      for (const c of next) children.set(c.comment_parent, [...(children.get(c.comment_parent) ?? []), c.comment_ID]);
      level = next.map((c) => c.comment_ID);
    }
    type Node = { id: number; replies: Node[] };
    const thread = (id: number): Node => ({ id, replies: (children.get(id) ?? []).map(thread) });
    return top.map((c) => thread(c.comment_ID));
  }
);

// SUPPORTED · the comment counters. wp_update_comment_count_now(): "SELECT COUNT(*) FROM comments WHERE
// comment_post_ID = %d AND comment_approved = '1' AND comment_type NOT IN ( 'note', 'reaction' )" →
// "UPDATE posts SET comment_count"; get_pending_comments_num(): "SELECT comment_post_ID, COUNT(comment_ID)
// … WHERE comment_post_ID IN (…) AND comment_approved = '0' … GROUP BY comment_post_ID"; wp_count_comments
// (get_comment_count): "SELECT comment_approved, COUNT(*) … GROUP BY comment_approved".
wpCase(
  "SUPPORTED comment counts: wp_update_comment_count_now, get_pending_comments_num, GROUP BY comment_approved",
  {
    commentCounts: [[10, 5], [11, 1], [20, 1]],
    pending: [[10, 2], [11, 1]],
    byStatus: [["0", 3], ["1", 8], ["spam", 1]],
    afterApprove: 6
  },
  async (backend) => {
    const { wp } = await site(backend);
    const notNotes = notInList("comment_type", ["note", "reaction"]);
    for (const postId of [10, 11, 20]) {
      const n = await wp.comments.all().filter(and(eq("comment_post_ID", postId), eq("comment_approved", "1"), notNotes)).count();
      await wp.posts.patch(String(postId), { comment_count: n });
    }
    const commentCounts = (await wp.posts.getMany(["10", "11", "20"])).map((p) => [p.ID, p.comment_count]);
    const pending = await wp.comments
      .all()
      .filter(and(inList("comment_post_ID", [10, 11, 20]), eq("comment_approved", "0"), notNotes))
      .groupBy("comment_post_ID", (a) => ({ num_comments: a.count() }));
    const byStatus = await wp.comments.all().filter(notNotes).groupBy("comment_approved", (a) => ({ total: a.count() }));
    // an approve click: one moderation transition + the counter, atomically incremented
    await wp.comments.patch("104", { comment_approved: "1" });
    const bumped = await wp.posts.patch("10", { comment_count: inc(1) });
    return {
      commentCounts,
      pending: pending.map((r) => [Number(r.key), r.num_comments]).sort(), // Number(): BUG, string keys on Postgres
      byStatus: byStatus.map((r) => [r.key, r.total]).sort(),
      afterApprove: bumped?.comment_count
    };
  }
);

// SUPPORTED · WP_Comment_Query with post fields (post_type, post_status, post_author …): "JOIN posts ON
// posts.ID = comments.comment_post_ID WHERE posts.post_type IN ('page')". Expressed as a two-step
// semi-join on the integer comment_post_ID. (Declaring comment_post_ID as a relationToOne and filtering
// `post.post_type` is the natural ORM way; it works on the real engines but crashes pg-mem, and grouping by
// such a relation crashes Postgres/MySQL — both BUGs in bugs.test.ts.)
wpCase(
  "SUPPORTED comments by post fields: JOIN posts on comment_post_ID — semi-join on the integer FK",
  { onPages: [120], onPublishedPosts: [100, 101, 102, 103, 106, 107, 111], onDrafts: [121], onProducts: [] },
  async (backend) => {
    const { wp } = await site(backend);
    const commentsOn = async (postFilter: Expression) => {
      const postIds = ids(await wp.posts.all().filter(postFilter).list());
      return (await wp.comments.all().filter(and(inList("comment_post_ID", postIds), eq("comment_approved", "1"))).sort("comment_ID").list()).map((c) => c.comment_ID);
    };
    return {
      onPages: await commentsOn(eq("post_type", "page")),
      onPublishedPosts: await commentsOn(publishedPosts),
      onDrafts: await commentsOn(eq("post_status", "draft")),
      onProducts: await commentsOn(eq("post_type", "product")) // no such posts: an empty IN-list
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// users — wp-includes/class-wp-user-query.php, user.php
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED · WP_User_Query role filters: a meta_query on "wp_capabilities" with compare LIKE '"editor"'
// (the serialized array is searched for the quoted role name); role__in ORs such clauses, role__not_in
// uses NOT LIKE. Users are listed orderby login (on the lower-cased shadow, see the next GAP).
wpCase(
  "SUPPORTED WP_User_Query role / role__in / role__not_in: LIKE '\"role\"' on serialized capabilities",
  {
    editors: ["Editor.Ed"],
    authorsOrSubscribers: ["author1", "sub"],
    notAdmins: ["author1", "Editor.Ed", "norole", "sub"],
    contributor: ["author1"],
    noRole: ["norole"]
  },
  async (backend) => {
    const { wp } = await site(backend);
    const usersWhere = async (metaFilter: Expression) => {
      const userIds = [...new Set((await wp.usermeta.all().filter(and(eq("meta_key", "wp_capabilities"), metaFilter)).select({ user_id: true })).map((r) => r.user_id))];
      return (await wp.users.all().filter(inList("ID", userIds)).sort("user_login_key").list()).map((u) => u.user_login);
    };
    const quoted = (role: string) => includesText("meta_value", `"${role}"`);
    return {
      editors: await usersWhere(quoted("editor")),
      authorsOrSubscribers: await usersWhere(or(quoted("author"), quoted("subscriber"))),
      notAdmins: await usersWhere(not(quoted("administrator"))),
      // the quotes matter: "author" must not match a role merely containing the word
      contributor: await usersWhere(quoted("contributor")),
      noRole: await usersWhere(eq("meta_value", serializeCaps([])))
    };
  }
);

// GAP · count_users() (strategy 'time'): ONE pass —
//   SELECT COUNT(NULLIF(meta_value LIKE '%"administrator"%', false)), COUNT(NULLIF(meta_value LIKE
//   '%"editor"%', false)), …, COUNT(NULLIF(meta_value = 'a:0:{}', false)), COUNT(*) FROM usermeta
//   INNER JOIN users ON user_id = ID WHERE meta_key = 'wp_capabilities'
// The equality column is expressible as a conditional sum (`sum(cond(cmp(…, '=', …), 1, 0))`), but value
// expressions have no LIKE/substring test, so the per-role columns are not. Workaround pinned: one count()
// per role — N+1 queries instead of one.
wpCase(
  "GAP count_users(): COUNT(NULLIF(meta_value LIKE …)) per role in one pass — one count() per role instead",
  {
    onePass: { none: 1, total: 5 },
    perRole: { administrator: 1, editor: 1, author: 1, contributor: 1, subscriber: 1 }
  },
  async (backend) => {
    const { wp } = await site(backend);
    const caps = wp.usermeta.all().filter(eq("meta_key", "wp_capabilities"));
    const onePass = await caps.aggregate((a) => ({ none: a.sum(cond(cmp(field("meta_value"), "=", serializeCaps([])), 1, 0)), total: a.count() }));
    const roles = ["administrator", "editor", "author", "contributor", "subscriber"];
    const perRole: Record<string, number> = {};
    for (const role of roles) perRole[role] = await caps.filter(includesText("meta_value", `"${role}"`)).count();
    return { onePass, perRole };
  }
);

// GAP · case-insensitive identity. username_exists( 'ADMIN' ) / email_exists() find 'admin' on MySQL's
// _ci collation, so wp_insert_user() refuses "Admin" as existing_user_login. The ORM compares binary on
// every engine (MySQL tables are utf8mb4_bin) and has no case-insensitive unique index or eq. Workaround
// pinned: lower-cased shadow columns (user_login_key, user_email_key) carrying the UNIQUE index, written
// by the app on every save, and every lookup going through them.
wpCase(
  "GAP case-insensitive user_login/user_email: binary eq misses, lower-cased shadow keys + UNIQUE work",
  {
    binaryLookup: 0,
    shadowLookup: [1],
    emailLookup: [2],
    loginDifferingInCase: "rejected",
    emailDifferingInCase: "rejected",
    genuinelyNew: "inserted"
  },
  async (backend) => {
    const { wp } = await site(backend);
    const binaryLookup = await wp.users.all().filter(eq("user_login", "ADMIN")).count();
    const shadowLookup = ids(await wp.users.all().filter(eq("user_login_key", "ADMIN".toLowerCase())).list());
    const emailLookup = ids(await wp.users.all().filter(eq("user_email_key", "ED@EXAMPLE.COM".toLowerCase())).list());
    const insert = async (ID: number, user_login: string, user_email: string) => {
      try {
        wp.users.save(wp.users.createInstance({ uuid: String(ID), ID, user_login, user_email, user_login_key: user_login.toLowerCase(), user_email_key: user_email.toLowerCase() }));
        await wp.users.persist();
        return "inserted";
      } catch {
        return "rejected";
      }
    };
    return {
      binaryLookup,
      shadowLookup,
      emailLookup,
      loginDifferingInCase: await insert(6, "Admin", "other@example.com"),
      emailDifferingInCase: await insert(7, "newbie", "AUTHOR@example.com"),
      genuinelyNew: await insert(8, "newbie", "newbie@example.com")
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// cross-cutting
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * wp_delete_post( $id, true ) (post.php): delete term relationships (and fix the counts), point
 * hierarchical children at the deleted post's parent, delete revisions, point attachments at the parent,
 * delete comments, delete meta, delete the row. WordPress runs these as separate autocommitted queries;
 * the port makes it one `orm.transaction` (save/remove only, so it is the same on the transactional
 * engines and the batching ones).
 */
async function deletePost(wp: WordPressModels, orm: RepositoryManager, id: number, failMidway = false) {
  const post = (await wp.posts.get(String(id)))!;
  const links = await wp.termRelationships.all().filter(eq("object_id", id)).list();
  const tts = await wp.termTaxonomy.getMany(links.map((l) => String(l.term_taxonomy_id)));
  const children = await wp.posts.all().filter(and(eq("post_parent", id), inList("post_type", [post.post_type, "attachment"]))).list();
  const revisions = await wp.posts.all().filter(and(eq("post_parent", id), eq("post_type", "revision"))).list();
  const comments = await wp.comments.all().filter(eq("comment_post_ID", id)).list();
  const meta = await wp.postmeta.all().filter(eq("post_id", id)).list();
  await orm.transaction(async () => {
    for (const link of links) wp.termRelationships.remove(link);
    for (const tt of tts) if (tt.count > 0) wp.termTaxonomy.save({ ...tt, count: tt.count - 1 });
    for (const child of children) wp.posts.save({ ...child, post_parent: post.post_parent });
    for (const revision of revisions) wp.posts.remove(revision, { hard: true });
    for (const comment of comments) wp.comments.remove(comment);
    if (failMidway) throw new Error("database went away");
    for (const row of meta) wp.postmeta.remove(row);
    wp.posts.remove(post, { hard: true });
  });
}

// SUPPORTED · wp_delete_post() as one atomic unit: commit deletes the post and everything hanging off it;
// a failure part-way leaves the site exactly as it was (re-read through a fresh manager, as the next
// request would — instances mutated in memory are not rolled back, as documented).
wpCase(
  "SUPPORTED wp_delete_post() in orm.transaction: cascade + re-parent commits atomically, rolls back on error",
  {
    failure: "database went away",
    before: {
      posts: [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 30, 31, 32, 40, 41, 42, 43],
      parents: [[21, 20], [22, 20], [40, 10], [43, 10]],
      links: ["10:101"],
      comments: 10,
      meta: 4,
      uncategorized: 2
    },
    afterCommit: {
      posts: [11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 23, 24, 25, 32, 40, 41, 42, 43],
      parents: [[21, 0], [22, 0], [40, 0], [43, 0]],
      links: [],
      comments: 0,
      meta: 0,
      uncategorized: 1
    }
  },
  async (backend) => {
    const snapshot = async () => {
      const { wp } = await open(backend);
      return {
        posts: sortedIds(await wp.posts.all().includeDeleted().filter(inList("post_type", ["page", "revision", "attachment", "post"])).list()),
        parents: (await wp.posts.all().filter(inList("ID", [21, 22, 40, 43])).sort("ID").list()).map((p) => [p.ID, p.post_parent]),
        links: (await wp.termRelationships.all().filter(inList("object_id", [10, 20])).listUuids()).sort(),
        comments: (await wp.comments.all().filter(inList("comment_post_ID", [10, 20])).count()),
        meta: await wp.postmeta.all().filter(eq("post_id", 10)).count(),
        uncategorized: (await wp.termTaxonomy.get("101"))?.count
      };
    };
    const { wp, orm } = await site(backend);
    await wp.termTaxonomy.patch("101", { count: 2 });
    const before = await snapshot();
    let failure = "";
    try {
      await deletePost(wp, orm, 10, true);
    } catch (error) {
      failure = (error as Error).message;
    }
    await wp.posts.persist(); // nothing of the failed attempt may still be queued
    const afterRollback = await snapshot();
    const fresh = await open(backend); // a new request: no instances mutated by the failed attempt
    await deletePost(fresh.wp, fresh.orm, 10);
    await deletePost(fresh.wp, fresh.orm, 20);
    const afterCommit = await snapshot();
    expect(afterRollback).toEqual(before);
    return { failure, before, afterCommit };
  }
);

// GAP · AUTO_INCREMENT. Every WordPress insert takes its id from the table's AUTO_INCREMENT ($wpdb->
// insert_id); the ORM has no sequence/identity column and keys records by a caller-supplied string. The
// workaround pinned: a counter row per table bumped with an atomic `inc`, whose new value `patch()`
// returns. Cost: an extra round trip per insert, and `patch()` reads the row back in a second statement
// (no UPDATE … RETURNING), so two concurrent writers can read back the same value — unlike AUTO_INCREMENT
// it is only safe with a single writer or a unique index on the id column as the backstop.
wpCase(
  "GAP AUTO_INCREMENT: no sequence — counter row + atomic inc (read-back is a second statement)",
  { created: [100, 2000, 101, 2001], missing: null, rows: [["100", 100, "Imported A"], ["101", 101, "Imported B"]] },
  async (backend) => {
    const { wp } = await site(backend);
    const nextId = async (table: string) => (await wp.sequences.patch(table, { next_id: inc(1) }))!.next_id;
    const created: number[] = [];
    for (const title of ["Imported A", "Imported B"]) {
      const ID = await nextId("wp_posts");
      wp.posts.save(wp.posts.createInstance({ uuid: String(ID), ID, post_title: title, post_date: local("2024-04-01 10:00:00"), post_date_gmt: gmt("2024-04-01 10:00:00") }));
      const meta_id = await nextId("wp_postmeta");
      wp.postmeta.save(wp.postmeta.createInstance({ uuid: String(meta_id), meta_id, post_id: ID, meta_key: "source", meta_value: "import" }));
      created.push(ID, meta_id);
    }
    await wp.posts.persist();
    const missing = await wp.sequences.patch("wp_comments", { next_id: inc(1) }); // no row yet → null, not 1
    const rows = await wp.posts.all().filter(gte("ID", 100)).sort("ID").list();
    return { created, missing, rows: rows.map((p) => [p.uuid, p.ID, p.post_title]) };
  }
);

// GAP · bigint(20) unsigned ids. WordPress ids go to 2^64-1 (sites seed AUTO_INCREMENT high for sharding
// / multi-region merges). `integer()` is a JS double: exact only to 2^53, and its validator accepts any
// Number.isInteger — 9007199254740993 silently becomes …992 (and ≥ 2^63 is stored by some engines and
// refused by others: BUG in bugs.test.ts). There is no bigint/decimal-string type. Workaround pinned: the
// id lives in the string uuid, plus a zero-padded 20-digit text key whose lexicographic order IS the
// numeric order, for ORDER BY ID / range scans.
wpCase(
  "GAP bigint unsigned ids beyond 2^53: zero-padded text key as the sortable id",
  {
    ordered: ["18446744073709551615", "9007199254740993", "9007199254740992", "42"],
    range: ["18446744073709551615", "9007199254740993"],
    integerWouldStore: 9007199254740992,
    distinct: false
  },
  async (backend) => {
    const orm = new RepositoryManager({ backend });
    const posts = orm.define({ name: "wp_big_posts", properties: { ID_key: text({ unique: true }), post_title: text() } });
    await orm.ready();
    const pad = (id: bigint) => id.toString().padStart(20, "0");
    const big = [9_007_199_254_740_993n, 9_007_199_254_740_992n, 18_446_744_073_709_551_615n, 42n];
    for (const id of big) posts.save(posts.createInstance({ uuid: id.toString(), ID_key: pad(id), post_title: `post ${id}` }));
    await posts.persist();
    const ordered = (await posts.all().sort("ID_key", true).list()).map((p) => BigInt(p.uuid));
    const range = (await posts.all().filter(and(gt("ID_key", pad(9_007_199_254_740_992n)), lt("ID_key", pad(2n ** 64n)))).list()).map((p) => p.uuid).sort();
    const asNumber = Number("9007199254740993"); // what an integer() column would have been handed
    return { ordered: ordered.map(String), range, integerWouldStore: asNumber, distinct: asNumber !== 9_007_199_254_740_992 };
  }
);

// GAP · exact decimals. WordPress core stores no money, but meta_query's type => 'DECIMAL(10,2)'
// (WP_Meta_Query::get_cast_for_type) is how shop, booking and donation plugins compare and total price
// metas. The ORM has no decimal type: float() comparisons are fine (previous GAP), but a SUM over float()
// differs in the last bits between engines (BUG wordpress-11 in bugs.test.ts). Workaround pinned: integer
// minor units (cents) in an integer() column — sums are exact and identical everywhere — formatted by the
// app. Cost: every write path converts, and a currency with 3 decimals needs a different scale.
wpCase(
  "GAP DECIMAL(10,2): no decimal type — integer cents sum exactly on every engine",
  { total: "26.09", underOneDollar: { cents: 60, formatted: "0.60" }, cheapest: [[11, "0.10"], [12, "0.20"], [13, "0.30"]] },
  async (backend) => {
    const orm = new RepositoryManager({ backend });
    const prices = orm.define({
      name: "wp_price_index",
      properties: { post_id: integer({ required: true }), cents: integer({ required: true }) },
      indexes: [{ name: "post_id", fields: ["post_id"], unique: true }]
    });
    await orm.ready();
    const toCents = (decimal: string) => {
      const [whole, fraction = ""] = decimal.split(".");
      return Number(whole) * 100 + Number(fraction.padEnd(2, "0").slice(0, 2));
    };
    const format = (cents: number) => `${Math.trunc(cents / 100)}.${String(cents % 100).padStart(2, "0")}`;
    for (const [post_id, price] of [[16, "19.99"], [19, "5.50"], [11, "0.10"], [12, "0.20"], [13, "0.30"]] as const) {
      prices.save(prices.createInstance({ uuid: String(post_id), post_id, cents: toCents(price) }));
    }
    await prices.persist();
    const total = (await prices.all().aggregate((a) => ({ cents: a.sum("cents") }))).cents;
    const small = (await prices.all().filter(lt("cents", 100)).aggregate((a) => ({ cents: a.sum("cents") }))).cents;
    const cheapest = await prices.all().sort("cents").sort("post_id").slice(0, 3).list();
    return {
      total: format(total),
      underOneDollar: { cents: small, formatted: format(small) },
      cheapest: cheapest.map((p) => [p.post_id, format(p.cents)])
    };
  }
);

// SUPPORTED · longtext + utf8mb4: post_content round-trips multi-byte text (CJK, emoji, combining marks)
// and finds an emoji by substring; equality is exact codepoints (precomposed "é" ≠ "e"+U+0301, as on
// utf8mb4_bin — WordPress does not normalize). Kept under 64 KB: a longer post_content fails on MySQL
// (text() is a 64 KB TEXT column — BUG in bugs.test.ts), and no sort on astral characters here (their
// order differs between the reference and SQLite/MySQL/Mongo — BUG in bugs.test.ts).
wpCase(
  "SUPPORTED utf8mb4 longtext: multi-byte content round trip, emoji substring, exact codepoint equality",
  {
    sameContent: true,
    utf8Bytes: 45600,
    byEmoji: [60],
    byTitle: [60],
    precomposed: [16, 32],
    decomposedIsDifferent: [],
    decomposed: [61]
  },
  async (backend) => {
    const { wp } = await site(backend);
    const body = "日本語のテキスト🙂 Ünïcödé 👩🏽‍💻 ".repeat(800); // ~43 KB of UTF-8, < 64 KB
    wp.posts.save(wp.posts.createInstance({ uuid: "60", ID: 60, post_title: "絵文字 🎉", post_content: body, post_date: local("2024-04-02 10:00:00") }));
    wp.posts.save(wp.posts.createInstance({ uuid: "61", ID: 61, post_title: "Café", post_content: "decomposed", post_date: local("2024-04-02 10:00:00") }));
    await wp.posts.persist();
    const fresh = (await open(backend)).wp;
    const back = (await fresh.posts.get("60"))!;
    return {
      sameContent: back.post_content === body,
      utf8Bytes: Buffer.byteLength(back.post_content),
      byEmoji: sortedIds(await fresh.posts.all().filter(includesText("post_content", "👩🏽‍💻")).list()),
      byTitle: sortedIds(await fresh.posts.all().filter(eq("post_title", "絵文字 🎉")).list()),
      precomposed: sortedIds(await fresh.posts.all().filter(eq("post_title", "Café culture")).list()),
      decomposedIsDifferent: sortedIds(await fresh.posts.all().filter(eq("post_title", "Café")).list()),
      decomposed: sortedIds(await fresh.posts.all().filter(eq("post_title", "Café")).list())
    };
  }
);
