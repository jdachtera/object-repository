/**
 * A write committed through another Repository object — a transaction's `tx.repository()`, a second
 * manager over the same backend — brings the outer repository's cached instance up to the committed
 * row, for every field this process hasn't edited. On every engine.
 *
 * The change feed used to move only the dirty-diff baseline. The cached instance kept its old values, so
 * `get()` served them, and the next save of it diffed them as edits against the new baseline: the
 * committed value was silently written back (Ghost's linkSubscription marks a member paid in a
 * transaction; the Admin editor then saves a note on the member it loaded earlier, and the member is
 * free again).
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { text, date, relationToOne, relationToMany } from "../properties/factories.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("fw_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

function define(orm: RepositoryManager) {
  const authors = orm.define({ name: "fw_authors", properties: { name: text() } });
  const members = orm.define({
    name: "fw_members",
    properties: { status: text(), note: text({ required: false }), tier: text(), author: relationToOne<{ uuid: string; name: string }>({ model: "fw_authors" }) }
  });
  return { authors, members };
}

async function boot(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const models = define(orm);
  await orm.ready();
  const { authors, members } = models;
  const ann = authors.createInstance({ uuid: "ann", name: "Ann" });
  const bob = authors.createInstance({ uuid: "bob", name: "Bob" });
  authors.save(ann).save(bob);
  members.save(members.createInstance({ uuid: "m1", status: "free", tier: "a", author: ann }));
  await authors.persist();
  return { orm, ...models };
}

async function storedMember(backend: Backend) {
  const m = (await define(new RepositoryManager({ backend })).members.get("m1"))!;
  return { status: m.status, note: m.note ?? null, tier: m.tier, author: m.author?.uuid ?? null };
}

describe("a write committed elsewhere reaches the cached instance", () => {
  for (const engine of every) {
    describe(engine.name, () => {
      const open = async (skip: () => void): Promise<Backend> => {
        const backend = await engine.open();
        if (!backend) skip();
        return backend!;
      };

      it("through tx.repository(): get() reflects the commit, and saving the instance keeps it", async (context) => {
        const backend = await open(() => context.skip());
        const { orm, members } = await boot(backend);
        const held = (await members.get("m1"))!;
        held.tier = "b"; // edited here, not saved yet
        await orm.transaction(async (tx) => {
          const scoped = tx.repository<typeof members>("fw_members");
          const m = (await scoped.get("m1"))!;
          scoped.save({ ...m, status: "paid", tier: "c" });
        });
        expect(await members.get("m1")).toBe(held);
        expect(held.status).toBe("paid"); // the committed value, adopted
        expect(held.tier).toBe("b"); // the unsaved local edit wins over the commit
        members.save({ ...held, note: "vip" });
        await members.persist();
        expect(await storedMember(backend)).toEqual({ status: "paid", note: "vip", tier: "b", author: "ann" });
      });

      it("through a second manager on the same backend", async (context) => {
        const backend = await open(() => context.skip());
        const { members } = await boot(backend);
        const held = (await members.get("m1"))!;
        const other = define(new RepositoryManager({ backend }));
        const theirs = (await other.members.get("m1"))!;
        other.members.save({ ...theirs, status: "cancelled" });
        await other.members.persist();
        expect(held.status).toBe("cancelled");
        held.note = "vip";
        members.save(held);
        await members.persist();
        expect(await storedMember(backend)).toEqual({ status: "cancelled", note: "vip", tier: "a", author: "ann" });
      });

      it("a reference relation the write changed points at the target's cached instance", async (context) => {
        const backend = await open(() => context.skip());
        const { orm, authors, members } = await boot(backend);
        const held = (await members.get("m1"))!;
        const bob = (await authors.get("bob"))!;
        await orm.transaction(async (tx) => {
          const scopedAuthors = tx.repository<typeof authors>("fw_authors");
          const scoped = tx.repository<typeof members>("fw_members");
          const m = (await scoped.get("m1"))!;
          scoped.save({ ...m, author: (await scopedAuthors.get("bob"))! });
        });
        expect(held.author).toBe(bob);
        members.save({ ...held, note: "moved" });
        await members.persist();
        expect(await storedMember(backend)).toEqual({ status: "free", note: "moved", tier: "a", author: "bob" });
      });

      it("…and when the target isn't cached, get() loads the instance again", async (context) => {
        const backend = await open(() => context.skip());
        const { members } = await boot(backend);
        await members.get("m1");
        const other = define(new RepositoryManager({ backend }));
        const carl = other.authors.createInstance({ uuid: "carl", name: "Carl" });
        other.authors.save(carl);
        other.members.save({ ...(await other.members.get("m1"))!, author: carl });
        await other.members.persist();
        expect((await members.get("m1"))!.author?.uuid).toBe("carl");
      });

      // pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation), so a rollback can't be checked on it.
      it.skipIf(engine.name === "Postgres (pg-mem)")("a transaction that rolls back leaves the cached instance as it was", async (context) => {
        const backend = await open(() => context.skip());
        const { orm, members } = await boot(backend);
        const held = (await members.get("m1"))!;
        await expect(
          orm.transaction(async (tx) => {
            const scoped = tx.repository<typeof members>("fw_members");
            scoped.save({ ...(await scoped.get("m1"))!, status: "paid" });
            await scoped.persist(); // written on the transaction's connection where there is one
            throw new Error("rolled back");
          })
        ).rejects.toThrow("rolled back");
        expect(held.status).toBe("free");
        expect((await members.get("m1"))!.status).toBe("free");
        members.save({ ...held, note: "vip" });
        await members.persist();
        expect(await storedMember(backend)).toEqual({ status: "free", note: "vip", tier: "a", author: "ann" });
      });
    });
  }
});

describe("a write committed elsewhere: relation shapes and in-progress edits (reference)", () => {
  interface Tag {
    uuid: string;
    label: string;
  }
  interface Address {
    uuid: string;
    city: string;
  }
  function defineShapes(orm: RepositoryManager) {
    const tags = orm.define({ name: "fw_tags", properties: { label: text() } });
    orm.define({ name: "fw_addresses", properties: { city: text() } });
    const posts = orm.define({
      name: "fw_posts",
      properties: {
        title: text(),
        due: date({ required: false }),
        tags: relationToMany<Tag>({ model: "fw_tags" }),
        address: relationToOne<Address>({ model: "fw_addresses", storage: "embed" })
      }
    });
    return { tags, posts };
  }

  async function seeded() {
    const backend = engines.reference();
    const mine = defineShapes(new RepositoryManager({ backend }));
    const a = mine.tags.createInstance({ uuid: "a", label: "A" });
    const b = mine.tags.createInstance({ uuid: "b", label: "B" });
    mine.tags.save(a).save(b);
    mine.posts.save(mine.posts.createInstance({ uuid: "p1", title: "t", due: new Date(1000), tags: [a], address: { uuid: "ad1", city: "Oslo" } }));
    await mine.posts.persist();
    const theirs = defineShapes(new RepositoryManager({ backend }));
    return { mine, theirs, held: (await mine.posts.get("p1"))!, theirPost: (await theirs.posts.get("p1"))! };
  }

  it("a to-many reference list takes the targets' cached instances", async () => {
    const { mine, theirs, held, theirPost } = await seeded();
    const [tagA, tagB] = [await mine.tags.get("a"), await mine.tags.get("b")];
    theirs.posts.save({ ...theirPost, tags: [(await theirs.tags.get("b"))!, (await theirs.tags.get("a"))!] });
    await theirs.posts.persist();
    expect(held.tags).toEqual([tagB, tagA]);
    expect(held.tags[0]).toBe(tagB);
  });

  it("an embedded relation can't be rebuilt in place: get() loads the record again", async () => {
    const { mine, theirs, held, theirPost } = await seeded();
    theirs.posts.save({ ...theirPost, title: "t2", address: { uuid: "ad1", city: "Bergen" } });
    await theirs.posts.persist();
    expect(held.title).toBe("t2"); // the scalars still came across
    const reloaded = (await mine.posts.get("p1"))!;
    expect(reloaded).not.toBe(held);
    expect(reloaded.address?.city).toBe("Bergen");
  });

  it("a field holding a value its codec can't encode counts as edited here, and is left alone", async () => {
    const { theirs, held, theirPost } = await seeded();
    (held as { due: unknown }).due = "next week"; // mid-edit, not a Date
    theirs.posts.save({ ...theirPost, due: new Date(2000), title: "t3" });
    await theirs.posts.persist();
    expect((held as { due: unknown }).due).toBe("next week");
    expect(held.title).toBe("t3");
  });
});
