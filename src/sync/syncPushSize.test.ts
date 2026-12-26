/**
 * Pushes against servers that take only so much at once: the outbox drains in requests they take, and a
 * record too large by itself doesn't keep the others from going.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import type { SyncTarget } from "../core/SyncTarget.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import { text, vector } from "../properties/factories.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { HttpTransport } from "../transport/http/HttpTransport.js";
import { createRequestListener } from "../transport/http/createRequestListener.js";
import { SyncTargetAdapter } from "../transport/SyncTargetAdapter.js";
import { BackendSyncTarget } from "./BackendSyncTarget.js";
import { RemoteSyncTarget } from "./RemoteSyncTarget.js";
import { SyncBackend } from "./SyncBackend.js";
import { MODES, open, serve as serveNotes, type Mode } from "./replicas.testutil.js";

const CHUNK = { content: text(), embedding: vector({ dimensions: 1536 }) };
const embedding = (seed: number) => Array.from({ length: 1536 }, (_, i) => Math.fround(Math.sin(seed * 31 + i) / 20));

const closing: Array<() => void> = [];
afterEach(() => closing.splice(0).forEach((close) => close()));

async function serve(mode: Mode, limits: { maxBodyBytes?: number; maxPush?: number } = {}) {
  const models = new RepositoryManager({ backend: new InMemoryBackend() });
  models.define({ name: "chunks", properties: CHUNK });
  const target = new BackendSyncTarget(new InMemoryBackend(), { compareAndSet: mode === "based" });
  let requests = 0;
  const adapter = new SyncTargetAdapter({ target, models, maxPush: limits.maxPush });
  const listener = createRequestListener(adapter, { maxBodyBytes: limits.maxBodyBytes });
  const server = createServer((req, res) => {
    requests++;
    listener(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  closing.push(() => {
    server.close();
    server.closeAllConnections();
  });
  const remote: SyncTarget = new RemoteSyncTarget(new HttpTransport(`http://127.0.0.1:${(server.address() as AddressInfo).port}`));
  const local = new InMemoryBackend();
  const connect = (to: SyncTarget) => new SyncBackend({ local, remote: to, nodeId: "A", fieldLevel: mode === "field", based: mode === "based" });
  const backend = connect(remote);
  const chunks = new RepositoryManager({ backend }).define({ name: "chunks", properties: CHUNK });
  const waiting = async () => (await local.query({ model: "_outbox", where: { type: "all" }, order: [], paging: { start: 0 } }, ctx)).map((row) => (row.change as { uuid: string }).uuid);
  const stored = async () => (await target.pull(null, ctx)).changes.map((change) => change.uuid);
  return { target, backend, chunks, connect, waiting, stored, requests: () => requests };
}

describe.each(MODES)("pushes a server takes [%s]", (mode) => {
  it("60 records with a 1,536-dimension vector go to a server with the default limits", async () => {
    const { backend, chunks, waiting, stored, requests } = await serve(mode);
    for (let i = 0; i < 60; i++) chunks.save(chunks.createInstance({ uuid: `c${i}`, content: `text ${i}`, embedding: embedding(i) }));
    await chunks.persist();
    await backend.reconcile(ctx);
    expect(await waiting()).toEqual([]);
    expect(await stored()).toHaveLength(60);
    expect(requests()).toBeLessThan(8);
  });

  it("smaller limits are found out, once", async () => {
    for (const limits of [{ maxBodyBytes: 100_000 }, { maxPush: 7 }]) {
      const { backend, chunks, waiting, stored, requests } = await serve(mode, limits);
      const queue = async (from: number, to: number) => {
        for (let i = from; i < to; i++) chunks.save(chunks.createInstance({ uuid: `c${i}`, content: `text ${i}`, embedding: embedding(i) }));
        await chunks.persist();
      };
      await queue(0, 40);
      await backend.reconcile(ctx);
      expect(await waiting()).toEqual([]);
      const first = requests();
      await queue(40, 80);
      await backend.reconcile(ctx);
      expect(await stored()).toHaveLength(80);
      expect(requests() - first).toBeLessThan(first); // no more asking for too much
    }
  });

  it("a connection that breaks on large pushes gets smaller ones", async () => {
    const { target, chunks, connect, waiting, stored } = await serve(mode);
    for (let i = 0; i < 40; i++) chunks.save(chunks.createInstance({ uuid: `c${i}`, content: `text ${i}`, embedding: embedding(i) }));
    await chunks.persist();
    const flaky = connect({
      pull: (cursor, c, options) => target.pull(cursor, c, options),
      push: async (changes, c) => {
        if (JSON.stringify(changes).length > 200_000) throw new TypeError("fetch failed");
        return target.push(changes, c);
      }
    });
    for (let i = 0; i < 2; i++) await expect(flaky.reconcile(ctx)).rejects.toThrow("fetch failed");
    await flaky.reconcile(ctx);
    expect(await waiting()).toEqual([]);
    expect(await stored()).toHaveLength(40);
  });

  it("refusals don't have the whole outbox read again for each push", async () => {
    const reads: number[] = [];
    for (const records of [20, 80]) {
      const { remote } = serveNotes(mode, { adapter: { maxPush: 10, policy: { write: (_model, record) => record.tag !== "refused" } } });
      const { local, backend, notes, outbox, heard } = open(remote, "A", mode);
      for (let i = 0; i < records; i++) notes.save(notes.createInstance({ uuid: `n${i}`, title: `${i}` }));
      await notes.persist();
      await backend.reconcile(ctx);
      for (let i = 0; i < records; i++) {
        notes.save(Object.assign((await notes.get(`n${i}`))!, i % 5 ? { body: "fine" } : { tag: "refused" }));
      }
      await notes.persist();
      let read = 0;
      const query = local.query.bind(local);
      local.query = (plan, c) => {
        if (plan.model === "_outbox" && plan.where.type === "all") read++;
        return query(plan, c);
      };
      await backend.reconcile(ctx);
      reads.push(read);
      expect([heard.length, await outbox()]).toEqual([records / 5, []]);
    }
    expect(reads[1]).toBe(reads[0]);
  });

  it("nor does the first sync of a session read all that is queued more than once before it pushes", async () => {
    const { remote } = serveNotes(mode);
    const b = open(remote, "B", mode);
    await b.notes.create({ uuid: "n0", title: "theirs" });
    await b.sync();
    const { local, notes, backend, outbox } = open(remote, "A", mode);
    for (let i = 1; i <= 20; i++) notes.save(notes.createInstance({ uuid: `n${i}`, title: `${i}` }));
    await notes.persist();
    let read = 0;
    const query = local.query.bind(local);
    local.query = async (plan, c) => {
      const rows = await query(plan, c);
      if (plan.model === "_outbox") read += rows.length;
      return rows;
    };
    await backend.reconcile(ctx);
    expect(read).toBeLessThanOrEqual(20 * 2);
    expect(await outbox()).toEqual([]);
  });

  it("a record too large by itself stays queued, says so, and goes once the server takes it", async () => {
    const { target, backend, chunks, connect, waiting, stored } = await serve(mode, { maxBodyBytes: 60_000 });
    for (let i = 0; i < 10; i++) chunks.save(chunks.createInstance({ uuid: `c${i}`, content: i === 4 ? "long ".repeat(20_000) : `text ${i}` }));
    await chunks.persist();
    for (let again = 0; again < 2; again++) {
      await expect(backend.reconcile(ctx)).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE", message: expect.stringContaining('chunks "c4"') as string });
      expect(await waiting()).toEqual(["c4"]);
      expect((await stored()).sort()).toEqual(["c0", "c1", "c2", "c3", "c5", "c6", "c7", "c8", "c9"]);
    }
    await connect(target).reconcile(ctx);
    expect(await waiting()).toEqual([]);
    expect(await stored()).toHaveLength(10);
  });
});
