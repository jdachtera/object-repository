/**
 * WordPress core's data layer (wordpress-develop `src/wp-admin/includes/schema.php`) ported to this ORM —
 * a realism fixture. The slice is the eleven blog tables WordPress's query classes join over (posts,
 * postmeta, users, usermeta, terms, term_taxonomy, term_relationships, termmeta, comments, commentmeta,
 * options) plus one app-level table the port needs (`wp_sequences`, the AUTO_INCREMENT stand-in).
 * `app.test.ts` replays the application's real queries against these models on every engine; see
 * README.md for the pattern → modeling → status table.
 *
 * Modeling decisions (each one a finding, not silently glossed):
 * - **Ids.** WordPress keys rows by `bigint(20) unsigned AUTO_INCREMENT`. The ORM keys a record by a
 *   string `uuid`, so every row's uuid is its decimal id (`"42"`), and the id is ALSO kept as an
 *   `integer()` column (`ID`, `meta_id`, `term_id`, …) because WordPress orders by it (`ORDER BY meta_id`,
 *   `post_date DESC, ID DESC`) and a string uuid sorts "10" < "9". There is no auto-increment: ids are
 *   assigned by the caller (an importer keeps the source ids; new rows draw from `wp_sequences`). An
 *   `integer()` is a JS double, so ids beyond 2^53 are not representable (GAP, see app.test.ts).
 * - **Composite primary key.** `term_relationships` is keyed `(object_id, term_taxonomy_id)`: the uuid is
 *   the natural key `"<object_id>:<term_taxonomy_id>"`, so a second link of the same pair is the same
 *   record (idempotent), exactly like the PK.
 * - **Foreign keys** are plain `integer()` columns, as in WordPress (no FK constraints there either). A
 *   `relationToOne` was tried for `term_taxonomy.term_id`: the composite UNIQUE KEY over it is silently not
 *   built on Postgres/MySQL and relation filters crash pg-mem (BUGs in bugs.test.ts), so the relation
 *   (`term`) is kept only for eager loading, beside the `term_id` column that carries the constraint.
 * - **`object_id` is polymorphic**: a term relationship points at a post, a link, a nav-menu item or (in
 *   plugins) a user, depending on the taxonomy's object type. A relation names one target model, so it
 *   stays a bare integer and the caller dispatches on the taxonomy.
 * - **Dates.** WordPress stores each moment twice: `post_date` (site-local wall clock, no zone) and
 *   `post_date_gmt`. Both are `date()` (epoch ms): `post_date` holds the wall-clock reading *as if it were
 *   UTC* (so `year()`/`month()` without a zone give the local calendar parts the archives group by), and
 *   `post_date_gmt` the true instant. WordPress's zero date `0000-00-00 00:00:00` (a never-published
 *   draft's `post_date_gmt`) is an absent field.
 * - **EAV meta.** `meta_value` is `longtext` holding strings (or PHP-serialized arrays). `text()` is the
 *   faithful type. `meta_query`'s `type => NUMERIC` casts that text at query time; the ORM has no cast, so
 *   `postmeta` carries an app-maintained numeric shadow, `meta_value_num` (GAP, see app.test.ts).
 * - **Trash.** `wp_trash_post` is modelled with the ORM's soft delete (`trashed_at` marker): every read
 *   hides trashed posts, `restore()` brings back the pre-trash status unchanged (WordPress needs the
 *   `_wp_trash_meta_status` meta for that).
 * - **Case-insensitive identity.** WordPress runs on MySQL `utf8mb4_unicode_520_ci`, so `user_login`
 *   and `user_email` lookups and the option-name key ignore case. The ORM compares binary everywhere; the
 *   port adds lower-cased shadows (`user_login_key`, `user_email_key`) with the unique index on them.
 */
import type { RepositoryManager } from "../../repository/RepositoryManager.ts";
import type { Model } from "../../repository/Repository.ts";
import { text, integer, float, date, relationToOne } from "../../properties/factories.ts";

