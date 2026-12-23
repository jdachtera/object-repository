/**
 * A repository in a server's route handler, given what a request holds: `patch(req.body.id, …)`,
 * `filter(lt("price", Number(req.query.max)))`. The types say what a caller of the library may pass; a request's JSON
 * doesn't know them, and what isn't a value of the kind has to be none to every engine, not another one to some.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { array, bigint, date, decimal, embedded, float, integer, relationToMany, relationToOne, text } from "../properties/factories.js";
import { add, all, and, any, between, compare as compared, contains, eq, field, gt, gte, inList, lit, lt, lte, neq, not, notInList, or } from "../expressions/index.js";
import type { Expression } from "../expressions/Expression.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import type { Backend } from "../core/Backend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { inc, mul, pull, push } from "./patch.js";

const engines = useEngines("rqv_");
withD1(engines);
withReplicaSet(engines);

/** What a handler has in hand: the body of a request, whatever its types say. */
const body = (json: string): never => JSON.parse(json) as never;

const outcome = (act: () => unknown): Promise<unknown> =>
  Promise.resolve().then(act).then((answer) => (answer === null || answer === undefined || Array.isArray(answer) ? answer : "done"), (error: Error) => error.message);

describe("a uuid from a request", () => {
  const define = async (backend: Backend, softDelete = false) => {
    const orm = new RepositoryManager({ backend });
    const users = orm.define({ name: softDelete ? "rqv_soft" : "rqv_user", softDelete: softDelete as never, properties: { name: text(), role: text() } });
    await orm.ready();
    return users;
  };

  it("may be a driver's id, which no request can hold", async () => {
    class ObjectId {
      toString(): string {
        return "ann";
      }
    }
    const users = await define(new InMemoryBackend());
    await users.create({ uuid: "ann", name: "Ann" });
    const id = new ObjectId() as never;
    expect([(await users.get(id))?.name, (await users.getMany([id])).length, (await users.patch(id, { name: "Anna" }))?.name]).toEqual(["Ann", 1, "Anna"]);
    await users.remove({ uuid: id } as never).persist();
    expect(await users.all().count()).toBe(0);
  });

  onEveryEngine(engines, "is text, or names no record", async (backend) => {
    const seen: unknown[] = [];
    for (const softDelete of [false, true]) {
      const seeded = await define(backend, softDelete);
      for (const uuid of ["ann", "bob", "1"]) await seeded.create({ uuid, name: uuid, role: "user" });
      for (const uuid of ['{"$ne":""}', '{"$gt":""}', '["ann"]', '[["ann"]]', "1", "true"]) {
        const users = await define(backend, softDelete); // another request's, which has read nothing
        const write = async (queue: () => unknown) => {
          queue();
          await users.persist();
        };
        seen.push([
          uuid,
          await outcome(() => users.get(body(uuid))),
          await outcome(() => users.get(body(uuid), { includeDeleted: true })),
          await outcome(() => users.getMany([body(uuid)])),
          await outcome(() => users.patch(body(uuid), { role: "admin" })),
          await outcome(() => users.patch(body(uuid), { role: "admin" }, { returning: true })),
          await outcome(() => users.patch(body(uuid), { role: "admin" }, { where: eq("role", "user") })),
          await outcome(() => write(() => users.remove({ uuid: body(uuid) } as never))),
          await outcome(() => write(() => users.save({ uuid: body(uuid), name: "mine", role: "admin" } as never))),
          softDelete ? await outcome(() => users.restore(body(uuid))) : null
        ]);
      }
      const stored = await (await define(backend, softDelete)).all().includeDeleted().sort("uuid").list();
      expect(stored.map(({ uuid, name, role }) => [uuid, name, role])).toEqual([["1", "1", "user"], ["ann", "ann", "user"], ["bob", "bob", "user"]]);
    }
    for (const [uuid, one, deleted, many, patched, returned, guarded, removed, saved, restored] of seen as unknown[][]) {
      expect([one, deleted, many, patched, returned, guarded, restored], String(uuid)).toEqual([null, null, [], null, null, null, null]);
      for (const refusal of [removed, saved]) expect(refusal, String(uuid)).toMatch(/^A uuid is a string, not /);
    }
    return seen;
  });
});

