/**
 * A small, deterministic WordPress site for the fixture: posts / pages / revisions / attachments /
 * nav-menu items in one `wp_posts` table, EAV meta, a category tree + tags + a nav menu, threaded
 * comments in every moderation state, users with roles in serialized usermeta, and options including
 * transients. Ids follow WordPress (uuid = decimal id). Every scenario in app.test.ts starts from it.
 */
import type { WordPressModels, Post, Comment } from "./models.ts";

/** "Now" for the fixture (transient expiry, trash age), in Unix seconds: 2024-11-26 12:00:00 UTC. */
export const NOW = 1_732_622_400;

/** The site's `gmt_offset` option: UTC+1, no DST (keeps the GMT pairs easy to read). */
export const GMT_OFFSET_HOURS = 1;

/** A site-local wall-clock reading (`post_date`), stored as if it were UTC (see models.ts). */
export const local = (wallClock: string): Date => new Date(`${wallClock.replace(" ", "T")}Z`);
/** The instant a site-local wall-clock reading denotes (`post_date_gmt`). */
export const gmt = (wallClock: string): Date => new Date(local(wallClock).getTime() - GMT_OFFSET_HOURS * 3_600_000);

/** PHP `serialize()` of a capabilities map, as `wp_capabilities` holds it. */
export const serializeCaps = (roles: string[]): string =>
  `a:${roles.length}:{${roles.map((role) => `s:${Buffer.byteLength(role)}:"${role}";b:1;`).join("")}}`;

type PostSeed = Partial<Post> & { ID: number; date: string; gmtDate?: string | null };

