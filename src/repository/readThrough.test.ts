/**
 * Over a store other processes write to, `get()` and `list()` read through to it.
 *
 * The repositories' caches (the identity map and the query-result cache) are kept fresh by the
 * backend's change feed, which only reports this process's writes, so a second app instance on the same
 * database would otherwise serve stale rows for the life of the repository. A backend that declares
 * `capabilities.sharedStore` has its reads go to the store, and the records it returns update the
 * cached instances in place.
 *
 * "Another process" here is a second manager whose backend hears nothing of the first one's writes:
 * the same store, behind a change feed that never fires.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager, type RepositoryManagerOptions } from "./RepositoryManager.ts";
import { integer, relationToOne, text } from "../properties/factories.ts";
import type { Model } from "./Repository.ts";
import { eq } from "../expressions/builders.ts";
import { useEngines, type Engine } from "../testing/engines.testutil.ts";
import type { Backend } from "../core/Backend.ts";

const engines = useEngines("zzrth_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];
const SHARED = new Set(["Postgres (pg-mem)", "Postgres", "MySQL", "Mongo"]);

const define = (orm: RepositoryManager) => orm.define({ name: "zzrth_tickets", properties: { title: text(), state: text(), n: integer() } });

/** The notes model, read through a manager of its own. */
function define2(backend: Backend) {
  const orm = new RepositoryManager({ backend, readThrough: true });
  const tickets = define(orm);
  return orm.define({ name: "zzrth_notes", properties: { body: text(), ticket: relationToOne<Model<typeof tickets>>({ model: "zzrth_tickets" }) } });
}

/** `backend` as another process sees it: the same store, but none of this process's change events. */
function elsewhere(backend: Backend): Backend {
  return new Proxy(backend, {
    get(target, property) {
      if (property === "changes") return () => () => {};
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    }
  });
}

async function processes(backend: Backend, options: RepositoryManagerOptions = {}) {
  const a = new RepositoryManager({ backend });
  const writer = define(a);
  await a.ready();
  writer.save(writer.createInstance({ uuid: "t1", title: "One", state: "open", n: 1 }));
  writer.save(writer.createInstance({ uuid: "t2", title: "Two", state: "open", n: 2 }));
  await writer.persist();
  const b = new RepositoryManager({ ...options, backend: elsewhere(backend) });
  const reader = define(b);
  await b.ready();
  return { writer, reader };
}

async function close(writer: ReturnType<typeof define>, uuid: string) {
  const ticket = (await writer.get(uuid))!;
  ticket.state = "closed";
  writer.save(ticket);
  await writer.persist();
}