describe("a record given under somebody else's uuid", () => {
  const define = async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const notes = orm.define({
      name: "rqv_note",
      properties: { owner: text({ required: true }), title: text(), at: date(), pages: relationToMany<{ uuid: string }>({ model: "rqv_page", remoteProperty: "note" }) }
    });
    orm.define({ name: "rqv_page", properties: { at: date(), note: relationToOne<{ uuid: string }>({ model: "rqv_note", remoteProperty: "pages" }) } });
    await orm.ready();
    return { orm, notes };
  };
  const seeded = async (backend: Backend) => {
    const { orm, notes } = await define(backend);
    await notes.removeWhere(all());
    await notes.create({ uuid: "anns", owner: "ann", title: "hers" });
    await notes.create({ uuid: "bobs", owner: "bob", title: "his" });
    return { orm, notes };
  };
  const stored = async (backend: Backend) => (await (await define(backend)).notes.all().sort("uuid").list()).map(({ uuid, owner, title }) => [uuid, owner, title]);
  const both = [["anns", "ann", "hers"], ["bobs", "bob", "his"]];

  onEveryEngine(engines, "isn't written over it by an upsert that leaves it out, nor by a patch of the uuid", async (backend) => {
    const seen: unknown[] = [];
    const mine = (uuid: string) => and(eq("uuid", uuid), eq("owner", "bob"));
    const attempts: Array<(notes: Awaited<ReturnType<typeof define>>["notes"], orm: RepositoryManager) => Promise<unknown>> = [
      (notes) => notes.upsert(mine("anns"), { set: { owner: "bob", title: "taken" } }),
      (notes) => notes.upsert(eq("title", "new"), { set: { owner: "bob" }, setOnInsert: { uuid: "anns" } }),
      (_notes, orm) => orm.transaction(async (tx) => void (await tx.repository("rqv_note").upsert(mine("anns"), { set: { owner: "bob", title: "taken" } as never }))),
      (notes) => notes.patch("bobs", { uuid: "anns", title: "taken" }),
      (notes) => notes.patch("bobs", { uuid: "anns", title: "taken" }, { where: eq("owner", "bob") }),
      (notes) => notes.patch("bobs", { uuid: "anns", title: "taken" }, { returning: true }),
      (notes) => notes.patchWhere(mine("bobs"), { uuid: "anns", title: "taken" }),
      (notes) => notes.patchWhere(eq("owner", "bob"), { uuid: "anns", title: "taken" }),
      (_notes, orm) => orm.transaction(async (tx) => void (await tx.repository("rqv_note").patch("bobs", { uuid: "anns" } as never)))
    ];
    for (const attempt of attempts) {
      const { orm, notes } = await seeded(backend);
      const outcome = await attempt(notes, orm).then(() => "stored", (error: { code?: unknown }) => error.code);
      seen.push([outcome, await stored(backend)]);
    }
    expect(seen).toEqual([...Array(3).fill(["UNIQUE_CONSTRAINT", both]), ...Array(6).fill(["VALIDATION_FAILED", both])]);

    // The record's own uuid is no change of it, and what is new or one's own is stored as before.
    const { notes } = await seeded(backend);
    await notes.patch("bobs", { uuid: "bobs", title: "whole" });
    await notes.patchWhere(mine("bobs"), { uuid: "bobs", owner: "bob" });
    expect((await notes.upsert(mine("bobs"), { set: { title: "again" } })).title).toBe("again");
    expect((await notes.upsert(mine("more"), { set: { title: "new" } })).uuid).toBe("more");
    expect((await notes.upsert(eq("uuid", "last"), { set: { owner: "bob", title: "new" } })).uuid).toBe("last");
    const after = await stored(backend);
    expect(after).toEqual([["anns", "ann", "hers"], ["bobs", "bob", "again"], ["last", "bob", "new"], ["more", "bob", "new"]]);
    return [seen, after];
  });

  onEveryEngine(engines, "isn't what others read there before it is stored, or once it is refused", async (backend) => {
    const seen: unknown[] = [];
    for (const readFirst of [true, false]) {
      for (const refused of [null, { title: "taken" }, { owner: "eve", at: "soon" }, { owner: "eve", pages: [{ uuid: "p", at: "soon" }] }]) {
        await seeded(backend);
        const { notes } = await define(backend); // a server's, for all of its requests
        if (readFirst) await notes.all().list();
        if (refused) expect(() => notes.save({ uuid: "anns", ...refused } as never)).toThrow();
        else notes.createInstance({ uuid: "anns", owner: "eve", title: "taken" }); // to look at, and then not saved
        const got = [await notes.get("anns"), ...(await notes.getMany(["anns"])), ...(await notes.all().filter(eq("uuid", "anns")).list())];
        seen.push(got.map((note) => [note?.owner, note?.title]));
        const note = (await notes.get("anns"))!;
        note.title = "hers, edited";
        await notes.save(note).persist();
        seen.push((await stored(backend))[0]);
      }
    }
    expect(seen).toEqual(Array(8).fill([Array(3).fill(["ann", "hers"]), ["anns", "ann", "hers, edited"]]).flat());
    return seen;
  });

  onEveryEngine(engines, "is what is read there once a transaction has stored it, and not where it has stored another", async (backend) => {
    const { orm, notes } = await seeded(backend);
    const seen: unknown[] = [];
    for (const [uuid, title] of [["one", "mine"], ["two", "another"]] as const) {
      const made = notes.createInstance({ uuid, owner: "bob", title: "mine" });
      await orm.transaction(async (tx) => {
        const own = tx.repository<typeof notes>("rqv_note");
        own.save(title === "mine" ? made : own.createInstance({ uuid, owner: "eve", title }));
        await own.persist();
      });
      const got = (await notes.get(uuid))!;
      seen.push([got === made, got.owner, got.title]);
    }
    expect(seen).toEqual([[true, "bob", "mine"], [false, "eve", "another"]]);
    return seen;
  });
});

