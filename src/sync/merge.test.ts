/** What a log's changes of one record come to, and the merge by field that every end does with names it didn't choose. */
import { describe, expect, it } from "vitest";
import type { SyncChange } from "../core/SyncTarget.js";
import type { JsonObject } from "../core/types.js";
import { applyChange, lastWriteWins, LoggedRecord, revives, standingChange } from "./merge.js";

const v = (at: number, node = "t"): string => `${String(1_700_000_000_000 + at).padStart(15, "0")}:000000:${node}`;
const removal = (at: number, node?: string): SyncChange => ({
  model: "Note", uuid: "n", kind: "removed", version: v(at, node), record: { uuid: "n", _version: v(at, node), _deleted: true }
});
const save = (at: number, values: JsonObject, versions?: Record<string, number | string>, node?: string): SyncChange => {
  const stamp = (set: number | string): string => (typeof set === "string" ? set : v(set, node));
  const fieldVersions = versions && Object.fromEntries(Object.entries(versions).map(([field, set]) => [field, stamp(set)]));
  const record = { uuid: "n", ...values, _version: v(at, node), ...(fieldVersions ? { _fieldVersions: fieldVersions } : {}) };
  return { model: "Note", uuid: "n", kind: "saved", version: v(at, node), record, ...(fieldVersions ? { fieldVersions } : {}) };
};

/** What a replica holds that pulls these, and all of them again whenever one brings a removed record back. */
function pulled(changes: readonly SyncChange[]): JsonObject | undefined {
  let record: JsonObject | undefined;
  for (let again = true; again; ) {
    again = false;
    for (const change of changes) {
      const next = applyChange(record, change, true, lastWriteWins);
      if (!next) continue;
      again ||= revives(record, next);
      record = next;
    }
  }
  return record;
}

describe("what a log has of a record", () => {
  it("comes to what a replica makes of it that pulls it, whatever was removed, brought back and made again", () => {
    let state = 7;
    const random = (n: number): number => (state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0) % 65_536 % n;
    let revived = 0;
    for (let round = 0; round < 4_000; round++) {
      const byField = round % 4 !== 0;
      const log: SyncChange[] = [];
      const running = new LoggedRecord();
      for (let i = 0; i < 1 + random(12); i++) {
        const at = i * 3 + random(24); // devices sync late
        const node = `d${i}`; // no two changes have one version
        const stands = running.standing && { ...running.standing };
        const latest = log.reduce((a, b) => (b.version > a ? b.version : a), "");
        let change: SyncChange;
        if (random(3) === 0) change = removal(at, node);
        else {
          const names = ["title", "body", "tag"].filter(() => random(2) === 0);
          const versions: Record<string, number | string> = Object.fromEntries(names.map((name) => [name, at - random(4)]));
          if (stands?.kind === "removed" && random(2) === 0) versions._deleted = stands.version;
          const values = Object.fromEntries(names.filter(() => random(6) > 0).map((name) => [name, `${name}${at}.${i}`]));
          change = save(at, values, byField ? versions : undefined, node);
        }
        // Whole, or a removal: taken where it is the latest.
        if (!change.fieldVersions && change.version <= latest) continue;
        // Asked about a change first, which is then taken, or another, or none.
        const before = structuredClone(running.standing);
        const covers = running.covers(change);
        const made = structuredClone(running.made(change));
        expect(running.standing).toEqual(before);
        if (random(2)) running.made(save(at + 1, { title: "refused" }, { title: at + 1, _deleted: at }, "no"));
        running.add(change);
        log.push(change);
        if (change.kind === "saved") expect(running.saved!.record).toEqual(made);
        if (covers) expect(running.standing).toEqual(before);
        if (stands?.kind === "removed" && running.standing!.kind === "saved") revived++;
        const standing = pulled(log);
        expect(running.standing!.record, JSON.stringify(log)).toEqual(standing);
        expect(standingChange(running.parts())).toEqual(running.standing);
      }
    }
    expect(revived).toBeGreaterThan(500);
  });

  it("has the values of the change that brings it back, where that repeats versions from before", () => {
    const [before, back] = [save(3, { title: "t3", body: "b1" }, { title: 3, body: 1 }), save(9, { title: "again" }, { title: 3, tag: 9 })];
    const log = [before, removal(5), back];
    expect(standingChange(log)!.record).toMatchObject({ title: "again", body: "b1" });
    expect(standingChange(log)!.record).toEqual(pulled(log));
    expect(standingChange([before, save(9, { title: "same version" }, { title: 3 })])!.record!.title).toBe("t3");
  });

  it("takes a removal that came without its tombstone, and one before the save it removes", () => {
    const { record: _record, ...bare } = removal(5);
    expect(standingChange([save(1, { title: "t" }, { title: 1 }), bare])).toEqual(removal(5));
    expect(standingChange([bare, save(1, { title: "t" }, { title: 1 })])).toEqual(removal(5));
    expect(standingChange([])).toBeNull();
  });
});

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
