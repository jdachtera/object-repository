/**
 * A decorator must forward the whole `SchemaAwareBackend` contract, and must not claim a capability its
 * inner backend lacks.
 *
 * Without `registerModel`'s `fields` argument, a SQL store behind the decorator provisions a
 * `(uuid, _extra)` table with no typed columns and no indexes (`rawQuery.test.ts` checks the same for
 * `PolicyBackend`).
 */
import { describe, it, expect } from "vitest";
import { HooksBackend } from "./decorators/HooksBackend.js";
import { PolicyBackend } from "./decorators/PolicyBackend.js";
import { multiWriteBackend } from "./decorators/MultiWriteBackend.js";
import { SyncBackend } from "../sync/SyncBackend.js";
import { InMemoryBackend } from "./memory/InMemoryBackend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { all } from "../expressions/index.js";
import { ProvisionWarning, isProvisionWarning } from "../core/Backend.js";
import type { Backend, FieldSpec, IndexSpec, SchemaAwareBackend } from "../core/Backend.js";
import type { SyncTarget } from "../core/SyncTarget.js";

interface Registration {
  model: string;
  indexes: IndexSpec[];
  fields?: FieldSpec[];
}

/** An in-memory store that also records exactly what `registerModel` was handed. */
class RecordingBackend extends InMemoryBackend implements SchemaAwareBackend {
  readonly registrations: Registration[] = [];
  registerModel(model: string, indexes: IndexSpec[], fields?: FieldSpec[]): void {
    this.registrations.push({ model, indexes, fields });
  }
}

const FIELDS: FieldSpec[] = [
  { name: "name", type: "text" },
  { name: "age", type: "integer" }
];
const INDEXES: IndexSpec[] = [{ name: "by_name", fields: [{ path: "name" }] }];

const idleTarget: SyncTarget = {
  pull: async () => ({ changes: [], cursor: "0" }),
  push: async () => ({ acknowledged: [], conflicts: [] })
};

describe("decorators forward the schema contract", () => {
  it("HooksBackend passes `fields` through to the inner store", () => {
    const inner = new RecordingBackend();
    new HooksBackend(inner, {}).registerModel("User", INDEXES, FIELDS);

    expect(inner.registrations).toEqual([{ model: "User", indexes: INDEXES, fields: FIELDS }]);
  });

  it("SyncBackend passes `fields` through to the local store", () => {
    const inner = new RecordingBackend();
    const sync = new SyncBackend({ local: inner, remote: idleTarget });
    inner.registrations.length = 0; // drop the constructor's own `_outbox` registration
    sync.registerModel("User", INDEXES, FIELDS);

    expect(inner.registrations).toEqual([{ model: "User", indexes: INDEXES, fields: FIELDS }]);
  });
});

describe("a multi-write backend reports what each store has to say about a model", () => {
  /** A store whose registration ends with `error`, a while after the others'. */
  class Reporting extends InMemoryBackend implements SchemaAwareBackend {
    constructor(private readonly error?: Error, private readonly after = 0) {
      super();
    }
    async registerModel(): Promise<void> {
      await new Promise((resolve) => setTimeout(resolve, this.after));
      if (this.error) throw this.error;
    }
  }
  const register = (...[primary, ...secondaries]: Reporting[]) =>
    (multiWriteBackend({ primary: primary!, secondaries }) as unknown as SchemaAwareBackend).registerModel("User", INDEXES, FIELDS);

  it("fails with the store that couldn't provision it, whatever another warns of", async () => {
    const warning = new Reporting(new ProvisionWarning("User", "an old index"));
    const failing = new Reporting(new Error("no connection"), 5);
    await expect(register(warning, failing)).rejects.toThrow("no connection");
    await expect(register(failing, warning)).rejects.toThrow("no connection");
  });

  it("passes on every store's warning", async () => {
    const first = new Reporting(new ProvisionWarning("User", "an old index here"));
    const second = new Reporting(new ProvisionWarning("User", "an old index there"), 5);
    const error: unknown = await Promise.resolve(register(first, new Reporting(), second)).catch((e: unknown) => e);
    expect(isProvisionWarning(error)).toBe(true);
    expect((error as Error).message).toBe("an old index here\nan old index there");
  });
});

describe("decorators report capabilities honestly", () => {
  it("PolicyBackend still enforces its read policy", async () => {
    const inner = new InMemoryBackend();
    const policy = new PolicyBackend(inner, { read: () => null });
    policy.save("Note", { uuid: "n1", title: "t" }, SYSTEM_CONTEXT);
    await policy.persist(SYSTEM_CONTEXT);
    const plan = { model: "Note", where: all().serialize(), order: [], paging: { start: 0 } };
    expect(await policy.queryUuids(plan, SYSTEM_CONTEXT)).toEqual(["n1"]);
  });
});