describe("a record from a request", () => {
  onEveryEngine(engines, "given for a relation in a patch is stored as the reference it is", async (backend) => {
    const orm = new RepositoryManager({ backend });
    const users = orm.define({ name: "rqv_author", properties: { name: text(), secret: text() } });
    const posts = orm.define({
      name: "rqv_post",
      properties: { title: text(), author: relationToOne<{ uuid: string }>({ model: "rqv_author" }), readers: relationToMany<{ uuid: string }>({ model: "rqv_author" }) }
    });
    await orm.ready();
    for (const uuid of ["ann", "bob"]) await users.create({ uuid, name: uuid, secret: "s3cret" });
    await posts.create({ uuid: "p", title: "one" });
    const stored = async () => {
      const [row] = await backend.query({ model: "rqv_post", where: eq("uuid", "p").serialize(), order: [], paging: { start: 0 } }, SYSTEM_CONTEXT);
      return [row!.author, row!.readers];
    };
    const [ann, bob] = [(await users.get("ann"))!, (await users.get("bob"))!];
    const seen: unknown[] = [];
    expect((await posts.patch("p", { author: ann, readers: [ann, bob] }))!.author).toBe(ann);
    seen.push(await stored());
    await posts.patch("p", { author: body('{"uuid":"bob","role":"admin"}'), readers: pull(ann as never) });
    seen.push(await stored());
    await posts.patchWhere(eq("title", "one"), { author: "ann" as never, readers: push(ann as never) });
    seen.push(await stored());
    for (const odd of ['{"$ne":""}', "5", "true", '{"uuid":["ann"]}', '[["ann"]]']) {
      await expect(posts.patch("p", { author: body(odd) }), odd).rejects.toThrow("author: a patch of a relation takes the related record, or its uuid");
    }
    await posts.patch("p", { author: null as never, readers: [] });
    seen.push(await stored());
    expect(seen).toEqual([["ann", ["ann", "bob"]], ["bob", ["bob"]], ["ann", ["bob", "ann"]], [null, []]]);
    return seen;
  });

  onEveryEngine(engines, "given as no more than a uuid, for a relation that is kept on both sides, doesn't empty the record of that uuid", async (backend) => {
    const define = async () => {
      const orm = new RepositoryManager({ backend });
      const users = orm.define({ name: "rqv_member", properties: { name: text(), posts: relationToMany<{ uuid: string }>({ model: "rqv_entry", remoteProperty: "member" }) } });
      const posts = orm.define({ name: "rqv_entry", properties: { title: text(), member: relationToOne<{ uuid: string }>({ model: "rqv_member", remoteProperty: "posts" }) } });
      await orm.ready();
      return { users, posts };
    };
    await (await define()).users.create({ uuid: "ann", name: "Ann" });
    for (const readFirst of [false, true]) {
      const { users, posts } = await define();
      if (readFirst) await users.all().list();
      await expect(posts.create({ title: "x", member: body('{"uuid":"ann"}') })).rejects.toThrow("member: { uuid } is no rqv_member to save along");
      expect((await (await define()).users.all().list()).map(({ uuid, name }) => [uuid, name])).toEqual([["ann", "Ann"]]);
      expect(await posts.all().count()).toBe(0);
    }
    const { users, posts } = await define();
    await posts.create({ uuid: "p", title: "x", member: (await users.get("ann"))! });
    const ann = (await (await define()).users.get("ann"))!;
    expect([ann.name, ann.posts.map(({ uuid }) => uuid)]).toEqual(["Ann", ["p"]]);
    return ann.name;
  });

  it("has no field from a key __proto__", async () => {
    const users = new RepositoryManager({ backend: new InMemoryBackend() }).define({ name: "rqv_proto", properties: { name: text(), role: text({ default: "user" }) } });
    const { role: _refused, ...rest } = JSON.parse('{"name":"eve","role":"admin","__proto__":{"role":"admin","constructor":1}}');
    await users.create(Object.assign({ uuid: "a" }, rest));
    users.save(users.createInstance(Object.assign({ uuid: "b" }, rest)));
    await users.persist();
    expect((await users.all().list()).map(({ name, role }) => [name, role])).toEqual([["eve", "user"], ["eve", "user"]]);
    // What a class gives its instances is theirs.
    class Draft {
      get name(): string {
        return "from a getter";
      }
    }
    expect((await users.create(new Draft())).instance.name).toBe("from a getter");
    // So are the methods of a prototype the application has written out, as no JSON can: an object that is saved keeps them.
    const methods = { greet(this: { name: string }): string { return `hi ${this.name}`; } };
    const ann = Object.assign(Object.create(methods) as typeof methods, { uuid: "ann", name: "ann", role: "user" });
    await users.save(ann as never).persist();
    expect(ann.greet()).toBe("hi ann");
  });

  it("assigned to a stored one gives it no field from a key __proto__", async () => {
    const backend = new InMemoryBackend();
    const define = () => new RepositoryManager({ backend }).define({ name: "rqv_proto", properties: { name: text(), role: text() } });
    const users = define();
    await users.create({ uuid: "a", name: "eve" });
    const { role: _refused, ...rest } = JSON.parse('{"name":"eve 2","role":"admin","__proto__":{"role":"admin"}}');
    const eve = Object.assign((await users.get("a"))!, rest);
    users.save(eve);
    await users.persist();
    expect(eve.role ?? null).toBeNull();
    expect((await define().all().list()).map(({ name, role }) => [name, role ?? null])).toEqual([["eve 2", null]]);
  });

  it("embedded in another has no field from a key __proto__ either", async () => {
    const backend = new InMemoryBackend();
    const define = () => {
      const orm = new RepositoryManager({ backend });
      orm.define({ name: "rqv_line", properties: { sku: text(), free: text() } });
      return orm.define({ name: "rqv_order", properties: { first: relationToOne<{ uuid: string }>({ model: "rqv_line", storage: "embed" }) } });
    };
    const orders = define();
    const { free: _refused, ...rest } = JSON.parse('{"sku":"X","free":"yes","__proto__":{"free":"yes"}}');
    const line = (uuid: string) => Object.assign({ uuid }, rest) as { uuid: string };
    await orders.create({ uuid: "created", first: line("l1") });
    for (const uuid of ["edited", "patched"]) await orders.create({ uuid, first: { uuid } });
    const edited = (await orders.get("edited"))!;
    Object.assign(edited.first!, rest);
    await orders.save(edited).persist();
    await orders.patch("patched", { first: line("l2") });
    const stored = (await define().all().sort("uuid").list()) as unknown as Array<{ uuid: string; first: { sku: string; free?: string } }>;
    expect(stored.map(({ uuid, first }) => [uuid, first.sku, first.free ?? null])).toEqual(["created", "edited", "patched"].map((uuid) => [uuid, "X", null]));
  });
});

