/**
 * What a change makes of a record, for both ends: a replica applies it to its copy (`SyncBackend`), a server
 * asks what the changes in its log come to (`standingChange`), to judge a record by that.
 */
import type { ConflictPolicy, SyncChange, SyncLogged } from "../core/SyncTarget.ts";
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
 * What a removal is stored as: a versioned soft-delete rather than a hard one, so a later remove-vs-edit conflict can be
 * arbitrated by comparing versions.
 */
export const tombstone = ({ uuid, version }: Pick<SyncChange, "uuid" | "version">): JsonObject =>
  ({ uuid, [VERSION_FIELD]: version, [TOMBSTONE_FIELD]: true });

/** A change as it is stored and handed on: a removal may come without its tombstone (from a server's own code, say). */
export const withTombstone = (change: SyncChange): SyncChange =>
  change.kind === "removed" && !change.record && change.version ? { ...change, record: tombstone(change) } : change;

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
  // A versionless removal of an older peer is a hard delete. All others are stored with their version, so future
  // conflicts compare correctly.
  const stored = withTombstone(incoming);
  if (stored.record) return received(stored);
  return incoming.kind === "removed" ? null : undefined;
}

/**
 * Whether `next` is an edit that brings a removed record back: made without knowing of the removal here, and later
 * than it. Its fields may have newer values in changes from before the removal, which count again then.
 */
export const revives = (local: JsonObject | undefined, next: JsonObject | null): boolean =>
  isLive(next) && isTombstone(local) && (versionsOf(next!)[TOMBSTONE_FIELD] ?? "") < (versionOf(local) ?? "");

/**
 * Whether a save was made without knowing of this removal of its record: an earlier one, or a field-level one that says so.
 * (Of a later one of the whole record nobody has to know: it takes the place of all there was.)
 */
export const isUnaware = ({ version, fieldVersions }: SyncChange, removal: Pick<SyncChange, "version">): boolean =>
  version < removal.version || (fieldVersions !== undefined && (fieldOf(fieldVersions, TOMBSTONE_FIELD) ?? "") < removal.version);

/** A change as one made at `version`, of all the fields it has versions of. */
export function restamped(change: SyncChange, version: string): SyncChange {
  const fieldVersions = change.fieldVersions && Object.fromEntries(Object.keys(change.fieldVersions).map((field) => [field, version]));
  const stamps = { [VERSION_FIELD]: version, ...(fieldVersions ? { [FIELD_VERSIONS_FIELD]: fieldVersions } : {}) };
  const record = change.record && { ...change.record, ...stamps };
  return { ...change, version, ...(record ? { record } : {}), ...(fieldVersions ? { fieldVersions } : {}) };
}

/** What a map of records is keyed by. */
export const recordKey = ({ model, uuid }: Pick<SyncChange, "model" | "uuid">): string => `${model}\u0000${uuid}`;

/** What is logged of each record these changes are of (`recordKey`). */
export function loggedRecords(changes: Iterable<SyncChange>): Map<string, LoggedRecord> {
  const out = new Map<string, LoggedRecord>();
  for (const change of changes) {
    const record = out.get(recordKey(change));
    if (record) record.add(change);
    else out.set(recordKey(change), new LoggedRecord([change]));
  }
  return out;
}

/**
 * What the logged changes of one record come to, a change at a time in the log's order. It is kept in two parts: what
 * its saves come to, and its latest removal. A removal that a later edit beats counts for nothing, and all the saves
 * from before it do again: so the saves are merged whether it stands or not. They are merged in place: the cost of a
 * change is that of what it sets, however much the record holds.
 */
export class LoggedRecord implements SyncLogged {
  removed: SyncChange | null = null;
  /** The save the others are merged into, as it was logged. */
  private first: SyncChange | null = null;
  /** The two together, once there is another: this one's own, and written into. */
  private merged: JsonObject | null = null;
  /** The change `made` was asked about last, merged already, and how to take it back; `null` where it changes nothing. */
  private tried: { change: SyncChange; undo: (() => void) | null } | null = null;

  constructor(changes: Iterable<SyncChange> = []) {
    for (const change of changes) this.add(change);
  }

  /** (Its record is the one the next change is merged into: `parts` has copies.) */
  get saved(): SyncChange | null {
    this.takeBack();
    return this.first && this.merged ? changeOf(this.first, this.merged) : this.first;
  }

  get standing(): SyncChange | null {
    const { saved, removed } = this;
    return removed && !(saved && saved.version > removed.version) ? removed : saved;
  }

  /** Changes that come to the same, to keep. */
  parts(): SyncChange[] {
    const { saved } = this;
    const copy = saved && this.merged ? changeOf(saved, { ...this.merged, [FIELD_VERSIONS_FIELD]: { ...versionsOf(this.merged) } }) : saved;
    return [copy, this.removed].filter((change) => change !== null);
  }

  add(change: SyncChange): void {
    if (change.kind === "removed" || isTombstone(change.record)) {
      if (this.removed && change.version <= this.removed.version) return;
      this.removed = change.record ? change : changeOf(change, tombstone(change));
    } else {
      this.attempt(change);
      this.tried = null;
    }
  }

  /** What its saves come to with this one more. */
  made(change: SyncChange): JsonObject | undefined {
    this.attempt(change);
    return this.merged ?? this.first?.record;
  }

