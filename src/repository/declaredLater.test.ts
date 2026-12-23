/**
 * What a client has stored in a field before the model declared it: a server keeps a field it doesn't know as it is sent
 * (two builds can share a store), so by the time a release declares it, one record may hold anything there. That record
 * fails nobody's query, patch or save.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { bigint, boolean, date, decimal, float, integer, json, nullable, text, vector } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { set, unset } from "./patch.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { SYSTEM_CONTEXT, type JsonObject, type JsonValue } from "../core/types.js";
import type { Backend } from "../core/Backend.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";

const engines = useEngines("dlt_");

/** Each kind of field, a value of it, and values that are none. */
const LATER = {
  decimal: { make: () => decimal({ scale: 2 }), good: "5.00", bad: ["abc", "", 1e300, true, { a: 1 }, [1, "x"]] },
  bigint: { make: () => bigint(), good: 5n, bad: ["abc", 1.5, 1e300, { a: 1 }, [1]] },
  json: { make: () => json(), good: { a: 1 }, bad: ["abc", "", "{"] },
  vector: { make: () => vector({ dimensions: 2 }), good: [1, 2], bad: ["abc", 5, true, { a: 1 }, [1, "x"], "[1,2,3]"] },
  integer: { make: () => integer(), good: 5, bad: ["abc", 1.5, 1e300, true, { a: 1 }, [1]] },
  float: { make: () => float(), good: 0.5, bad: ["abc", "", true, { a: 1 }, [1]] },
  date: { make: () => date(), good: new Date(5), bad: ["abc", 1.5, false, { a: 1 }, [1]] },
  boolean: { make: () => boolean(), good: true, bad: [{ a: 1 }, [1]] },
  text: { make: () => text(), good: "five", bad: [{ a: 1 }, [1, "x"], []] }
} as const;

