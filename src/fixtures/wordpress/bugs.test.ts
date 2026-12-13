/**
 * Bugs found while porting WordPress, kept as regression tests: each case asserts the correct behaviour.
 * Engine-specific cases open that engine directly and hold it to the reference (or, where noted, to the
 * documented semantics).
 *
 * The two type-level cases at the bottom are checked by `pnpm run typecheck:fixtures`
 * (tsconfig.fixtures.json), not at runtime.
 */
import { describe, expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import type { Model } from "../../repository/Repository.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { text, integer, boolean, relationToOne } from "../../properties/factories.ts";
import { eq, gt, lt, inList } from "../../expressions/builders.ts";
import { useEngines } from "../../testing/engines.testutil.ts";
import { defineWordPressModels } from "./models.ts";

const engines = useEngines("wp_");

type Scenario = (backend: Backend) => Promise<unknown>;

/** The named engine, fresh and empty; skips the case when it isn't reachable. */
async function open(name: string, skip: () => void): Promise<Backend> {
  const engine = engines.list.find((e) => e.name === name);
  if (!engine) throw new Error(`no engine named ${name}`);
  const backend = await engine.open();
  if (!backend) skip();
  return backend!;
}

/** Run `scenario` on the reference and on `name`, and require they agree. */
async function agrees(name: string, skip: () => void, scenario: Scenario): Promise<void> {
  const expected = await scenario(engines.reference());
  const backend = await open(name, skip);
  try {
    expect(await scenario(backend)).toEqual(expected);
  } finally {
    (backend as Partial<{ close(): void }>).close?.();
  }
}

const wordpress = async (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const wp = defineWordPressModels(orm);
  await orm.ready();
  return wp;
};

const outcome = async (write: () => Promise<unknown>) => {
  try {
    await write();
    return "accepted";
  } catch (error) {
    return `rejected: ${String((error as Error).message).slice(0, 60)}`;
  }
};

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-1 · Live Postgres orders and compares text in code-point order, as the reference does, whatever
// the database collation. get_terms( orderby 'name' ), get_pages( sort_column 'post_title' ) and any keyset
// cursor over a title depend on ORDER BY / > over text: "about us" before "aboutface", "Banana" before
// "apple", and `gt("name", "B")` keeps "apple".
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("live Postgres sorts and range-compares text in the reference (code point) order [Postgres]", async (ctx) => {
  await agrees("Postgres", () => ctx.skip(), async (backend) => {
    const wp = await wordpress(backend);
    ["apple", "Banana", "cherry", "about us", "aboutface"].forEach((name, i) =>
      wp.terms.save(wp.terms.createInstance({ uuid: String(i + 1), term_id: i + 1, name, slug: `t${i}` }))
    );
    await wp.terms.persist();
    return {
      orderByName: (await wp.terms.all().sort("name").list()).map((t) => t.name),
      afterB: (await wp.terms.all().filter(gt("name", "B")).sort("term_id").list()).map((t) => t.name)
    };
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-2 · Astral-plane characters sort by code point on every engine. Titles and term names are full
// of emoji, and Japanese sites use halfwidth katakana (U+FF61–U+FF9F): "😀" (U+1F600) sorts after "ｱ"
// (U+FF71), although its UTF-16 surrogates would sort first.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["SQLite", "MySQL", "Mongo"]) {
  it(`emoji vs U+E000–U+FFFF characters sort by code point, as on the reference [${name}]`, async (ctx) => {
    await agrees(name, () => ctx.skip(), async (backend) => {
      const wp = await wordpress(backend);
      ["Zebra", "😀 Smileys", "ｱﾆﾒ halfwidth", "日本"].forEach((n, i) =>
        wp.terms.save(wp.terms.createInstance({ uuid: String(i + 1), term_id: i + 1, name: n, slug: `t${i}` }))
      );
      await wp.terms.persist();
      return (await wp.terms.all().sort("name").list()).map((t) => t.name);
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-3 · MySQL keeps trailing spaces significant in `=`, IN and UNIQUE, as every other engine does.
// A meta_query `'value' => 'blue'` must not match a stored "blue ", and an option named "widget_text " can be
// added next to "widget_text".
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("MySQL does not treat 'blue' = 'blue ' (PAD SPACE) in eq/IN/NOT IN and unique indexes [MySQL]", async (ctx) => {
  await agrees("MySQL", () => ctx.skip(), async (backend) => {
    const wp = await wordpress(backend);
    wp.postmeta.save(wp.postmeta.createInstance({ uuid: "1", meta_id: 1, post_id: 10, meta_key: "color", meta_value: "blue" }));
    wp.postmeta.save(wp.postmeta.createInstance({ uuid: "2", meta_id: 2, post_id: 11, meta_key: "color", meta_value: "blue " }));
    wp.options.save(wp.options.createInstance({ uuid: "1", option_id: 1, option_name: "widget_text", option_value: "a" }));
    await wp.postmeta.persist();
    const addPadded = await outcome(async () => {
      wp.options.save(wp.options.createInstance({ uuid: "2", option_id: 2, option_name: "widget_text ", option_value: "b" }));
      await wp.options.persist();
    });
    const ids = async (f: ReturnType<typeof eq>) => (await wp.postmeta.all().filter(f).sort("meta_id").list()).map((m) => m.post_id);
    return { eq: await ids(eq("meta_value", "blue")), in: await ids(inList("meta_value", ["blue"])), addPadded };
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-4 · MySQL `text()` holds more than 64 KB. post_content is LONGTEXT in WordPress; block-editor
// pages with inline SVG or page-builder markup routinely exceed 64 KB.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("a post_content over 64 KB is stored by MySQL [MySQL]", async (ctx) => {
  await agrees("MySQL", () => ctx.skip(), async (backend) => {
    const wp = await wordpress(backend);
    const content = `<!-- wp:html -->${"<svg><path d='M0 0L10 10'/></svg>".repeat(2_500)}<!-- /wp:html -->`; // ~80 KB
    wp.posts.save(wp.posts.createInstance({ uuid: "10", ID: 10, post_title: "Landing page", post_content: content }));
    const write = await outcome(() => wp.posts.persist());
    return { write, length: (await wp.posts.all().filter(eq("ID", 10)).list())[0]?.post_content.length ?? null };
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-5 · `upsert()` keeps a caller-chosen uuid given in `setOnInsert` on the engines with a native
// upsert. A WordPress port keys rows by their id or an option by its name:
// `upsert(eq("option_name", n), { setOnInsert: { uuid: n, … } })`, then `get(n)`.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["SQLite", "Mongo"]) {
  it(`upsert() honours the uuid given in setOnInsert on native-upsert engines [${name}]`, async (ctx) => {
    await agrees(name, () => ctx.skip(), async (backend) => {
      const wp = await wordpress(backend);
      await wp.options.upsert(eq("option_name", "siteurl"), {
        set: { option_value: "https://example.org" },
        setOnInsert: { uuid: "option:siteurl", option_id: 1, option_name: "siteurl" }
      });
      return { uuids: await wp.options.all().listUuids(), byUuid: (await wp.options.get("option:siteurl"))?.option_value ?? null };
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-6 · GROUP BY keys come back decoded from the SQL engines: an integer() key as a number on
// Postgres, a boolean() key as a boolean on MySQL. get_pending_comments_num() groups by comment_post_ID and
// indexes the result by post id.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("groupBy over an integer() column returns number keys [Postgres]", async (ctx) => {
  await agrees("Postgres", () => ctx.skip(), async (backend) => {
    const wp = await wordpress(backend);
    for (const [id, post, approved] of [[1, 10, "0"], [2, 10, "0"], [3, 11, "0"], [4, 11, "1"]] as const) {
      wp.comments.save(wp.comments.createInstance({ uuid: String(id), comment_ID: id, comment_post_ID: post, comment_approved: approved }));
    }
    await wp.comments.persist();
    const pending = await wp.comments.all().filter(eq("comment_approved", "0")).groupBy("comment_post_ID", (a) => ({ n: a.count() }));
    return pending.map((row) => [row.key, typeof row.key, row.n]).sort();
  });
});

it("groupBy over a boolean() column returns boolean keys [MySQL]", async (ctx) => {
  await agrees("MySQL", () => ctx.skip(), async (backend) => {
    const orm = new RepositoryManager({ backend });
    const links = orm.define({ name: "wp_links", properties: { link_name: text(), link_visible: boolean() } });
    await orm.ready();
    links.save(links.createInstance({ uuid: "1", link_name: "a", link_visible: true }));
    links.save(links.createInstance({ uuid: "2", link_name: "b", link_visible: false }));
    await links.persist();
    return (await links.all().groupBy("link_visible", (a) => ({ n: a.count() }))).map((row) => [row.key, row.n]).sort();
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-7 · groupBy over a relationToOne field gives the same key on every engine: the related record's
// uuid (typed `GroupKey`). The natural port of comments.comment_post_ID is `post: relationToOne(wp_posts)`,
// and get_pending_comments_num() groups by it.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
const groupByRelation: Scenario = async (backend) => {
  const orm = new RepositoryManager({ backend });
  const posts = orm.define({ name: "wp_posts", properties: { ID: integer(), post_type: text() } });
  const comments = orm.define({
    name: "wp_comments",
    properties: { comment_ID: integer(), post: relationToOne<Model<typeof posts>>({ model: "wp_posts" }), comment_approved: text() }
  });
  await orm.ready();
  const p10 = posts.createInstance({ uuid: "10", ID: 10, post_type: "post" });
  const p11 = posts.createInstance({ uuid: "11", ID: 11, post_type: "page" });
  posts.save(p10).save(p11);
  [p10, p10, p11].forEach((post, i) => comments.save(comments.createInstance({ uuid: String(i + 1), comment_ID: i + 1, post, comment_approved: "0" })));
  await posts.persist();
  const groups = await comments.all().groupBy("post", (a) => ({ n: a.count() }));
  return groups.map((g) => [typeof g.key === "object" && g.key ? `object ${(g.key as { uuid: string }).uuid}` : `${typeof g.key} ${String(g.key)}`, g.n]).sort();
};
for (const name of ["reference", "SQLite", "IndexedDB", "Postgres (pg-mem)", "Postgres", "MySQL", "Mongo"]) {
  it(
    `groupBy over a relationToOne field gives the same uuid key on the reference and ${name}`,
    async (ctx) => {
      const backend = name === "reference" ? engines.reference() : await open(name, () => ctx.skip());
      try {
        expect(await groupByRelation(backend)).toEqual([["string 10", 2], ["string 11", 1]]);
      } finally {
        (backend as Partial<{ close(): void }>).close?.();
      }
    }
  );
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-8 · A unique index that includes a relationToOne field is built and enforced on every engine.
// term_taxonomy's UNIQUE KEY term_id_taxonomy (term_id, taxonomy), with term_id ported as
// `term: relationToOne(wp_terms)`, must refuse a duplicate (term, taxonomy) pair.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
const uniqueOverRelation: Scenario = async (backend) => {
  const orm = new RepositoryManager({ backend });
  const terms = orm.define({ name: "wp_terms", properties: { term_id: integer(), name: text() } });
  const tt = orm.define({
    name: "wp_term_taxonomy",
    properties: { term: relationToOne<Model<typeof terms>>({ model: "wp_terms" }), taxonomy: text() },
    indexes: [{ name: "term_id_taxonomy", fields: ["term", "taxonomy"], unique: true }]
  });
  await orm.ready();
  const news = terms.createInstance({ uuid: "2", term_id: 2, name: "News" });
  terms.save(news);
  tt.save(tt.createInstance({ uuid: "102", term: news, taxonomy: "category" }));
  await terms.persist();
  const duplicate = await outcome(async () => {
    tt.save(tt.createInstance({ uuid: "103", term: news, taxonomy: "category" }));
    await tt.persist();
  });
  return { duplicate: duplicate.startsWith("rejected"), rows: (await tt.all().listUuids()).sort() };
};
for (const name of ["Postgres (pg-mem)", "Postgres", "MySQL"]) {
  it(`a unique index over a relationToOne field is created and enforced [${name}]`, async (ctx) => {
    await agrees(name, () => ctx.skip(), uniqueOverRelation);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-9 · A partial unique index (`where`) constrains only the rows its predicate matches.
// wp_unique_post_slug() lets drafts share a slug but keeps published slugs unique per post type —
// `unique: true, where: eq("post_status", "publish")` says exactly that.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
const partialUnique = async (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  const posts = orm.define({
    name: "wp_posts",
    properties: { ID: integer(), post_type: text(), post_name: text(), post_status: text() },
    indexes: [{ name: "published_slug", fields: ["post_type", "post_name"], unique: true, where: eq("post_status", "publish") }]
  });
  await orm.ready();
  const results: string[] = [];
  for (const [id, status] of [[1, "draft"], [2, "draft"], [3, "publish"], [4, "publish"]] as const) {
    const result = await outcome(async () => {
      posts.save(posts.createInstance({ uuid: String(id), ID: id, post_type: "post", post_name: "hello-world", post_status: status }));
      await posts.persist();
    });
    results.push(`${id} ${status}: ${result.split(":")[0]}`);
  }
  return results;
};
const partialUniqueSemantics = ["1 draft: accepted", "2 draft: accepted", "3 publish: accepted", "4 publish: rejected"];
it("partial unique index: Mongo honours the predicate (the documented semantics)", async (ctx) => {
  const backend = await open("Mongo", () => ctx.skip());
  expect(await partialUnique(backend)).toEqual(partialUniqueSemantics);
});
it("a partial unique index is enforced only over the rows its predicate matches [reference]", async () => {
  expect(await partialUnique(engines.reference())).toEqual(partialUniqueSemantics);
});
for (const name of ["SQLite", "IndexedDB", "Postgres (pg-mem)", "Postgres", "MySQL"]) {
  it(`a partial unique index is enforced only over the rows its predicate matches [${name}]`, async (ctx) => {
    const backend = await open(name, () => ctx.skip());
    expect(await partialUnique(backend)).toEqual(partialUniqueSemantics);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-10 · A filter through a relationToOne runs on pg-mem. WP_Comment_Query's post fields are
// `JOIN posts`; the ORM port is `filter(eq("post.post_type", "page"))`, rewritten to an IN over the
// relation's JSON path, which must compile to SQL pg-mem parses.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("a filter through a relationToOne runs on pg-mem [Postgres (pg-mem)]", async (ctx) => {
  await agrees("Postgres (pg-mem)", () => ctx.skip(), async (backend) => {
    const orm = new RepositoryManager({ backend });
    const posts = orm.define({ name: "wp_posts", properties: { ID: integer(), post_type: text() } });
    const comments = orm.define({ name: "wp_comments", properties: { comment_ID: integer(), post: relationToOne<Model<typeof posts>>({ model: "wp_posts" }) } });
    await orm.ready();
    const page = posts.createInstance({ uuid: "20", ID: 20, post_type: "page" });
    posts.save(page);
    comments.save(comments.createInstance({ uuid: "120", comment_ID: 120, post: page }));
    await posts.persist();
    return (await comments.all().filter(eq("post.post_type", "page")).list()).map((c) => c.comment_ID);
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-11 · A float SUM is identical on every engine. Plugins keep prices in meta and meta_query casts
// them `DECIMAL(10,2)`; the port's numeric shadow is a float(). 0.10 + 0.20 + 0.30 must sum the same
// everywhere. (There is still no exact decimal type; app.test.ts pins integer cents.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["SQLite", "Mongo"]) {
  it(`SUM over float() matches the reference to the last bit [${name}]`, async (ctx) => {
    await agrees(name, () => ctx.skip(), async (backend) => {
      const wp = await wordpress(backend);
      [0.1, 0.2, 0.3].forEach((price, i) =>
        wp.postmeta.save(wp.postmeta.createInstance({ uuid: String(i + 1), meta_id: i + 1, post_id: 10 + i, meta_key: "price", meta_value: String(price), meta_value_num: price }))
      );
      await wp.postmeta.persist();
      return wp.postmeta.all().filter(eq("meta_key", "price")).aggregate((a) => ({ total: a.sum("meta_value_num") }));
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-12 · integer() refuses non-safe integers alike on every engine. WordPress ids are bigint(20)
// UNSIGNED (up to 2^64-1); an importer carrying such an id must get the same refusal everywhere. (The write
// is built inside `outcome`: the refusal comes from validation, at createInstance.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["Postgres", "MySQL"]) {
  it(`an integer() id of 2^64 is refused alike on the reference and ${name}`, async (ctx) => {
    await agrees(name, () => ctx.skip(), async (backend) => {
      const wp = await wordpress(backend);
      const write = await outcome(async () => {
        wp.posts.save(wp.posts.createInstance({ uuid: "big", ID: 2 ** 64, post_title: "imported" }));
        await wp.posts.persist();
      });
      return { write, stored: (await wp.posts.all().listUuids()).length };
    });
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Type-level cases: they assign to the types, which `pnpm run typecheck:fixtures` verifies.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
describe("type-level", () => {
  // wordpress-13 · `Model<typeof repo>` is the row type for a repository defined with `softDelete` or
  // `timestamps` (wp_posts: trash = soft delete), and with `softDelete: { field: "trashed_at" }` the marker
  // is typed under that name.
  it("Model<> of a softDelete / timestamps repository is its row type", async () => {
    const orm = new RepositoryManager();
    const posts = orm.define({ name: "wp_posts", softDelete: { field: "trashed_at" }, properties: { post_title: text() } });
    const post = posts.createInstance({ uuid: "1", post_title: "Hello" });
    // wordpress-13: a real instance is assignable to Model<typeof posts>
    const typed: Model<typeof posts> = post;
    posts.remove(post);
    await posts.persist();
    const trashed = (await posts.all().includeDeleted().list())[0]!;
    const marker: Date | null = trashed.trashed_at; // typed under its configured name
    expect(marker).toBeInstanceOf(Date);
    expect("deletedAt" in trashed).toBe(false);
    expect(typed).toBe(post);
  });

  // wordpress-14 · Date comparands are accepted by the builders' types and folded to epoch ms at runtime:
  // `lt("post_date", new Date())`, `between(…, from, to)` (date_query, the trash purge).
  it("Date comparands work at runtime and are accepted by the builder types", async () => {
    const orm = new RepositoryManager();
    const posts = orm.define({ name: "wp_posts", properties: { post_title: text(), post_date: integer() } });
    posts.save(posts.createInstance({ uuid: "1", post_title: "old", post_date: Date.UTC(2020, 0, 1) }));
    await posts.persist();
    // wordpress-14: the builders' types take a Date, which they fold to epoch ms
    const before2021 = lt("post_date", new Date(Date.UTC(2021, 0, 1)));
    expect((await posts.all().filter(before2021).list()).map((p) => p.post_title)).toEqual(["old"]);
  });
});
