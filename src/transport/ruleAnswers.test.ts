/**
 * What a rule of an access policy may answer. A mistake in the application (an `async` rule, a missing `return`) doesn't
 * open anything: the server says what is wrong to itself, and the caller is told of an internal error.
 */
import { describe, expect, it } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PolicyBackend, type AccessPolicy } from "../backends/decorators/PolicyBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { SyncTargetAdapter } from "./SyncTargetAdapter.js";
import { InMemorySyncTarget } from "../sync/InMemorySyncTarget.js";
import { all, eq } from "../expressions/index.js";
import type { SyncChange, SyncPullResult, SyncPushResult } from "../core/SyncTarget.js";
import type { TransportAdapter } from "../core/Transport.js";
import { SYSTEM_CONTEXT as system, type Context, type JsonObject } from "../core/types.js";

const ann: Context = { identity: { id: "ann" } };
const hlc = (at: number) => `${String(1_700_000_000_000 + at).padStart(15, "0")}:000000:test`;

/** A document of bob's behind each of the two adapters; what ann gets to see of it, and whether she takes it over. */
async function served(policy: AccessPolicy) {
  const errors: string[] = [];
  const onError = (error: unknown) => void errors.push((error as Error).message);
  const store = new InMemoryBackend();
  store.save("Doc", { uuid: "d", owner: "bob", secret: "s" }, system);
  await store.persist(system);
  const target = new InMemorySyncTarget();
  const change = (at: number, record: JsonObject): SyncChange => ({ model: "Doc", uuid: "d", kind: "saved", version: hlc(at), record });
  await target.push([change(1, { uuid: "d", owner: "bob", secret: "s" })], system);
  const direct = new BackendAdapter({ backend: new PolicyBackend(store, policy), models: null, expose: ["Doc"], onError });
  const sync = new SyncTargetAdapter({ target, models: null, policy, onError });
  const ask = async (adapter: TransportAdapter, method: string, params: object, seen: (result: never) => unknown) => {
    const answer = await adapter.handle({ method, params } as never, ann);
    return answer.ok ? seen(answer.result as never) : answer.error!.code;
  };
  const plan = { model: "Doc", where: all().serialize(), order: [], paging: { start: 0 } };
  const mine = { uuid: "d", owner: "ann" };
  return {
    errors,
    read: [
      await ask(direct, "query", { plan }, (rows) => rows),
      await ask(sync, "pull", { cursor: null }, ({ changes }: SyncPullResult) => changes.map(({ record }) => record))
    ],
    write: [
      await ask(direct, "persist", { saves: [{ model: "Doc", record: mine }], removes: [] }, () => "taken"),
      await ask(sync, "push", { changes: [change(2, mine)] }, ({ rejected }: SyncPushResult) => rejected?.[0]?.code ?? "taken")
    ]
  };
}

/** Each with what the server says of it. */
const mistakes: Record<string, [policy: object, says: RegExp]> = {
  "an async write": [{ write: async () => false }, /AccessPolicy\.write answered a promise for "Doc"\. .*at once/],
  "a write that fails later": [{ write: () => Promise.reject(new Error("no such table")) }, /write answered a promise/],
  "an async read": [{ read: async () => eq("owner", "ann") }, /read answered a promise/],
  "a read without its return": [{ read: () => void eq("owner", "ann") }, /read answered undefined .*or null where all of the model/],
  "a read that says no": [{ read: () => false }, /read answered false/],
  "an async hide": [{ hide: async () => ["secret"] }, /hide answered a promise/],
  "a hide that names a field, not a list": [{ hide: () => "secret" }, /hide answered "secret" .*a list of field names/],
  "a hide that names a part of a field": [{ hide: () => ["other", "secret.key"] }, /hide answered "secret\.key" .*names of whole fields/]
};

describe("a rule that answers what can only be a mistake", () => {
  for (const [what, [policy, says]] of Object.entries(mistakes)) {
    it(`fails on the server, and lets nothing through: ${what}`, async () => {
      const { read, write, errors } = await served(policy as AccessPolicy);
      if (!("write" in policy)) expect(read).toEqual(["BACKEND_ERROR", "SYNC_ERROR"]);
      expect(write).toEqual(["BACKEND_ERROR", "SYNC_ERROR"]);
      expect(errors.length).toBeGreaterThanOrEqual(2);
      for (const error of errors) expect(error).toMatch(says);
    });
  }

  it("is told from one that answers loosely", async () => {
    const write = (_model: string, record: { owner: string }) => record.owner && 1;
    const loose = await served({ read: () => null, write, hide: () => new Set(["secret"]) } as never);
    expect([JSON.stringify(loose.read).includes("secret"), loose.write, loose.errors]).toEqual([false, ["taken", "taken"], []]);
    const none = await served({ write: () => undefined, hide: () => undefined } as never);
    expect([none.write, none.errors]).toEqual([["FORBIDDEN", "FORBIDDEN"], []]);
  });
});
