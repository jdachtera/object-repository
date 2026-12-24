/**
 * Several sync hub processes over one store: two `BackendSyncTarget`s on separate connections to one
 * SQLite file. Sequence numbers come from the store, so they never collide; a pull that sees a later
 * number committed before an earlier one asks for the earlier one again until it turns up, so no change
 * is skipped; `compact()` drops what later whole-record changes make obsolete.
 */
import { describe, it, expect } from "vitest";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { BackendSyncTarget, type BackendSyncTargetOptions } from "./BackendSyncTarget.js";
import { SYSTEM_CONTEXT as ctx, type Context, type JsonObject } from "../core/types.js";
import type { AccessPolicy } from "../backends/decorators/PolicyBackend.js";
import { SyncTargetAdapter } from "../transport/SyncTargetAdapter.js";
import { HybridLogicalClock } from "./hlc.js";
import { standingChange } from "./merge.js";
import type { Backend } from "../core/Backend.js";
import type { SyncChange, SyncPullResult, SyncPushResult } from "../core/SyncTarget.js";
import pg from "pg";
import { createPool } from "mysql2/promise";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { MySqlBackend } from "../backends/sql/MySqlBackend.js";
import { requireLiveDb } from "../testing/liveDb.testutil.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const { mkdtempSync, rmSync } = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const { tmpdir } = process.getBuiltinModule("node:os") as typeof import("node:os");
const { join } = process.getBuiltinModule("node:path") as typeof import("node:path");

function file() {
  const dir = mkdtempSync(join(tmpdir(), "sync-scale-"));
  return { path: join(dir, "hub.db"), done: () => rmSync(dir, { recursive: true, force: true }) };
}

