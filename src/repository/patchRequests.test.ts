/**
 * What `patchWhere()` costs where each call to the store is a request — a client of a server, D1 — when the values are
 * computed here (a `decimal()`, a key inside an `embedded()`): a few per hundred records, however often one of the
 * records changes meanwhile. And what is told when one of several requests fails.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { inc, set } from "./patch.js";
import { decimal, embedded, integer, text } from "../properties/factories.js";
import { all, cmp, concat, cond, eq, field, lit } from "../expressions/index.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { D1Backend } from "../backends/sqlite/D1Backend.js";
import { observe } from "../backends/decorators/ObservabilityBackend.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import { FakeD1 } from "../testing/fakeD1.testutil.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import type { Transport } from "../core/Transport.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const RECORDS = 400;

function define(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const docs = orm.define({
    name: "docs",
    properties: { code: text({ unique: true }), total: decimal({ scale: 2 }), n: integer(), stats: embedded<{ a: number; b?: number }>() }
  });
  return { orm, docs };
}

type Docs = ReturnType<typeof define>["docs"];

async function fill(docs: Docs): Promise<void> {
  for (let i = 0; i < RECORDS; i++) docs.save(docs.createInstance({ uuid: `u${String(i).padStart(4, "0")}`, code: `c${i}`, total: "1.00", n: 0, stats: { a: 1 } }));
  await docs.persist();
}

/** The totals stored, and how many records hold each. */
async function totals(backend: Backend): Promise<Record<string, number>> {
  const found: Record<string, number> = {};
  for (const row of await define(backend).docs.all().list()) found[row.total!] = (found[row.total!] ?? 0) + 1;
  return found;
}

/** A D1 that counts the calls to it, and runs `between` after each read: another writer, who comes before the write. */
function countedD1() {
  const d1 = new FakeD1(new DatabaseSync(":memory:"));
  const counted = { calls: 0, statements: 0, between: undefined as (() => Promise<unknown>) | undefined };
  const { prepare, batch } = { prepare: d1.prepare.bind(d1), batch: d1.batch.bind(d1) };
  const call = async <T,>(statements: number, run: () => Promise<T>): Promise<T> => {
    counted.calls++;
    counted.statements += statements;
    return run();
  };
  let writing = false;
  d1.prepare = (sql: string) => {
    const wrap = (statement: ReturnType<typeof prepare>): ReturnType<typeof prepare> =>
      new Proxy(statement, {
        get(target, name) {
          const value = Reflect.get(target, name, target) as unknown;
          if (typeof value !== "function") return value;
          if (name === "bind") return (...params: unknown[]) => wrap(target.bind(...params) as typeof statement);
          if (name !== "all" && name !== "run") return value.bind(target);
          return async () => {
            const answer = await call(1, () => (value as () => Promise<unknown>).call(target));
            if (counted.between && !writing && sql.startsWith("SELECT")) {
              writing = true;
              await counted.between().finally(() => (writing = false));
            }
            return answer;
          };
        }
      });
    return wrap(prepare(sql));
  };
  d1.batch = ((statements: never[]) => call(statements.length, () => batch(statements))) as typeof d1.batch;
  return { d1, counted };
}

/** A client of a server over `store`, its requests counted: `fail` loses the ones it names, `between` runs after each read. */
async function client(store: Backend) {
  const server = define(store);
  const inner = new InProcessTransport(new BackendAdapter({ backend: store, models: server.orm }));
  const counted = { requests: 0, lost: (_n: number): boolean => false, between: undefined as (() => Promise<unknown>) | undefined };
  const transport: Transport = {
    request: async (request, ctx) => {
      if (counted.lost(++counted.requests)) throw new Error("network down");
      const answer = await inner.request(request, ctx);
      if (request.method === "query") await counted.between?.();
      return answer;
    },
    subscribe: (model, listener, ctx) => inner.subscribe(model, listener, ctx)
  };
  const remote = new RemoteBackend(transport, store.capabilities);
  const { orm, docs } = define(remote);
  await remote.handshake(orm.fingerprint(), SYSTEM_CONTEXT);
  await fill(server.docs);
  counted.requests = 0;
  return { docs, server: server.docs, counted };
}

async function onD1() {
  const { d1, counted } = countedD1();
  const { orm, docs } = define(new D1Backend(d1));
  await orm.ready();
  await fill(docs);
  Object.assign(counted, { calls: 0, statements: 0 });
  return { docs, counted, d1 };
}

/** Another writer's `inc`s of one record, up to `times` of them. */
function rival(docs: Docs, times: number): () => Promise<unknown> {
  let left = times;
  return async () => left-- > 0 && docs.patch("u0250", { total: inc("0.01"), "stats.a": inc(1) } as never);
}

const patches = {
  "a decimal inc": { spec: { total: inc("1.00") }, want: { total: "2.00", stats: { a: 1 } }, raced: { total: "2.05", stats: { a: 6 } } },
  "a key inside an embedded value": { spec: { "stats.b": set(2) }, want: { total: "1.00", stats: { a: 1, b: 2 } }, raced: { total: "1.05", stats: { a: 6, b: 2 } } }
} as const;
const fakeD1 = () => new D1Backend(new FakeD1(new DatabaseSync(":memory:")));

