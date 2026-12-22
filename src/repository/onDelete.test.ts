/**
 * `onDelete` on reference relations: removing a record cascades to, clears, or is refused by the records
 * that reference it, in the same persist, on every engine — and inside a transaction.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { relationToMany, relationToOne, text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { ReferenceRestrictError } from "../core/errors.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("od_");

type Ref = { uuid: string };

function models(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const users = orm.define({ name: "od_users", properties: { name: text() } });
  const tags = orm.define({ name: "od_tags", properties: { name: text() } });
  const posts = orm.define({
    name: "od_posts",
    properties: {
      title: text(),
      author: relationToOne<Ref>({ model: "od_users", onDelete: "cascade" }),
      tags: relationToMany<Ref>({ model: "od_tags", onDelete: "setNull" })
    }
  });
  const comments = orm.define({
    name: "od_comments",
    properties: {
      body: text(),
      post: relationToOne<Ref>({ model: "od_posts", onDelete: "cascade" }),
      editor: relationToOne<Ref>({ model: "od_users", onDelete: "setNull" })
    }
  });
  const accounts = orm.define({
    name: "od_accounts",
    properties: { owner: relationToOne<Ref>({ model: "od_users", onDelete: "restrict" }) }
  });
  return { orm, users, tags, posts, comments, accounts };
}

async function scenario(backend: Backend) {
  const { orm, users, tags, posts, comments, accounts } = models(backend);
  await orm.ready();
  const [u1, u2, u3] = ["u1", "u2", "u3"].map((uuid) => users.createInstance({ uuid, name: uuid }));
  const [t1, t2] = ["t1", "t2"].map((uuid) => tags.createInstance({ uuid, name: uuid }));
  const p1 = posts.createInstance({ uuid: "p1", title: "p1", author: u1, tags: [t1!, t2!] });
  const p2 = posts.createInstance({ uuid: "p2", title: "p2", author: u2, tags: [t1!] });
  const c1 = comments.createInstance({ uuid: "c1", body: "c1", post: p1, editor: u2 });
  const c2 = comments.createInstance({ uuid: "c2", body: "c2", post: p2, editor: u1 });
  const a1 = accounts.createInstance({ uuid: "a1", owner: u3 });
  for (const record of [u1, u2, u3]) users.save(record!);
  for (const record of [t1, t2]) tags.save(record!);
  posts.save(p1).save(p2);
  comments.save(c1).save(c2);
  accounts.save(a1);
  await users.persist();

  const state = async () => ({
    users: (await users.all().sort("uuid").list()).map((u) => u.uuid),
    posts: (await posts.all().sort("uuid").list()).map((p) => [p.uuid, p.author?.uuid ?? null, (p.tags ?? []).map((t) => t.uuid).sort()]),
    comments: (await comments.all().sort("uuid").list()).map((c) => [c.uuid, c.post?.uuid ?? null, c.editor?.uuid ?? null]),
    tags: (await tags.all().sort("uuid").list()).map((t) => t.uuid)
  });

  // u1: its post p1 goes, and p1's comment c1 with it; c2 loses its editor.
  await users.remove((await users.get("u1"))!).persist();
  const afterUser = await state();
  // t1: p2 drops it from its tags.
  await tags.remove((await tags.get("t1"))!).persist();
  const afterTag = await state();
  // u3 still owns a1: refused, and nothing of that persist is written.
  users.remove((await users.get("u3"))!);
  const restricted = await users.persist().then(
    () => "persisted",
    (error) => (error instanceof ReferenceRestrictError ? `${error.model}.${error.relation}:${error.referrers}` : String(error))
  );
  const afterRestrict = await state();
  // removeWhere cascades too.
  const removed = await users.removeWhere(eq("uuid", "u2"));
  const afterWhere = await state();
  // In a transaction: the account first, then its owner — allowed, as one commit.
  await orm.transaction(async (tx) => {
    const txAccounts = tx.repository<typeof accounts>("od_accounts");
    const txUsers = tx.repository<typeof users>("od_users");
    txAccounts.remove((await txAccounts.get("a1"))!);
    txUsers.remove((await txUsers.get("u3"))!);
  });
  const afterTx = await state();
  return { afterUser, afterTag, restricted, afterRestrict, removed, afterWhere, afterTx, accounts: (await accounts.all().list()).length };
}

describe("onDelete", () => {
  onEveryEngine(engines, "cascades, clears and restricts on removal", scenario);

  onEveryEngine(engines, "in a transaction that leaves the persist to its end", async (backend) => {
    const { orm, users, posts, comments, accounts } = models(backend);
    await orm.ready();
    const [u1, u2] = ["u1", "u2"].map((uuid) => users.createInstance({ uuid, name: uuid }));
    users.save(u1!).save(u2!);
    posts.save(posts.createInstance({ uuid: "p1", title: "p1", author: u1 }));
    comments.save(comments.createInstance({ uuid: "c1", body: "c1", editor: u1 }));
    accounts.save(accounts.createInstance({ uuid: "a2", owner: u2 }));
    await users.persist();
    const remove = (uuid: string) =>
      orm
        .transaction(async (tx) => {
          const scoped = tx.repository<typeof users>("od_users");
          scoped.remove((await scoped.get(uuid))!);
        })
        .then(() => "committed", (error: Error) => error.name);
    const outcomes = [await remove("u1"), await remove("u2")];
    // Read by an application that has seen none of it.
    const now = models(backend);
    const left = {
      users: (await now.users.all().list()).map((user) => user.uuid),
      posts: await now.posts.all().count(),
      editor: (await now.comments.get("c1"))!.editor
    };
    expect([outcomes, left]).toEqual([["committed", "ReferenceRestrictError"], { users: ["u2"], posts: 0, editor: null }]);
    return [outcomes, left];
  });

  it("the reference's answers", async () => {
    const result = await scenario(engines.reference());
    expect(result.afterUser).toEqual({
      users: ["u2", "u3"],
      posts: [["p2", "u2", ["t1"]]],
      comments: [["c2", "p2", null]],
      tags: ["t1", "t2"]
    });
    expect(result.afterTag.posts).toEqual([["p2", "u2", []]]);
    expect(result.restricted).toBe("od_accounts.owner:1");
    expect(result.afterRestrict.users).toEqual(["u2", "u3"]);
    expect(result.removed).toBe(1);
    expect(result.afterWhere).toEqual({ users: ["u3"], posts: [], comments: [], tags: ["t2"] });
    expect(result.afterTx.users).toEqual([]);
    expect(result.accounts).toBe(0);
  });

  it("refuses onDelete on an embedded relation", () => {
    expect(() => relationToOne({ model: "x", storage: "embed", onDelete: "cascade" })).toThrow(/embedded/);
  });
});
