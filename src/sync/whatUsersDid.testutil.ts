/**
 * What the users of a random history did, kept beside it: each save and removal, and what the record was made from
 * that it was made on. The log can't say whether a record should be there: one that a replica brought back by
 * itself looks there like one a user made.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Backend } from "../core/Backend.js";
import type { SyncChange, SyncPushResult } from "../core/SyncTarget.js";
import { SYSTEM_CONTEXT, type JsonObject } from "../core/types.js";

interface Done {
  uuid: string;
  kind: "saved" | "removed";
  version: string;
  record: JsonObject;
  /** The field versions it left, with field-level sync. */
  fields: Record<string, string>;
  /** How it made a record that wasn't there, if it did. A `create()` is of a new record; a save may be of one its device doesn't know of. */
  made?: "create" | "save";
}

/** A row of a replica's outbox. */
interface Entry {
  uuid: string;
  change: SyncChange;
  insert?: string;
}

const data = (record: JsonObject): string => JSON.stringify(Object.entries(record).filter(([name, value]) => !name.startsWith("_") && value != null).sort());

/** The versions a stored record was made of. */
const versionsIn = (record: JsonObject | undefined): string[] => [...new Set([record?._version, ...Object.values((record?._fieldVersions ?? {}) as JsonObject)].filter((v) => typeof v === "string"))];

export class WhatUsersDid {
  private readonly acting = new AsyncLocalStorage<{ knowing: readonly string[] }>();
  private readonly pushing = new AsyncLocalStorage<readonly SyncChange[]>();
  private readonly done: Done[] = [];

  /** `based`: a save tells there whether it is of a record its device knows. */
  constructor(private readonly based = false) {}

  /** The rows of outboxes seen so far. */
  private readonly entries = new Set<string>();
  /** What each version was made from. */
  private readonly from = new Map<string, readonly string[]>();
  /** The versions the server stored, and those it refused, with the record each is of. */
  private readonly taken = new Map<string, string>();
  private readonly refused = new Map<string, string>();
  /** The versions a replica saved a user's record under again by itself, with that record's. */
  private readonly again = new Map<string, string>();
  /** What each record a replica stored was merged of, with field-level sync. */
  private readonly merged: Array<Set<string>> = [];
  /** When the server first had something of each version, by itself or as that of a field. */
  private readonly arrived = new Map<string, number>();

  /** What `fn` persists is a user's doing, who has seen the record as it is on the device, and the versions `knowing`. */
  acts<T>(fn: () => T, knowing: readonly string[] = []): T {
    return this.acting.run({ knowing }, fn);
  }

  /** A replica's local store, whose flushes are looked at. */
  watch<Store extends Backend>(store: Store): Store {
    let queued: Entry[] = [];
    return new Proxy(store, {
      get: (target, name) => {
        const own = Reflect.get(target, name) as unknown;
        if (typeof own !== "function") return own;
        if (name === "save") {
          return (...args: Parameters<Backend["save"]>) => {
            if (args[0] === "_outbox") queued.push(structuredClone(args[1]) as never);
            else if (args[1]._fieldVersions) this.merged.push(new Set(versionsIn(args[1])));
            return target.save(...args);
          };
        }
        if (name === "discardPending") return () => { queued = []; target.discardPending!(); };
        if (name === "persist") {
          return async (...args: Parameters<Backend["persist"]>) => {
            const entries = queued;
            queued = [];
            if (!entries.length) return target.persist(...args);
            const mine = target.takePending!()!;
            const uuids = entries.map(({ change }) => change.uuid);
            const rows = await target.query({ model: entries[0]!.change.model, where: { type: "in", property: "uuid", values: uuids }, order: [], paging: { start: 0 } }, SYSTEM_CONTEXT);
            target.restorePending!(mine);
            const result = await target.persist(...args);
            this.stored(entries, new Map(rows.map((row) => [String(row.uuid), row])));
            return result;
          };
        }
        return own.bind(target);
      }
    });
  }

  private stored(entries: readonly Entry[], before: Map<string, JsonObject>): void {
    const user = this.acting.getStore();
    for (const { uuid: entry, change, insert } of entries) {
      if (this.entries.has(entry)) continue; // an edit from before, whose copy of the record was brought up to date
      this.entries.add(entry);
      const { uuid, kind, version, record } = change;
      const stood = before.get(uuid);
      if (stood?._version === version) continue; // a save that changed nothing
      const made = kind === "saved" && (insert !== undefined || !stood || stood._deleted === true) ? (insert || this.based ? "create" : "save") : undefined;
      // Without the context: a user's save a conflict was opened over, or what the replica saved again by itself.
      const again = !user && kind === "saved" ? this.done.filter((each) => each.uuid === uuid && data(each.record) === data(record!)).pop() : undefined;
      this.from.set(version, [...versionsIn(stood), ...(user?.knowing ?? []), ...(again ? [again.version] : [])]);
      if (again) this.again.set(version, again.version);
      else this.done.push({ uuid, kind, version, record: record!, fields: change.fieldVersions ?? {}, ...(made ? { made } : {}) });
      before.set(uuid, record!);
    }
  }

  /** Run a push, whose changes the server may store under versions of its own. */
  async push(changes: readonly SyncChange[], send: () => Promise<SyncPushResult>): Promise<SyncPushResult> {
    const answer = await this.pushing.run(changes, send);
    for (const { uuid, code } of answer.rejected ?? []) if (code !== "STALE_BASE") this.refused.set(changes.find((change) => change.uuid === uuid)!.version, uuid);
    for (const merged of answer.merged ?? []) {
      const pushed = changes.find((change) => change.uuid === merged.uuid)!;
      if (merged.version !== pushed.version) this.from.set(merged.version, [pushed.version, ...(merged.base ? [merged.base] : [])]);
    }
    return answer;
  }