describe("a number from a request", () => {
  const define = async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const items = orm.define({
      name: "rqv_item",
      properties: { n: integer({ index: true }), price: float({ index: true }), total: decimal({ scale: 2 }), big: bigint(), meta: embedded<{ n: number }>(), tags: array<string>() }
    });
    await orm.ready();
    return items;
  };
  const max = Number("x"); // `?max=x`

  onEveryEngine(engines, "that is none is compared as nothing is, whichever way, and so is what it doesn't hold", async (backend) => {
    const items = await define(backend);
    for (const n of [-1, 0, 7]) await items.create({ uuid: `i${n}`, n, price: n, total: n as never, big: BigInt(n), meta: { n }, tags: ["x"] });
    const found: Record<string, unknown> = {};
    const count = async (filter: Expression) => [await items.all().filter(filter).count(), (await items.all().filter(filter).list()).length];
    for (const given of [max, undefined as never]) {
      // (No record has the last three: to Mongo, without a value is what `undefined` is.)
      for (const path of ["n", "price", "total", "big", "meta.n", "meta.token", "tags", "undeclared"]) {
        const none: Record<string, Expression> = {
          ...Object.fromEntries(Object.entries({ eq, lt, lte, gt, gte }).map(([name, compare]) => [name, compare(path, given)])),
          ...Object.fromEntries((["<", "<=", ">", ">=", "="] as const).map((op) => [op, compared(field(path), op, lit(given))])),
          between: between(path, given, 100),
          "between, to": between(path, -100, given),
          in: inList(path, [given]),
          contains: contains(path, given)
        };
        for (const [name, filter] of Object.entries(none)) found[`${name} ${path} ${given}`] = await count(filter);
        const every = { neq: neq(path, given), nin: notInList(path, [given]), "not lt": not(lt(path, given)), "not eq": not(eq(path, given)) };
        for (const [name, filter] of Object.entries(every)) found[`${name} ${path} ${given}`] = (await count(filter)).map((n) => n - 3);
      }
      for (const path of ["n", "price", "total", "big"]) found[`in, beside one that is ${path}`] = (await count(inList(path, [given, 7]))).map((n) => n - 1);
      found[`any ${given}`] = await count(or(any("tags", eq("sku", given)), any("tags", not(neq("sku", given))), any("tags", and(eq("value", "x"), eq("sku", given)))));
      found[`any, not ${given}`] = (await count(any("tags", and(eq("value", "x"), neq("sku", given))))).map((n) => n - 3);
      found[`where ${given}`] = (await items.all().where({ "meta.n": given }).list()).map(() => 1);
    }
    expect(Object.entries(found).filter(([, counts]) => (counts as number[]).some((n) => n !== 0))).toEqual([]);
    // A guard: the cap isn't lifted by it.
    expect(await items.patch("i7", { price: 1e6 }, { where: lte("price", 10 - max) })).toBeNull();
    expect(await items.patchWhere(gte("price", max), { price: 1e6 })).toBe(0);
    expect(await items.removeWhere(lte("price", max))).toBe(0);
    return found;
  });

  onEveryEngine(engines, "that is none is nothing to count up by", async (backend) => {
    const items = await define(backend);
    await items.create({ uuid: "i", n: 5, price: 5, total: "5.00", big: 5n, meta: { n: 5 } });
    for (const by of [max, Infinity, undefined, null, [3], true, { n: 1 }]) {
      for (const field of ["n", "price", "total", "big", "meta.n"]) {
        for (const op of [inc, mul]) {
          await expect(items.patch("i", { [field]: op(by as never) } as never), `${field} ${String(by)}`).rejects.toThrow("expected a finite number");
          await expect(items.patchWhere(eq("uuid", "i"), { [field]: op(by as never) } as never)).rejects.toThrow("expected a finite number");
        }
      }
    }
    await expect(items.patch("i", { price: add(field("price"), max) })).rejects.toThrow("cannot compute with NaN");
    await expect(items.all().filter(compared(add(field("price"), max), "<=", 100)).list()).rejects.toThrow("cannot compute with NaN");
    await items.patch("i", { n: inc(1), price: mul(2), total: inc("0.50"), big: inc(1n) });
    const [stored] = await (await define(backend)).all().list();
    const { n, price, total, big, meta } = stored!;
    expect([n, price, total, big, meta]).toEqual([6, 10, "5.50", 6n, { n: 5 }]);
    return [n, price, total, String(big)];
  });

  it("that is none isn't answered with what was found for another", async () => {
    const orm = new RepositoryManager({ backend: new InMemoryBackend() });
    const items = orm.define({ name: "rqv_cached", properties: { n: integer() } });
    await items.create({ uuid: "a", n: 1 });
    const below = async (bound: number) => (await items.all().filter(lt("n", bound)).list()).length;
    expect([await below(Infinity), await below(max), await below(-Infinity)]).toEqual([1, 0, 0]);
    expect([await below(-Infinity), await below(Infinity)]).toEqual([0, 1]);
  });
});
