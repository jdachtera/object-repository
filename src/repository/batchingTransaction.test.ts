/**
 * `create`, `patch`, `patchWhere`, `upsert` and `removeWhere` inside `orm.transaction`, on every engine:
 * natively in a real transaction (Postgres/MySQL), as read-then-write queued into the transaction on the
 * write-batching ones — the same answers either way. Each call sees the transaction's earlier writes, the
 * lot commits together, and a throw drops all of it.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, relationToOne, text } from "../properties/factories.js";
import { eq, gte, inList } from "../expressions/builders.js";
import { inc } from "./patch.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { isTransactional, type Backend } from "../core/Backend.js";
import type { TransactionScope } from "./RepositoryManager.js";

const engines = useEngines("btx_");

async function scenario(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const accounts = orm.define({ name: "btx_accounts", properties: { name: text(), balance: integer() } });
  await orm.ready();
  accounts.save(accounts.createInstance({ uuid: "a", name: "A", balance: 100 }));
  accounts.save(accounts.createInstance({ uuid: "b", name: "B", balance: 50 }));
  await accounts.persist();
  const balances = async () => (await accounts.all().sort("uuid").list()).map((r) => [r.uuid, r.balance]);

  const body = async (tx: TransactionScope) => {
    const repo = tx.repository<typeof accounts>("btx_accounts");
    const first = (await repo.patch("a", { balance: inc(10) }))?.balance;
    const second = (await repo.patch("a", { balance: inc(5) }))?.balance; // sees the first
    const guarded = await repo.patch("a", { balance: inc(1) }, { where: eq("balance", 100) }); // no longer 100
    const many = await repo.patchWhere(inList("uuid", ["a", "b"]), { balance: inc(1) });
    const upserted = (await repo.upsert(eq("name", "C"), { set: { balance: 7 }, setOnInsert: { uuid: "c" } })).balance;
    const created = (await repo.create({ uuid: "d", name: "D", balance: 1 })).inserted;
    const again = (await repo.create({ uuid: "d", name: "D", balance: 2 }, { onConflict: "ignore" })).inserted; // sees the first
    const removed = await repo.removeWhere(eq("name", "B"));
    const upsertedAgain = (await repo.upsert(eq("name", "C"), { set: { balance: 8 } })).balance; // updates the one it inserted
    return { first, second, guarded: guarded === null, many, upserted, created, again, removed, upsertedAgain };
  };

  const rolledBack = await orm
    .transaction(async (tx) => {
      await body(tx);
      throw new Error("rollback");
    })
    .catch((error: Error) => error.message);
  const afterRollback = await balances();
  const inside = await orm.transaction((tx) => body(tx));
  return { rolledBack, afterRollback, inside, after: await balances() };
}

describe("native writes inside orm.transaction", () => {
  onEveryEngine(engines, "join the transaction: read their own writes, commit together, roll back together", scenario, undefined, {
    "Postgres (pg-mem)": "pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation)"
  });

  it("the reference's answers", async () => {
    expect(await scenario(engines.reference())).toEqual({
      rolledBack: "rollback",
      afterRollback: [
        ["a", 100],
        ["b", 50]
      ],
      inside: { first: 110, second: 115, guarded: true, many: 2, upserted: 7, created: true, again: false, removed: 1, upsertedAgain: 8 },
      after: [
        ["a", 116],
        ["c", 8],
        ["d", 1]
      ]
    });
  });
});

describe("a record removed in a transaction and made again in it", () => {
  const skip = { "Postgres (pg-mem)": "pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation)" };

  onEveryEngine(engines, "is stored as it was made last", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const tags = orm.define({ name: "btx_tags", properties: { post: text(), label: text(), n: integer() } });
    await orm.ready();
    const stored = async () => {
      const properties = { post: text(), label: text(), n: integer() };
      const theirs = new RepositoryManager({ backend }).define({ name: "btx_tags", properties });
      return (await theirs.all().sort("uuid").list()).map((tag) => [tag.uuid, tag.post, tag.label ?? null, tag.n]);
    };
    type Row = { uuid: string; post: string; label?: string; n: number };
    /** A post's tags replaced by others, each with a uuid of its own that is made from the two. */
    const replace = (labels: string[], make: (repo: typeof tags, row: Row) => unknown, after?: (repo: typeof tags) => unknown) =>
      orm.transaction(async (tx) => {
        const repo = tx.repository<typeof tags>("btx_tags");
        const removed = await repo.removeWhere(eq("post", "p"));
        for (const [n, label] of labels.entries()) {
          await make(repo, { uuid: `p:${label}`, post: "p", n, ...(label === "b" ? {} : { label }) });
        }
        await after?.(repo);
        return removed;
      });
    const out: unknown[] = [];
    out.push(await replace(["a", "b"], (repo, row) => repo.create(row)), await stored());
    out.push(await replace(["b", "c"], async (repo, row) => (await repo.create(row)).inserted), await stored());
    out.push(await replace(["c", "a"], async (repo, row) => (await repo.create(row, { onConflict: "ignore" })).inserted), await stored());
    out.push(await replace(["a", "c"], (repo, row) => repo.save(repo.createInstance(row))), await stored());
    const upsert = (repo: typeof tags, row: Row) => repo.upsert(eq("uuid", row.uuid), { set: row });
    out.push(await replace(["b", "a"], upsert, (repo) => repo.patch("p:a", { n: inc(5) })), await stored());
    // Removed once more, it is gone; and nothing of it is left to turn up later.
    out.push(await replace(["a", "b"], (repo, row) => repo.create(row), (repo) => repo.removeWhere(eq("uuid", "p:a"))), await stored());
    await tags.persist();
    out.push(await stored(), (await tags.get("p:b"))?.n);
    return out;
  }, undefined, skip);

  onEveryEngine(engines, "is stored though it is just what it was, whichever repository knew it", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const marks = orm.define({ name: "btx_marks", properties: { n: integer(), m: integer() } });
    await orm.ready();
    const row = (uuid: string) => ({ uuid, n: 9, m: 2 });
    const makes: Record<string, (repo: typeof marks, uuid: string) => unknown> = {
      save: (repo, uuid) => repo.save(repo.createInstance(row(uuid))).persist(),
      create: (repo, uuid) => repo.create(row(uuid)),
      upsert: (repo, uuid) => repo.upsert(eq("uuid", uuid), { set: { n: 9 }, setOnInsert: { m: 2 } })
    };
    const out: unknown[] = [];
    for (const isScopes of [true, false]) for (const [name, make] of Object.entries(makes)) for (const how of ["remove", "removeWhere"]) {
      const uuid = `${name} after ${how}, ${isScopes ? "scope" : "manager"}`;
      await marks.save(marks.createInstance(row(uuid))).persist();
      const found = await orm.transaction(async (tx) => {
        const own = tx.repository<typeof marks>("btx_marks");
        const repo = isScopes || isTransactional(backend) ? own : marks;
        const mark = (await repo.get(uuid))!;
        if (how === "remove") await repo.remove(mark).persist();
        else await repo.removeWhere(eq("uuid", uuid));
        const gone = await repo.get(uuid);
        await make(repo, uuid);
        return [gone, await own.patchWhere(eq("uuid", uuid), { n: inc(1) })];
      });
      const theirs = new RepositoryManager({ backend }).define({ name: "btx_marks", properties: { n: integer(), m: integer() } });
      const [stored, served] = [await theirs.get(uuid), await marks.get(uuid)];
      out.push([uuid, found, stored?.n, stored?.m, served?.n]);
      expect(out.at(-1)).toEqual([uuid, [null, 1], 10, 2, 10]);
    }
    return out;
  }, undefined, skip);

  onEveryEngine(engines, "so is what hung on it, and one that can't be removed refuses the call", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const albums = orm.define({ name: "btx_albums", properties: { title: text() } });
    type Ref = { uuid: string };
    const cascading = relationToOne<Ref>({ model: "btx_albums", onDelete: "cascade" });
    const songs = orm.define({ name: "btx_songs", properties: { title: text(), album: cascading } });
    const restricting = relationToOne<Ref>({ model: "btx_albums", onDelete: "restrict" });
    const loans = orm.define({ name: "btx_loans", properties: { album: restricting } });
    await orm.ready();
    const [first, lent] = ["first", "lent"].map((uuid) => albums.createInstance({ uuid, title: "one" }));
    albums.save(first!).save(lent!);
    for (const uuid of ["s1", "s2"]) songs.save(songs.createInstance({ uuid, title: "one", album: first }));
    loans.save(loans.createInstance({ uuid: "l", album: lent }));
    await albums.persist();
    const outcome: unknown[] = [];
    await orm.transaction(async (tx) => {
      const [mine, its] = [tx.repository<typeof albums>("btx_albums"), tx.repository<typeof songs>("btx_songs")];
      outcome.push(await mine.removeWhere(eq("uuid", "first")));
      const { instance } = await mine.create({ uuid: "first", title: "two" });
      await its.create({ uuid: "s2", title: "two", album: instance });
      outcome.push(await mine.removeWhere(eq("uuid", "lent")).catch((error: Error) => error.name));
    });
    const titles = (records: Array<{ uuid: string; title: string }>) => records.map((one) => [one.uuid, one.title]);
    const out = { outcome, albums: titles(await albums.all().sort("uuid").list()), songs: titles(await songs.all().sort("uuid").list()) };
    expect(out).toEqual({ outcome: [1, "ReferenceRestrictError"], albums: [["first", "two"], ["lent", "one"]], songs: [["s2", "two"]] });
    return out;
  }, undefined, skip);
});