beforeEach(() => void vi.spyOn(console, "warn").mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

const send = async (adapter: BackendAdapter, records: JsonObject[]) => {
  const saves = records.map((record) => ({ model: "dlt_doc", record }));
  const answer = await adapter.handle({ method: "persist", params: { saves, removes: [] } } as never, SYSTEM_CONTEXT);
  expect(answer).toMatchObject({ ok: true });
};

/** A store that clients of a build without the field have written to, and what the next build defines over it. */
async function open(backend: Backend, make: () => unknown, bad: readonly unknown[]) {
  const before = new RepositoryManager({ backend });
  before.define({ name: "dlt_doc", properties: { owner: text(), n: integer() } });
  await before.ready();
  const planted = bad.map((later, i) => ({ uuid: `bad${i}`, owner: "mallory", later: later as JsonValue }));
  await send(new BackendAdapter({ backend, models: before }), [{ uuid: "mine", owner: "ann" }, ...planted]);
  const define = (over: Backend) => {
    const orm = new RepositoryManager({ backend: over });
    const docs = orm.define({ name: "dlt_doc", properties: { owner: text(), n: integer(), later: make() as ReturnType<typeof text> } });
    return { orm, docs };
  };
  const { orm, docs } = define(backend);
  await orm.ready();
  const remote = new RemoteBackend(new InProcessTransport(new BackendAdapter({ backend, models: orm })), backend.capabilities);
  await remote.handshake(orm.fingerprint(), SYSTEM_CONTEXT);
  return { docs, client: define(remote).docs, fresh: () => define(backend).docs };
}

for (const [kind, { make, good, bad }] of Object.entries(LATER)) {
  const isRead = ["integer", "float", "date", "boolean", "text"].includes(kind); // …as the stored value it is
  onEveryEngine(engines, `a field that is now a ${kind}() holds what isn't one`, async (backend) => {
    const { docs, client, fresh } = await open(backend, make, bad);
    await docs.create({ uuid: "mine1", owner: "ann", later: good as never });
    const uuids = async (repository: typeof docs) => (await repository.all().list()).map((doc) => doc.uuid).sort();
    const all = ["mine", "mine1", ...bad.map((_, i) => `bad${i}`)].sort();
    expect([await uuids(docs), await uuids(client)]).toEqual([all, all]);
    expect((await docs.all().select({ uuid: true, later: true })).length).toBe(all.length);
    const groups = await docs.all().groupBy("later", (a) => ({ n: a.count() }));
    expect(groups.reduce((sum, group) => sum + group.n, 0)).toBe(all.length);
    const doc = (await docs.get("bad0"))!;
    if (!isRead) expect(doc.later).toBeUndefined();

    // In order, and page by page: each of the others once, whatever is planted between them.
    for (const descending of [false, true]) {
      const [listed, paged] = [(await docs.all().sort("later", descending).list()).map((one) => one.uuid), [] as string[]];
      expect([...listed].sort()).toEqual([...all].sort());
      for (let after: string | null = null; ; ) {
        const page = await docs.all().sort("later", descending).page({ limit: 1, after });
        paged.push(...page.items.map((one) => one.uuid));
        if (!page.nextCursor || paged.length > 2 * all.length) break;
        after = page.nextCursor;
      }
      expect(paged.length).toBeLessThan(2 * all.length);
      expect(paged.filter((uuid) => !uuid.startsWith("bad")).sort()).toEqual(["mine", "mine1"]);
    }

    // Everybody's records, the planted ones among them: from the server's code and from a client.
    expect(await docs.patchWhere(eq("owner", "mallory"), { n: 1 })).toBe(bad.length);
    expect(await client.patchWhere(eq("owner", "mallory"), { n: 2 })).toBe(bad.length);
    doc.owner = "moderated";
    await docs.save(doc).persist();
    const row = async () => (await backend.query({ model: "dlt_doc", where: eq("uuid", "bad0").serialize(), order: [], paging: { start: 0 } }, SYSTEM_CONTEXT))[0];
    expect(await row()).toEqual({ uuid: "bad0", owner: "moderated", n: 2, later: bad[0] });

    // And it can be put right.
    doc.later = good as never;
    await docs.save(doc).persist();
    await client.patch("bad1", { later: set(good as never) });
    const now = await fresh().getMany(["bad0", "bad1"]);
    expect(now.map((one) => [one.later, one.n])).toEqual([[good, 2], [good, 2]]);
    return null;
  });
}

onEveryEngine(engines, "a field that is cleared stays so, whatever was stored under its name before it was declared", async (backend) => {
  const { docs, client, fresh } = await open(backend, () => nullable(text()), ["admin", "admin", "admin", "admin", "admin"]);
  const [first, second] = (await docs.getMany(["bad0", "bad1"])) as Array<{ later: unknown }>;
  expect([first!.later, second!.later]).toEqual(["admin", "admin"]);
  first!.later = null;
  await docs.save(first as never).persist();
  second!.later = "user";
  await docs.save(second as never).persist();
  second!.later = null;
  await docs.save(second as never).persist();
  await docs.patch("bad2", { later: unset() });
  await client.patch("bad3", { later: set(null as never) });
  const held = (await client.get("bad4"))! as unknown as { later: unknown };
  held.later = null;
  await client.save(held as never).persist();
  const now = (await fresh().getMany(["bad0", "bad1", "bad2", "bad3", "bad4"])) as Array<{ later?: unknown; owner: string }>;
  expect(now.map((doc) => [doc.later ?? null, doc.owner])).toEqual(now.map(() => [null, "mallory"]));
  expect(now).toHaveLength(5);
  return null;
});

describe("a value that is none of its field's", () => {
  it("is shown once the store holds one that is, also in the instance at hand", async () => {
    const backend = new InMemoryBackend();
    const { docs, client } = await open(backend, () => decimal({ scale: 2 }), ["abc"]);
    const doc = (await docs.get("bad0"))!;
    await client.patch("bad0", { later: set("7.00") });
    expect(doc.later).toBe("7.00");
  });

  it("isn't the failure of a codec of the application's own", async () => {
    const backend = new InMemoryBackend();
    const { docs } = await open(backend, () => text(), [{ a: 1 }]);
    const codec = { encode: (value: string) => value, decode: () => { throw new Error("mine"); } };
    (docs.properties.later as unknown as { codec: unknown }).codec = codec;
    await expect(docs.all().list()).rejects.toThrow("mine");
  });
});

describe("a client's patch", () => {
  it("is judged by what it writes, not by what else the record holds", async () => {
    const backend = new InMemoryBackend();
    const strict = { "~standard": { version: 1 as const, vendor: "test", validate: (v: unknown) => (String(v).length > 3 ? { value: String(v) } : { issues: [{ message: "too short" }] }) } };
    const orm = new RepositoryManager({ backend });
    orm.define({ name: "Doc", properties: { title: text({ schema: strict, required: true }), n: integer() } });
    backend.save("Doc", { uuid: "old", title: "ab" }, SYSTEM_CONTEXT); // from before the rule
    backend.save("Doc", { uuid: "older" }, SYSTEM_CONTEXT);
    await backend.persist(SYSTEM_CONTEXT);
    const adapter = new BackendAdapter({ backend, models: orm });
    const patch = async (ops: object) => {
      const answer = await adapter.handle({ method: "patchMany", params: { model: "Doc", where: { type: "all" }, ops } } as never, SYSTEM_CONTEXT);
      return answer.ok ? (answer.result as { count: number }).count : answer.error!.message;
    };
    expect(await patch({ n: { kind: "set", value: 1 } })).toBe(2);
    expect(await patch({ title: { kind: "set", value: "cd" } })).toContain("too short");
    expect(await patch({ title: { kind: "unset" } })).toContain("required");
    expect(await patch({ n: { kind: "set", value: "x" } })).toContain("integer");
  });
});