  /** Whether they come to the same without it. */
  covers(change: SyncChange): boolean {
    this.attempt(change);
    return this.tried!.undo === null;
  }

  private attempt(change: SyncChange): void {
    if (this.tried?.change === change) return;
    this.takeBack();
    const { first, merged } = this;
    let undo: (() => void) | null;
    if (first?.record && change.record && change.fieldVersions && (first.fieldVersions ?? first.record[FIELD_VERSIONS_FIELD])) {
      // One that brings the record back counts for the fields it has the same versions of, too: up to 3.0.0-rc.9 a device
      // that made a record again after its removal gave its fields their versions from before.
      const back = this.standing?.kind === "removed" && change.version > this.removed!.version;
      this.merged ??= ownCopy(received(first));
      undo = mergeInto(this.merged, change, back);
    } else if (first?.record && !(change.record && change.version > (merged ? versionOf(merged)! : first.version))) undo = null;
    else {
      [this.first, this.merged] = [change, null];
      undo = () => void ([this.first, this.merged] = [first, merged]);
    }
    this.tried = { change, undo };
  }

  private takeBack(): void {
    this.tried?.undo?.();
    this.tried = null;
  }
}

/**
 * The change one record stands at by all of these changes of it (in the log's order), merged as a field-level
 * replica that pulls them merges them; `null` for none.
 */
export const standingChange = (changes: Iterable<SyncChange>): SyncChange | null => new LoggedRecord(changes).standing;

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
  const merged = ownCopy(local);
  return mergeInto(merged, change) ? merged : null;
}

/** A field-level record to merge into: its data and stamps, without what a layer below keeps for itself. */
function ownCopy(record: JsonObject): JsonObject {
  const data = <T>(fields: Record<string, T>): Array<[string, T]> => Object.entries(fields).filter(([name]) => isData(name));
  const versions = versionsOf(record);
  const removal = fieldOf(versions, TOMBSTONE_FIELD);
  return {
    uuid: record.uuid!,
    ...Object.fromEntries(data(record)),
    [VERSION_FIELD]: versionOf(record) ?? "",
    [FIELD_VERSIONS_FIELD]: { ...(removal ? { [TOMBSTONE_FIELD]: removal } : {}), ...Object.fromEntries(data(versions)) }
  };
}

/**
 * `mergeByField` into the record itself (an `ownCopy`): how to take it back, or `null` where the change alters nothing.
 * `ties`: the change's value counts where both have one version of a field.
 */
function mergeInto(local: JsonObject, change: SyncChange, ties = false): (() => void) | null {
  const incoming = change.record!;
  const [localFv, incomingFv] = [versionsOf(local), change.fieldVersions!];
  const versionIn = (versions: Record<string, string>, field: string): string => fieldOf(versions, field) ?? "";
  const localRemoval = versionIn(localFv, TOMBSTONE_FIELD);
  const incomingRemoval = versionIn(incomingFv, TOMBSTONE_FIELD);
  const localVersion = versionOf(local) ?? "";
  // A field neither record holds any more counts by its version: older changes must not bring it back.
  const fields = new Set([...Object.keys(incoming), ...Object.keys(incomingFv)].filter(isData));
  // Those the change says nothing of are as they were, but for what is older than a removal it was made after.
  if (incomingRemoval) {
    for (const field in localFv) if (localFv[field]! < incomingRemoval && isData(field)) fields.add(field);
    for (const field in local) if (!hasField(localFv, field) && isData(field)) fields.add(field);
  }
  const taken: string[] = [];
  const gone: string[] = [];
  for (const field of fields) {
    const lv = versionIn(localFv, field);
    const iv = versionIn(incomingFv, field);
    if (iv < localRemoval && lv < incomingRemoval) gone.push(field); // on both sides
    else if (lv < incomingRemoval || ((iv > lv || (ties && iv === lv && iv !== "")) && !(iv < localRemoval))) taken.push(field);
  }
  // Local already dominates every field. (A change that sets none still counts against a removal.)
  if (!taken.length && !(incomingRemoval > localRemoval || change.version > localVersion)) return null;
  const undo: Array<() => void> = [];
  const set = (side: JsonObject | Record<string, string>, name: string, value: JsonValue | undefined): void => {
    const before = fieldOf<unknown>(side, name);
    undo.push(() => putField(side, name, before));
    putField(side, name, value);
  };
  for (const field of gone) for (const side of [local, localFv]) set(side, field, undefined);
  for (const field of taken) {
    set(local, field, fieldOf(incoming, field));
    set(localFv, field, versionIn(incomingFv, field) || undefined);
  }
  if (incomingRemoval > localRemoval) set(localFv, TOMBSTONE_FIELD, incomingRemoval);
  if (change.version > localVersion) set(local, VERSION_FIELD, change.version);
  return () => undo.reverse().forEach((step) => step());
}

/** Set a field of a record or its versions; `undefined`: take it out. (Assigned, one named `__proto__` would be its prototype.) */
export function putField(side: Record<string, unknown>, name: string, value: unknown): void {
  if (value === undefined) delete side[name];
  else if (name === "__proto__") Object.defineProperty(side, name, { value, enumerable: true, configurable: true, writable: true });
  else side[name] = value;
}