describe("a patchWhere() computed here, in calls to the store", () => {
  for (const [name, { spec, want, raced }] of Object.entries(patches)) {
    it(`D1: ${name}`, async () => {
      const { docs, counted } = await onD1();
      expect(await docs.patchWhere(all(), spec as never)).toBe(RECORDS);
      expect(counted.calls).toBeLessThanOrEqual(10);
      expect(counted.statements).toBeLessThanOrEqual(80);
      expect(await docs.get("u0399")).toMatchObject(want);
    });

    it(`D1: ${name}, while another client goes on writing one of the records`, async () => {
      const { docs, counted, d1 } = await onD1();
      const them = define(new D1Backend(d1));
      await them.orm.ready();
      counted.between = rival(them.docs, 5);
      counted.calls = 0;
      expect(await docs.patchWhere(all(), spec as never)).toBe(RECORDS);
      expect(counted.calls).toBeLessThanOrEqual(40); // the rival's own among them
      const rows = await define(new D1Backend(d1)).docs.all().sort("uuid").list();
      expect(rows[250]).toMatchObject(raced);
      expect(rows[249]).toMatchObject(want);
    });

    for (const [where, store] of [["in memory", () => new InMemoryBackend()], ["on D1", fakeD1]] as const) {
      it(`a client of a server ${where}: ${name}`, async () => {
        const { docs, server, counted } = await client(store());
        expect(await docs.patchWhere(all(), spec as never)).toBe(RECORDS);
        expect(counted.requests).toBeLessThanOrEqual(20);
        expect(await server.get("u0399")).toMatchObject(want);
      });

      it(`a client of a server ${where}: ${name}, while another client goes on writing one of the records`, async () => {
        const backend = store();
        const { docs, counted } = await client(backend);
        counted.between = rival(define(backend).docs, 5);
        expect(await docs.patchWhere(all(), spec as never)).toBe(RECORDS);
        expect(counted.requests).toBeLessThanOrEqual(35);
        const rows = await define(backend).docs.all().sort("uuid").list();
        expect(rows[250]).toMatchObject(raced);
        expect(rows[249]).toMatchObject(want);
      });
    }
  }

  it("two clients of a server at once: every inc counts", async () => {
    const store = new InMemoryBackend();
    const { docs, server } = await client(store);
    const other = new RemoteBackend(new InProcessTransport(new BackendAdapter({ backend: store, models: define(store).orm })), store.capabilities);
    const theirs = define(other);
    await other.handshake(theirs.orm.fingerprint(), SYSTEM_CONTEXT);
    const counts = await Promise.all([docs, theirs.docs, server].map((one) => one.patchWhere(all(), { total: inc("1.00") } as never)));
    expect(counts).toEqual([RECORDS, RECORDS, RECORDS]);
    expect(await totals(store)).toEqual({ "4.00": RECORDS });
  });

  it("through a layer that only observes: as without it", async () => {
    const { d1, counted } = countedD1();
    const { orm, docs } = define(observe(new D1Backend(d1)));
    await orm.ready();
    await fill(docs);
    counted.calls = 0;
    expect(await docs.patchWhere(all(), { total: inc("1.00") } as never)).toBe(RECORDS);
    expect(counted.calls).toBeLessThanOrEqual(10);
  });
});

describe("a patchWhere() of which a call fails", () => {
  it("says how many records it had patched, when a request to the server is lost", async () => {
    const store = new InMemoryBackend();
    const { docs, counted } = await client(store);
    counted.lost = (n) => n === 6;
    const error = (await docs.patchWhere(all(), { total: inc("1.00") } as never).catch((e: unknown) => e)) as Error & { patched?: number };
    const patched = (await totals(store))["2.00"]!;
    expect(patched).toBeGreaterThan(1);
    expect(error.message).toBe(`network down (${patched} of the ${RECORDS} records had been patched before that.)`);
    expect(error.patched).toBe(patched);
    counted.lost = (n) => n > 0;
    await expect(docs.patchWhere(all(), { total: inc("1.00") } as never)).rejects.toThrow(/^network down$/);
  });

  it("keeps the error's class, and says it on D1 too, whose flushes hold a hundred records each", async () => {
    const { docs, d1 } = await onD1();
    const error = (await docs.patchWhere(all(), { code: "c399", total: inc("1.00") } as never).catch((e: unknown) => e)) as UniqueConstraintError & { patched?: number };
    expect(error).toBeInstanceOf(UniqueConstraintError);
    expect(error.patched).toBeUndefined(); // the first flush was refused, whole
    await docs.patch("u0150", { total: "9999999999999999.00" } as never);
    await expect(docs.patchWhere(all(), { total: inc("9999999999999999.00") } as never)).rejects.toThrow(); // a value one of them can't hold
    const rows = await define(new D1Backend(d1)).docs.all().sort("uuid").list();
    expect(new Set(rows.filter((_, i) => i !== 150).map((row) => row.total))).toEqual(new Set(["1.00"]));
    await docs.patchWhere(eq("uuid", "u0150"), { code: "x", total: "1.00" } as never);
    const refused = (await docs.patchWhere(all(), { "stats.b": set(1), n: inc(1), code: set(sharedAfter("u0150")) } as never).catch((e: unknown) => e)) as Error & { patched?: number };
    expect(refused).toBeInstanceOf(UniqueConstraintError);
    expect(refused.patched).toBe(100);
    expect(refused.message).toMatch(/\(100 of the 400 records had been patched before that\.\)$/);
  });
});

/** A code of its own for every record, but one for all from `uuid` on. */
const sharedAfter = (uuid: string) => cond(cmp(field("uuid"), ">=", uuid), lit("same"), concat(field("uuid"), "!"));
