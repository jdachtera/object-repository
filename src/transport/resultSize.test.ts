/**
 * How large an answer a request can make: `maxRows` counts rows, and a small request can make each of them large
 * (a literal repeated for every group), or ask for many large ones it stored before.
 */
import { describe, it, expect } from "vitest";
import { BackendAdapter, type BackendAdapterOptions } from "./BackendAdapter.js";
import { SyncTargetAdapter } from "./SyncTargetAdapter.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { HybridLogicalClock } from "../sync/hlc.js";
import type { SyncChange, SyncPullOptions, SyncPullResult } from "../core/SyncTarget.js";
import type { WireMethod } from "../core/Transport.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";

const MB = 1024 * 1024;
const all = { model: "T", where: { type: "all" } };

/** A store of `count` records whose `v` is `value`, served. */
async function served(count: number, value: string, options: Partial<BackendAdapterOptions> = {}) {
  const backend = new InMemoryBackend();
  for (let i = 0; i < count; i++) backend.save("T", { uuid: `u${String(i).padStart(4, "0")}`, v: value }, ctx);
  await backend.persist(ctx);
  const adapter = new BackendAdapter({ backend, models: null, ...options });
  return { backend, adapter, request: (method: WireMethod, params: unknown) => adapter.handle({ method, params }, ctx) };
}

describe("an answer's size", () => {
  it("is bounded where a small request makes every row large", async () => {
    const { request } = await served(2_000, "x");
    const literal = { type: "lit", value: "x".repeat(56 * 1024) };
    for (const aggregates of [[{ name: "m", op: "maxText", value: literal }], [{ name: "m", op: "minText", value: literal }]]) {
      const plan = { ...all, groupBy: [{ type: "field", path: "uuid" }], aggregates };
      const answer = await request("aggregate", { plan });
      expect(answer).toMatchObject({ ok: false, error: { code: "TOO_MANY_ROWS" } });
      expect(answer.error!.message).toBe("The result is larger than 64 MiB (`maxResultBytes`); page through it (limit / page()).");
    }
    const many = await served(5_000, "x");
    const key = [{ type: "lit", value: "x".repeat(15_000) }, { type: "field", path: "uuid" }];
    expect((await many.request("aggregate", { plan: { ...all, groupBy: key, aggregates: [] } })).error?.code).toBe("TOO_MANY_ROWS");
  });

  it("is bounded where one row holds what each record gives", async () => {
    const { request } = await served(5, "x", { maxResultBytes: 200_000 });
    const value = { type: "concat", operands: [{ type: "lit", value: "x".repeat(56 * 1024) }, { type: "field", path: "uuid" }] };
    const aggregates = [{ name: "m", op: "collect", value }];
    const collect = (where: unknown) => request("aggregate", { plan: { model: "T", where, groupBy: [], aggregates } });
    expect(await collect({ type: "all" })).toMatchObject({ error: { code: "TOO_MANY_ROWS" } });
    expect(await collect({ type: "in", property: "uuid", values: ["u0000", "u0001"] })).toMatchObject({ ok: true });
  });

  it("is bounded for the records a query reads, and lets through what is under it", async () => {
    const value = "x".repeat(MB / 2);
    const { request } = await served(150, value);
    const query = (end: number) => request("query", { plan: { ...all, order: [], paging: { start: 0, end } } });
    expect(await query(150)).toMatchObject({ ok: false, error: { code: "TOO_MANY_ROWS", details: { maxRows: 127 } } });
    expect((await query(127)).ok).toBe(true);
  });

  it("is bounded for a list of uuids, which `maxRows` leaves alone", async () => {
    const { request } = await served(300, "x", { maxRows: 10, maxResultBytes: 2_000 });
    const uuids = (end: number) => request("queryUuids", { plan: { ...all, order: [], paging: { start: 0, end } } });
    expect((await uuids(200)).result).toHaveLength(200);
    expect(await uuids(300)).toMatchObject({ error: { code: "TOO_MANY_ROWS" } });
  });

  it("is a number the server chooses, or none", async () => {
    const query = async (count: number, value: string, maxResultBytes: number) =>
      (await served(count, value, { maxResultBytes })).request("query", { plan: { ...all, order: [], paging: { start: 0 } } });
    expect((await query(10, "x".repeat(100), 500)).error?.code).toBe("TOO_MANY_ROWS");
    expect((await query(10, "x".repeat(100), 5_000)).ok).toBe(true);
    expect((await query(200, "x".repeat(MB / 2), Infinity)).ok).toBe(true);
    await expect(served(1, "x", { maxResultBytes: 0 })).rejects.toThrow("maxResultBytes");
    await expect(served(1, "x", { maxResultBytes: NaN })).rejects.toThrow("maxResultBytes");
  });

  it("refuses a patch whose answer would be larger, before anything is written", async () => {
    const { backend, request } = await served(200, "x");
    const patch = (value: string) => request("patchMany", { ...all, ops: { v: { kind: "set", value } } });
    expect(await patch("y".repeat(MB / 2))).toMatchObject({ ok: false, error: { code: "TOO_MANY_ROWS" } });
    const plan = { ...all, order: [], paging: { start: 0 } } as never;
    const values = async () => new Set((await backend.query(plan, ctx)).map((row) => row.v));
    expect(await values()).toEqual(new Set(["x"]));
    expect(await patch("y")).toMatchObject({ ok: true, result: { count: 200 } });
    expect(await values()).toEqual(new Set(["y"]));
  });

  it("refuses one whose answer an expression makes larger, too", async () => {
    const { backend, request } = await served(20, "x".repeat(2_000), { maxResultBytes: 200_000 });
    const patch = (by: string) =>
      request("patchMany", {
        ...all,
        ops: { v: { kind: "setExpr", value: { type: "fn", fn: "replaceAll", operand: { type: "field", path: "v" }, args: ["x", by] } } }
      });
    expect(await patch("y".repeat(20))).toMatchObject({ ok: false, error: { code: "TOO_MANY_ROWS" } });
    const values = async () => new Set(
      (await backend.query({ ...all, order: [], paging: { start: 0 } } as never, ctx)).map((row) => row.v)
    );
    expect(await values()).toEqual(new Set(["x".repeat(2_000)]));
    expect(await patch("yy")).toMatchObject({ ok: true, result: { count: 20 } });
    expect(await values()).toEqual(new Set(["y".repeat(4_000)]));
  });

  it("makes a client that says how many records it takes ask for fewer at a time", async () => {
    const { adapter } = await served(20, "x".repeat(1_000), { maxResultBytes: 5_000 });
    const orm = new RepositoryManager({ backend: new RemoteBackend(new InProcessTransport(adapter), new InMemoryBackend().capabilities) });
    const records = orm.define({ name: "T", properties: { v: text() } });
    expect(await records.all().slice(0, 20).list()).toHaveLength(20);
  });
});