/** Define every ported WordPress table on `orm`. Returns the repositories keyed like `$wpdb`. */
export function defineWordPressModels(orm: RepositoryManager) {
  // ── options ────────────────────────────────────────────────────────────────────────────────────
  const options = orm.define({
    name: "wp_options",
    properties: {
      option_id: integer({ required: true }),
      option_name: text({ required: true }),
      option_value: text({ default: "" }), // longtext
      autoload: text({ default: "yes" }) // 'yes' | 'no' | 'on' | 'off' | 'auto' | 'auto-on' | 'auto-off'
    },
    indexes: [
      { name: "option_name", fields: ["option_name"], unique: true },
      { name: "autoload", fields: ["autoload"] }
    ]
  });

  // ── posts (posts, pages, revisions, attachments, nav_menu_items — one table, `post_type` decides) ──
  const posts = orm.define({
    name: "wp_posts",
    softDelete: { field: "trashed_at" },
    properties: {
      ID: integer({ required: true }),
      post_author: integer({ default: 0 }),
      post_date: date(), // site-local wall clock, stored as if UTC
      post_date_gmt: date(), // the instant; absent = WordPress's '0000-00-00 00:00:00'
      post_content: text({ default: "" }), // longtext
      post_title: text({ default: "" }),
      post_excerpt: text({ default: "" }),
      post_status: text({ default: "publish" }),
      comment_status: text({ default: "open" }),
      ping_status: text({ default: "open" }),
      post_password: text({ default: "" }),
      post_name: text({ default: "" }),
      post_modified: date(),
      post_modified_gmt: date(),
      post_parent: integer({ default: 0 }),
      guid: text({ default: "" }),
      menu_order: integer({ default: 0 }),
      post_type: text({ default: "post" }),
      post_mime_type: text({ default: "" }),
      comment_count: integer({ default: 0 })
    },
    indexes: [
      { name: "post_name", fields: ["post_name"] },
      { name: "type_status_date", fields: ["post_type", "post_status", "post_date", "ID"] },
      { name: "post_parent", fields: ["post_parent"] },
      { name: "post_author", fields: ["post_author"] },
      { name: "type_status_author", fields: ["post_type", "post_status", "post_author"] }
    ]
  });

  const postmeta = orm.define({
    name: "wp_postmeta",
    properties: {
      meta_id: integer({ required: true }),
      post_id: integer({ required: true }),
      meta_key: text(),
      meta_value: text(), // longtext
      // App-maintained shadow of CAST(meta_value AS SIGNED/DECIMAL) — see the NUMERIC meta_query GAP.
      meta_value_num: float()
    },
    indexes: [
      { name: "post_id", fields: ["post_id"] },
      { name: "meta_key", fields: ["meta_key"] }
    ]
  });

  // ── users ─────────────────────────────────────────────────────────────────────────────────────
  const users = orm.define({
    name: "wp_users",
    properties: {
      ID: integer({ required: true }),
      user_login: text({ required: true }),
      user_pass: text({ default: "" }),
      user_nicename: text({ default: "" }),
      user_email: text({ default: "" }),
      user_url: text({ default: "" }),
      user_registered: date(),
      user_activation_key: text({ default: "" }),
      user_status: integer({ default: 0 }),
      display_name: text({ default: "" }),
      // Lower-cased shadows standing in for MySQL's case-insensitive collation (GAP).
      user_login_key: text(),
      user_email_key: text()
    },
    indexes: [
      { name: "user_login_key", fields: ["user_login_key"], unique: true },
      { name: "user_email_key", fields: ["user_email_key"], unique: true },
      { name: "user_nicename", fields: ["user_nicename"] }
    ]
  });

  const usermeta = orm.define({
    name: "wp_usermeta",
    properties: {
      umeta_id: integer({ required: true }),
      user_id: integer({ required: true }),
      meta_key: text(),
      meta_value: text()
    },
    indexes: [
      { name: "user_id", fields: ["user_id"] },
      { name: "meta_key", fields: ["meta_key"] }
    ]
  });

  // ── taxonomy ──────────────────────────────────────────────────────────────────────────────────
  const terms = orm.define({
    name: "wp_terms",
    properties: {
      term_id: integer({ required: true }),
      name: text({ default: "" }),
      slug: text({ default: "" }),
      term_group: integer({ default: 0 })
    },
    indexes: [
      { name: "slug", fields: ["slug"] },
      { name: "name", fields: ["name"] }
    ]
  });

  const termTaxonomy = orm.define({
    name: "wp_term_taxonomy",
    properties: {
      term_taxonomy_id: integer({ required: true }),
      term_id: integer({ required: true }),
      // Eager-loaded join target (`SELECT t.*, tt.* … INNER JOIN`); never filtered on (see header).
      term: relationToOne<Model<typeof terms>>({ model: "wp_terms" }),
      taxonomy: text({ required: true }),
      description: text({ default: "" }),
      parent: integer({ default: 0 }),
      count: integer({ default: 0 })
    },
    indexes: [
      { name: "term_id_taxonomy", fields: ["term_id", "taxonomy"], unique: true },
      { name: "taxonomy", fields: ["taxonomy"] }
    ]
  });

  const termRelationships = orm.define({
    name: "wp_term_relationships",
    properties: {
      object_id: integer({ required: true }), // polymorphic: post / link / nav item, by taxonomy
      term_taxonomy_id: integer({ required: true }),
      term_order: integer({ default: 0 })
    },
    indexes: [{ name: "term_taxonomy_id", fields: ["term_taxonomy_id"] }]
  });

  const termmeta = orm.define({
    name: "wp_termmeta",
    properties: {
      meta_id: integer({ required: true }),
      term_id: integer({ required: true }),
      meta_key: text(),
      meta_value: text()
    },
    indexes: [
      { name: "term_id", fields: ["term_id"] },
      { name: "meta_key", fields: ["meta_key"] }
    ]
  });

  // ── comments ──────────────────────────────────────────────────────────────────────────────────
  const comments = orm.define({
    name: "wp_comments",
    properties: {
      comment_ID: integer({ required: true }),
      comment_post_ID: integer({ default: 0 }),
      comment_author: text({ default: "" }),
      comment_author_email: text({ default: "" }),
      comment_author_url: text({ default: "" }),
      comment_author_IP: text({ default: "" }),
      comment_date: date(),
      comment_date_gmt: date(),
      comment_content: text({ default: "" }),
      comment_karma: integer({ default: 0 }),
      comment_approved: text({ default: "1" }), // '0' | '1' | 'spam' | 'trash' | 'post-trashed'
      comment_agent: text({ default: "" }),
      comment_type: text({ default: "comment" }), // 'comment' | 'pingback' | 'trackback' | 'note' | 'reaction'
      comment_parent: integer({ default: 0 }),
      user_id: integer({ default: 0 })
    },
    indexes: [
      { name: "comment_post_ID", fields: ["comment_post_ID"] },
      { name: "comment_approved_date_gmt", fields: ["comment_approved", "comment_date_gmt"] },
      { name: "comment_date_gmt", fields: ["comment_date_gmt"] },
      { name: "comment_parent", fields: ["comment_parent"] },
      { name: "comment_author_email", fields: ["comment_author_email"] }
    ]
  });

  const commentmeta = orm.define({
    name: "wp_commentmeta",
    properties: {
      meta_id: integer({ required: true }),
      comment_id: integer({ required: true }),
      meta_key: text(),
      meta_value: text()
    },
    indexes: [
      { name: "comment_id", fields: ["comment_id"] },
      { name: "meta_key", fields: ["meta_key"] }
    ]
  });

  // ── app-level: the AUTO_INCREMENT stand-in (one row per table, uuid = table name) ──────────────
  const sequences = orm.define({
    name: "wp_sequences",
    properties: { next_id: integer({ required: true }) }
  });

  return { options, posts, postmeta, users, usermeta, terms, termTaxonomy, termRelationships, termmeta, comments, commentmeta, sequences };
}

export type WordPressModels = ReturnType<typeof defineWordPressModels>;
/**
 * Not `Model<WordPressModels["posts"]>`: `Model<>` of a repository defined with `softDelete` (or
 * `timestamps`) is `never` (BUG, see bugs.test.ts), so the instance type is read off `get()` instead.
 */
export type Post = NonNullable<Awaited<ReturnType<WordPressModels["posts"]["get"]>>>;
export type PostMeta = Model<WordPressModels["postmeta"]>;
export type User = Model<WordPressModels["users"]>;
export type Term = Model<WordPressModels["terms"]>;
export type TermTaxonomy = Model<WordPressModels["termTaxonomy"]>;
export type Comment = Model<WordPressModels["comments"]>;
export type WpOption = Model<WordPressModels["options"]>;
