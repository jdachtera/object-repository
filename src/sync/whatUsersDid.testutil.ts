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

/** What is known of one record. A version is one change's of that alone: a device may have given another record the same. */
class Known {
  readonly done: Done[] = [];
  /** What each version was made from. */
  readonly from = new Map<string, readonly string[]>();
  /** The versions the server stored, those it refused, and those a push carried whose answer its device never got. */
  readonly taken = new Set<string>();
  readonly refused = new Set<string>();
  readonly unanswered = new Set<string>();
  /** The versions a replica saved a user's record under again by itself, with that record's. */
  readonly again = new Map<string, string>();
  /** When the server first had something of each version, by itself or as that of a field. */
  readonly arrived = new Map<string, number>();

  /** Every version `version` was made from, directly or not. */
  past(version: string): Set<string> {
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

  /** These versions, and all they were made from. */
  within(versions: Iterable<string>): Set<string> {
    return new Set([...versions].flatMap((version) => [version, ...this.past(version)]));
  }

  arrives({ version, fieldVersions }: SyncChange, at: number): void {
    for (const each of [version, ...Object.values(fieldVersions ?? {})]) if (!this.arrived.has(each)) this.arrived.set(each, at);
  }
}

const data = (record: JsonObject): string => JSON.stringify(Object.entries(record).filter(([name, value]) => !name.startsWith("_") && value != null).sort());

/** The device a version is of. */
const nodeOf = (version: string): string => version.split(":").slice(2).join(":").split("~")[0]!;

/** The versions a stored record was made of. */
const versionsIn = (record: JsonObject | undefined): string[] => [...new Set([record?._version, ...Object.values((record?._fieldVersions ?? {}) as JsonObject)].filter((v) => typeof v === "string"))];

// (One of each for all histories: every storage there is costs each promise some time, for good.)
const acting = new AsyncLocalStorage<{ knowing: readonly string[] }>();
const pushing = new AsyncLocalStorage<readonly SyncChange[]>();

export class WhatUsersDid {
  private readonly records = new Map<string, Known>();
  /** The rows of outboxes seen so far. */
  private readonly entries = new Set<string>();
  /** How many changes the server has stored. */
  private stored = 0;

  /** `based`: a save tells there whether it is of a record its device knows. */
  constructor(private readonly based = false) {}

  private known(uuid: string): Known {
    const known = this.records.get(uuid) ?? new Known();
    this.records.set(uuid, known);
    return known;
  }

