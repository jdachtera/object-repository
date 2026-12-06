/**
 * Bugs found while porting Discourse — minimal reproductions, each written as `it.fails` so this file stays
 * green while the bug exists (fix the bug and the test turns red: flip it to `it`). Each one was run once as a
 * plain `it` and fails for the reason stated in its comment ("Confirmed as a plain `it`: …"). Engine-specific
 * bugs open that engine directly; the live engines skip (rather than pass) when unreachable.
 *
 * discourse-2, -3, -6 and -9 are new. discourse-1, -4, -5, -7, -8, -10 and -11 share a root cause with bugs the
 * wordpress / magento / redmine / osticket fixtures reported; they are pinned here with the Discourse code path
 * that hits them (and discourse-5 adds a new facet: computed group keys).
 */
import { describe, expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { integer, text, boolean, date, array, embedded } from "../../properties/factories.ts";
import { and, eq, isNull, inList } from "../../expressions/builders.ts";
import { field, cmp, month, dateToString } from "../../expressions/values.ts";
import { useEngines } from "../../testing/engines.testutil.ts";

const engines = useEngines("dc_");
const open = async (name: string): Promise<Backend | null> => (name === "reference" ? engines.reference() : engines.list.find((e) => e.name === name)!.open());
const utc = (y: number, m: number, d: number, h = 0): Date => new Date(Date.UTC(y, m - 1, d, h));

/** Did this write get refused? (The error class differs per engine.) */
async function refused(write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
    return false;
  } catch {
    return true;
  }
}

