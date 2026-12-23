/** The merge by field that every end does, with names it didn't choose. */
import { describe, expect, it } from "vitest";
import type { SyncChange } from "../core/SyncTarget.js";
import type { JsonObject } from "../core/types.js";
import { applyChange, lastWriteWins } from "./merge.js";

const v = (at: number, node = "t"): string => `${String(1_700_000_000_000 + at).padStart(15, "0")}:000000:${node}`;
const save = (at: number, values: JsonObject, versions?: Record<string, number | string>, node?: string): SyncChange => {
  const stamp = (set: number | string): string => (typeof set === "string" ? set : v(set, node));
  const fieldVersions = versions && Object.fromEntries(Object.entries(versions).map(([field, set]) => [field, stamp(set)]));
  const record = { uuid: "n", ...values, _version: v(at, node), ...(fieldVersions ? { _fieldVersions: fieldVersions } : {}) };
  return { model: "Note", uuid: "n", kind: "saved", version: v(at, node), record, ...(fieldVersions ? { fieldVersions } : {}) };
};

describe("a merge by field", () => {
  const names = ["toString", "constructor", "__proto__", "valueOf"];
  it.each(names)("of versions that name %s has the values the records have, and none besides", (name) => {
    const named = <T,>(value: T): Record<string, T> => Object.fromEntries([[name, value]]);
    const peer = save(2, { title: "peer" }, { title: 2 });
    const odd = { ...peer, fieldVersions: { ...peer.fieldVersions, ...named(v(2)) } };
    const merged = applyChange(save(1, { title: "mine", body: "b" }, { title: 1, body: 1 }).record, odd, true, lastWriteWins)!;
    const again = applyChange(merged, save(3, { title: "later" }, { title: 3 }), true, lastWriteWins)!;
    expect(Object.keys(again).sort()).toEqual(["_fieldVersions", "_version", "body", "title", "uuid"]);
    expect(structuredClone(again)).toEqual(again); // what IndexedDB does with it
    expect(Object.getPrototypeOf(again)).toBe(Object.prototype);
    expect(Object.entries(again._fieldVersions as object)).toContainEqual([name, v(2)]);
    // A field that is called so is one as any other.
    const own = save(4, named("Ferrari"), named(4));
    const both = applyChange(again, own, true, lastWriteWins)!;
    expect(Object.entries(both)).toContainEqual([name, "Ferrari"]);
    expect(applyChange(both, own, true, lastWriteWins)).toBeUndefined();
  });
});