export function seedSite(wp: WordPressModels): void {
  // ── options ──
  const options: Array<[string, string, string]> = [
    ["siteurl", "https://example.org", "yes"],
    ["home", "https://example.org", "yes"],
    ["blogname", "My Blog", "on"],
    ["blogdescription", "Just another WordPress site", "auto-on"],
    ["active_plugins", 'a:1:{i:0;s:19:"akismet/akismet.php";}', "auto"],
    ["cron", "a:0:{}", "auto"],
    ["gmt_offset", String(GMT_OFFSET_HOURS), "yes"],
    ["widget_text", "a:0:{}", "no"],
    ["recently_edited", "", "off"],
    // transients: an expired pair, a live pair, one without a timeout, an orphaned timeout
    ["_transient_feed_abc", "<rss/>", "off"],
    ["_transient_timeout_feed_abc", String(NOW - 600), "off"],
    ["_transient_theme_roots", 'a:1:{s:7:"default";s:7:"/themes";}', "off"],
    ["_transient_timeout_theme_roots", String(NOW + 3_600), "off"],
    ["_transient_doing_cron", String(NOW - 5), "off"],
    ["_transient_timeout_orphan", String(NOW - 100), "off"],
    // matches LIKE '_transient_%' only if '_' were left a wildcard (WordPress escapes it with esc_like)
    ["xtransientxdecoy", "keep me", "no"]
  ];
  options.forEach(([option_name, option_value, autoload], i) =>
    wp.options.save(wp.options.createInstance({ uuid: String(i + 1), option_id: i + 1, option_name, option_value, autoload }))
  );

  // ── users + usermeta ──
  const users: Array<[number, string, string, string, string[]]> = [
    [1, "admin", "admin@example.com", "Admin", ["administrator"]],
    [2, "Editor.Ed", "ed@Example.com", "Jürgen Müller", ["editor"]],
    [3, "author1", "author@example.com", "Ann Author", ["author", "contributor"]],
    [4, "sub", "sub@example.com", "Sub Scriber", ["subscriber"]],
    [5, "norole", "norole@example.com", "No Role", []]
  ];
  let umeta = 2000;
  for (const [ID, user_login, user_email, display_name, roles] of users) {
    wp.users.save(
      wp.users.createInstance({
        uuid: String(ID),
        ID,
        user_login,
        user_email,
        display_name,
        user_nicename: user_login.toLowerCase().replace(/[^a-z0-9-]/g, "-"),
        user_registered: gmt("2023-06-01 10:00:00"),
        user_login_key: user_login.toLowerCase(),
        user_email_key: user_email.toLowerCase()
      })
    );
    for (const [meta_key, meta_value] of [
      ["wp_capabilities", serializeCaps(roles)],
      ["nickname", user_login],
      ["wp_user_level", roles.includes("administrator") ? "10" : roles.includes("editor") ? "7" : "0"]
    ] as const) {
      wp.usermeta.save(wp.usermeta.createInstance({ uuid: String(umeta), umeta_id: umeta++, user_id: ID, meta_key, meta_value }));
    }
  }

  // ── posts (every post_type in one table) ──
  const post = ({ ID, date, gmtDate, ...rest }: PostSeed) =>
    wp.posts.save(
      wp.posts.createInstance({
        uuid: String(ID),
        ID,
        post_date: local(date),
        // A draft's GMT date is WordPress's zero date — an absent field here.
        ...(gmtDate === null ? {} : { post_date_gmt: gmt(gmtDate ?? date) }),
        post_modified: local(date),
        post_modified_gmt: gmt(date),
        guid: `https://example.org/?p=${ID}`,
        ...rest
      })
    );
  // blog posts
  post({ ID: 10, date: "2024-01-05 10:00:00", post_title: "Hello world", post_name: "hello-world", post_author: 1, post_content: "Welcome to WordPress. This is your first post." });
  post({ ID: 11, date: "2024-01-20 09:00:00", post_title: "Second post", post_name: "second-post", post_author: 3, post_content: "The world of plugins brings news every week." });
  post({ ID: 12, date: "2024-02-10 12:00:00", post_title: "Ties A", post_name: "ties-a", post_author: 2, post_content: "Published in the same second as Ties B." });
  post({ ID: 13, date: "2024-02-10 12:00:00", post_title: "Ties B", post_name: "ties-b", post_author: 3, post_content: "Breaking: world news from Europe." });
  post({ ID: 14, date: "2024-03-01 08:00:00", gmtDate: null, post_status: "draft", post_title: "Draft idea", post_name: "", post_author: 3, post_content: "World domination plan (draft)." });
  post({ ID: 15, date: "2024-02-15 18:30:00", post_status: "private", post_title: "Private notes", post_name: "private-notes", post_author: 2, post_content: "World of secrets." });
  post({ ID: 16, date: "2024-03-03 07:45:00", post_title: "Café culture", post_name: "cafe-culture", post_author: 2, post_content: "Kaffee und Kuchen in Wien." });
  post({ ID: 17, date: "2025-01-01 00:00:00", post_status: "future", post_title: "Future post", post_name: "future-post", post_author: 1 });
  // 00:30 local on 1 March is still 29 February in GMT — the archives group by the local date.
  post({ ID: 18, date: "2024-03-01 00:30:00", post_title: "March news", post_name: "march-news", post_author: 3, post_excerpt: "World news roundup." });
  post({ ID: 19, date: "2024-02-29 23:59:59", post_title: "World News Digest", post_name: "world-news-digest", post_author: 1 });
  // pages: About(20) > {Team(21), Jobs(22) > Engineering(23)}, Contact(24) > Legal(25, draft)
  post({ ID: 20, date: "2023-12-01 10:00:00", post_type: "page", post_title: "About", post_name: "about", menu_order: 1, post_author: 1 });
  post({ ID: 21, date: "2023-12-01 10:01:00", post_type: "page", post_title: "Team", post_name: "team", post_parent: 20, menu_order: 2, post_author: 1 });
  post({ ID: 22, date: "2023-12-01 10:02:00", post_type: "page", post_title: "Jobs", post_name: "jobs", post_parent: 20, menu_order: 1, post_author: 1 });
  post({ ID: 23, date: "2023-12-01 10:03:00", post_type: "page", post_title: "Engineering", post_name: "engineering", post_parent: 22, menu_order: 0, post_author: 1 });
  post({ ID: 24, date: "2023-12-01 10:04:00", post_type: "page", post_title: "Contact", post_name: "contact", menu_order: 2, post_author: 1 });
  post({ ID: 25, date: "2023-12-01 10:05:00", gmtDate: null, post_type: "page", post_status: "draft", post_title: "Legal", post_name: "legal", post_parent: 24, post_author: 1 });
  // revisions (post_type 'revision', status 'inherit', post_parent = the revised post)
  post({ ID: 30, date: "2024-01-05 10:05:00", post_type: "revision", post_status: "inherit", post_title: "Hello world", post_name: "10-revision-v1", post_parent: 10, post_author: 1 });
  post({ ID: 31, date: "2024-01-05 10:10:00", post_type: "revision", post_status: "inherit", post_title: "Hello world!", post_name: "10-revision-v1", post_parent: 10, post_author: 1 });
  post({ ID: 32, date: "2024-03-03 07:50:00", post_type: "revision", post_status: "inherit", post_title: "Café culture", post_name: "16-revision-v1", post_parent: 16, post_author: 2 });
  // attachments (post_type 'attachment', post_parent = the post they were uploaded to, or 0)
  post({ ID: 40, date: "2024-01-05 09:58:00", post_type: "attachment", post_status: "inherit", post_title: "sunrise", post_name: "sunrise", post_parent: 10, post_mime_type: "image/jpeg" });
  post({ ID: 41, date: "2024-03-03 07:40:00", post_type: "attachment", post_status: "inherit", post_title: "logo", post_name: "logo", post_parent: 16, post_mime_type: "image/png" });
  post({ ID: 42, date: "2024-03-04 07:40:00", post_type: "attachment", post_status: "inherit", post_title: "terms", post_name: "terms", post_parent: 0, post_mime_type: "application/pdf" });
  post({ ID: 43, date: "2024-01-05 09:59:00", post_type: "attachment", post_status: "inherit", post_title: "clip", post_name: "clip", post_parent: 10, post_mime_type: "video/mp4" });
  // nav menu items (their targets live in postmeta: a page, a category, a custom URL, a child page)
  post({ ID: 50, date: "2024-01-01 00:00:00", post_type: "nav_menu_item", post_title: "", post_name: "50", menu_order: 1 });
  post({ ID: 51, date: "2024-01-01 00:00:00", post_type: "nav_menu_item", post_title: "", post_name: "51", menu_order: 3 });
  post({ ID: 52, date: "2024-01-01 00:00:00", post_type: "nav_menu_item", post_title: "Docs", post_name: "docs", menu_order: 2 });
  post({ ID: 53, date: "2024-01-01 00:00:00", post_type: "nav_menu_item", post_title: "", post_name: "53", menu_order: 4 });

  // ── postmeta ── (meta_value_num = the app-maintained numeric shadow, set where the value is numeric)
  let metaId = 1000;
  const meta = (post_id: number, meta_key: string | null, meta_value: string) => {
    const num = /^-?\d+(\.\d+)?$/.test(meta_value) ? Number(meta_value) : undefined;
    wp.postmeta.save(
      wp.postmeta.createInstance({
        uuid: String(metaId),
        meta_id: metaId++,
        post_id,
        ...(meta_key === null ? {} : { meta_key }),
        meta_value,
        ...(num === undefined ? {} : { meta_value_num: num })
      })
    );
  };
  meta(10, "_edit_lock", "1704448800:1");
  meta(10, "_thumbnail_id", "40");
  meta(10, "rating", "9");
  meta(10, "color", "blue");
  meta(11, "rating", "10");
  meta(11, "color", "red");
  meta(11, "featured", "1");
  meta(12, "rating", "7");
  meta(12, "color", "blue");
  meta(12, "size", "L");
  meta(13, "rating", "100");
  meta(13, "size", "L");
  meta(13, "featured", "1");
  meta(13, "color", "green");
  meta(15, "rating", "50");
  meta(16, "color", "blue");
  meta(16, "size", "M");
  meta(16, "tag_note", "first"); // a multi-valued key: add_post_meta( 16, 'tag_note', …, false ) twice
  meta(16, "tag_note", "second");
  meta(16, "price", "19.99");
  meta(19, "price", "5.5");
  meta(12, null, "orphan value"); // meta_key is `varchar(255) default NULL`
  for (const [item, type, object, objectId, parent, url] of [
    [50, "post_type", "page", "20", "0", ""],
    [51, "taxonomy", "category", "2", "0", ""],
    [52, "custom", "custom", "52", "0", "https://developer.wordpress.org/"],
    [53, "post_type", "page", "22", "50", ""]
  ] as const) {
    meta(item, "_menu_item_type", type);
    meta(item, "_menu_item_object", object);
    meta(item, "_menu_item_object_id", objectId);
    meta(item, "_menu_item_menu_item_parent", parent);
    meta(item, "_menu_item_url", url);
  }

  // ── terms + term_taxonomy (term_taxonomy_id = term_id + 100, so the two are never confused) ──
  const termRows: Array<[number, string, string, string, number]> = [
    [1, "Uncategorized", "uncategorized", "category", 0],
    [2, "News", "news", "category", 0],
    [3, "World", "world", "category", 2],
    [4, "Europe", "europe", "category", 3],
    [5, "Sports", "sports", "category", 0],
    [6, "featured", "featured", "post_tag", 0],
    [7, "Main Menu", "main-menu", "nav_menu", 0],
    [8, "travel", "travel", "post_tag", 0],
    [9, "food", "food", "post_tag", 0]
  ];
  for (const [term_id, name, slug, taxonomy, parent] of termRows) {
    const term = wp.terms.createInstance({ uuid: String(term_id), term_id, name, slug });
    wp.terms.save(term);
    wp.termTaxonomy.save(wp.termTaxonomy.createInstance({ uuid: String(term_id + 100), term_taxonomy_id: term_id + 100, term_id, term, taxonomy, parent }));
  }
  wp.termmeta.save(wp.termmeta.createInstance({ uuid: "3000", meta_id: 3000, term_id: 2, meta_key: "color", meta_value: "#ff0000" }));
  wp.termmeta.save(wp.termmeta.createInstance({ uuid: "3001", meta_id: 3001, term_id: 5, meta_key: "order", meta_value: "3" }));

  // ── term_relationships (uuid = the composite primary key) ──
  const rel = (object_id: number, term_taxonomy_id: number, term_order = 0) =>
    wp.termRelationships.save(wp.termRelationships.createInstance({ uuid: `${object_id}:${term_taxonomy_id}`, object_id, term_taxonomy_id, term_order }));
  rel(10, 101);
  rel(11, 102);
  rel(12, 103);
  rel(13, 104);
  rel(13, 106);
  rel(14, 102);
  rel(15, 103);
  rel(16, 104);
  rel(16, 109, 1); // food, travel, featured — the order the author entered them (taxonomy 'sort' => true)
  rel(16, 108, 2);
  rel(16, 106, 3);
  rel(18, 105);
  rel(18, 102);
  rel(19, 101);
  for (const item of [50, 51, 52, 53]) rel(item, 107);

  // ── comments ──
  const comment = (comment_ID: number, comment_post_ID: number, when: string, fields: Partial<Comment> = {}) =>
    wp.comments.save(
      wp.comments.createInstance({
        uuid: String(comment_ID),
        comment_ID,
        comment_post_ID,
        comment_date: local(when),
        comment_date_gmt: gmt(when),
        comment_author: `author-${comment_ID}`,
        comment_content: `comment ${comment_ID}`,
        ...fields
      })
    );
  comment(100, 10, "2024-01-06 08:00:00");
  comment(101, 10, "2024-01-06 09:00:00", { comment_parent: 100 });
  comment(102, 10, "2024-01-06 09:30:00", { comment_parent: 101 });
  comment(103, 10, "2024-01-06 08:00:00"); // same second as 100 — ordered by comment_ID
  comment(104, 10, "2024-01-06 10:00:00", { comment_approved: "0" });
  comment(105, 10, "2024-01-06 11:00:00", { comment_approved: "spam" });
  comment(106, 10, "2024-01-06 12:00:00", { comment_type: "note" });
  comment(107, 10, "2024-01-06 13:00:00", { comment_type: "pingback" });
  comment(108, 10, "2024-01-06 14:00:00", { comment_parent: 100, comment_approved: "0" });
  comment(110, 11, "2024-01-21 10:00:00", { comment_approved: "0" });
  comment(111, 11, "2024-01-21 11:00:00");
  comment(120, 20, "2023-12-02 10:00:00");
  comment(121, 14, "2024-03-02 10:00:00");
  wp.commentmeta.save(wp.commentmeta.createInstance({ uuid: "4000", meta_id: 4000, comment_id: 104, meta_key: "akismet_result", meta_value: "false" }));
  wp.commentmeta.save(wp.commentmeta.createInstance({ uuid: "4001", meta_id: 4001, comment_id: 105, meta_key: "akismet_result", meta_value: "true" }));

  // ── the AUTO_INCREMENT stand-in: the last id handed out per table ──
  wp.sequences.save(wp.sequences.createInstance({ uuid: "wp_posts", next_id: 99 }));
  wp.sequences.save(wp.sequences.createInstance({ uuid: "wp_postmeta", next_id: 1999 }));
}