describe("a write that is made at once in a transaction", () => {
  onEveryEngine(engines, "stays when a later persist() is refused and the callback goes on", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const users = orm.define({ name: "btx_users", properties: { name: text(), n: integer() } });
    const user = relationToOne<{ uuid: string }>({ model: "btx_users", onDelete: "restrict" });
    const orders = orm.define({ name: "btx_orders", properties: { user } });
    await orm.ready();
    const [ann, bob, cid] = ["ann", "bob", "cid"].map((uuid) => users.createInstance({ uuid, name: uuid, n: 0 }));
    users.save(ann!).save(bob!).save(cid!);
    await orders.save(orders.createInstance({ uuid: "o", user: ann })).persist();
    const outcome: unknown[] = [];
    await orm.transaction(async (tx) => {
      const repo = tx.repository<typeof users>("btx_users");
      outcome.push((await repo.create({ uuid: "new", name: "new", n: 0 })).inserted);
      outcome.push((await repo.patch("bob", { n: inc(1) }))?.n);
      outcome.push(await repo.removeWhere(eq("name", "cid")));
      await repo.upsert(eq("uuid", "up"), { set: { name: "up", n: 0 } });
      repo.save(repo.createInstance({ uuid: "with", name: "goes down with it", n: 0 }));
      repo.remove((await repo.get("ann"))!);
      outcome.push(await repo.persist().then(() => "removed", (error: Error) => error.name));
      outcome.push((await repo.patch("bob", { n: inc(1) }))?.n);
    });
    const out = { outcome, users: (await users.all().sort("uuid").list()).map((user) => [user.uuid, user.n]) };
    expect(out).toEqual({ outcome: [true, 1, 1, "ReferenceRestrictError", 2], users: [["ann", 0], ["bob", 2], ["new", 0], ["up", 0]] });
    return out;
  }, undefined, { "Postgres (pg-mem)": "pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation)" });
});

