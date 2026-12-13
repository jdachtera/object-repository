/**
 * Bugs found while porting Ghost, kept as regression tests: each case asserts the correct behaviour.
 * Engine-specific cases open that engine directly; the live engines skip when unreachable.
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
  // ghost-1 · Mongo: keyset `page()` over a sort that ends in `uuid` (Ghost's `created_at DESC, id DESC`, with
  // ObjectId keys as the creation-order tie-break) pages like the reference. `page()` appends its own `uuid`
  // tie-breaker, so the sort names `uuid` twice; the first occurrence's direction must win. Members imported in
  // the same second are the case that exposes it.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("ghost-1: keyset page() over `created_at DESC, id DESC` (and `id DESC`) pages members as the reference does [Mongo]", async (ctx) => {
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
  // ghost-2 · Mongo: a filter that compiles to an empty `or()` matches nothing (and an empty `and()` everything).
  // A relation-path filter on a `relationToMany` whose target matches nothing produces one: a theme's
  // `{{#get "posts" filter="tag:podcast"}}` before the podcast tag exists.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("ghost-2: `tag:<missing>` through a relationToMany filter (an or()/and() with no terms) matches nothing [Mongo]", async (ctx) => {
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
  // ghost-3 · `define()` refuses a property named `uuid`, the library's identity field, on every engine. Ghost
  // has its own `uuid` columns (members.uuid is the unsubscribe-link key), so `uuid: text({ unique: true })` is
  // the natural transcription; the port renames it `ghost_uuid`.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("ghost-3: define() refuses a property named `uuid` (the reserved identity name) [reference]", () => {
    const orm = new RepositoryManager({ backend: engines.reference() });
    expect(() => orm.define({ name: "gh_members", properties: { uuid: text({ unique: true }), email: text() } })).toThrow(/uuid/);
  });
  // (The scenario reports define()'s refusal rather than throwing it, so the engines are compared on it.)
  for (const name of ["Postgres (pg-mem)", "Postgres", "MySQL"]) {
    it(`ghost-3: define() refuses a \`uuid\` property, as on the reference [${name}]`, async (ctx) => {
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
  // ghost-4 · MySQL: `text()` holds more than 64 KB. Ghost's lexical/html/plaintext/mobiledoc columns are
  // LONGTEXT, and a long article's lexical JSON is routinely over 64 KB.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("ghost-4: a 100 KB lexical document is stored (LONGTEXT) [MySQL]", async (ctx) => {
    await agrees("MySQL", () => ctx.skip(), async (backend) => {
      const { g } = await ghost(backend);
      const lexical = JSON.stringify({ root: { children: Array.from({ length: 2500 }, (_, i) => ({ type: "paragraph", text: `Absatz ${i} — Grüße 👋` })) } });
      g.posts.save(g.posts.createInstance({ uuid: objectId(NOW, 1), title: "Long read", slug: "long-read", lexical, created_at: NOW, updated_at: NOW }));
      await g.posts.persist();
      return (await g.posts.get(objectId(NOW, 1)))!.lexical!.length;
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-5 · SQLite: `patch()` / `patchWhere()` can set a `boolean()`. Ghost's EmailSuppressedEvent handler is
  // `memberRepository.update({ email_disabled: true }, { id })`.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("ghost-5: patching a boolean (email_disabled on suppression) writes it [SQLite]", async (ctx) => {
    await agrees("SQLite", () => ctx.skip(), async (backend) => {
      const { g } = await ghost(backend);
      await g.members.patch(ID.zoe, { email_disabled: true });
      const archived = await g.offers.patchWhere(eq("code", "trial7"), { active: false });
      return { zoe: (await g.members.get(ID.zoe))!.email_disabled, archived };
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-6 · every engine: after a transaction commits writes made through `tx.repository(...)`, the outer
  // repository's `get()` returns the committed row, and saving it doesn't write stale fields back.
  // linkSubscription flips a member to `paid` in a transaction; the Admin editor then saves the member.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  for (const name of ["reference", "SQLite", "Postgres", "Mongo"]) {
    it(`ghost-6: outer get() returns the committed member and saving it keeps the committed status [${name}]`, async (ctx) => {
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
  // ghost-7 · reference + IndexedDB: an aggregate whose value expression compares a `date()` field counts
  // correctly. `sum(cond(cmp(field("opened_at"), ">", 0), 1, 0))` ports aggregateMemberStatsBatch's
  // `SUM(CASE WHEN opened_at IS NOT NULL THEN 1 ELSE 0 END)`.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  for (const name of ["reference", "IndexedDB"]) {
    it(`ghost-7: SUM(CASE WHEN opened_at …) via cond(cmp(date field)) counts the opened rows [${name}]`, async (ctx) => {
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
  // ghost-8 · SQLite, Mongo: `upsert(match, { setOnInsert: { uuid } })` keeps the caller's uuid. Ghost mints
  // every primary key in the application (Settings.populateDefaults, StripeCustomerSubscription.upsert) and
  // other rows reference it.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  for (const name of ["SQLite", "Mongo"]) {
    it(`ghost-8: a setting upserted with an application-minted ObjectId keeps that id [${name}]`, async (ctx) => {
      await agrees(name, () => ctx.skip(), async (backend) => {
        const { g } = await ghost(backend);
        const id = objectId(NOW, 0x5e7);
        await g.settings.upsert(eq("key", "comments_enabled"), { set: { value: "all" }, setOnInsert: { uuid: id, key: "comments_enabled", group: "comments", type: "string", created_at: NOW, updated_at: NOW } });
        return { byId: (await g.settings.get(id))?.key ?? null, rows: await g.settings.all().filter(eq("key", "comments_enabled")).count() };
      });
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-9 · live Postgres: text sorts in code-point order, as on the other engines. Label.orderDefaultOptions
  // is `name ASC`. (Ghost on MySQL sorts case-insensitively — a separate gap.)
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("ghost-9: labels ORDER BY name follow code-point order, as on the reference [Postgres]", async (ctx) => {
    await agrees("Postgres", () => ctx.skip(), async (backend) => {
      const { g } = await ghost(backend);
      g.labels.save(g.labels.createInstance({ name: "Ärzte", slug: "arzte", created_at: NOW }));
      g.labels.save(g.labels.createInstance({ name: "import-legacy", slug: "import-legacy", created_at: NOW }));
      await g.labels.persist();
      return (await g.labels.all().sort("name").list()).map((l) => l.name);
    });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // ghost-10 · Mongo: `orm.transaction` is all-or-nothing. MemberRepository.create writes the member, its label
  // rows and its newsletter subscriptions in one transaction; when the member insert fails on `email` UNIQUE,
  // no pivot rows may remain.
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  it("ghost-10: a failed member signup leaves no label/newsletter rows behind [Mongo]", async (ctx) => {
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