  /** The server stored these (called while it handles a push). */
  accepted(changes: readonly SyncChange[]): void {
    for (const change of changes) {
      this.taken.set(change.version, change.uuid);
      for (const each of [change.version, ...Object.values(change.fieldVersions ?? {})]) if (!this.arrived.has(each)) this.arrived.set(each, this.taken.size);
      if (this.from.has(change.version)) continue;
      const pushed = this.pushing.getStore()?.find((each) => each.uuid === change.uuid);
      if (pushed) this.from.set(change.version, [pushed.version]);
    }
  }

  /** Every version `version` was made from, directly or not. */
  private past(version: string): Set<string> {
    const past = new Set<string>();
    const next = [version];
    while (next.length) {
      for (const each of this.from.get(next.pop()!) ?? []) {
        if (past.has(each)) continue;
        past.add(each);
        next.push(each);
      }
    }
    return past;
  }

  /**
   * What is wrong with `record`, what everyone has of `uuid` at the end (`undefined`: nothing), by what was done to it:
   * - A record that is there is there by a save no removal knew of: one later than each of them, or of a record made
   *   anew that a removal was not of. And each value is of that save's record. (Two devices' creates of one uuid the
   *   server had both of before the removal are one record, with field-level sync: an edit of either that beats it
   *   brings back both.)
   * - One that isn't was removed since, or by someone who knew it. (Of a `create()` that can't be said: it gives way to
   *   a record that is there, and goes with that.)
   * `forgotten`: whether the server's log has dropped a removal, which then counts only for those who knew of what
   * it removed.
   */
  verdict(uuid: string, record: JsonObject | undefined, forgotten: (version: string) => boolean): string | null {
    // A refused change takes those before it along that never went on their own, or in another.
    const within = (versions: ReadonlyMap<string, string>) => new Set([...versions].filter(([, of]) => of === uuid).flatMap(([version]) => [version, ...this.past(version)]));
    const taken = within(this.taken);
    const refused = new Set([...within(this.refused)].filter((version) => !taken.has(version)));
    const mine = this.done.filter((each) => each.uuid === uuid && !refused.has(each.version));
    const saves = mine.filter(({ kind }) => kind === "saved");
    const removals = mine.filter(({ kind }) => kind === "removed").map((removal) => ({ ...removal, knew: this.past(removal.version) }));
    const known = new Map(saves.map((save) => [save, new Set([save.version, ...this.past(save.version)])]));
    const roots = new Map(saves.map((save) => [save, saves.filter((each) => each.made && known.get(save)!.has(each.version))]));
    const stands = (save: Done): boolean =>
      removals.every((removal) => {
        if (known.get(save)!.has(removal.version)) return true;
        if (removal.knew.has(save.version)) return false;
        return save.version > removal.version || forgotten(removal.version) || roots.get(save)!.some((root) => root.made === "create" && !removal.knew.has(root.version));
      });
    const standing = saves.filter(stands);
    if (!record) {
      const lost = saves.find((save) => !(this.based && save.made === "create") && removals.every((removal) => !removal.knew.has(save.version) && (removal.version < save.version || known.get(save)!.has(removal.version))));
      return lost ? `${uuid} is gone, though nobody removed what ${lost.version} saved` : null;
    }
    if (!standing.length) return `${uuid} is there, though all that was saved of it was removed`;
    for (const [field, value] of Object.entries(record)) {
      const by = saves.filter((save) => save.record[field] === value && (save.fields[field] ?? save.version) === save.version);
      if (!by.length) return `${uuid}.${field}=${String(value)} is nobody's`;
      const names = (version: string) => [version, ...[...this.again].filter(([, of]) => of === version).map(([each]) => each)];
      const when = (version: string) => Math.min(...names(version).map((each) => this.arrived.get(each) ?? Infinity));
      const byField = Object.keys(by[0]!.fields).length > 0;
      // An edit that beats every removal of `a`, of a record that `root` made and that was one with it by then: on the
      // server, before the removal got there, or on a device that hadn't heard of the removal.
      const isOne = (a: Done, root: Done, edit: Done) => {
        const [one, other] = [names(a.version), [...names(root.version), ...names(edit.version)]];
        return this.merged.some((versions) => one.some((each) => versions.has(each)) && other.some((each) => versions.has(each)));
      };
      const bringsBack = (edit: Done, root: Done, a: Done) =>
        removals.every((removal) => {
          if (!removal.knew.has(a.version)) return true;
          if (names(edit.version).every((version) => version < removal.version)) return false;
          return root.made === "save" || when(removal.version) >= Math.min(when(root.version), when(edit.version)) || isOne(a, root, edit);
        });
      const sameRecord = (a: Done, b: Done) => a === b || roots.get(b)!.some((root) => roots.get(a)!.includes(root) || (byField && bringsBack(b, root, a)));
      // A server that merges an edit with what it missed takes it into whatever record is there by then.
      const unseen = (save: Done) => this.based && !removals.some((removal) => removal.knew.has(save.version));
      if (!by.some((save) => unseen(save) || standing.some((each) => sameRecord(save, each)))) return `${uuid}.${field}=${String(value)} is of a record that was removed`;
    }
    return null;
  }
}