describe("a record read in a transaction after a patch of it", () => {
  onEveryEngine(engines, "is read as patched, and saving it keeps that", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const stocks = orm.define({ name: "btx_stocks", properties: { label: text(), n: integer(), m: integer() } });
    await orm.ready();
    for (const uuid of ["a", "b", "c", "d"]) stocks.save(stocks.createInstance({ uuid, label: "", n: 1, m: 1 }));
    await stocks.persist();
    const change = async (repo: typeof stocks) => {
      const seen: unknown[] = [];
      await repo.patchWhere(eq("uuid", "a"), { n: inc(1) });
      const a = (await repo.get("a"))!;
      a.label = "read by its uuid";
      await repo.save(a).persist();
      await repo.patch("b", { n: inc(1) }, { returning: true });
      const [b] = await repo.all().filter(eq("uuid", "b")).list();
      b!.label = "found by a query";
      repo.save(b!);
      await repo.patchWhere(eq("uuid", "c"), { n: inc(1) });
      await repo.patch("c", { m: inc(1) }, { returning: true });
      seen.push([a.n, b!.n, (await repo.getMany(["c"])).map((c) => [c.n, c.m])]);
      await repo.removeWhere(eq("uuid", "d"));
      seen.push(await repo.get("d"));
      return seen;
    };
    const stored = async () => {
      const properties = { label: text(), n: integer(), m: integer() };
      const theirs = new RepositoryManager({ backend }).define({ name: "btx_stocks", properties });
      return (await theirs.all().sort("uuid").list()).map((stock) => [stock.uuid, stock.label, stock.n, stock.m]);
    };
    // Rolled back, nothing of it is left on what the manager holds.
    const held = (await stocks.get("a"))!;
    await orm.transaction(async (tx) => {
      await change(tx.repository("btx_stocks"));
      throw new Error("back");
    }).catch(() => {});
    held.label = "mine";
    await stocks.save(held).persist();
    const before = await stored();
    const seen = await orm.transaction((tx) => change(tx.repository("btx_stocks")));
    const out = { before, seen, after: await stored(), held: [(await stocks.get("a"))?.n, (await stocks.get("c"))?.m] };
    expect(out).toEqual({
      before: [["a", "mine", 1, 1], ["b", "", 1, 1], ["c", "", 1, 1], ["d", "", 1, 1]],
      seen: [[2, 2, [[2, 2]]], null],
      after: [["a", "read by its uuid", 2, 1], ["b", "found by a query", 2, 1], ["c", "", 2, 2]],
      held: [2, 2]
    });
    return out;
  }, undefined, { "Postgres (pg-mem)": "pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation)" });
});

