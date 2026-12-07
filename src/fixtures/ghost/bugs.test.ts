/**
 * Bugs found while porting Ghost (see README.md) — minimal reproductions, each written as `it.fails` and
 * asserting the CORRECT behaviour, so this file stays green while the bug exists and turns red once it is
 * fixed (then flip it to `it`). Each was run once as a plain `it`; the comment says what it failed with.
 * Engine-specific bugs open that engine directly; the live engines skip (rather than pass) when unreachable.
 *
 * New here: ghost-1 (Mongo keyset paging over a repeated sort key), ghost-2 (Mongo empty `$or`/`$and`),
 * ghost-3 (a property named `uuid`), ghost-6 (stale identity map after a transaction-scope write). ghost-4,
 * -5, -7, -8, -9 and -10 share a root cause with bugs earlier fixtures reported; they are pinned with the Ghost
 * code path that hits them (ghost-7 adds a facet: comparisons inside aggregate value expressions).
 */
import { describe, expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { text, date, relationToMany } from "../../properties/factories.ts";
import { eq, inList } from "../../expressions/builders.ts";
import { field, cond, cmp } from "../../expressions/values.ts";
import { useEngines } from "../../testing/engines.testutil.ts";
import { defineGhostModels, objectId, objectIds } from "./models.ts";
import { seedSite, NOW, ID, at } from "./seed.ts";

const engines = useEngines("gh_");

/** The named engine, fresh and empty (`reference` = the in-memory reference); skips when unreachable. */
async function open(name: string, skip: () => void): Promise<Backend> {
  if (name === "reference") return engines.reference();
  const backend = await engines.list.find((e) => e.name === name)!.open();
  if (!backend) skip();
  return backend!;
}

/** Run `scenario` on the reference and on `name`, and require they agree. */
async function agrees(name: string, skip: () => void, scenario: (backend: Backend) => Promise<unknown>): Promise<void> {
  const expected = await scenario(engines.reference());
  const backend = await open(name, skip);
  try {
    expect(await scenario(backend)).toEqual(expected);
  } finally {
    (backend as Partial<{ close(): void }>).close?.();
  }
}

/** A fresh manager with the Ghost models and the seeded site. */
async function ghost(backend: Backend) {
  const orm = new RepositoryManager({ backend, generateId: objectIds(NOW) });
  const g = defineGhostModels(orm);
  await orm.ready();
  seedSite(g);
  await g.posts.persist();
  return { orm, g };
}

describe("ghost bugs", () => {
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-1 · NEW · Mongo: keyset `page()` returns duplicates and drops rows when the query sorts by `uuid`.
  // Ghost's lists all end in `id DESC` (members browse `created_at DESC, id DESC`; the newsletter audience
  // `ORDER BY id DESC`; posts `published_at DESC, updated_at DESC, id DESC`) — with ObjectId keys that IS the
  // creation-order tie-break, so the natural keyset port is `.sort("created_at", true).sort("uuid", true)
  // .page(...)`. `page()` appends its own `uuid ASC` tie-breaker, so the plan's order holds `uuid` twice, and
  // MongoBackend's findOptions builds the sort with `Object.fromEntries(...)`: the second `uuid`/`_id` key
  // overwrites the first's DIRECTION in place, so Mongo sorts `created_at DESC, _id ASC` while the cursor
  // predicate seeks `_id < last` (DESC). Members imported in the same second (Ghost's importer) are then
  // paged as [m7,m6,m5] [m1,m2,m3] [m1,m2]: m1/m2 twice, m4 never. `.sort("uuid", true).page()` alone
  // (the audience order) pages ascending-sorted rows with a descending seek. Every other engine is right.
  // Also visible without `page()`: `.sort("x").sort("x", true)` sorts DESC on Mongo, ASC everywhere else.
  // Suspected cause: src/backends/mongo/MongoBackend.ts findOptions (`Object.fromEntries(plan.order.map(...))`).
  // Confirmed as a plain `it`: received pages [["m7","m6","m5"],["m1","m2","m3"],["m1","m2"]] vs the
  // reference's [["m7","m6","m5"],["m4","m3","m2"],["m1"]]; idDesc likewise out of order.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it.fails("ghost-1 BUG: keyset page() over `created_at DESC, id DESC` (and `id DESC`) duplicates and skips members [Mongo]", async (ctx) => {
    await agrees("Mongo", () => ctx.skip(), async (backend) => {
      const orm = new RepositoryManager({ backend });
      const members = orm.define({ name: "gh_members", properties: { email: text(), created_at: date() } });
      await orm.ready();
      const imported = at("2024-02-01T00:00:00Z");
      for (let i = 1; i <= 7; i++) {
        const created = i <= 4 ? imported : new Date(imported.getTime() + i * 1000);
        members.save(members.createInstance({ uuid: objectId(created, i), email: `m${i}`, created_at: created }));
      }
      await members.persist();
      const walk = async (query: () => ReturnType<typeof members.all>) => {
        const pages: string[][] = [];
        let page = await query().page({ limit: 3 });
        pages.push(page.items.map((m) => m.email));
        while (page.hasMore) {
          page = await query().page({ limit: 3, after: page.nextCursor });
          pages.push(page.items.map((m) => m.email));
        }
        return pages;
      };
      return {
        createdAtIdDesc: await walk(() => members.all().sort("created_at", true).sort("uuid", true)),
        idDesc: await walk(() => members.all().sort("uuid", true))
      };
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-2 · NEW · Mongo: a filter that compiles to an empty `or()`/`and()` throws "$or argument must be a
  // non-empty array" instead of matching nothing (or everything, for `and()`). The library produces one
  // itself: a relation-path filter on a `relationToMany` (`eq("tags.slug", x)`, `inList("tags.slug", [...])`)
  // is rewritten by Repository.preprocessWhere into `or(...uuids.map(contains))` — with zero uuids when no tag
  // matches. In Ghost that is any `tag:` filter naming a tag that doesn't exist (yet): a theme's
  // `{{#get "posts" filter="tag:podcast"}}` before the podcast tag is created, the Content API with a stale tag
  // link — and `patchWhere` through such a filter. The reference, SQLite, IndexedDB, pg-mem, Postgres and MySQL
  // all return [] / 0. Suspected cause: src/backends/mongo/MongoBackend.ts `or()`/`and()` visitor emit
  // `{ $or: [] }` / `{ $and: [] }`; src/repository/Repository.ts preprocessWhere (relationToMany branch) builds
  // an `or()` of zero terms.
  // Confirmed as a plain `it`: "$or argument must be a non-empty array" (MongoServerError).
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it.fails("ghost-2 BUG: `tag:<missing>` through a relationToMany filter (and or()/and() with no terms) throws on Mongo", async (ctx) => {
    await agrees("Mongo", () => ctx.skip(), async (backend) => {
      type Tag = { uuid: string; slug: string };
      const orm = new RepositoryManager({ backend });
      const tags = orm.define({ name: "gh_alt_tags", properties: { slug: text({ unique: true }) } });
      const posts = orm.define({ name: "gh_alt_posts", properties: { title: text(), tags: relationToMany<Tag>({ model: "gh_alt_tags" }) } });
      await orm.ready();
      const news = tags.createInstance({ uuid: "t1", slug: "news" });
      tags.save(news);
      posts.save(posts.createInstance({ uuid: "p1", title: "Hello", tags: [news] }));
      await posts.persist();
      return {
        missingTag: (await posts.all().filter(eq("tags.slug", "podcast")).list()).map((p) => p.title),
        missingTags: await posts.all().filter(inList("tags.slug", ["podcast", "video"])).count(),
        patchThroughMissing: await posts.patchWhere(eq("tags.slug", "podcast"), { title: "x" })
      };
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-3 · NEW · A property named `uuid` is accepted by `define()`, then behaves differently per engine.
  // Ghost has its own `uuid` columns — members.uuid (UNIQUE; the key of every unsubscribe / newsletter
  // preferences link and of email_recipients.member_uuid), posts.uuid, newsletters.uuid, emails.uuid — so
  // `uuid: text({ unique: true })` is the natural transcription. The library's identity field is `uuid`:
  // on Postgres / MySQL / pg-mem the table DDL lists the column twice and provisioning fails
  // (`orm.ready()` rejects: 'column "uuid" specified more than once' / "Duplicate column name 'uuid'" /
  // 'Column "uuid" already exists'), while the reference, SQLite, IndexedDB and Mongo silently treat the
  // property AS the identity (Ghost's uuid would overwrite the ObjectId id, or vice versa). It should be
  // refused when the model is defined, on every engine, with an error naming the reserved field.
  // Suspected cause: src/repository/RepositoryManager.ts define() (no reserved-name check);
  // src/backends/sql/dialect.ts columnDefs() emits `uuid` PRIMARY KEY plus every field.
  // Confirmed as a plain `it`: reference — define() did not throw (the save/get round-trip "worked");
  // Postgres — "column "uuid" specified more than once" from ready() vs the reference's value.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("ghost-3 BUG: define() accepts a property named `uuid` (it should refuse the reserved identity name) [reference]", () => {
    const orm = new RepositoryManager({ backend: engines.reference() });
    expect(() => orm.define({ name: "gh_members", properties: { uuid: text({ unique: true }), email: text() } })).toThrow(/uuid/);
  });
  // (The scenario reports define()'s refusal rather than throwing it, so the engines are compared on it.)
  for (const name of ["Postgres (pg-mem)", "Postgres", "MySQL"]) {
    it(`ghost-3 BUG: a \`uuid\` property breaks table provisioning here but aliases the identity on the reference [${name}]`, async (ctx) => {
      await agrees(name, () => ctx.skip(), async (backend) => {
        const orm = new RepositoryManager({ backend });
        const define = () => orm.define({ name: "gh_members", properties: { uuid: text({ unique: true }), email: text() } });
        let members: ReturnType<typeof define>;
        try {
          members = define();
        } catch (error) {
          return `define() refused: ${/"uuid" is reserved/.test((error as Error).message)}`;
        }
        await orm.ready();
        members.save(members.createInstance({ uuid: "6750a1b20000000000000001", email: "zoe@example.org" }));
        await members.persist();
        return (await members.all().list()).map((m) => [m.uuid, m.email]);
      });
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-4 · MySQL: `text()` is a 65,535-byte TEXT column, so a post whose lexical document (or html,
  // plaintext, mobiledoc, emails.html) exceeds 64 KB is refused: "Data too long for column 'lexical'".
  // Ghost declares all of them `fieldtype: 'long'` (LONGTEXT, maxlength 1,000,000,000): a long-read article
  // with embedded cards is routinely over 64 KB of lexical JSON. Same root cause as wordpress-4 /
  // discourse-7. Suspected cause: src/backends/sql/dialect.ts MYSQL_TYPES.text = "text".
  // Confirmed as a plain `it`: "Data too long for column 'lexical' at row 1".
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it.fails("ghost-4 BUG: a 100 KB lexical document is refused (TEXT, not LONGTEXT) [MySQL]", async (ctx) => {
    await agrees("MySQL", () => ctx.skip(), async (backend) => {
      const { g } = await ghost(backend);
      const lexical = JSON.stringify({ root: { children: Array.from({ length: 2500 }, (_, i) => ({ type: "paragraph", text: `Absatz ${i} — Grüße 👋` })) } });
      g.posts.save(g.posts.createInstance({ uuid: objectId(NOW, 1), title: "Long read", slug: "long-read", lexical, created_at: NOW, updated_at: NOW }));
      await g.posts.persist();
      return (await g.posts.get(objectId(NOW, 1)))!.lexical!.length;
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-5 · SQLite: `patch()` / `patchWhere()` setting a `boolean()` throws "Provided value cannot be bound
  // to SQLite parameter 1". Ghost's EmailSuppressedEvent handler is `memberRepository.update({ email_disabled:
  // true }, { id })` (members-api.js) — every hard bounce / spam complaint; also offers' archive (`active:
  // false`), `cancel_at_period_end`, posts' `featured`. Same root cause as discourse-4 / magento-9.
  // Suspected cause: src/backends/sqlite/SQLiteBackend.ts setFieldsExpr / patchDataExpr bind JS booleans.
  // Confirmed as a plain `it`: "Provided value cannot be bound to SQLite parameter 1."
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it.fails("ghost-5 BUG: patching a boolean (email_disabled on suppression) throws [SQLite]", async (ctx) => {
    await agrees("SQLite", () => ctx.skip(), async (backend) => {
      const { g } = await ghost(backend);
      await g.members.patch(ID.zoe, { email_disabled: true });
      const archived = await g.offers.patchWhere(eq("code", "trial7"), { active: false });
      return { zoe: (await g.members.get(ID.zoe))!.email_disabled, archived };
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-6 · NEW · every engine: after a transaction writes through `tx.repository(...)`, the OUTER
  // repository keeps serving the pre-transaction instance from its identity map — and saving it silently
  // reverts the committed write. Ghost's linkSubscription runs in `_Member.transaction` and flips the member
  // to `paid`; the Admin member editor then saves the member (a note, a label) — on this library through the
  // outer repository, whose `get()` still returns `status: 'free'`. The save's dirty diff is taken against
  // the baseline the change feed DID refresh (paid), so `status` counts as changed and `free` is written
  // back: a paying member loses access. The change-feed handler in Repository updates the baseline and
  // invalidates cached query results, but leaves the cached instance untouched (only a removal or a
  // soft-delete evicts it). Expected: `get()` after the commit reflects the committed row (refresh or evict
  // the cached instance), and an untouched field isn't written back.
  // Suspected cause: src/repository/Repository.ts constructor's `backend.changes(...)` handler.
  // Confirmed as a plain `it` (same result on all 7 engines): received { afterCommit: "free", stored:
  // ["free", "vip"] } vs expected { afterCommit: "paid", stored: ["paid", "vip"] }.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  for (const name of ["reference", "SQLite", "Postgres", "Mongo"]) {
    it(`ghost-6 BUG: outer get() returns the pre-transaction member and saving it reverts the committed status [${name}]`, async (ctx) => {
      const backend = await open(name, () => ctx.skip());
      try {
        const { orm, g } = await ghost(backend);
        const held = (await g.members.get(ID.bob))!; // the Admin API loaded Bob before the webhook
        await orm.transaction(async (tx) => {
          const members = tx.repository<typeof g.members>("gh_members");
          const bob = (await members.get(ID.bob))!;
          members.save({ ...bob, status: "paid" });
        });
        const afterCommit = (await g.members.get(ID.bob))!.status;
        g.members.save({ ...held, note: "vip" });
        await g.members.persist();
        const fresh = new RepositoryManager({ backend });
        const stored = (await defineGhostModels(fresh).members.get(ID.bob))!;
        expect({ afterCommit, stored: [stored.status, stored.note] }).toEqual({ afterCommit: "paid", stored: ["paid", "vip"] });
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-7 · reference + IndexedDB: an aggregate whose value expression COMPARES a `date()` field is
  // evaluated against hydrated `Date` objects, so `sum(cond(cmp(field("opened_at"), ">", 0), 1, 0))` — the
  // port of aggregateMemberStatsBatch's `SUM(CASE WHEN email_recipients.opened_at IS NOT NULL THEN 1 ELSE 0
  // END)` — is 0 for every member (Date vs number is "unordered"), while SQLite, pg-mem, Postgres, MySQL and
  // Mongo push it down over the stored epoch ms and count correctly. The reference is the one that is wrong
  // (README: "pushed down … else reduced in memory … identical result"). Every member's email_open_rate
  // would be written as 0%. Same root cause as redmine-1 / discourse-10 (in-memory reduce over hydrated
  // instances), new facet: comparisons inside cond/cmp, not just min/max of a date.
  // Suspected cause: src/repository/QueryCollection.ts groupByKeys/aggregate fallback reduce `fetchAll()`
  // (decoded instances) instead of stored rows.
  // Confirmed as a plain `it`: reference/IndexedDB received [["a",2,0],["b",1,0]] vs [["a",2,1],["b",1,1]].
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  for (const name of ["reference", "IndexedDB"]) {
    it(`ghost-7 BUG: SUM(CASE WHEN opened_at …) via cond(cmp(date field)) counts 0 [${name}]`, async (ctx) => {
      const backend = await open(name, () => ctx.skip());
      const orm = new RepositoryManager({ backend });
      const recipients = orm.define({ name: "gh_email_recipients", properties: { member_id: text(), opened_at: date() } });
      await orm.ready();
      recipients.save(recipients.createInstance({ uuid: "r1", member_id: "a", opened_at: at("2024-05-01T08:00:00Z") }));
      recipients.save(recipients.createInstance({ uuid: "r2", member_id: "a" }));
      recipients.save(recipients.createInstance({ uuid: "r3", member_id: "b", opened_at: at("2024-05-02T08:00:00Z") }));
      await recipients.persist();
      const rows = await recipients.all().groupBy("member_id", (a) => ({ sent: a.count(), opened: a.sum(cond(cmp(field("opened_at"), ">", 0), 1, 0)) }));
      expect(rows.map((r) => [r.key, r.sent, r.opened]).sort()).toEqual([["a", 2, 1], ["b", 1, 1]]);
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-8 · SQLite, Mongo: `upsert(match, { setOnInsert: { uuid } })` inserts under a NEWLY MINTED id
  // instead of the caller's. Ghost mints every primary key in the application (`ObjectId().toHexString()`)
  // — Settings.populateDefaults batch-inserts defaults with their ids, StripeCustomerSubscription.upsert,
  // posts_meta — and other rows then reference that id (paid-subscription events → subscription id). On the
  // native-upsert path the id is replaced (`encodedInsert.uuid = this.generateId()`), so `get(id)` finds
  // nothing and every reference dangles. Reference, IndexedDB, pg-mem, Postgres and MySQL keep it. Same root
  // cause as wordpress-5. Suspected cause: src/repository/Repository.ts upsert (native path).
  // Confirmed as a plain `it`: received { byId: null, … } vs { byId: "comments_enabled", … }.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  for (const name of ["SQLite", "Mongo"]) {
    it(`ghost-8 BUG: a setting upserted with an application-minted ObjectId gets a different id [${name}]`, async (ctx) => {
      await agrees(name, () => ctx.skip(), async (backend) => {
        const { g } = await ghost(backend);
        const id = objectId(NOW, 0x5e7);
        await g.settings.upsert(eq("key", "comments_enabled"), { set: { value: "all" }, setOnInsert: { uuid: id, key: "comments_enabled", group: "comments", type: "string", created_at: NOW, updated_at: NOW } });
        return { byId: (await g.settings.get(id))?.key ?? null, rows: await g.settings.all().filter(eq("key", "comments_enabled")).count() };
      });
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-9 · live Postgres: text ORDER BY follows the database collation (en_US.utf8 in the official image),
  // not the reference's code-unit order. Label.orderDefaultOptions is `name ASC`, so the Admin labels
  // dropdown / members filter lists "Ärzte", "beta", "Import 2024-02", …, "VIP" on Postgres and "Import
  // 2024-02", "VIP", "beta", …, "Ärzte" everywhere else; a keyset cursor over a name breaks the same way. (Ghost on MySQL
  // sorts case-insensitively — a separate GAP; the bug is that the engines disagree.) Same root cause as
  // wordpress-1 / discourse-11. Suspected cause: src/backends/sql/SqlBackend.ts orderClause (no COLLATE "C").
  // Confirmed as a plain `it`: received ["Ärzte","beta","Import 2024-02","import-legacy","VIP"] vs the
  // reference's ["Import 2024-02","VIP","beta","import-legacy","Ärzte"].
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it.fails("ghost-9 BUG: labels ORDER BY name follow the database collation [Postgres]", async (ctx) => {
    await agrees("Postgres", () => ctx.skip(), async (backend) => {
      const { g } = await ghost(backend);
      g.labels.save(g.labels.createInstance({ name: "Ärzte", slug: "arzte", created_at: NOW }));
      g.labels.save(g.labels.createInstance({ name: "import-legacy", slug: "import-legacy", created_at: NOW }));
      await g.labels.persist();
      return (await g.labels.all().sort("name").list()).map((l) => l.name);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-10 · Mongo: `orm.transaction` is not atomic. MemberRepository.create runs the member insert, its
  // label rows and its newsletter subscriptions in one transaction; when the member insert fails on
  // `members.email` UNIQUE (a double-submitted signup form), Ghost rolls everything back. On Mongo the
  // members_labels / members_newsletters rows queued in the same transaction are written anyway (per-collection
  // bulk writes) — orphan pivots pointing at a member that doesn't exist. The reference, SQLite, IndexedDB,
  // Postgres and MySQL store none (pg-mem doesn't roll back either — a harness limitation other fixtures note).
  // Same root cause as discourse-8 / osticket-3. Suspected cause: src/backends/mongo/MongoBackend.ts persist.
  // Confirmed as a plain `it`: received { members: 8, pivots: 2 } vs { members: 8, pivots: 0 }.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it.fails("ghost-10 BUG: a failed member signup leaves its label/newsletter rows behind [Mongo]", async (ctx) => {
    await agrees("Mongo", () => ctx.skip(), async (backend) => {
      const { orm, g } = await ghost(backend);
      const id = objectId(NOW, 0xd0b);
      try {
        await orm.transaction(async () => {
          g.membersLabels.save(g.membersLabels.createInstance({ member_id: id, label_id: ID.vip }));
          g.membersNewsletters.save(g.membersNewsletters.createInstance({ member_id: id, newsletter_id: ID.weekly }));
          g.members.save(g.members.createInstance({ uuid: id, email: "ada@example.com", transient_id: "t-dup", created_at: NOW, updated_at: NOW }));
        });
      } catch {
        // UNIQUE (email) — expected
      }
      return { members: await g.members.all().count(), pivots: (await g.membersLabels.all().filter(eq("member_id", id)).count()) + (await g.membersNewsletters.all().filter(eq("member_id", id)).count()) };
    });
  });
});