  /** What `fn` persists is a user's doing, who has seen the record as it is on the device, and the versions `knowing`. */
  acts<T>(fn: () => T, knowing: readonly string[] = []): T {
    return acting.run({ knowing }, fn);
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
            this.flushed(entries, new Map(rows.map((row) => [String(row.uuid), row])));
            return result;
          };
        }
        return own.bind(target);
      }
    });
  }

  private flushed(entries: readonly Entry[], before: Map<string, JsonObject>): void {
    const user = acting.getStore();
    for (const { uuid: entry, change, insert } of entries) {
      if (this.entries.has(entry)) continue; // an edit from before, whose copy of the record was brought up to date
      this.entries.add(entry);
      const { uuid, kind, version, record } = change;
      const known = this.known(uuid);
      const stood = before.get(uuid);
      if (stood?._version === version) continue; // a save that changed nothing
      const made = kind === "saved" && (insert !== undefined || !stood || stood._deleted === true) ? (insert || this.based ? "create" : "save") : undefined;
      // Without the context: a user's save a conflict was opened over, or what the replica saved again by itself (in place
      // of a user's, or of all there is of a record it was told the server has forgotten).
      const isAgain = (each: Done): boolean => each.kind === "saved" && nodeOf(each.version) === nodeOf(version) && data(each.record) === data(record!);
      const again = !user && kind === "saved" ? known.done.filter(isAgain).pop() : undefined;
      known.from.set(version, [...versionsIn(stood), ...(user?.knowing ?? []), ...(again ? [again.version] : [])]);
      if (again) known.again.set(version, again.version);
      else if (user || !version.includes("~")) known.done.push({ kind, version, record: record!, fields: change.fieldVersions ?? {}, ...(made ? { made } : {}) });
      before.set(uuid, record!);
    }
  }

  /** Run a push, whose changes the server may store under versions of its own. */
  async push(changes: readonly SyncChange[], send: () => Promise<SyncPushResult>): Promise<SyncPushResult> {
    const from = this.stored;
    const answer = await pushing.run(changes, send);
    // One that says nothing new isn't stored, and the server has it all the same.
    for (const uuid of answer.acknowledged) this.known(uuid).arrives(changes.find((change) => change.uuid === uuid)!, from);
    for (const { uuid, code } of answer.rejected ?? []) if (code !== "STALE_BASE") this.known(uuid).refused.add(changes.find((change) => change.uuid === uuid)!.version);
    for (const merged of answer.merged ?? []) {
      const pushed = changes.find((change) => change.uuid === merged.uuid)!;
      if (merged.version !== pushed.version) this.known(merged.uuid).from.set(merged.version, [pushed.version, ...(merged.base ? [merged.base] : [])]);
    }
    return answer;
  }

  /** The device that pushed these didn't get the answer. */
  lost(changes: readonly SyncChange[]): void {
    for (const { uuid, version } of changes) this.known(uuid).unanswered.add(version);
  }

  /** The server stored these (called while it handles a push). */
  accepted(changes: readonly SyncChange[]): void {
    for (const change of changes) {
      const known = this.known(change.uuid);
      known.taken.add(change.version);
      known.arrives(change, ++this.stored);
      if (known.from.has(change.version)) continue;
      const pushed = pushing.getStore()?.find((each) => each.uuid === change.uuid);
      if (pushed) known.from.set(change.version, [pushed.version]);
    }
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
   * it removed. One who pushed that and got no answer can't tell whether it did, and pushes it again.
   */
  verdict(uuid: string, record: JsonObject | undefined, forgotten: (version: string) => boolean): string | null {
    const of = this.known(uuid);
    // A refused change takes those before it along that never went on their own, or in another.
    const taken = of.within(of.taken);
    const refused = new Set([...of.within(of.refused)].filter((version) => !taken.has(version)));
    const mine = of.done.filter((each) => !refused.has(each.version));
    const saves = mine.filter(({ kind }) => kind === "saved");
    const removals = mine.filter(({ kind }) => kind === "removed").map((removal) => ({ ...removal, knew: of.past(removal.version) }));
    const doubted = of.within(of.unanswered);
    const isUndone = (removal: Done, save: Done): boolean => forgotten(removal.version) && doubted.has(save.version);
    const known = new Map(saves.map((save) => [save, of.within([save.version])]));
    const roots = new Map(saves.map((save) => [save, saves.filter((each) => each.made && known.get(save)!.has(each.version))]));
    const stands = (save: Done): boolean =>
      removals.every((removal) => {
        if (known.get(save)!.has(removal.version)) return true;
        if (removal.knew.has(save.version)) return isUndone(removal, save);
        return save.version > removal.version || forgotten(removal.version) || roots.get(save)!.some((root) => root.made === "create" && !removal.knew.has(root.version));
      });
    const standing = saves.filter(stands);
    const arrivals = [...of.arrived].map(([version, at]) => [of.within([version]), at] as const);
    if (!record) {
      const lost = saves.find((save) => !(this.based && save.made === "create") && removals.every((removal) => !removal.knew.has(save.version) && (removal.version < save.version || known.get(save)!.has(removal.version))));
      return lost ? `${uuid} is gone, though nobody removed what ${lost.version} saved` : null;
    }
    if (!standing.length) return `${uuid} is there, though all that was saved of it was removed`;
    for (const [field, value] of Object.entries(record)) {
      const by = saves.filter((save) => save.record[field] === value && (save.fields[field] ?? save.version) === save.version);
      if (!by.length) return `${uuid}.${field}=${String(value)} is nobody's`;
      const names = (version: string) => [version, ...[...of.again].filter(([, first]) => first === version).map(([each]) => each)];
      // When the server first had what a version is, or something made from it.
      const when = (version: string) => Math.min(...arrivals.filter(([holds]) => names(version).some((each) => holds.has(each))).map(([, at]) => at));
      const byField = Object.keys(by[0]!.fields).length > 0;
      // Whether the device of what `root` made can't tell if the server had it before the removal: one it pushed before
      // that was made, and got no answer for.
      const isDoubted = (root: Done, removal: Done) => [...of.unanswered].some((version) => version < removal.version && of.within([version]).has(root.version));
      // An edit that beats every removal of `a`, of a record that `root` made and that was one with it by then: on the
      // server, before the removal got there.
      const bringsBack = (edit: Done, root: Done, a: Done) =>
        removals.every((removal) => {
          if (!removal.knew.has(a.version) || isUndone(removal, edit)) return true;
          if (names(edit.version).every((version) => version < removal.version)) return false;
          return root.made === "save" || isDoubted(root, removal) || when(removal.version) >= Math.min(when(root.version), when(edit.version));
        });
      const sameRecord = (a: Done, b: Done) => a === b || roots.get(b)!.some((root) => roots.get(a)!.includes(root) || (byField && bringsBack(b, root, a)));
      // A server that merges an edit with what it missed takes it into whatever record is there by then.
      const unseen = (save: Done) => this.based && !removals.some((removal) => removal.knew.has(save.version));
      if (!by.some((save) => unseen(save) || standing.some((each) => sameRecord(save, each)))) return `${uuid}.${field}=${String(value)} is of a record that was removed`;
    }
    return null;
  }
}
