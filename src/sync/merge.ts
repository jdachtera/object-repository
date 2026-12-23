/**
 * What a change makes of a record, for both ends: a replica applies it to its copy (`SyncBackend`), a server
 * asks what the changes in its log come to (`standingChange`), to judge a record by that.
 */
import type { ConflictPolicy, SyncChange } from "../core/SyncTarget.ts";
import type { JsonObject, JsonValue } from "../core/types.ts";
import { FIELD_VERSIONS_FIELD, RESERVED_RECORD_FIELDS as RESERVED, TOMBSTONE_FIELD, VERSION_FIELD } from "../core/types.ts";
import { isDerivedName, withoutDerived } from "../repository/derived.ts";

/** Last-write-wins by HLC version — the default conflict policy (ARCHITECTURE.md §9). */
export const lastWriteWins: ConflictPolicy = (local, remote) =>
  remote.version > local.version ? remote : local;

export const isTombstone = (record: JsonObject | null | undefined): boolean => record?.[TOMBSTONE_FIELD] === true;
export const isLive = (record: JsonObject | null | undefined): boolean => record != null && !isTombstone(record);
/** Whether a stored field is the application's: not the uuid, nor what a layer below keeps for itself. */
export const isData = (name: string): boolean => name !== "uuid" && !RESERVED.has(name) && !isDerivedName(name);
export const versionOf = (record: JsonObject | undefined): string | undefined =>
  typeof record?.[VERSION_FIELD] === "string" ? record[VERSION_FIELD] : undefined;

/** Whether a record, or its field versions, has this field. The name is another device's choice, and every object answers to `toString`. */
export const hasField = (fields: object, name: string): boolean => Object.prototype.hasOwnProperty.call(fields, name);

/** A record's value, or its version, of a field: its own. */
export const fieldOf = <T>(fields: Readonly<Record<string, T>>, name: string): T | undefined =>
  hasField(fields, name) ? fields[name] : undefined;

/** The field versions a record is stored with; none if it has none. */
export function versionsOf(record: JsonObject): Record<string, string> {
  const stored = record[FIELD_VERSIONS_FIELD];
  return stored && typeof stored === "object" && !Array.isArray(stored) ? (stored as Record<string, string>) : {};
}

/** A received change's record as it is stored: under the change's version, and without another store's `__` fields. */
export function received(change: SyncChange): JsonObject {
  return {
    ...withoutDerived(change.record!),
    [VERSION_FIELD]: change.version,
    ...(change.fieldVersions ? { [FIELD_VERSIONS_FIELD]: change.fieldVersions } : {})
  };
}

/**
 * What `incoming` makes of the record that stands as `local`: the record as it is then stored (a removal's is a
 * tombstone), `null` where it goes without a trace, or `undefined` where `local` stays as it is.
 *
 * `fieldLevel`: when both sides carry per-field versions and neither is a tombstone, the higher-versioned value
 * per field is kept, so concurrent edits to different fields both survive. A missing side (new record), a
 * tombstone, or a non-field-level peer falls through to whole-record LWW (`conflict`).
 */
export function applyChange(local: JsonObject | undefined, incoming: SyncChange, fieldLevel: boolean, conflict: ConflictPolicy): JsonObject | null | undefined {
  const byField = fieldLevel && incoming.kind === "saved" && incoming.record && incoming.fieldVersions;
  if (byField && isLive(local) && local![FIELD_VERSIONS_FIELD]) return mergeByField(local!, incoming) ?? undefined;
  if (local) {
    const localChange: SyncChange = { model: incoming.model, uuid: incoming.uuid, kind: "saved", record: local, version: versionOf(local) ?? "" };
    if (conflict(localChange, incoming) !== incoming) return undefined; // local wins
  }
  // A versionless removal of an older peer carries no record: a hard delete. All others are stored with their
  // version, so future conflicts compare correctly.
  if (incoming.record) return received(incoming);
  return incoming.kind === "removed" ? null : undefined;
}

/**
 * Whether `next` is an edit that brings a removed record back: made without knowing of the removal here, and later
 * than it. Its fields may have newer values in changes from before the removal, which count again then.
 */
export const revives = (local: JsonObject | undefined, next: JsonObject | null): boolean =>
  isLive(next) && isTombstone(local) && (versionsOf(next!)[TOMBSTONE_FIELD] ?? "") < (versionOf(local) ?? "");

/** What a map of records is keyed by. */
export const recordKey = ({ model, uuid }: Pick<SyncChange, "model" | "uuid">): string => `${model}\u0000${uuid}`;

