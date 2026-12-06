/**
 * The record `upsert()` inserts is the same on every engine.
 *
 * SQLite and Mongo upsert natively; the reference, IndexedDB, Postgres and MySQL read, then write. The
 * native path used to build the inserted record by hand: it replaced a uuid given in `setOnInsert` with
 * a generated one (so `get(id)` found nothing and an upsert keyed on the uuid inserted again each time),
 * left out property defaults, and overwrote a given `createdAt`. And only Mongo's server added the
 * match's equality fields to the new row, so `upsert(eq("k", v), { set })` was idempotent there and
 * added an orphan row per call everywhere else. The inserted record is now built as `createInstance`
 * builds one, from the match's equality fields + `setOnInsert` + `set`. Run on every engine.
 */
import { describe, it, expect, vi } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text, integer, date, array } from "../properties/factories.js";
import { and, eq, gt, inList, isNull } from "../expressions/builders.js";
import { ValidationError } from "../properties/schema.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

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
