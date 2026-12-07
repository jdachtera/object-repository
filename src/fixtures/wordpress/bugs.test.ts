/**
 * Bugs found while porting WordPress (see README.md). Each is a minimal reproduction written as
 * `it.fails`, asserting the CORRECT behaviour — so the file stays green while the bug exists and turns
 * red once it is fixed (then flip it to `it`). Engine-specific bugs open that engine directly and hold it
 * to the reference (or, where the reference itself is wrong, to the documented semantics).
 *
 * Two type-level bugs can't fail at runtime; they are pinned at the bottom with `@ts-expect-error`
 * (green while the bug exists, a compile error once fixed) next to a runtime check of the same API.
 * Note the repo's tsconfig does not include src/fixtures, so those pins are only checked by a tsconfig
 * that does (README.md shows the command).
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
// wordpress-1 · Live Postgres orders and compares text by the database's collation.
// get_terms( orderby 'name' ), get_pages( sort_column 'post_title' ) and any keyset cursor over a title
// depend on ORDER BY / > over text. The reference compares JS strings (UTF-16 code units, case- and
// space-sensitive), and ARCHITECTURE.md §11 says the reference "pins down ordering / null-ordering /
// collation precisely, so every backend's results match exactly". The SQL Postgres emits has no COLLATE,
// so on a database created with lc_collate en_US.utf8 (the official image's default) ORDER BY is
// linguistic ("about us" after "aboutface", "apple" before "Banana") and `gt("name", "B")` drops "apple".
// pg-mem, SQLite, MySQL (utf8mb4_bin), IndexedDB and Mongo all agree with the reference.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it.fails("BUG: live Postgres sorts and range-compares text by the database collation, not the reference order [Postgres]", async (ctx) => {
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
// wordpress-2 · Astral-plane characters sort in a different order on the reference than on SQLite,
// MySQL and Mongo. Titles and term names on WordPress sites are full of emoji, and Japanese sites use
// halfwidth katakana (U+FF61–U+FF9F). The reference compares UTF-16 code units, so "😀" (surrogates
// D83D DE00) sorts BEFORE "ｱ" (U+FF71); SQLite (memcmp of UTF-8), MySQL utf8mb4_bin and Mongo (binary
// UTF-8) compare code points, so "😀" (U+1F600) sorts AFTER it. IndexedDB and Postgres match the reference.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["SQLite", "MySQL", "Mongo"]) {
  it.fails(`BUG: emoji vs U+E000–U+FFFF characters sort by UTF-16 code unit on the reference, by code point here [${name}]`, async (ctx) => {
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
// wordpress-3 · MySQL ignores trailing spaces in `=`, IN and UNIQUE (utf8mb4_bin is a PAD SPACE
// collation). A meta_query `'value' => 'blue'` matches a stored "blue " on MySQL only, NOT IN drops it,
// and an option named "widget_text " cannot be added next to "widget_text". The tables are created
// `COLLATE=utf8mb4_bin` precisely so comparisons match the reference's `===` (dialect.ts createTable);
// a NO PAD binary collation (utf8mb4_0900_bin) would.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it.fails("BUG: MySQL treats 'blue' = 'blue ' (PAD SPACE) in eq/IN/NOT IN and unique indexes [MySQL]", async (ctx) => {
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
// wordpress-4 · `text()` is a MySQL TEXT column, capped at 65,535 bytes. post_content is LONGTEXT in
// WordPress; block-editor pages with inline SVG / base64 images or page-builder markup routinely exceed
// 64 KB, and every other engine stores them. dialect.ts maps text → "text" with the comment "no length
// cap → never truncates long strings", and the README says MySQL TEXT columns fix "varchar(255)
// truncation"; `text({ length })` is advisory and ignored. MySQL strict mode rejects the row.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it.fails("BUG: a post_content over 64 KB is refused by MySQL (text() → TEXT, not LONGTEXT) [MySQL]", async (ctx) => {
  await agrees("MySQL", () => ctx.skip(), async (backend) => {
    const wp = await wordpress(backend);
    const content = `<!-- wp:html -->${"<svg><path d='M0 0L10 10'/></svg>".repeat(2_500)}<!-- /wp:html -->`; // ~80 KB
    wp.posts.save(wp.posts.createInstance({ uuid: "10", ID: 10, post_title: "Landing page", post_content: content }));
    const write = await outcome(() => wp.posts.persist());
    return { write, length: (await wp.posts.all().filter(eq("ID", 10)).list())[0]?.post_content.length ?? null };
  });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-5 · `upsert()` drops a caller-chosen uuid in `setOnInsert` on the engines with a native
// upsert. The README invites deterministic uuids, and a WordPress port keys rows by their id (or an
// option by its name): `upsert(eq("option_name", n), { setOnInsert: { uuid: n, … } })`. The reference
// (read-then-write through createInstance) keeps the uuid; SQLite and Mongo take Repository.upsert's
// native path, whose encodeFields() drops `uuid` (not a declared property) and then overwrites it with
// generateId() (Repository.ts, `encodedInsert.uuid = this.generateId()`), so the row gets a random id
// and a later `get(n)` finds nothing.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["SQLite", "Mongo"]) {
  it(`BUG: upsert() ignores the uuid given in setOnInsert on native-upsert engines [${name}]`, async (ctx) => {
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
// wordpress-6 · GROUP BY keys come back undecoded from the SQL engines: an integer() key is a STRING
// on Postgres (node-postgres returns bigint as text) and a boolean() key is 1/0 on MySQL (tinyint).
// get_pending_comments_num() groups by comment_post_ID and indexes the result by post id; the port's
// `map.get(postId)` silently misses on Postgres (app.test.ts coerces with Number() for this reason).
// Cause: SqlBackend.aggregate() returns `row["g<i>"]` as-is, while query rows go through decodeValue().
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG: groupBy over an integer() column returns string keys [Postgres]", async (ctx) => {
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

it("BUG: groupBy over a boolean() column returns 1/0 keys [MySQL]", async (ctx) => {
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
// wordpress-7 · groupBy over a relationToOne field disagrees on every engine. The natural port of
// comments.comment_post_ID is `post: relationToOne(wp_posts)`, and get_pending_comments_num() groups by
// it. The reference (and IndexedDB) reduce in memory over hydrated instances, so the key is the related
// Post OBJECT; SQLite and Mongo push down and key by the stored uuid STRING; Postgres, pg-mem and MySQL
// push down a GROUP BY on a column that does not exist (the relation lives in the `_extra` JSON) and
// throw. The typed result says `key: T["post"]` (an object).
// Decided: the key is the related record's uuid on every engine (QueryCollection.groupBy, typed
// `GroupKey`), so each engine is held to that, the reference included.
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
  // Postgres, pg-mem and MySQL still push the GROUP BY down onto the missing column and throw.
  (["Postgres (pg-mem)", "Postgres", "MySQL"].includes(name) ? it.fails : it)(
    `BUG: groupBy over a relationToOne field — object key on the reference, uuid or a crash here [${name}]`,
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
// wordpress-8 · A unique index that includes a relationToOne field is silently not built on Postgres
// and MySQL. term_taxonomy's UNIQUE KEY term_id_taxonomy (term_id, taxonomy) — with term_id ported as
// `term: relationToOne(wp_terms)` — is enforced by the reference, SQLite, IndexedDB and Mongo, but
// SqlBackend.provision() skips "an index over a field with no column" (the relation lives in `_extra`)
// without a word, and also swallows every CREATE INDEX error (`.catch(() => {})`). A duplicate
// (term, taxonomy) pair is accepted, which wp_insert_term() relies on the key to prevent.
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
  it.fails(`BUG: a unique index over a relationToOne field is silently not created [${name}]`, async (ctx) => {
    await agrees(name, () => ctx.skip(), uniqueOverRelation);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-9 · A partial unique index (`where`) is enforced as a FULL unique index by the reference,
// SQLite, IndexedDB, Postgres and MySQL; only Mongo honours the predicate. wp_unique_post_slug() lets
// drafts share a slug (it returns early for 'draft' / 'pending' / 'auto-draft') but keeps published
// slugs unique per post type — `unique: true, where: eq("post_status", "publish")` says exactly that.
// IndexSpec documents `where` as skippable "without loss of correctness", which holds for a plain index
// but not a unique one: dropping the predicate rejects valid rows (two drafts). InMemoryBackend's
// uniqueKeySets() ignores `where`; SQLite's createIndex() and SqlBackend.provision() drop it, though both
// engines support CREATE UNIQUE INDEX … WHERE. Asserted against the documented semantics.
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
it.fails("BUG: a partial unique index is enforced as a full unique index [reference]", async () => {
  expect(await partialUnique(engines.reference())).toEqual(partialUniqueSemantics);
});
for (const name of ["SQLite", "IndexedDB", "Postgres (pg-mem)", "Postgres", "MySQL"]) {
  it.fails(`BUG: a partial unique index is enforced as a full unique index [${name}]`, async (ctx) => {
    const backend = await open(name, () => ctx.skip());
    expect(await partialUnique(backend)).toEqual(partialUniqueSemantics);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// wordpress-10 · Any filter through a relationToOne crashes pg-mem. WP_Comment_Query's post fields
// (`post_type`, `post_status`) are `JOIN posts`; the ORM port is `filter(eq("post.post_type", "page"))`,
// which Repository.preprocessWhere rewrites to `inList("post", [uuids])` — compiled for Postgres as
// `("_extra"::jsonb #> '{post}') IN (…)`. pg-mem cannot parse `#>` ("Unexpected op_compare token");
// real Postgres can. (The fixture's own models keep integer FKs and semi-join, partly for this reason.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it.fails("BUG: a filter through a relationToOne crashes pg-mem (jsonb #> unsupported) [Postgres (pg-mem)]", async (ctx) => {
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
// wordpress-11 · A float SUM differs per engine. Plugins keep prices in meta and meta_query casts them
// `DECIMAL(10,2)`; the port's numeric shadow is a float(). Summing 0.10 + 0.20 + 0.30 gives
// 0.6000000000000001 on the reference, Postgres, MySQL and IndexedDB (left-to-right double addition) but
// 0.6 on SQLite and Mongo (compensated / extended summation). ARCHITECTURE.md §11 promises aggregates are
// "identical either way, only the performance differs". There is no exact decimal type to fall back on
// (app.test.ts pins integer cents as the workaround).
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["SQLite", "Mongo"]) {
  it.fails(`BUG: SUM over float() differs from the reference in the last bits [${name}]`, async (ctx) => {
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
// wordpress-12 · integer() accepts any Number.isInteger value, including ones no SQL bigint can hold.
// WordPress ids are bigint(20) UNSIGNED (up to 2^64-1); an importer carrying such an id (or one past
// 2^53, silently rounded by JS before it reaches the ORM) gets it stored by the reference, SQLite,
// IndexedDB and Mongo but rejected by Postgres/MySQL `bigint` ("out of range"). The validator
// (integerSchema in properties/schema.ts) should refuse non-safe integers on every engine alike.
// (The write is built inside `outcome`: the refusal comes from validation, at createInstance.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
for (const name of ["Postgres", "MySQL"]) {
  it(`BUG: an integer() id of 2^64 is stored by the reference but refused here [${name}]`, async (ctx) => {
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
// Type-level bugs (pinned with @ts-expect-error; the runtime behaviour is fine).
// ─────────────────────────────────────────────────────────────────────────────────────────────────
describe("BUG (type-level)", () => {
  // wordpress-13 · `Model<typeof repo>` is `never` for a repository defined with `softDelete` or
  // `timestamps`. The README's way to name an instance type (`type User = Model<typeof users>`) fails
  // for wp_posts (trash = soft delete), so every helper typed `(post: Post)` stops compiling; models.ts
  // reads the type off `get()` instead. Also: with `softDelete: { field: "trashed_at" }` the model type
  // still declares `deletedAt`, a field that is always undefined at runtime.
  it("Model<> of a softDelete / timestamps repository is never", async () => {
    const orm = new RepositoryManager();
    const posts = orm.define({ name: "wp_posts", softDelete: { field: "trashed_at" }, properties: { post_title: text() } });
    const post = posts.createInstance({ uuid: "1", post_title: "Hello" });
    // BUG wordpress-13 (fixed): a real instance is assignable to Model<typeof posts>, no longer `never`
    const typed: Model<typeof posts> = post;
    posts.remove(post);
    await posts.persist();
    const trashed = (await posts.all().includeDeleted().list())[0]!;
    const marker: Date | null = trashed.trashed_at; // typed under its configured name
    expect(marker).toBeInstanceOf(Date);
    expect("deletedAt" in trashed).toBe(false);
    expect(typed).toBe(post);
  });

  // wordpress-14 · Date comparands are normalised to epoch ms at runtime (builders.ts `comparand`) —
  // the fix for a past bug (docs/QUERY_SURFACE.md) — but the builders' signatures take JsonValue, so
  // `lt("post_date", new Date())` / `between(…, from, to)` does not compile. date_query and the trash purge
  // are natural Date filters; app.test.ts passes `.getTime()` instead.
  it("Date comparands work at runtime but are rejected by the builder types", async () => {
    const orm = new RepositoryManager();
    const posts = orm.define({ name: "wp_posts", properties: { post_title: text(), post_date: integer() } });
    posts.save(posts.createInstance({ uuid: "1", post_title: "old", post_date: Date.UTC(2020, 0, 1) }));
    await posts.persist();
    // BUG wordpress-14 (fixed): the builders' types take a Date, which they fold to epoch ms
    const before2021 = lt("post_date", new Date(Date.UTC(2021, 0, 1)));
    expect((await posts.all().filter(before2021).list()).map((p) => p.post_title)).toEqual(["old"]);
  });
});
