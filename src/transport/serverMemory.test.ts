/**
 * What a server's memory holds of what its clients have sent: nothing that grows with their number. Its repositories
 * hear of every write (they are the adapter's `models`), whoever made it.
 */
import { describe, expect, it } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { QueryCache } from "../repository/QueryCache.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { integer, text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import type { JsonObject } from "../core/types.js";
import { BackendAdapter } from "./BackendAdapter.js";

const BODY = "x".repeat(50_000);

const open = () => {
  const store = new InMemoryBackend();
  const orm = new RepositoryManager({ backend: store });
  const notes = orm.define({ name: "Note", properties: { body: text(), open: integer() } });
  const adapter = new BackendAdapter({ backend: store, models: orm });
  const send = async (record: JsonObject) => {
    const answer = await adapter.handle({ method: "persist", params: { saves: [{ model: "Note", record }], removes: [] } }, ctx);
    expect(answer.ok).toBe(true);
  };
  const { cache } = notes as unknown as { cache: QueryCache<unknown> };
  return { store, notes, send, cache, held: () => JSON.stringify(cache.baselineUuids().map((uuid) => cache.getBaseline(uuid))).length };
};

describe("the records clients write", () => {
  it("aren't all held by the server that hears of them", async () => {
    const { send, held } = open();
    for (let i = 0; i < 40; i++) await send({ uuid: `few${i}`, body: BODY });
    const before = held();
    for (let i = 0; i < 200; i++) await send({ uuid: `many${i}`, body: BODY });
    expect(held()).toBeLessThan(before * 1.5);
  });

  it("are still told of where they concern a live query, however many have been written since", async () => {
    const { notes, send, cache } = open();
    let told = 0;
    const stop = notes.all().filter(eq("open", 1)).subscribeChanges(() => told++);
    await send({ uuid: "first", body: BODY, open: 1 });
    expect(told).toBe(1);
    for (let i = 0; i < 100; i++) await send({ uuid: `other${i}`, body: BODY, open: 0 });
    expect(told).toBe(1);
    expect(cache.getBaseline("first")).toBeUndefined();
    await send({ uuid: "first", body: BODY, open: 0 }); // it was in the result, which this server no longer knows of itself
    expect(told).toBe(2);
    stop();
  });

  it("are held on to where they are loaded here, whatever has been written since", async () => {
    const { store, notes, send } = open();
    await send({ uuid: "mine", body: "a", open: 1, extra: "undeclared" });
    const mine = (await notes.get("mine"))!;
    for (let i = 0; i < 100; i++) await send({ uuid: `other${i}`, body: BODY });
    mine.body = "b";
    await notes.save(mine).persist();
    const [row] = await store.query({ model: "Note", where: eq("uuid", "mine").serialize(), order: [], paging: { start: 0 } }, ctx);
    expect(row).toEqual({ uuid: "mine", body: "b", open: 1, extra: "undeclared" });
  });
});