describe("a pull's size", () => {
  const push = async (target: InMemorySyncTarget, count: number, value: string) => {
    const clock = new HybridLogicalClock("n");
    const changes = Array.from({ length: count }, (_, i): SyncChange => {
      const uuid = `u${i}`;
      return { model: "T", kind: "saved", uuid, version: clock.now(), record: { uuid, v: value } };
    });
    await target.push(changes, ctx);
  };
  const pulls = async (adapter: SyncTargetAdapter) => {
    const sizes: number[] = [];
    for (let cursor: string | null = null; ; ) {
      const answer = await adapter.handle({ method: "pull", params: { cursor } }, ctx);
      const { changes, cursor: next, hasMore } = answer.result as SyncPullResult;
      sizes.push(changes.length);
      cursor = next;
      if (!hasMore) return sizes;
    }
  };

  it("is bounded by sending fewer changes at a time, none left out", async () => {
    const target = new InMemorySyncTarget();
    await push(target, 300, "x".repeat(MB / 2));
    const sizes = await pulls(new SyncTargetAdapter({ target, models: null }));
    expect(sizes.reduce((sum, size) => sum + size)).toBe(300);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(128);
  });

  it("sends a change larger than that by itself, and takes what a target returns that knows no limit", async () => {
    const target = new InMemorySyncTarget();
    await push(target, 3, "x".repeat(65 * MB));
    expect(await pulls(new SyncTargetAdapter({ target, models: null }))).toEqual([1, 1, 1]);
    let asked = 0;
    const unlimited = Object.assign(Object.create(target) as InMemorySyncTarget, {
      pull: (cursor: string | null, context: typeof ctx, _options?: SyncPullOptions) => (asked++, target.pull(cursor, context))
    });
    expect(await pulls(new SyncTargetAdapter({ target: unlimited, models: null }))).toEqual([3]);
    expect(asked).toBeLessThan(12);
  });
});
