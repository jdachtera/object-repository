/**
 * An access policy while a field is being renamed: for as long as the compatibility window is open the old field holds the
 * value, and the new one a copy that an older build doesn't keep. The rules name the new field, so the policy has to know of
 * the window wherever its server's manager is defined, over it or over the store beneath, and as soon as it is defined.
 */
import { describe, expect, it } from "vitest";
import { onEveryEngine, useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { HooksBackend } from "./decorators/HooksBackend.js";
import { multiWriteBackend } from "./decorators/MultiWriteBackend.js";
import { observe } from "./decorators/ObservabilityBackend.js";
import { PolicyBackend, type AccessPolicy } from "./decorators/PolicyBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { text } from "../properties/factories.js";
import { eq } from "../expressions/index.js";
import type { Backend, ChangeEvent } from "../core/Backend.js";
import type { WireRequest } from "../core/Transport.js";
import { SYSTEM_CONTEXT as system, type Context, type JsonObject } from "../core/types.js";

const engines = useEngines("prw_");
withD1(engines);
withReplicaSet(engines);

const model = "prw_note";
const as = (name: string): Context => ({ identity: { id: name } });
const policy: AccessPolicy = {
  read: (_model, ctx) => (ctx === system ? null : eq("owner", ctx.identity!.id)),
  write: (_model, record, ctx) => ctx === system || record.owner === ctx.identity!.id,
  hide: (_model, ctx) => (ctx === system ? null : ["phone"])
};
const define = (backend: Backend) => {
  const orm = new RepositoryManager({ backend });
  orm.define({
    name: model,
    properties: {
      title: text(),
      owner: text(),
      user: text({ mirrors: "owner", deprecatedSince: 2 }),
      phone: text(),
      tel: text({ mirrors: "phone", deprecatedSince: 2 })
    }
  });
  return orm;
};
/** The second was handed over, and got another number, by an older build: it writes the old fields alone. */
const RECORDS: JsonObject[] = [
  { uuid: "1", title: "ann's", owner: "ann", user: "ann", phone: "555-1", tel: "555-1" },
  { uuid: "2", title: "bob's by now", owner: "ann", user: "bob", phone: "555-2", tel: "555-3" }
];
const everything = { model, where: { type: "all" as const }, order: [], paging: { start: 0 } };

/** By where the manager is defined: what it is over, given the store and the policy. */
const stacks: Record<string, (store: Backend) => { managed: Backend; secured: PolicyBackend }> = {
  "over the policy": (store) => {
    const secured = new PolicyBackend(store, policy);
    return { managed: secured, secured };
  },
  "over the store beneath": (store) => ({ managed: store, secured: new PolicyBackend(store, policy) }),
  "over another layer on the store": (store) => ({
    managed: observe(store),
    secured: new PolicyBackend(new HooksBackend(store, { beforeSave() {} }), policy)
  }),
  "over the two stores beneath": (store) => {
    const both = multiWriteBackend({ primary: store, secondaries: [new InMemoryBackend()] });
    return { managed: both, secured: new PolicyBackend(both, policy) };
  }
};

for (const [where, stack] of Object.entries(stacks)) {
  onEveryEngine(engines, `a policy goes by the old field while a rename's window is open: a manager ${where}`, async (store) => {
    const { managed, secured } = stack(store);
    const orm = define(managed);
    await orm.ready();
    const adapter = new BackendAdapter({ backend: secured, models: orm });
    const heard: Array<[string, ChangeEvent]> = [];
    for (const name of ["ann", "bob"]) adapter.subscribe((event) => heard.push([name, event]), as(name), false);
    for (const record of RECORDS) store.save(model, { ...record }, system);
    await store.persist(system);
    const send = async (request: Pick<WireRequest, "method" | "params">, name: string) => {
      const { ok, result, error } = await adapter.handle(request as WireRequest, as(name));
      return ok ? result : error!.code;
    };
    const query = (name: string) => send({ method: "query", params: { plan: everything } } as never, name);
    const persist = (record: JsonObject, name: string) =>
      send({ method: "persist", params: { saves: [{ model, record }], removes: [] } } as never, name);
    const told = [
      await query("ann"),
      await query("bob"),
      await send({ method: "count", params: { plan: { ...everything, where: eq("tel", "555-3").serialize() } } } as never, "bob"),
      await persist({ uuid: "2", title: "ann's again", owner: "ann", user: "ann" }, "ann"),
      await persist({ uuid: "1", title: "renamed", owner: "ann", user: "ann" }, "ann"),
      await persist({ uuid: "1", title: "t", owner: "ann", user: "ann", tel: "1" }, "ann"),
      heard.map(([name, { uuid }]) => `${name} hears of ${uuid}`)
    ];
    expect(JSON.stringify([told, heard])).not.toContain("555");
    const only = (uuid: string) => [expect.objectContaining({ uuid })];
    expect(told.slice(0, 4)).toEqual([only("1"), only("2"), "FORBIDDEN", "FORBIDDEN"]);
    expect(told.slice(5)).toEqual(["FORBIDDEN", ["ann hears of 1", "bob hears of 2", "ann hears of 1"]]);
    const stored = await store.query({ ...everything, order: [{ property: "uuid", descending: false }] }, system);
    expect(stored).toMatchObject([{ title: "renamed", tel: "555-1" }, { user: "bob", tel: "555-3" }]);
    return told;
  });
}

describe("a server that is asked before its manager has read the journal", () => {
  for (const where of ["over the policy", "over the store beneath"]) {
    it(`hides the old field, and reads by it: a manager ${where}`, async () => {
      const store = new InMemoryBackend();
      const { managed, secured } = stacks[where]!(store);
      for (const record of RECORDS) store.save(model, { ...record }, system);
      await store.persist(system);
      const orm = define(managed);
      expect(await secured.query(everything, as("ann"))).toEqual([{ uuid: "1", title: "ann's", owner: "ann", user: "ann" }]);
      await orm.ready();
    });
  }
});
