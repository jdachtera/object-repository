/**
 * A RemoteBackend reports its own writes from the persist reply, before `persist()` resolves, whether its
 * change feed is open, refused or not served — over HttpTransport, `subscribe` returns a handle either way,
 * and an SSE feed delivers on its own channel after `persist()` has resolved. The feed's echo of the same
 * write is skipped, so a listener sees it once; another client's write still comes through.
 */
import { describe, it, expect, vi } from "vitest";
import { createServer, type Server, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { HttpTransport } from "./http/HttpTransport.js";
import { createRequestListener } from "./http/createRequestListener.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { InProcessTransport } from "./InProcessTransport.js";
import type { Transport } from "../core/Transport.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { inc } from "../repository/patch.js";
import { eq } from "../expressions/builders.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";
import type { ChangeEvent, MultiPatchingBackend } from "../core/Backend.js";

async function serve(listener: RequestListener): Promise<{ server: Server; url: string }> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function ownWrite(url: string, inner: InMemoryBackend) {
  const remote = new RemoteBackend(new HttpTransport(url), inner.capabilities);
  const orm = new RepositoryManager({ backend: remote });
  const users = orm.define({ name: "U", properties: { name: text() } });
  const seen: string[] = [];
  const stop = remote.changes((event: ChangeEvent) => seen.push(`${event.kind}:${event.uuid}`), SYSTEM_CONTEXT);
  await pause(50); // let the feed connect (or be refused)
  const before = (await users.all().list()).length;
  users.save(users.createInstance({ uuid: "a", name: "Ada" }));
  await users.persist();
  const immediately = (await users.all().list()).length;
  await pause(200);
  const later = (await users.all().list()).length;
  // Another client's write to the same record arrives over the feed (when there is one).
  const other = new RepositoryManager({ backend: new RemoteBackend(new HttpTransport(url), inner.capabilities) });
  const theirs = other.define({ name: "U", properties: { name: text() } });
  const ada = (await theirs.get("a"))!;
  ada.name = "Ada L.";
  theirs.save(ada);
  await theirs.persist();
  await pause(200);
  stop();
  return { before, immediately, later, seen };
}

describe("RemoteBackend over HTTP sees its own writes", () => {
  it("with a server that serves no change feed", async () => {
    const inner = new InMemoryBackend();
    const full = createRequestListener(new BackendAdapter({ backend: inner, models: null }));
    const { server, url } = await serve((req, res) => {
      if (req.url?.startsWith("/changes")) {
        res.statusCode = 404;
        res.end();
        return;
      }
      full(req, res);
    });
    try {
      // Without a feed, another client's write isn't seen — only this client's own.
      expect(await ownWrite(url, inner)).toEqual({ before: 0, immediately: 1, later: 1, seen: ["saved:a"] });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("with an SSE feed: reported before persist() resolves, its echo skipped, another client's write delivered", async () => {
    const inner = new InMemoryBackend();
    const { server, url } = await serve(createRequestListener(new BackendAdapter({ backend: inner, models: null })));
    try {
      expect(await ownWrite(url, inner)).toEqual({ before: 0, immediately: 1, later: 1, seen: ["saved:a", "saved:a"] });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("RemoteBackend with a feed that runs late", () => {
  it("another writer's older event arriving after this client's reply doesn't leave the client on it", async () => {
    const inner = new InMemoryBackend();
    const base = new InProcessTransport(new BackendAdapter({ backend: inner, models: null }));
    // The feed delivers 30 ms late, as an SSE stream behind the RPC reply can.
    const lagging: Transport = {
      request: (op, ctx) => base.request(op, ctx),
      subscribe: (op, onEvent, ctx) => base.subscribe!(op, (event) => setTimeout(() => onEvent(event), 30), ctx)
    };
    const orm = new RepositoryManager({ backend: new RemoteBackend(lagging, inner.capabilities) });
    const repo = orm.define({ name: "L", properties: { name: text() } });
    repo.save(repo.createInstance({ uuid: "a", name: "start" }));
    await repo.persist();
    await pause(60);
    const mine = (await repo.get("a"))!;
    // Another writer sets "B" on the server; its event is still in transit when this client writes "A".
    inner.save("L", { uuid: "a", name: "B" }, SYSTEM_CONTEXT);
    await inner.persist(SYSTEM_CONTEXT);
    mine.name = "A";
    repo.save(mine);
    await repo.persist();
    await pause(120);
    expect((await repo.get("a"))!.name).toBe("A");
  });
});

describe("RemoteBackend with a feed and many records", () => {
  /** A server that answers a persist with what it was sent, once `answered`, and whose feed `on` speaks for. */
  function client(answered: Promise<void> = Promise.resolve()) {
    let on!: (event: unknown) => void;
    const transport: Transport = {
      request: async (op) => {
        await answered;
        return { ok: true, result: { saved: (op.params as { saves: unknown[] }).saves, removed: [] } };
      },
      subscribe: (_op, onEvent) => {
        on = onEvent;
        return () => {};
      }
    };
    const remote = new RemoteBackend(transport, new InMemoryBackend().capabilities);
    const seen: string[] = [];
    remote.changes((event) => seen.push(event.uuid), SYSTEM_CONTEXT);
    return { remote, seen, feed: (record: JsonObject) => on({ model: "U", uuid: record.uuid, kind: "saved", record }) };
  }
  const records = (count: number): JsonObject[] => Array.from({ length: count }, (_, n) => ({ uuid: `u${n}`, n }));

  it("persists 20,000 records without looking through all of them for each, and skips their echoes", async () => {
    const { remote, seen, feed } = client();
    for (const record of records(20_000)) remote.save("U", record, SYSTEM_CONTEXT);
    const start = performance.now();
    await remote.persist(SYSTEM_CONTEXT);
    expect(performance.now() - start).toBeLessThan(2_000); // some 0.1 s; over 5 s if each looked through the others
    for (const record of records(20_000)) feed(record);
    expect(seen).toHaveLength(20_000);
  });

  it("takes a busy feed while a persist waits for its answer, and reports none of it again", async () => {
    let answer!: () => void;
    const { remote, seen, feed } = client(new Promise((resolve) => (answer = resolve)));
    remote.save("U", { uuid: "u7", n: 7 }, SYSTEM_CONTEXT);
    const persisted = remote.persist(SYSTEM_CONTEXT);
    const start = performance.now();
    for (const record of records(12_000)) feed(record);
    for (let again = 0; again < 12_000; again++) feed({ uuid: "same" });
    expect(performance.now() - start).toBeLessThan(2_000); // some 0.1 s; over 5 s if each looked through the others
    answer();
    await persisted;
    expect(seen).toHaveLength(24_000);
  });

  it("forgets an echo that doesn't come within a minute", async () => {
    vi.useFakeTimers();
    try {
      const { remote, seen, feed } = client();
      const write = async (uuid: string) => {
        remote.save("U", { uuid }, SYSTEM_CONTEXT);
        await remote.persist(SYSTEM_CONTEXT);
      };
      await write("a");
      vi.advanceTimersByTime(40_000);
      await write("a");
      await write("b");
      vi.advanceTimersByTime(30_000);
      await write("c");
      expect(seen.splice(0)).toEqual(["a", "a", "b", "c"]);
      for (const uuid of ["a", "a", "b", "c"]) feed({ uuid });
      expect(seen).toEqual(["a", "a"]); // too long ago: what the feed says of it comes through
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the answer to a patch, read before something else that this client has been told of", () => {
  const properties = { tag: text(), n: integer() };
  const over = (backend: RemoteBackend | InMemoryBackend) => new RepositoryManager({ backend }).define({ name: "P", properties });

  /** A client that holds record "a" as it stands patches it: `between` runs once the server has read it, `after` once it has written. */
  async function patched(isFed: boolean, how: { between?: string; after?: string }) {
    const store = new InMemoryBackend();
    const models = new RepositoryManager({ backend: store });
    models.define({ name: "P", properties });
    const direct = new InProcessTransport(new BackendAdapter({ backend: store, models }));
    const transport: Transport = isFed ? direct : { request: (request, ctx) => direct.request(request, ctx) };
    const connect = async () => {
      const remote = new RemoteBackend(transport, store.capabilities);
      await remote.handshake(models.fingerprint(), SYSTEM_CONTEXT);
      return remote;
    };
    const [client, other] = [over(await connect()), over(await connect())];
    await client.save(client.createInstance({ uuid: "a", tag: "old", n: 0 })).persist();
    const held = (await client.get("a"))!;
    const theirs = (await other.get("a"))!;
    const writes: Record<string, () => Promise<unknown>> = {
      "a save of its own": () => client.save(Object.assign(held, { tag: "new" })).persist(),
      "a removal of its own": () => client.removeWhere(eq("uuid", "a")),
      "another client's save": () => other.save(Object.assign(theirs, { tag: "new" })).persist(),
      "another client's patch of it": () => other.patch("a", { n: inc(5) })
    };
    const run = store as MultiPatchingBackend;
    const patchMany = run.patchMany.bind(store);
    run.patchMany = async (...args) => {
      run.patchMany = patchMany;
      if (how.between) await writes[how.between]!();
      const count = await patchMany(...args);
      if (how.after) await writes[how.after]!();
      return count;
    };
    await client.patch("a", { n: inc(1) });
    const known = await client.get("a");
    const [row] = await store.query({ model: "P", where: { type: "all" }, order: [], paging: { start: 0 } }, SYSTEM_CONTEXT);
    const shown = (record: { tag?: unknown; n?: unknown } | null | undefined) => record && `${String(record.tag)} ${String(record.n)}`;
    const answer = { known: shown(known), stored: shown(row) };
    if (!known) return answer;
    // What it goes by as stored is right, too: a value set back to what was read before is an edit.
    await client.save(Object.assign(known, { tag: "old" })).persist();
    const [last] = await store.query({ model: "P", where: { type: "all" }, order: [], paging: { start: 0 } }, SYSTEM_CONTEXT);
    expect(shown(last)).toBe(shown({ ...row, tag: "old" }));
    return answer;
  }

  it("doesn't take a field the patch didn't write back to what it was", async () => {
    for (const isFed of [true, false]) {
      expect(await patched(isFed, {})).toEqual({ known: "old 1", stored: "old 1" });
      for (const how of ["between", "after"]) {
        expect(await patched(isFed, { [how]: "a save of its own" }), `${isFed} ${how}`).toEqual({ known: "new 1", stored: "new 1" });
      }
      expect(await patched(isFed, { after: "a removal of its own" }), `${isFed} removed`).toEqual({ known: null, stored: undefined });
    }
    for (const how of ["between", "after"]) {
      expect(await patched(true, { [how]: "another client's save" }), how).toEqual({ known: "new 1", stored: "new 1" });
    }
    const both = { between: "another client's save", after: "another client's patch of it" };
    expect(await patched(true, both)).toEqual({ known: "new 6", stored: "new 6" });
  });
});
