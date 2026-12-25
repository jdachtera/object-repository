/**
 * The record `upsert()` inserts is the same on every engine.
 *
 * SQLite and Mongo upsert natively; the reference, IndexedDB, Postgres and MySQL read, then write. Both
 * paths build the inserted record as `createInstance` does, from the match's equality fields +
 * `setOnInsert` + `set`: a uuid given in `setOnInsert` is kept, property defaults apply, a given
 * `createdAt` is not overwritten, and `upsert(eq("k", v), { set })` is idempotent. Run on every engine.
 */
import { describe, it, expect, vi } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text, integer, date, array, relationToOne } from "../properties/factories.js";
import { and, eq, gt, inList, isNull } from "../expressions/builders.js";
import { ValidationError } from "../properties/schema.js";
import { onEveryEngine, useEngines, type Engine } from "../testing/engines.testutil.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

const engines = useEngines("ups_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

function define(orm: RepositoryManager) {
  const options = orm.define({
    name: "ups_options",
    properties: {
      key: text({ unique: true }),
      value: text(),
      n: integer({ default: 0 }),
      tag: text({ default: "dflt" }),
      day: date(),
      labels: array<string>()
    }
  });
  const accounts = orm.define({ name: "ups_accounts", properties: { email: text({ unique: true }), owner: text({ required: true }), plan: text() } });
  const songs = orm.define({ name: "ups_songs", properties: { slug: text({ unique: true }), title: text() }, timestamps: true });
  return { options, accounts, songs };
}

async function boot(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const models = define(orm);
  await orm.ready();
  return models;
}

/** The stored rows as a second manager over the same store reads them (no shared identity map). */
async function stored(backend: Backend) {
  const { options } = define(new RepositoryManager({ backend }));
  return (await options.all().sort("key").list()).map((o) => ({ uuid: o.uuid, key: o.key ?? null, value: o.value ?? null, n: o.n ?? null, tag: o.tag ?? null }));
}

describe("upsert() inserts the same record on every engine", () => {
  for (const engine of every) {
    describe(engine.name, () => {
      const open = async (skip: () => void): Promise<Backend> => {
        const backend = await engine.open();
        if (!backend) skip();
        return backend!;
      };

      it("keeps a uuid given in setOnInsert and fills property defaults", async (context) => {
        const backend = await open(() => context.skip());
        const { options } = await boot(backend);
        const inserted = await options.upsert(eq("key", "siteurl"), { set: { value: "https://example.org" }, setOnInsert: { uuid: "option:siteurl" } });
        expect(inserted.uuid).toBe("option:siteurl");
        expect((await options.get("option:siteurl"))?.value).toBe("https://example.org");
        expect(await stored(backend)).toEqual([{ uuid: "option:siteurl", key: "siteurl", value: "https://example.org", n: 0, tag: "dflt" }]);
        expect(await options.all().filter(isNull("n")).count()).toBe(0);

        // the update leaves the uuid, the defaults and setOnInsert alone
        const updated = await options.upsert(eq("key", "siteurl"), { set: { value: "https://example.com" }, setOnInsert: { uuid: "other", n: 5 } });
        expect(updated.uuid).toBe("option:siteurl");
        expect(await stored(backend)).toEqual([{ uuid: "option:siteurl", key: "siteurl", value: "https://example.com", n: 0, tag: "dflt" }]);
      });

      it("an upsert keyed on the uuid finds the row it inserted", async (context) => {
        const backend = await open(() => context.skip());
        const { options } = await boot(backend);
        const first = await options.upsert(eq("uuid", "kv:1"), { set: { value: "one" } });
        const second = await options.upsert(eq("uuid", "kv:1"), { set: { value: "two" } });
        expect([first?.uuid, second?.uuid]).toEqual(["kv:1", "kv:1"]);
        expect(await stored(backend)).toEqual([{ uuid: "kv:1", key: null, value: "two", n: 0, tag: "dflt" }]);
      });

      it("seeds the new row with the match's equality fields, so a repeated upsert updates it", async (context) => {
        const backend = await open(() => context.skip());
        const { options } = await boot(backend);
        await options.upsert(eq("key", "a"), { set: { value: "first" } });
        const again = await options.upsert(eq("key", "a"), { set: { value: "second" } });
        expect(again.key).toBe("a");
        // and() of equalities; a single-value in(); a date (compared as its stored epoch ms); a range term seeds nothing
        const day = new Date("2026-01-02T03:04:05Z");
        await options.upsert(and(eq("key", "b"), eq("n", 7), eq("day", day.getTime())), { setOnInsert: { value: "b" } });
        await options.upsert(inList("key", ["c"]), { set: { value: "c" } });
        await options.upsert(and(eq("key", "d"), gt("n", 3)), { set: { value: "d" } });
        // eq() on an array field is membership: the row holds it as a one-element array
        await options.upsert(and(eq("key", "e"), eq("labels", "x")), { set: { value: "e" } });
        expect(await stored(backend)).toEqual([
          { uuid: expect.any(String), key: "a", value: "second", n: 0, tag: "dflt" },
          { uuid: expect.any(String), key: "b", value: "b", n: 7, tag: "dflt" },
          { uuid: expect.any(String), key: "c", value: "c", n: 0, tag: "dflt" },
          { uuid: expect.any(String), key: "d", value: "d", n: 0, tag: "dflt" },
          { uuid: expect.any(String), key: "e", value: "e", n: 0, tag: "dflt" }
        ]);
        const b = (await options.all().filter(eq("key", "b")).list())[0]!;
        expect(b.day).toEqual(day);
        expect((await options.all().filter(eq("key", "e")).list())[0]!.labels).toEqual(["x"]);
        expect(await options.all().filter(and(eq("key", "e"), eq("labels", "x"))).count()).toBe(1);
      });

      it("setOnInsert and set take precedence over the match, and set over setOnInsert", async (context) => {
        const backend = await open(() => context.skip());
        const { options } = await boot(backend);
        await options.upsert(and(eq("key", "x"), eq("tag", "from-match")), { setOnInsert: { key: "y" }, set: { tag: "from-set", value: "set" } });
        // a field in both set and setOnInsert: set wins on insert, and only set applies on update
        await options.upsert(eq("key", "z"), { set: { value: "set" }, setOnInsert: { value: "insert", n: 1 } });
        await options.upsert(eq("key", "z"), { set: { value: "set again" }, setOnInsert: { value: "insert", n: 2 } });
        expect((await stored(backend)).map(({ key, value, n, tag }) => [key, value, n, tag])).toEqual([
          ["y", "set", 0, "from-set"],
          ["z", "set again", 1, "dflt"]
        ]);
      });

      it("refuses a missing required field only when the upsert inserts", async (context) => {
        const backend = await open(() => context.skip());
        const { accounts } = await boot(backend);
        await expect(accounts.upsert(eq("email", "a@x.com"), { set: { plan: "pro" } })).rejects.toThrow(ValidationError);
        expect(await accounts.all().count()).toBe(0);
        await accounts.upsert(eq("email", "a@x.com"), { set: { plan: "free" }, setOnInsert: { owner: "ann" } });
        // the record exists now: the same upsert updates it
        const updated = await accounts.upsert(eq("email", "a@x.com"), { set: { plan: "pro" } });
        expect([updated.email, updated.owner, updated.plan]).toEqual(["a@x.com", "ann", "pro"]);
        // an invalid setOnInsert value is refused on insert, ignored on update — as the reference does
        await expect(accounts.upsert(eq("email", "b@x.com"), { set: { plan: "pro" }, setOnInsert: { owner: 7 as never } })).rejects.toThrow(ValidationError);
        expect((await accounts.upsert(eq("email", "a@x.com"), { set: { plan: "team" }, setOnInsert: { owner: 7 as never } })).plan).toBe("team");
        expect(await accounts.all().count()).toBe(1);
      });

      it("keeps a createdAt given in setOnInsert", async (context) => {
        const backend = await open(() => context.skip());
        const { songs } = await boot(backend);
        vi.useFakeTimers({ toFake: ["Date"] });
        try {
          vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
          const created = await songs.upsert(eq("slug", "imported"), { set: { title: "Imported" }, setOnInsert: { createdAt: new Date("2020-01-01T00:00:00Z") } });
          expect(created.createdAt).toEqual(new Date("2020-01-01T00:00:00Z"));
          expect(created.updatedAt).toEqual(new Date("2026-03-01T00:00:00Z"));
          const fresh = await songs.upsert(eq("slug", "fresh"), { set: { title: "Fresh" } });
          expect(fresh.createdAt).toEqual(new Date("2026-03-01T00:00:00Z"));
        } finally {
          vi.useRealTimers();
        }
      });
    });
  }
});

describe("a write of some fields of a record that is held with edits not saved yet", () => {
  async function held(backend: Backend) {
    const orm = new RepositoryManager({ backend });
    const authors = orm.define({ name: "ups_authors", properties: { name: text() } });
    const books = orm.define({
      name: "ups_books",
      properties: {
        title: text({ required: true }),
        stock: integer(),
        on: date(),
        author: relationToOne<{ uuid: string; name?: string }>({ model: "ups_authors" })
      },
      softDelete: true
    });
    await orm.ready();
    const [ann, bob] = ["ann", "bob"].map((uuid) => authors.createInstance({ uuid, name: uuid }));
    authors.save(ann!).save(bob!);
    const book = books.createInstance({ uuid: "b", title: "First", stock: 1, author: ann });
    await books.save(book).persist();
    const edit = () => Object.assign(book, { title: "Draft", author: bob, on: new Date(0) });
    const stored = async () => {
      const plan = { model: "ups_books", where: eq("uuid", "b").serialize(), order: [], paging: { start: 0 } };
      const [row] = await backend.query(plan, SYSTEM_CONTEXT);
      return [row!.title, row!.stock, row!.author, row!.on ?? null, row!.deletedAt ?? null];
    };
    return { orm, books, book, edit, stored };
  }

  onEveryEngine(engines, "upsert() stores what it was given, and leaves the edits on the instance", async (backend) => {
    const { books, book, edit, stored } = await held(backend);
    edit();
    const result = await books.upsert(eq("uuid", "b"), { set: { stock: 2 } });
    const after = await stored();
    expect([result === book, book.title, book.stock, book.author?.uuid]).toEqual([true, "Draft", 2, "bob"]);
    await books.save(book).persist();
    const out = { after, saved: await stored() };
    expect(out).toEqual({ after: ["First", 2, "ann", null, null], saved: ["Draft", 2, "bob", 0, null] });
    return out;
  });

  onEveryEngine(engines, "so it does in a transaction, and with an edit that couldn't be stored", async (backend) => {
    const { orm, books, book, edit, stored } = await held(backend);
    edit();
    await orm.transaction(async (tx) => {
      const mine = tx.repository<typeof books>("ups_books");
      const own = (await mine.get("b"))!;
      own.title = "Draft there";
      await mine.upsert(eq("uuid", "b"), { set: { stock: 2 } });
    });
    const committed = await stored();
    book.title = undefined as never; // it is required
    await books.upsert(eq("uuid", "b"), { set: { stock: 3 } });
    const out = [committed, await stored()];
    expect(out).toEqual([["First", 2, "ann", null, null], ["First", 3, "ann", null, null]]);
    return out;
  });

  onEveryEngine(engines, "restore() brings the record back as it was removed", async (backend) => {
    const { books, book, edit, stored } = await held(backend);
    await books.remove(book).persist();
    const [removed] = await books.getMany(["b"], { includeDeleted: true });
    removed!.title = "Draft";
    void edit;
    const back = await books.restore("b");
    expect([back === removed, back?.title]).toEqual([true, "Draft"]);
    expect(await stored()).toEqual(["First", 1, "ann", null, null]);
    return stored();
  });

  onEveryEngine(engines, "it resolves the record it has written, also where that doesn't match any more", async (backend) => {
    const { orm, books, stored } = await held(backend);
    const claim = and(eq("uuid", "b"), eq("stock", 1));
    const plain = (await books.upsert(claim, { set: { stock: 2 } })).stock;
    const again = await orm.transaction((tx) => tx.repository<typeof books>("ups_books").upsert(and(eq("uuid", "b"), eq("stock", 2)), { set: { stock: 3 } }));
    const made = await books.upsert(and(eq("uuid", "c"), eq("stock", 1)), { set: { stock: 5 }, setOnInsert: { title: "New" } });
    await expect(books.upsert(claim, { set: { stock: 9 } })).rejects.toThrow(UniqueConstraintError);
    const out = [plain, again.stock, made.stock, await stored()];
    expect(out).toEqual([2, 3, 5, ["First", 3, "ann", null, null]]);
    return out;
  });
});