/** These changes by the record they are of (`recordKey`), each record's in the order given. */
export function byRecord(changes: Iterable<SyncChange>): Map<string, SyncChange[]> {
  const out = new Map<string, SyncChange[]>();
  for (const change of changes) {
    const others = out.get(recordKey(change));
    if (others) others.push(change);
    else out.set(recordKey(change), [change]);
  }
  return out;
}

/**
 * The change one record stands at by all of these changes of it (in the log's order), merged as a field-level
 * replica that pulls them merges them; `null` for none.
 */
export function standingChange(changes: readonly SyncChange[]): SyncChange | null {
  if (changes.length < 2) return changes[0] ?? null;
  let record: JsonObject | undefined;
  for (let again = true; again; ) {
    again = false;
    for (const change of changes) {
      // A removal that came without its tombstone still has its version here.
      const whole = change.kind === "removed" ? { ...change, record: { uuid: change.uuid, [TOMBSTONE_FIELD]: true } } : change;
      const next = applyChange(record, whole, true, lastWriteWins);
      if (!next) continue;
      again ||= revives(record, next);
      record = next;
    }
  }
  return record ? changeOf(changes[0]!, record) : null;
}

/** `record`, as `applyChange` made it, as a change of the record `named`. */
export function changeOf({ model, uuid }: Pick<SyncChange, "model" | "uuid">, record: JsonObject): SyncChange {
  const fieldVersions = record[FIELD_VERSIONS_FIELD] as Record<string, string> | undefined;
  return { model, uuid, kind: isTombstone(record) ? "removed" : "saved", record, version: versionOf(record)!, ...(fieldVersions ? { fieldVersions } : {}) };
}

/**
 * Merge a received change into a record field-by-field: for every data field on either side, keep the value
 * from whichever side has the higher per-field HLC version (deterministic — HLC strings embed a nodeId,
 * so every replica picks the same winner). Reserved fields are recomputed (`_version` = the highest of both
 * sides, merged `_fieldVersions`). A record made again after its removal has that removal's version among its
 * field versions, under a name no field has: a field from before it is gone, whichever order the changes
 * arrive in. Returns the merged record, or `null` when it is identical to `local` (nothing to apply — avoids a
 * redundant write and re-sync).
 */
function mergeByField(local: JsonObject, change: SyncChange): JsonObject | null {
  const incoming = change.record!;
  const localFv = versionsOf(local);
  const incomingFv = change.fieldVersions!;
  const merged: Array<[string, JsonValue]> = [["uuid", local.uuid!]];
  const mergedFv: Array<[string, string]> = [];
  // A field neither record holds any more counts by its version: older changes must not bring it back.
  const fields = new Set([local, incoming, localFv, incomingFv].flatMap((side) => Object.keys(side)).filter(isData));
  const versionIn = (versions: Record<string, string>, field: string): string => fieldOf(versions, field) ?? "";
  const localRemoval = versionIn(localFv, TOMBSTONE_FIELD);
  const incomingRemoval = versionIn(incomingFv, TOMBSTONE_FIELD);
  const localVersion = versionOf(local) ?? "";
  // A change that sets no field still counts against a removal.
  let changedFromLocal = incomingRemoval > localRemoval || change.version > localVersion;
  if (localRemoval || incomingRemoval) mergedFv.push([TOMBSTONE_FIELD, incomingRemoval > localRemoval ? incomingRemoval : localRemoval]);
  for (const field of fields) {
    const lv = versionIn(localFv, field);
    const iv = versionIn(incomingFv, field);
    if (iv < localRemoval && lv < incomingRemoval) continue; // gone on both sides
    const takeIncoming = lv < incomingRemoval || (iv > lv && !(iv < localRemoval));
    if (takeIncoming) changedFromLocal = true;
    const winner = takeIncoming ? incoming : local;
    if (hasField(winner, field)) merged.push([field, winner[field]!]);
    const winnerV = takeIncoming ? iv : lv;
    if (winnerV) mergedFv.push([field, winnerV]);
  }
  if (!changedFromLocal) return null; // local already dominates every field
  // `fromEntries` defines each as the object's own, where assigning one named `__proto__` would set its prototype.
  merged.push([FIELD_VERSIONS_FIELD, Object.fromEntries(mergedFv)]);
  merged.push([VERSION_FIELD, change.version > localVersion ? change.version : localVersion]);
  return Object.fromEntries(merged);
}