describe("a record that a transaction makes and patches", () => {
  onEveryEngine(engines, "is served by the manager as it is stored, where its own repository patched it too", async (backend) => {
    const seen: unknown[] = [];
    for (const how of ["create", "upsert"] as const) {
      const orm = new RepositoryManager({ backend });
      const lots = orm.define({ name: "btx_lots", properties: { n: integer(), m: integer() } });
      await orm.ready();
      await lots.save(lots.createInstance({ uuid: `${how} a`, n: 1, m: 1 })).persist();
      const uuid = `${how} b`;
      await orm.transaction(async (tx) => {
        const own = tx.repository<typeof lots>("btx_lots");
        const managers = isTransactional(backend) ? own : lots;
        await managers.patch(`${how} a`, { n: inc(1) });
        if (how === "create") await own.create({ uuid, n: 9, m: 2 });
        else await own.upsert(eq("uuid", uuid), { set: { n: 9 }, setOnInsert: { m: 2 } });
        await own.patchWhere(gte("n", 2), { n: 0, m: inc(1) });
        await managers.patch(uuid, { n: inc(1) });
      });
      const [a, made] = [await lots.get(`${how} a`), await lots.get(uuid)];
      seen.push([a?.n, a?.m, made?.n, made?.m]);
    }
    expect(seen).toEqual([[0, 2, 1, 3], [0, 2, 1, 3]]);
    return seen;
  });
});

describe("a create() in a transaction of a record that is there", () => {
  onEveryEngine(engines, "leaves the record to be read, changed and saved", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const visits = orm.define({ name: "btx_visits", properties: { page: text(), n: integer() } });
    await orm.ready();
    for (const uuid of ["a", "b"]) visits.save(visits.createInstance({ uuid, page: "home", n: 5 }));
    await visits.persist();
    const seen: unknown[] = [];
    await orm.transaction(async (tx) => {
      const mine = tx.repository<typeof visits>("btx_visits");
      seen.push(await mine.create({ uuid: "a", n: 1 }).then(() => "inserted", (error: Error) => error.name));
      seen.push((await mine.create({ uuid: "b", n: 1 }, { onConflict: "ignore" })).inserted);
      for (const uuid of ["a", "b"]) {
        const visit = (await mine.get(uuid))!;
        visit.n! += 1;
        mine.save(visit);
      }
    });
    const out = [...seen, ...(await visits.all().sort("uuid").list()).map((visit) => [visit.page, visit.n])];
    expect(out).toEqual(["UniqueConstraintError", false, ["home", 6], ["home", 6]]);
    return out;
  }, undefined, { "Postgres (pg-mem)": "pg-mem accepts ROLLBACK but keeps the rows (an emulator limitation)" });
});