describe("discourse bugs", () => {
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-1 · A partial unique index (`IndexDecl.where`) is enforced as a FULL unique index on the reference,
  // SQLite, IndexedDB, pg-mem, Postgres and MySQL — only Mongo honours the predicate. (Same root cause as
  // wordpress-9.) Backend.ts documents `where` as a Mongo feature the others "skip without loss of correctness",
  // which is false for a unique index: skipping the predicate makes the constraint stricter, refusing valid data.
  // Discourse leans on partial unique indexes heavily: post_custom_fields `(post_id) UNIQUE WHERE name = 'notice'`
  // (and three more like it) — declared as such, a post with a notice can't hold ANY other custom field (the
  // first `create_singular` / `save_custom_fields` on it fails) — and post_actions' idx_unique_flags /
  // idx_unique_actions `WHERE deleted_at IS NULL AND disagreed_at IS NULL AND deferred_at IS NULL`, so a user can
  // never flag a post again after their earlier flag was rejected (disagreed), nor like again once a trashed like
  // can't be revived. The port leaves these indexes out and checks in the app (not race-safe).
  // Confirmed as a plain `it`: reference "Unique constraint violated on "dc_post_custom_fields" (post_id).",
  // SQLite the same, IndexedDB "A mutation operation in the transaction failed because a constraint was not
  // satisfied", Postgres 'duplicate key value violates unique constraint "dc_post_custom_fields_notice"', MySQL
  // "Duplicate entry '101' for key 'dc_post_custom_fields.dc_post_custom_fields_notice'", pg-mem "duplicate key
  // value violates unique constraint "dc_post_custom_fields_pkey"" (pg-mem's name for it).
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  const customFieldsOn = async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const fields = orm.define({
      name: "dc_post_custom_fields",
      properties: { post_id: integer(), name: text(), value: text() },
      indexes: [{ name: "notice", fields: ["post_id"], unique: true, where: eq("name", "notice") }]
    });
    await orm.ready();
    return fields;
  };
  for (const name of ["reference", "SQLite", "IndexedDB", "Postgres (pg-mem)", "Postgres", "MySQL"]) {
    it.fails(`discourse-1: a post with a 'notice' custom field can't get a second, unrelated custom field [${name}]`, async (context) => {
      const backend = await open(name);
      if (!backend) return context.skip();
      const fields = await customFieldsOn(backend);
      fields.save(fields.createInstance({ uuid: "1", post_id: 101, name: "notice", value: '{"type":"new_user"}' }));
      fields.save(fields.createInstance({ uuid: "2", post_id: 101, name: "action_code_who", value: "sam" }));
      await fields.persist();
      expect(await fields.all().filter(eq("post_id", 101)).count()).toBe(2);
    });
  }
  it("discourse-1 (control): Mongo honours the predicate — two fields stored, a second notice refused", async (context) => {
    const backend = await open("Mongo");
    if (!backend) return context.skip();
    const fields = await customFieldsOn(backend);
    fields.save(fields.createInstance({ uuid: "1", post_id: 101, name: "notice", value: "a" }));
    fields.save(fields.createInstance({ uuid: "2", post_id: 101, name: "action_code_who", value: "sam" }));
    await fields.persist();
    const second = await refused(async () => {
      fields.save(fields.createInstance({ uuid: "3", post_id: 101, name: "notice", value: "b" }));
      await fields.persist();
    });
    expect([await fields.all().filter(eq("post_id", 101)).count(), second]).toEqual([2, true]);
  });
  // The soft-delete flavour: PostActionCreator re-flagging after a rejected flag. Confirmed as a plain `it`:
  // "Unique constraint violated on "dc_post_actions" (user_id, post_id, targets_topic)."
  it.fails("discourse-1: re-flagging a post after the earlier flag was rejected (disagreed) is refused [reference]", async () => {
    const orm = new RepositoryManager({ backend: engines.reference() });
    const actions = orm.define({
      name: "dc_post_actions",
      properties: { user_id: integer(), post_id: integer(), post_action_type_id: integer(), targets_topic: boolean(), deleted_at: date(), disagreed_at: date(), deferred_at: date() },
      indexes: [
        {
          name: "unique_flags",
          fields: ["user_id", "post_id", "targets_topic"],
          unique: true,
          where: and(isNull("deleted_at"), isNull("disagreed_at"), isNull("deferred_at"), inList("post_action_type_id", [3, 4, 7, 8]))
        }
      ]
    });
    await orm.ready();
    actions.save(actions.createInstance({ uuid: "6", user_id: 5, post_id: 104, post_action_type_id: 8, targets_topic: false, disagreed_at: utc(2026, 1, 4) }));
    await actions.persist();
    actions.save(actions.createInstance({ uuid: "8", user_id: 5, post_id: 104, post_action_type_id: 8, targets_topic: false }));
    await actions.persist();
    expect(await actions.all().count()).toBe(2);
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-2 · NEW · MySQL: a unique index over a `text()` column is built on its first 255 characters
  // (`mysqlIndexColumns` adds a `(255)` key prefix to every TEXT column), so two DIFFERENT values that share
  // a 255-character prefix collide: the second insert fails with "Duplicate entry". Every other engine compares
  // the whole value. Discourse: topic_embeds.embed_url is `string(1000)` with `index_topic_embeds_on_embed_url
  // UNIQUE` — TopicEmbed.import of two blog articles whose URLs differ only after character 255 (long slugs plus
  // tracking query strings are common) fails on MySQL; the same holds for any long unique text key
  // (topics.external_id, user_custom_fields "ai-stream-conversation-unique-id" values). A unique prefix index is
  // not a unique index: MySQL needs a full-length key (VARCHAR(n) for `text({ length })` ≤ 768 chars, or a
  // unique index over a stored hash column).
  // Confirmed as a plain `it`: "Duplicate entry 'https://blog.example.com/2026/01/a-very-long-article-slug-a-very'
  // for key 'dc_topic_embeds.dc_topic_embeds_embed_url'".
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it.fails("discourse-2: two embed URLs that differ after character 255 collide on MySQL's unique (255) prefix index [MySQL]", async (context) => {
    const backend = await open("MySQL");
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const embeds = orm.define({ name: "dc_topic_embeds", properties: { topic_id: integer(), embed_url: text({ unique: true, length: 1000 }) } });
    await orm.ready();
    const base = "https://blog.example.com/2026/01/" + "a-very-long-article-slug-".repeat(10) + "?utm_source=newsletter&utm_campaign=";
    expect(base.length).toBeGreaterThan(255);
    embeds.save(embeds.createInstance({ uuid: "1", topic_id: 13, embed_url: base + "january" }));
    await embeds.persist();
    embeds.save(embeds.createInstance({ uuid: "2", topic_id: 14, embed_url: base + "february" }));
    await embeds.persist();
    expect(await embeds.all().count()).toBe(2);
  });
  it("discourse-2 (control): the same two URLs are both stored on Postgres", async (context) => {
    const backend = await open("Postgres");
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const embeds = orm.define({ name: "dc_topic_embeds", properties: { topic_id: integer(), embed_url: text({ unique: true, length: 1000 }) } });
    await orm.ready();
    const base = "https://blog.example.com/2026/01/" + "a-very-long-article-slug-".repeat(10) + "?utm_source=newsletter&utm_campaign=";
    embeds.save(embeds.createInstance({ uuid: "1", topic_id: 13, embed_url: base + "january" }));
    embeds.save(embeds.createInstance({ uuid: "2", topic_id: 14, embed_url: base + "february" }));
    await embeds.persist();
    expect(await embeds.all().count()).toBe(2);
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-3 · NEW · `eq(arrayField, [3])` — an exact match of a whole `array()` value — gives different
  // answers on different engines: SQLite and Mongo return the row whose array is exactly [3]; the reference,
  // IndexedDB, pg-mem, Postgres and MySQL return nothing (the reference's Compare.match is `left === right`, an
  // object-identity test for arrays, and `neq` matches everything). Repository.preprocessWhere rewrites only a
  // *scalar* comparand on an array field (to `contains`) and lets an array comparand through. QUERY_SURFACE.md
  // lists "array-value exact match" as still open, but nothing refuses it, so the same query silently returns
  // different rows per store. Discourse: Theme#user_selectable_count is `UserOption.where(theme_ids: [id]).count`
  // (Postgres `theme_ids = '{3}'`) — 0 users on the reference, 1 on SQLite. Expected: one semantics everywhere
  // (exact array equality, as SQL and Mongo define it) or a loud refusal.
  // Confirmed as a plain `it`: reference "expected [] to deeply equal [ 2 ]"; Postgres and MySQL the same.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  const themeOptionsOn = async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const options = orm.define({ name: "dc_user_options", properties: { user_id: integer(), theme_ids: array<number>() } });
    await orm.ready();
    options.save(options.createInstance({ uuid: "2", user_id: 2, theme_ids: [3] }));
    options.save(options.createInstance({ uuid: "4", user_id: 4, theme_ids: [3, 5] }));
    options.save(options.createInstance({ uuid: "1", user_id: 1, theme_ids: [] }));
    await options.persist();
    return (await options.all().filter(eq("theme_ids", [3])).list()).map((o) => o.user_id);
  };
  for (const name of ["reference", "IndexedDB", "Postgres", "MySQL"]) {
    it.fails(`discourse-3: UserOption.where(theme_ids: [3]) matches nothing [${name}]`, async (context) => {
      const backend = await open(name);
      if (!backend) return context.skip();
      expect(await themeOptionsOn(backend)).toEqual([2]);
    });
  }
  for (const name of ["SQLite", "Mongo"]) {
    it(`discourse-3 (control): the same filter returns the exact match [${name}]`, async (context) => {
      const backend = await open(name);
      if (!backend) return context.skip();
      expect(await themeOptionsOn(backend)).toEqual([2]);
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-4 · SQLite: `patch`/`patchWhere` setting a `boolean()` throws "Provided value cannot be bound to
  // SQLite parameter 1" (same root cause as magento-9 / redmine-8 / osticket-6: SQLiteBackend binds the raw JS
  // boolean). Discourse's commonest writes are boolean update_alls: Notification.read / .mark_posts_read /
  // .read_types (`update_all(read: true)` — every time a user opens the notification menu or reads a topic),
  // TopicUser `posted = false` (PostDestroyer), `liked = x.state` (update_post_action_cache). The port does them
  // as read + save (app.test.ts `updateAllBoolean`).
  // Confirmed as a plain `it`: "TypeError: Provided value cannot be bound to SQLite parameter 1."
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it.fails("discourse-4: Notification.read — update_all(read: true) as patchWhere throws on SQLite [SQLite]", async (context) => {
    const backend = await open("SQLite");
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const notifications = orm.define({ name: "dc_notifications", properties: { id: integer(), user_id: integer(), read: boolean() } });
    await orm.ready();
    notifications.save(notifications.createInstance({ uuid: "1", id: 1, user_id: 4, read: false }));
    notifications.save(notifications.createInstance({ uuid: "2", id: 2, user_id: 4, read: false }));
    await notifications.persist();
    expect(await notifications.patchWhere(and(eq("user_id", 4), eq("read", false)), { read: true })).toBe(2);
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-5 · `groupBy`/`groupByMany` keys are the raw stored values on the push-down engines, not the
  // property's type: a `boolean()` key is 0/1 on SQLite and MySQL, an `integer()` key is a numeric STRING on
  // Postgres (wordpress-6 / redmine-2 / osticket-8), and — new here — a COMPUTED boolean key (`cmp(field("id"),
  // ">", seen)`) is 0/1 on SQLite and MySQL while the reference returns true/false. Discourse:
  // Notification::Feed#counted_rows is exactly `GROUP BY notification_type, high_priority, read, id >
  // seen_notification_id`; Counts#unseen_low_priority tests `row.unseen && !row.high_priority`, so with raw keys
  // `!0`/`!1` happen to work but `row.read === false` and `grouped[type]` keyed by "2" vs 2 don't. The port
  // normalises with Boolean()/Number().
  // Confirmed as a plain `it`: SQLite and MySQL "expected [ [ 2, +0, +0 ], [ 6, +0, 1 ] ] to deeply equal
  // [ [ 2, false, false ], …(1) ]"; Postgres "expected [ [ '2', false, false ], …(1) ] to deeply equal
  // [ [ 2, false, false ], …(1) ]".
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  const feedKeys = async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const notifications = orm.define({ name: "dc_notifications", properties: { id: integer(), notification_type: integer(), high_priority: boolean(), read: boolean() } });
    await orm.ready();
    notifications.save(notifications.createInstance({ uuid: "1", id: 3_000_000_001, notification_type: 2, high_priority: false, read: false }));
    notifications.save(notifications.createInstance({ uuid: "2", id: 3_000_000_007, notification_type: 6, high_priority: true, read: false }));
    await notifications.persist();
    const rows = await notifications.all().groupByMany([field("notification_type"), field("read"), cmp(field("id"), ">", 3_000_000_002)], (a) => ({ n: a.count() }));
    return rows.map((g) => g.key).sort((a, b) => Number(a[0]) - Number(b[0]));
  };
  for (const name of ["SQLite", "MySQL", "Postgres"]) {
    it.fails(`discourse-5: Notification::Feed group keys (type, read, id > seen) come back as raw driver values [${name}]`, async (context) => {
      const backend = await open(name);
      if (!backend) return context.skip();
      expect(await feedKeys(backend)).toEqual([
        [2, false, false],
        [6, false, true]
      ]);
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-6 · NEW (pg-mem) · An equality or IN filter on a dotted path into an `embedded()` field crashes on
  // pg-mem: the Postgres dialect pushes it down as `("data"::jsonb #> '{display_username}') = ?::jsonb`, which
  // pg-mem cannot parse ("Your query failed to parse"); `gt` on the same path works, live Postgres is fine.
  // (wordpress-10 reported the same parser failure for relation filters; embedded paths are affected too.)
  // Discourse: Jobs::UpdateUsername's `WHERE data::jsonb ->> 'display_username' = :old_username`, the bookmark
  // visibility rule `data::jsonb->>'bookmarkable_type' = …` in Notification::Feed. Low severity — a test-double
  // engine — but it is one of the harness's engines, so app.test.ts runs that case on every engine but pg-mem.
  // Confirmed as a plain `it`: "💔 Your query failed to parse. Unexpected op_compare token: ">"" (the `#>`).
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it.fails("discourse-6: eq on an embedded dotted path (notifications.data.display_username) fails to parse [Postgres (pg-mem)]", async (context) => {
    const backend = await open("Postgres (pg-mem)");
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const notifications = orm.define({ name: "dc_notifications", properties: { user_id: integer(), data: embedded<{ display_username?: string }>() } });
    await orm.ready();
    notifications.save(notifications.createInstance({ uuid: "1", user_id: 4, data: { display_username: "sam" } }));
    notifications.save(notifications.createInstance({ uuid: "2", user_id: 4, data: { display_username: "jorg" } }));
    await notifications.persist();
    expect((await notifications.all().filter(eq("data.display_username", "sam")).list()).map((n) => n.uuid)).toEqual(["1"]);
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-7 · MySQL: `text()` is a MySQL TEXT column (65,535 bytes), so a post of 32,000 CJK characters
  // (96 KB of UTF-8) is refused with "Data too long for column 'raw'" — within Discourse's own default
  // max_post_length of 32,000 characters, and `cooked` (the rendered HTML) is longer still. Discourse's posts.raw
  // and posts.cooked are Postgres `text` (1 GB). Same root cause as wordpress-4 / redmine-5 / osticket-7
  // (`MYSQL_TYPES.text = "text"` in src/backends/sql/dialect.ts; the comment there says "no length cap").
  // Confirmed as a plain `it`: "Data too long for column 'raw' at row 1".
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it.fails("discourse-7: a 32,000-character Chinese post (96 KB) is refused on MySQL [MySQL]", async (context) => {
    const backend = await open("MySQL");
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const posts = orm.define({ name: "dc_posts", properties: { topic_id: integer(), raw: text() } });
    await orm.ready();
    const raw = "登录在Safari上失败了。".repeat(2_667).slice(0, 32_000);
    posts.save(posts.createInstance({ uuid: "1", topic_id: 11, raw }));
    await posts.persist();
    expect((await posts.get("1"))!.raw.length).toBe(32_000);
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-8 · Mongo: `orm.transaction` is not atomic. PostCreator#create builds the topic (and bumps its
  // counters) and inserts the post in one `Post.transaction`; when the post insert violates UNIQUE (topic_id,
  // post_number) — the race the DistributedMutex guards — Discourse rolls the topic back. On Mongo the
  // write-batching fallback flushes one bulkWrite per collection, so the topic's write lands before the posts'
  // bulkWrite fails: the transaction throws, but the topic counter is already bumped (an orphan/overcounted
  // topic). Every other engine stores nothing (except pg-mem, which never rolls back a failed statement — an
  // emulator limitation noted by the osticket fixture). Same root cause as osticket-3 (`MongoBackend.persist`);
  // the README promises "commits together … or rolls back … nothing is persisted".
  // Confirmed as a plain `it`: "expected 9 to be 8" (highest_post_number was bumped although the transaction threw).
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it.fails("discourse-8: a PostCreator transaction whose post insert hits UNIQUE (topic_id, post_number) still bumps the topic [Mongo]", async (context) => {
    const backend = await open("Mongo");
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const topics = orm.define({ name: "dc_topics", properties: { id: integer(), highest_post_number: integer() } });
    const posts = orm.define({ name: "dc_posts", properties: { topic_id: integer(), post_number: integer() }, indexes: [{ name: "tpn", fields: ["topic_id", "post_number"], unique: true }] });
    await orm.ready();
    topics.save(topics.createInstance({ uuid: "11", id: 11, highest_post_number: 8 }));
    posts.save(posts.createInstance({ uuid: "108", topic_id: 11, post_number: 8 }));
    await topics.persist();
    const threw = await refused(() =>
      orm.transaction(async () => {
        const topic = (await topics.get("11"))!;
        topics.save(Object.assign(topic, { highest_post_number: 9 }));
        posts.save(posts.createInstance({ uuid: "109", topic_id: 11, post_number: 8 })); // a racing creator's number
      })
    );
    const fresh = new RepositoryManager({ backend }).define({ name: "dc_topics", properties: { id: integer(), highest_post_number: integer() } });
    expect(threw).toBe(true);
    expect((await fresh.get("11"))!.highest_post_number).toBe(8);
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-9 · NEW · Mongo: date bucketing (`dateToString`, `year`/`month`/… value expressions) throws for a
  // date within ±24.8 days of 1970-01-01 — "Unsupported conversion from int to date in $convert with no onError
  // value". A `date()` is stored as epoch milliseconds; a JS number that fits in 32 bits is written by the driver
  // as BSON int32, and `$toDate` accepts double/long but not int. Later dates are stored as doubles and work, so
  // the failure appears only when such a row is in the grouped set — and then the whole aggregate fails. Every
  // other engine buckets them. Discourse: users.date_of_birth — discourse-cakeday's birthday lists group and
  // filter by month/day of date_of_birth, and anyone born 1969-12-07 … 1970-01-24 breaks the query for everyone.
  // Expected: store dates as a 64-bit type (Long / BSON Date) or convert with `$toLong` first.
  // Confirmed as a plain `it`: "Executor error during aggregate command … Unsupported conversion from int to date
  // in $convert with no onError value".
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  const birthdays = async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const users = orm.define({ name: "dc_users", properties: { username: text(), date_of_birth: date() } });
    await orm.ready();
    users.save(users.createInstance({ uuid: "1", username: "sam", date_of_birth: utc(1985, 1, 12) }));
    users.save(users.createInstance({ uuid: "2", username: "jorg", date_of_birth: utc(1970, 1, 10) }));
    users.save(users.createInstance({ uuid: "3", username: "ana", date_of_birth: utc(1969, 12, 20) }));
    await users.persist();
    const byMonth = await users.all().groupByExpr(month(field("date_of_birth")), (a) => ({ n: a.count() }));
    const byDay = await users.all().groupByExpr(dateToString(field("date_of_birth"), "%m-%d"), (a) => ({ n: a.count() }));
    return { byMonth: byMonth.map((g) => [Number(g.key), g.n]).sort((a, b) => a[0]! - b[0]!), byDay: byDay.map((g) => String(g.key)).sort() };
  };
  it.fails("discourse-9: birthdays grouped by month fail when a date_of_birth is within 24.8 days of the epoch [Mongo]", async (context) => {
    const backend = await open("Mongo");
    if (!backend) return context.skip();
    expect(await birthdays(backend)).toEqual({ byMonth: [[1, 2], [12, 1]], byDay: ["01-10", "01-12", "12-20"] });
  });
  it("discourse-9 (control): the reference buckets the same dates", async () => {
    expect(await birthdays(engines.reference())).toEqual({ byMonth: [[1, 2], [12, 1]], byDay: ["01-10", "01-12", "12-20"] });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-10 · reference / IndexedDB: an aggregate over a `date()` field reduces hydrated `Date` objects
  // and drops them as non-numbers → `max(created_at)` is 0 (same root cause as redmine-1). Discourse:
  // Topic.reset_highest / reset_all_highest! set `last_posted_at = MAX(created_at)` of the live posts after every
  // post deletion — 1970-01-01 on the reference; SQLite/Postgres/MySQL/Mongo push down and are right. The port
  // reads the newest post with ORDER BY created_at DESC LIMIT 1 instead.
  // Confirmed as a plain `it`: "expected +0 to be 1767607200000".
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it.fails("discourse-10: Topic.reset_highest's MAX(created_at) is 0 on the reference [reference]", async () => {
    const orm = new RepositoryManager({ backend: engines.reference() });
    const posts = orm.define({ name: "dc_posts", properties: { topic_id: integer(), created_at: date() } });
    posts.save(posts.createInstance({ uuid: "107", topic_id: 11, created_at: utc(2026, 1, 4) }));
    posts.save(posts.createInstance({ uuid: "108", topic_id: 11, created_at: utc(2026, 1, 5, 10) }));
    await posts.persist();
    const { last } = await posts.all().filter(eq("topic_id", 11)).aggregate((a) => ({ last: a.max(field("created_at")) }));
    expect(last).toBe(utc(2026, 1, 5, 10).getTime());
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-11 · live Postgres orders and compares text by the database collation (en_US.utf8), the other
  // engines by code point (same root cause as wordpress-1 / redmine-6 / magento-1). Discourse sorts tags by name
  // (Tag.top_tags `ORDER BY sum_topic_count DESC, tag_name ASC`, the tag chooser, /tags), and hyphenated tag
  // names are the norm: "feature-request" sorts before "featured" everywhere but Postgres, which ignores the
  // hyphen at the first level. A keyset cursor over tag names would skip or repeat tags there.
  // Confirmed as a plain `it`: "expected [ 'faq', 'featured', 'feature-request', 'ux' ] to deeply equal
  // [ 'faq', 'feature-request', 'featured', 'ux' ]".
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it.fails("discourse-11: tags ORDER BY name puts 'featured' before 'feature-request' on live Postgres [Postgres]", async (context) => {
    const backend = await open("Postgres");
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const tags = orm.define({ name: "dc_tags", properties: { name: text({ unique: true }) } });
    await orm.ready();
    for (const name of ["ux", "featured", "feature-request", "faq"]) tags.save(tags.createInstance({ uuid: name, name }));
    await tags.persist();
    expect((await tags.all().sort("name").list()).map((t) => t.name)).toEqual(["faq", "feature-request", "featured", "ux"]);
  });
});
