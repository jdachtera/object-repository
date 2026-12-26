/**
 * What a relation's `onDelete` makes of a removal is worked out from the records as they are read, and written a moment
 * later. A record another writer has moved to another parent in between isn't cascaded to, nor is what hangs on it; one
 * whose reference is cleared keeps what else was changed in it.
 */
import { describe, it, expect } from "vitest";
import { useEngines, onEveryEngine, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, relationToMany, relationToOne, text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import { isMultiPatching, type Backend } from "../core/Backend.js";
import type { QueryPlan } from "../core/QueryPlan.js";

const engines = useEngines("odr_");
withD1(engines);
withReplicaSet(engines);
type Ref = { uuid: string };

function define(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const users = orm.define({ name: "odr_user", properties: { name: text() } });
  const tags = orm.define({ name: "odr_tag", properties: { name: text() } });
  const posts = orm.define({
    name: "odr_post",
    properties: {
      title: text(),
      n: integer(),
      author: relationToOne<Ref>({ model: "odr_user", onDelete: "cascade" }),
      editor: relationToOne<Ref>({ model: "odr_user", onDelete: "setNull" }),
      tags: relationToMany<Ref>({ model: "odr_tag", onDelete: "setNull" })
    }
  });
  const comments = orm.define({ name: "odr_comment", properties: { post: relationToOne<Ref>({ model: "odr_post", onDelete: "cascade" }) } });
  const accounts = orm.define({ name: "odr_account", properties: { owner: relationToOne<Ref>({ model: "odr_user", onDelete: "restrict" }) } });
  return { orm, users, tags, posts, comments, accounts };
}

const rows = async (backend: Backend, model: string): Promise<JsonObject[]> =>
  backend.query({ model, where: { type: "all" }, order: [{ property: "uuid", descending: false }], paging: { start: 0 } }, ctx);
const uuids = async (backend: Backend, model: string) => (await rows(backend, model)).map((row) => row.uuid);
/** The posts as they are stored, in short. */
const posts = async (backend: Backend) =>
  (await rows(backend, "odr_post")).map((row) => [row.uuid, row.title, row.author ?? null, row.editor ?? null, (row.tags as string[] | null) ?? []]);

/** Set `values` on a stored record, as another process does. */
async function write(backend: Backend, model: string, uuid: string, values: JsonObject): Promise<number> {
  const ops = Object.fromEntries(Object.entries(values).map(([name, value]) => [name, { kind: "set" as const, value: value! }]));
  return isMultiPatching(backend) ? backend.patchMany(model, eq("uuid", uuid).serialize(), ops, ctx) : 0;
}

/** `backend`, with `then` run once, right after the next read of `model` or the `nth`: another writer who comes in between. */
function interrupted(backend: Backend, model: string, then: () => Promise<unknown>, nth = 1): Backend {
  let reads = 0;
  return new Proxy(backend, {
    get(target, name) {
      const value = Reflect.get(target, name, target) as unknown;
      if (typeof value !== "function") return value;
      if (name !== "query" && name !== "queryUuids") return (value as (...args: unknown[]) => unknown).bind(target);
      return async (plan: QueryPlan, context: unknown) => {
        const found = await (value as (...args: unknown[]) => Promise<unknown>).call(target, plan, context);
        if (plan.model === model && ++reads === nth) await then();
        return found;
      };
    }
  });
}

/** Users ann and bob; ann's posts "one" and "two", each with a comment and the tags x and y; both edited by ann. */
async function seed(backend: Backend) {
  const { orm, users, tags, posts, comments } = define(backend);
  await orm.ready();
  const [ann, bob] = ["ann", "bob"].map((uuid) => users.createInstance({ uuid, name: uuid }));
  const [x, y] = ["x", "y"].map((uuid) => tags.createInstance({ uuid, name: uuid }));
  users.save(ann!).save(bob!);
  tags.save(x!).save(y!);
  for (const uuid of ["one", "two"]) {
    const post = posts.createInstance({ uuid, title: uuid, n: 1, author: ann!, editor: ann!, tags: [x!, y!] });
    posts.save(post);
    comments.save(comments.createInstance({ uuid: `on-${uuid}`, post }));
  }
  await users.persist();
}

describe("onDelete, while another writer changes what references the removed record", () => {
  for (const how of ["remove() and persist()", "removeWhere()"]) {
    onEveryEngine(engines, `cascades to what still belongs to it: ${how}`, async (backend) => {
      await seed(backend);
      const mine = define(interrupted(backend, "odr_post", () => write(backend, "odr_post", "two", { author: "bob" })));
      if (how === "removeWhere()") await mine.users.removeWhere(eq("uuid", "ann"));
      else {
        // Queued along with it, and stored once, whatever has to be worked out again.
        mine.users.save(mine.users.createInstance({ uuid: "eve", name: "eve" }));
        mine.users.queueCreate({ uuid: "eva", name: "eva" });
        mine.users.remove((await mine.users.get("ann"))!);
        await mine.users.persist();
      }
      const out = { users: await uuids(backend, "odr_user"), posts: await posts(backend), comments: await uuids(backend, "odr_comment") };
      expect(out).toEqual({
        users: how === "removeWhere()" ? ["bob"] : ["bob", "eva", "eve"],
        posts: [["two", "two", "bob", null, ["x", "y"]]],
        comments: ["on-two"]
      });
      return out;
    });
  }

  for (const [what, edit, want, skip] of [
    ["what else has been changed", { title: "edited", n: 2 }, ["one", "edited", "bob", null, ["x", "y"]], {}],
    ["a reference it has been given meanwhile", { tags: ["z", "x"], editor: "bob" }, ["one", "one", "bob", "bob", ["z"]], { Mongo: "a save there, of the list as it was read", "Mongo (replica set)": "a save there" }]
  ] as const) {
    onEveryEngine(engines, `clears the reference, and leaves ${what}`, async (backend) => {
      await seed(backend);
      const change = () => write(backend, "odr_post", "one", edit as unknown as JsonObject);
      await write(backend, "odr_post", "one", { author: "bob" });
      await write(backend, "odr_post", "two", { author: "bob" });
      // For the posts, the user's removal reads those to cascade to, those to clear and then these; the tag's the last two.
      const { users, tags } = define(interrupted(backend, "odr_post", change, "tags" in edit ? 2 : 3));
      if ("tags" in edit) await tags.remove((await tags.get("x"))!).persist();
      else await users.remove((await users.get("ann"))!).persist();
      const out = (await posts(backend))[0]!;
      expect(out).toEqual(want);
      return out;
    }, undefined, skip as Record<string, string>);
  }

  onEveryEngine(engines, "goes by the record as it is saved along with the removal", async (backend) => {
    await seed(backend);
    const { users, tags, posts: mine, accounts } = define(backend);
    await accounts.create({ uuid: "a", owner: (await users.get("ann"))! });
    const [ann, bob] = [(await users.get("ann"))!, (await users.get("bob"))!];
    const [one, two] = [(await mine.get("one"))!, (await mine.get("two"))!];
    const account = (await accounts.get("a"))!;
    // Its posts and its account go to bob, and it goes, in one persist.
    for (const post of [one, two]) mine.save(Object.assign(post, { author: bob, title: `bob's ${post.uuid}` }));
    accounts.save(Object.assign(account, { owner: bob }));
    users.remove(ann);
    tags.remove((await tags.get("y"))!);
    await users.persist();
    const out = { posts: await posts(backend), comments: await uuids(backend, "odr_comment"), users: await uuids(backend, "odr_user") };
    expect(out).toEqual({
      posts: [["one", "bob's one", "bob", null, ["x"]], ["two", "bob's two", "bob", null, ["x"]]],
      comments: ["on-one", "on-two"],
      users: ["bob"]
    });
    return out;
  });

  it("fails a transaction that writes at its end, whole", async () => {
    const backend = new InMemoryBackend();
    await seed(backend);
    const removing = (retries?: number) => {
      const mine = define(interrupted(backend, "odr_post", () => write(backend, "odr_post", "two", { author: "bob" })));
      return mine.orm.transaction(async (tx) => {
        const users = tx.repository<typeof mine.users>("odr_user");
        users.remove((await users.get("ann"))!);
        users.save(users.createInstance({ uuid: "eve", name: "eve" }));
      }, { retries });
    };
    await expect(removing()).rejects.toMatchObject({ code: "TRANSACTION_CONFLICT", model: "odr_post", uuid: "two" });
    const left = async () => [await uuids(backend, "odr_user"), (await posts(backend)).map(([uuid, , author]) => [uuid, author])];
    expect(await left()).toEqual([["ann", "bob"], [["one", "ann"], ["two", "bob"]]]);
    // It is lost to a concurrent writer: run again, it goes by what is there now.
    await write(backend, "odr_post", "two", { author: "ann" });
    await removing(1);
    expect(await left()).toEqual([["bob", "eve"], [["two", "bob"]]]);
  });
});