/** A connection of its own, as another process would have; `hold` delays its commits until released. */
function connection(path: string) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 5000");
  const backend = new SQLiteBackend(db);
  let gate: Promise<void> | null = null;
  let release = () => {};
  const held = new Proxy(backend, {
    get(target, prop, receiver) {
      if (prop === "persist") {
        return async (c: never) => {
          if (gate) await gate;
          return target.persist(c);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as Backend;
  return {
    backend: held,
    hold: () => (gate = new Promise((resolve) => (release = () => ((gate = null), resolve())))),
    release: () => release(),
    close: () => db.close()
  };
}

const change = (uuid: string, version: string, extra: Partial<SyncChange> = {}): SyncChange => ({ model: "note", uuid, kind: "saved", record: { uuid, v: version }, version, ...extra });

async function pullAll(target: BackendSyncTarget, cursor: string | null) {
  const seen: SyncChange[] = [];
  for (;;) {
    const page = await target.pull(cursor, ctx, { limit: 100 });
    seen.push(...page.changes);
    cursor = page.cursor;
    if (!page.hasMore) return { seen, cursor };
  }
}

describe("sync hubs in several processes", () => {
  it("deliver a change committed after a later one, on the next pull", async () => {
    const { path, done } = file();
    const [a, b] = [connection(path), connection(path)];
    try {
      const [hubA, hubB] = [new BackendSyncTarget(a.backend), new BackendSyncTarget(b.backend)];
      await hubA.push([change("warm", "v000")], ctx); // both hubs' sequences exist
      await hubB.push([change("warm2", "v000")], ctx);
      const reader = new BackendSyncTarget(connection(path).backend);
      let { cursor } = await pullAll(reader, null);
      a.hold();
      const slow = hubA.push([change("slow", "v001")], ctx); // takes its number, then waits to commit
      await new Promise((resolve) => setTimeout(resolve, 50));
      await hubB.push([change("fast", "v002")], ctx); // a later number, committed first
      const first = await pullAll(reader, cursor);
      expect(first.seen.map((c) => c.uuid)).toEqual(["fast"]);
      a.release();
      await slow;
      const second = await pullAll(reader, first.cursor);
      expect(second.seen.map((c) => c.uuid)).toEqual(["slow"]);
      cursor = second.cursor;
      expect(cursor).not.toContain("|"); // nothing awaited any more
    } finally {
      a.release();
      a.close();
      b.close();
      done();
    }
  });

  it("stop waiting for a number no change ever takes", async () => {
    const { path, done } = file();
    const a = connection(path);
    try {
      const hub = new BackendSyncTarget(a.backend, { gapTimeoutMs: 30 });
      await hub.push([change("x", "v1")], ctx);
      // A cursor that was told 1 is missing below 3 (a push that failed after taking its number).
      const stale = `3|1@${Date.now() - 1_000}`;
      const page = await hub.pull(stale, ctx);
      expect(page.cursor).toBe("3");
    } finally {
      a.close();
      done();
    }
  });
});

describe("compact()", () => {
  it("drops obsolete changes and keeps what a client from scratch needs", async () => {
    const { path, done } = file();
    const a = connection(path);
    try {
      const hub = new BackendSyncTarget(a.backend);
      await hub.push([change("a", "v1")], ctx);
      await hub.push([change("a", "v2")], ctx);
      await hub.push([change("b", "v1")], ctx);
      await hub.push([{ model: "note", uuid: "b", kind: "removed", version: "v2" }], ctx);
      await hub.push([change("c", "v1"), change("c", "v2", { record: { uuid: "c", t: "x" }, fieldVersions: { t: "v2" } })], ctx);
      await hub.push([change("a", "v3")], ctx);
      const before = await pullAll(hub, null);
      expect(await hub.compact()).toBe(3); // a@v1, a@v2, b@v1
      const after = await pullAll(hub, null);
      expect(after.seen.map((c) => `${c.uuid}@${c.version}:${c.kind}`)).toEqual(["b@v2:removed", "c@v1:saved", "c@v2:saved", "a@v3:saved"]);
      // A client that had pulled everything before carries on from its cursor.
      await hub.push([change("d", "v1")], ctx);
      expect((await pullAll(hub, before.cursor)).seen.map((c) => c.uuid)).toEqual(["d"]);
    } finally {
      a.close();
      done();
    }
  });
});

/**
 * Concurrent pushes from separate processes need separate connections that wait on each other's locks:
 * two pools on a live Postgres and MySQL (SQLite's synchronous driver would block the one thread).
 */
describe("sync hubs in several processes, on live servers", () => {
  const PG_URL = process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test";
  const MYSQL_URL = process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test";
  const engines: Array<[string, () => Promise<{ open: () => Backend; end: () => Promise<void> } | null>]> = [
    [
      "Postgres",
      async () => {
        const pools: pg.Pool[] = [];
        try {
          const probe = new pg.Pool({ connectionString: PG_URL, connectionTimeoutMillis: 2000 });
          await probe.query('DROP TABLE IF EXISTS "scale_changes", "_object_repository_sequences"');
          pools.push(probe);
        } catch (error) {
          requireLiveDb(error);
          return null;
        }
        return {
          open: () => {
            const pool = new pg.Pool({ connectionString: PG_URL });
            pools.push(pool);
            return new PostgresBackend(pool);
          },
          end: async () => void (await Promise.all(pools.map((pool) => pool.end())))
        };
      }
    ],
    [
      "MySQL",
      async () => {
        const pools: Array<ReturnType<typeof createPool>> = [];
        try {
          const probe = createPool({ uri: MYSQL_URL, connectTimeout: 2000 });
          await probe.query("DROP TABLE IF EXISTS `scale_changes`, `_object_repository_sequences`");
          pools.push(probe);
        } catch (error) {
          requireLiveDb(error);
          return null;
        }
        return {
          open: () => {
            const pool = createPool({ uri: MYSQL_URL });
            pools.push(pool);
            return new MySqlBackend(pool);
          },
          end: async () => void (await Promise.all(pools.map((pool) => pool.end())))
        };
      }
    ]
  ];
  for (const [name, setup] of engines) {
    it(`never hand out one sequence number twice [${name}]`, async (context) => {
      const engine = await setup();
      if (!engine) return context.skip();
      try {
        const hubs = [0, 1, 2].map(() => new BackendSyncTarget(engine.open(), { changelogModel: "scale_changes" }));
        await Promise.all(Array.from({ length: 30 }, (_, i) => hubs[i % 3]!.push([change(`n${i}`, `v${String(i).padStart(3, "0")}`)], ctx)));
        const { seen } = await pullAll(new BackendSyncTarget(engine.open(), { changelogModel: "scale_changes" }), null);
        expect(seen.length).toBe(30);
        expect(new Set(seen.map((c) => c.uuid)).size).toBe(30);
      } finally {
        await engine.end();
      }
    }, 60_000);

    it(`compare and set: every edit made from one version at once is merged in, none twice [${name}]`, async (context) => {
      const engine = await setup();
      if (!engine) return context.skip();
      try {
        const words = (record: JsonObject | null | undefined): string[] => String(record?.text ?? "").split(" ").filter(Boolean);
        const options: BackendSyncTargetOptions = {
          changelogModel: "scale_changes",
          compareAndSet: true,
          merge: ({ ours, theirs }) => ({ uuid: ours.uuid, ad: "x", text: [...new Set([...words(theirs.record), ...words(ours.record)])].sort().join(" ") }),
          partition: { of: (c) => String(c.record?.ad), scope: (c) => (c.scope?.ad as string | undefined) ?? null }
        };
        const hubs = [0, 1, 2].map(() => new BackendSyncTarget(engine.open(), options));
        const v = (n: number, node: string): string => `${String(n).padStart(15, "0")}:000000:${node}`;
        const put = (uuid: string, ad: string, value: string, version: string, base: string | null): SyncChange => ({
          model: "Note", uuid, kind: "saved", record: { uuid, ad, text: value }, version, base
        });
        await hubs[0]!.push([put("n1", "x", "", v(1, "s"), null), put("n2", "y", "", v(1, "s"), null)], ctx);
        const edits = Array.from({ length: 12 }, (_, i) => put("n1", "x", `w${String(i).padStart(2, "0")}`, v(2, `c${i}`), v(1, "s")));
        const x = { ...ctx, scope: { ad: "x" } };
        const during: string[] = [];
        let cursor: string | null = null;
        const pull = async (limit?: number): Promise<void> => {
          for (;;) {
            const page: SyncPullResult = await hubs[2]!.pull(cursor, x, limit ? { limit } : undefined);
            during.push(...page.changes.map((c) => c.version));
            cursor = page.cursor;
            if (!page.hasMore) return;
          }
        };
        let pushed = false;
        const pulling = (async () => { while (!pushed) await pull(2); })();
        const answers = await Promise.all(edits.map((edit, i) => hubs[i % 3]!.push([edit], ctx))).finally(() => (pushed = true));
        await pulling;
        await pull();
        expect(answers.every((answer) => (answer.acknowledged.length || answer.merged?.length) && !answer.rejected)).toBe(true);
        const history = await hubs[1]!.history("Note", "n1");
        expect(words(history[0]!.record)).toEqual(edits.map((edit) => words(edit.record)[0]));
        expect(history).toHaveLength(13);
        // The last state reaches one who pulls meanwhile, and a first pull gets it alone.
        expect(during).toContain(history[0]!.version);
        expect((await hubs[0]!.pull(null, x, { limit: 5 })).changes.map((c) => c.version)).toEqual([history[0]!.version]);
        expect((await hubs[0]!.pull(null, ctx)).changes.map((c) => c.uuid).sort()).toEqual(["n1", "n2"]);
        // … but every field-level change, as clients merge those.
        for (const [field, n] of [["a", 5], ["b", 6]] as const) {
          await hubs[1]!.push([{ model: "Note", uuid: "n3", kind: "saved", record: { uuid: "n3", ad: "y", [field]: "1" }, version: v(n, "f"), fieldVersions: { [field]: v(n, "f") } }], ctx);
        }
        expect((await hubs[0]!.pull(null, { ...ctx, scope: { ad: "y" } }, { limit: 2 })).changes.map((c) => c.uuid)).toEqual(["n2", "n3"]);
        expect((await hubs[0]!.pull(null, { ...ctx, scope: { ad: "y" } })).changes.map((c) => c.uuid)).toEqual(["n2", "n3", "n3"]);
        // The same edits again, their answers lost: nothing new is stored for the one taken as it was.
        const first = history.at(-2)!;
        const again = edits.find((edit) => edit.version === first.version)!;
        expect((await hubs[1]!.push([again], ctx)).acknowledged).toEqual(["n1"]);
        expect(await hubs[1]!.history("Note", "n1")).toHaveLength(13);
      } finally {
        await engine.end();
      }
    }, 60_000);

    it(`under a policy no push undoes what another process has just stored [${name}]`, async (context) => {
      const engine = await setup();
      if (!engine) return context.skip();
      try {
        const [admin, mallory] = ["admin", "mallory"].map((id): Context => ({ identity: { id } })) as [Context, Context];
        const policy: AccessPolicy = {
          write: (_model, record, { identity }) => identity!.id === "admin" || (record.owner === identity!.id && record.locked !== "yes"),
          hide: (_model, { identity }) => (identity!.id === "admin" ? null : ["suspended"])
        };
        const hubs = [0, 1, 2].map(() => new BackendSyncTarget(engine.open(), { changelogModel: "scale_changes" }));
        const served = hubs.map((target) => new SyncTargetAdapter({ target, models: null, policy }));
        const clock = new HybridLogicalClock("x");
        for (const byField of [false, true]) {
          const push = async (hub: number, who: Context, uuid: string, values: JsonObject): Promise<boolean> => {
            const version = clock.now();
            const fieldVersions = Object.fromEntries(Object.keys(values).map((field) => [field, version]));
            const record = { uuid, owner: "mallory", ...values };
            const pushed = { model: "Note", uuid, kind: "saved", version, record, ...(byField ? { fieldVersions } : {}) };
            const answer = await served[hub]!.handle({ method: "push", params: { changes: [pushed] } as never }, who);
            return answer.ok && (answer.result as SyncPushResult).acknowledged.length > 0;
          };
          for (let i = 0; i < 6; i++) {
            const uuid = `${byField ? "f" : "w"}${i}`;
            await push(0, admin, uuid, { owner: "mallory", locked: "no", suspended: "no" });
            let done = false;
            let taken = 0;
            const loops = [1, 2, 1, 2].map(async (hub, n) => {
              for (let round = 0; !done; round++) if (await push(hub, mallory, uuid, { title: `m${n}.${round}`, locked: "no" })) taken++;
            });
            // (On a busy machine it takes longer until the first is.)
            do await new Promise((resolve) => setTimeout(resolve, 30));
            while (!taken);
            const closing = i % 2 ? { locked: "yes", suspended: "no" } : { locked: "no", suspended: "yes" };
            const standing = async () => {
              const { locked, suspended } = standingChange(await hubs[0]!.standing([{ model: "Note", uuid }], ctx))!.record!;
              return { locked, suspended };
            };
            // (Again where a change stamped later was stored before it: field by field, that is the later word.)
            for (let stands = false; !stands; ) {
              const stored = await push(0, admin, uuid, { owner: "mallory", ...closing });
              stands = stored && JSON.stringify(await standing()) === JSON.stringify(closing);
            }
            await new Promise((resolve) => setTimeout(resolve, 60));
            done = true;
            await Promise.all(loops);
            expect(taken).toBeGreaterThan(0);
            expect(await standing(), uuid).toEqual(closing);
          }
        }
      } finally {
        await engine.end();
      }
    }, 120_000);

    it(`compare and set: a push another process beats to the record many times over is still merged in [${name}]`, async (context) => {
      const engine = await setup();
      if (!engine) return context.skip();
      try {
        const v = (n: number, node: string): string => `${String(n).padStart(15, "0")}:000000:${node}`;
        const put = (value: string, version: string, base: string | null): SyncChange => ({ model: "Note", uuid: "n1", kind: "saved", record: { uuid: "n1", [value]: "1" }, version, base });
        const options: BackendSyncTargetOptions = {
          changelogModel: "scale_changes",
          compareAndSet: true,
          merge: ({ ours, theirs }) => ({ ...theirs.record, ...ours.record }) as JsonObject
        };
        const fast = new BackendSyncTarget(engine.open(), options);
        // Whenever the slow hub is about to commit, the fast one has just stored another edit of the record.
        let races = 0;
        const slow = new BackendSyncTarget(engine.open(), {
          ...options,
          beforeCommit: async () => {
            if (races < 12) await fast.push([put(`fast${++races}`, v(2, `f${races}`), v(1, "s"))], ctx);
          }
        });
        await fast.push([put("first", v(1, "s"), null)], ctx);
        const answer = await slow.push([put("slow", v(2, "slow"), v(1, "s"))], ctx);
        expect([races, answer.merged?.length, answer.rejected]).toEqual([12, 1, undefined]);
        const [last] = await fast.history("Note", "n1", { limit: 1 });
        expect(Object.keys(last!.record!).filter((name) => /^(slow|fast)/.test(name))).toHaveLength(13); // none lost
      } finally {
        await engine.end();
      }
    }, 60_000);
  }
});