describe("reads over a store other processes write to", () => {
  for (const engine of every) {
    describe(engine.name, () => {
      const shared = SHARED.has(engine.name);

      it(`${shared ? "read through" : "serve the caches"} by default`, async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        expect(backend.capabilities.sharedStore === true).toBe(shared);
        const { writer, reader } = await processes(backend);
        const open = () => reader.all().filter(eq("state", "open")).sort("n").list();
        const held = (await reader.get("t1"))!;
        expect((await open()).map((t) => t.uuid)).toEqual(["t1", "t2"]);
        await close(writer, "t1");
        const listed = (await open()).map((t) => t.uuid);
        const got = await reader.get("t1");
        expect(got).toBe(held); // object identity stays either way
        if (shared) {
          expect(listed).toEqual(["t2"]);
          expect(held.state).toBe("closed");
        } else {
          expect(listed).toEqual(["t1", "t2"]);
          expect(held.state).toBe("open");
        }
      });

      it("readThrough: true reads through on any store, keeping identity and unsaved edits", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { writer, reader } = await processes(backend, { readThrough: true });
        const held = (await reader.get("t1"))!;
        held.title = "Edited here"; // not saved yet
        await close(writer, "t1");
        expect(await reader.get("t1")).toBe(held);
        expect(held.state).toBe("closed");
        expect(held.title).toBe("Edited here");
        const [listed] = await reader.all().filter(eq("uuid", "t1")).list();
        expect(listed).toBe(held);
        expect(held.title).toBe("Edited here");
        // Saving it writes the edit, and keeps the other process's change.
        reader.save(held);
        await reader.persist();
        const fresh = define(new RepositoryManager({ backend, readThrough: true }));
        const stored = (await fresh.get("t1"))!;
        expect({ title: stored.title, state: stored.state }).toEqual({ title: "Edited here", state: "closed" });
      });

      it("readThrough: true stops serving a record another process removed", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { writer, reader } = await processes(backend, { readThrough: true });
        const many = await reader.getMany(["t1", "t2"]);
        expect(many.map((t) => t.uuid)).toEqual(["t1", "t2"]);
        writer.remove((await writer.get("t2"))!);
        await writer.persist();
        expect(await reader.get("t2")).toBeNull();
        expect((await reader.getMany(["t1", "t2"])).map((t) => t.uuid)).toEqual(["t1"]);
      });

      it("readThrough: true keeps unsaved edits across overlapping re-queries (Magento's changeParent counters)", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { reader } = await processes(backend, { readThrough: true });
        const first = await reader.all().filter(eq("state", "open")).sort("n").list();
        for (const ticket of first) ticket.n -= 3;
        const again = await reader.all().filter(eq("state", "open")).sort("n").list(); // re-reads both
        for (const ticket of again) ticket.n += 10;
        for (const ticket of new Set([...first, ...again])) reader.save(ticket);
        await reader.persist();
        const fresh = define(new RepositoryManager({ backend, readThrough: true }));
        expect((await fresh.all().sort("n").list()).map((t) => [t.uuid, t.n])).toEqual([
          ["t1", 8],
          ["t2", 9]
        ]);
      });

      it("readThrough: true serves a record saved here and not yet persisted, and keeps its instance", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { reader } = await processes(backend, { readThrough: true });
        const fresh = reader.createInstance({ uuid: "t9", title: "New", state: "open", n: 9 });
        reader.save(fresh);
        expect(await reader.get("t9")).toBe(fresh);
        await reader.persist();
        expect(await reader.get("t9")).toBe(fresh);
      });

      it("readThrough: true keeps a relation edited here and not yet saved", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const orm = new RepositoryManager({ backend, readThrough: true });
        const tickets = define(orm);
        const notes = orm.define({
          name: "zzrth_notes",
          properties: { body: text(), ticket: relationToOne<Model<typeof tickets>>({ model: "zzrth_tickets" }) }
        });
        await orm.ready();
        const [t1, t2] = [tickets.createInstance({ uuid: "t1", title: "One", state: "open", n: 1 }), tickets.createInstance({ uuid: "t2", title: "Two", state: "open", n: 2 })];
        tickets.save(t1).save(t2);
        notes.save(notes.createInstance({ uuid: "n1", body: "B", ticket: t1 }));
        await tickets.persist();
        const note = (await notes.get("n1"))!;
        note.ticket = t2;
        note.body = "Edited";
        expect(await notes.get("n1")).toBe(note);
        expect([note.ticket?.uuid, note.body]).toEqual(["t2", "Edited"]);
        notes.save(note);
        await notes.persist();
        const stored = (await define2(backend).get("n1"))!;
        expect([stored.ticket?.uuid, stored.body]).toEqual(["t2", "Edited"]);
      });

      it("readThrough: true doesn't serve a record soft-deleted here and not yet persisted", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const orm = new RepositoryManager({ backend, readThrough: true });
        const docs = orm.define({ name: "zzrth_docs", properties: { title: text() }, softDelete: true });
        await orm.ready();
        docs.save(docs.createInstance({ uuid: "d", title: "D" }));
        await docs.persist();
        const d = (await docs.get("d"))!;
        docs.remove(d);
        expect(await docs.get("d")).toBeNull();
        expect(await docs.all().list()).toEqual([]);
        await docs.persist();
        expect(await docs.get("d")).toBeNull();
      });

      it("readThrough: false keeps unsaved edits too, in a query that reads the instance again", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { writer, reader } = await processes(backend, { readThrough: false });
        const [held, saved] = [(await reader.get("t1"))!, (await reader.get("t2"))!];
        held.title = "Edited here"; // not saved yet
        saved.title = "Saved here"; // saved, and not persisted yet
        reader.save(saved);
        await close(writer, "t1");
        const listed = await reader.all().sort("n").list();
        expect([listed[0] === held, listed[1] === saved]).toEqual([true, true]);
        expect([held.title, held.state, saved.title]).toEqual(["Edited here", "closed", "Saved here"]);
        await reader.save(held).persist();
        const fresh = define(new RepositoryManager({ backend, readThrough: true }));
        expect((await fresh.all().sort("n").list()).map((t) => [t.title, t.state])).toEqual([["Edited here", "closed"], ["Saved here", "open"]]);
      });

      it("readThrough: false keeps the caches", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { writer, reader } = await processes(backend, { readThrough: false });
        const held = (await reader.get("t1"))!;
        await close(writer, "t1");
        expect((await reader.get("t1"))!.state).toBe("open");
        expect(held.state).toBe("open");
      });
    });
  }
});
