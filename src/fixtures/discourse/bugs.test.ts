/**
 * Bugs found while porting Discourse, kept as regression tests: each case asserts the correct behaviour.
 * Engine-specific cases open that engine directly; the live engines skip when unreachable.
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
  // discourse-1 · A partial unique index (`IndexDecl.where`) must constrain only the rows its predicate matches.
  // Discourse relies on them: post_custom_fields `(post_id) UNIQUE WHERE name = 'notice'` (a post with a notice
  // can still hold other custom fields), and post_actions' idx_unique_flags `WHERE deleted_at IS NULL AND
  // disagreed_at IS NULL AND deferred_at IS NULL` (a user may flag again after an earlier flag was rejected).
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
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
    it(`discourse-1: a post with a 'notice' custom field can get a second, unrelated custom field [${name}]`, async (context) => {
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
  // The soft-delete flavour: PostActionCreator re-flagging after a rejected flag.
  it("discourse-1: re-flagging a post after the earlier flag was rejected (disagreed) is stored [reference]", async () => {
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
  // discourse-2 · MySQL: a unique index over a `text()` column must compare the whole value, not a 255-character
  // prefix. topic_embeds.embed_url is `string(1000) UNIQUE`; two article URLs that differ only after character
  // 255 (long slugs plus tracking query strings) must both import.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("discourse-2: two embed URLs that differ after character 255 are both stored under a unique index [MySQL]", async (context) => {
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
  // discourse-3 · `eq(arrayField, [3])` is exact whole-array equality on every engine. Theme#user_selectable_count
  // is `UserOption.where(theme_ids: [id]).count` (Postgres `theme_ids = '{3}'`).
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
    it(`discourse-3: UserOption.where(theme_ids: [3]) returns the exact match [${name}]`, async (context) => {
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
  // discourse-4 · SQLite: `patch`/`patchWhere` can set a `boolean()`. Discourse's commonest writes are boolean
  // update_alls: Notification.read / .mark_posts_read (`update_all(read: true)`), TopicUser `posted = false`,
  // `liked = x.state`.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("discourse-4: Notification.read — update_all(read: true) as patchWhere writes the boolean [SQLite]", async (context) => {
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
  // discourse-5 · `groupBy`/`groupByMany` keys come back in the property's (or expression's) type on every
  // engine: booleans as booleans, integers as numbers, including a computed key (`cmp(field("id"), ">", seen)`).
  // Notification::Feed#counted_rows is `GROUP BY notification_type, high_priority, read, id > seen_notification_id`.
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
    it(`discourse-5: Notification::Feed group keys (type, read, id > seen) come back as numbers and booleans [${name}]`, async (context) => {
      const backend = await open(name);
      if (!backend) return context.skip();
      expect(await feedKeys(backend)).toEqual([
        [2, false, false],
        [6, false, true]
      ]);
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-6 · pg-mem: an equality filter on a dotted path into an `embedded()` field must compile to SQL
  // pg-mem parses. Jobs::UpdateUsername's `WHERE data::jsonb ->> 'display_username' = :old_username`.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("discourse-6: eq on an embedded dotted path (notifications.data.display_username) finds the row [Postgres (pg-mem)]", async (context) => {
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
  // discourse-7 · MySQL: `text()` must hold more than 64 KB. A 32,000-character CJK post (96 KB of UTF-8) is within
  // Discourse's default max_post_length; posts.raw and posts.cooked are Postgres `text`.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("discourse-7: a 32,000-character Chinese post (96 KB) is stored [MySQL]", async (context) => {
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
  // discourse-8 · Mongo: `orm.transaction` is all-or-nothing. PostCreator bumps the topic's counters and inserts
  // the post in one `Post.transaction`; when the insert violates UNIQUE (topic_id, post_number), the topic must
  // be left unchanged.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("discourse-8: a PostCreator transaction whose post insert hits UNIQUE (topic_id, post_number) throws and leaves the topic unchanged [Mongo]", async (context) => {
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
  // discourse-9 · Mongo: date bucketing (`dateToString`, `month`, …) works for dates within ±24.8 days of the
  // epoch, which the driver stores as int32. discourse-cakeday groups users.date_of_birth by month/day.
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
  it("discourse-9: birthdays group by month and day when a date_of_birth is within 24.8 days of the epoch [Mongo]", async (context) => {
    const backend = await open("Mongo");
    if (!backend) return context.skip();
    expect(await birthdays(backend)).toEqual({ byMonth: [[1, 2], [12, 1]], byDay: ["01-10", "01-12", "12-20"] });
  });
  it("discourse-9 (control): the reference buckets the same dates", async () => {
    expect(await birthdays(engines.reference())).toEqual({ byMonth: [[1, 2], [12, 1]], byDay: ["01-10", "01-12", "12-20"] });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-10 · reference / IndexedDB: `max()` over a `date()` field returns the newest date.
  // Topic.reset_highest sets `last_posted_at = MAX(created_at)` of the live posts.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("discourse-10: Topic.reset_highest's MAX(created_at) is the newest post's epoch ms [reference]", async () => {
    const orm = new RepositoryManager({ backend: engines.reference() });
    const posts = orm.define({ name: "dc_posts", properties: { topic_id: integer(), created_at: date() } });
    posts.save(posts.createInstance({ uuid: "107", topic_id: 11, created_at: utc(2026, 1, 4) }));
    posts.save(posts.createInstance({ uuid: "108", topic_id: 11, created_at: utc(2026, 1, 5, 10) }));
    await posts.persist();
    const { last } = await posts.all().filter(eq("topic_id", 11)).aggregate((a) => ({ last: a.max(field("created_at")) }));
    expect(last).toBe(utc(2026, 1, 5, 10).getTime());
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // discourse-11 · live Postgres: text sorts in code-point order, as on the other engines. Tags are sorted by
  // name (Tag.top_tags, /tags), and "feature-request" must come before "featured".
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("discourse-11: tags ORDER BY name puts 'feature-request' before 'featured' (code-point order) [Postgres]", async (context) => {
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
