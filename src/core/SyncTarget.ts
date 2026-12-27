import type { Context, JsonObject, Uuid } from "./types.ts";
import type { SchemaAdvertisement, SchemaCompatibility } from "./schema.ts";

/**
 * The remote end of a sync relationship (ARCHITECTURE.md §9).
 *
 * Deliberately thinner than `Backend`: most remotes are sync *endpoints*, not ad-hoc query
 * stores. They answer "give me changes since a cursor" and "here are mine" — they do not run
 * arbitrary Expression ASTs. A genuinely queryable server can additionally implement
 * `Backend`, but `SyncTarget` is the minimum a `SyncBackend` needs from its remote.
 */
export interface SyncTarget<_T = JsonObject> {
  /**
   * Pull changes the client has not seen yet, identified by an opaque cursor/checkpoint. A target that
   * honours `options.limit` returns at most that many changes and sets `hasMore` when more follow; the
   * client pulls again from the returned cursor until `hasMore` is false.
   */
  pull(cursor: SyncCursor | null, ctx: Context, options?: SyncPullOptions): Promise<SyncPullResult>;

  /** Push the client's queued local changes. Idempotent: replays upsert by uuid (§9). */
  push(changes: SyncChange[], ctx: Context, options?: SyncPushOptions): Promise<SyncPushResult>;

  /**
   * Whether `push` asks `SyncPushOptions.judge` about each change. Without it a `SyncTargetAdapter` with an access policy
   * judges a push by itself, before it hands it on, and the pushes that go through that adapter one after the other: what
   * reaches the target another way in between is missed.
   */
  readonly judges?: boolean;

  /**
   * Whether a push under this context is all or nothing. Optional; without it, it isn't. Asked by a `SyncTargetAdapter`,
   * which then passes on a push as a whole or not at all, and by a `SyncBackend` with no wire in between.
   */
  atomic?(ctx: Context): boolean;

  /**
   * Check this client's schema against the server's before syncing (ARCHITECTURE.md §13).
   *
   * Optional, because a target may have no notion of a remote schema — an in-process one, say. When
   * present, `SyncBackend.reconcile` calls it once per session. Without it a client months out of date
   * silently pulls records in a shape it cannot interpret and pushes records the server no longer
   * understands, which is the failure mode this exists to turn into a clear error.
   *
   * Both ends also name the optional parts of the protocol they understand (`SyncHandshake.features`), so
   * each can use what the other does. A server from before features (3.0.0-rc.9) answers none.
   */
  handshake?(client: SyncHandshake, ctx: Context): Promise<SchemaCompatibility & { features?: readonly string[] }>;

  /**
   * The change that currently stands for a record (the highest version), or `null`. Optional; a
   * `SyncTargetAdapter` with an access policy needs it, to authorize a push against the record it
   * replaces rather than against what the client claims.
   */
  latest?(model: string, uuid: Uuid, ctx: Context): Promise<SyncChange | null>;

  /**
   * The changes these records stand at, in the order they were stored: the latest of each (the highest
   * version), and for a record synced field by field every change the target still has of it. There the latest
   * may hold values others have changed since, and what the record comes to is all of them merged. Optional: a
   * `SyncTargetAdapter` with an access policy judges a record by it, and by `latest()` where it is missing.
   */
  standing?(records: ReadonlyArray<Pick<SyncChange, "model" | "uuid">>, ctx: Context): Promise<SyncChange[]>;

  /**
   * Be told when the target has changes a `pull` would return, so a client reconciles on demand
   * instead of polling (`SyncBackend.watch`). Optional. `listener` gets the accepted changes when the
   * target knows them (an in-process target) and an empty list when it doesn't (a remote one: the
   * server's notice carries no data). `onEnd` is called if the subscription ends on its own.
   */
  subscribe?(listener: SyncChangesListener, ctx: Context, onEnd?: () => void): () => void;
}

/** Called with the changes a target accepted, or an empty list when it can't say which. */
export type SyncChangesListener = (changes: readonly SyncChange[]) => void;

/** What a sync client says of itself in the handshake. */
export interface SyncHandshake extends SchemaAdvertisement {
  /** The optional parts of the protocol it understands (`SYNC_FEATURES`); a name the other end doesn't know is ignored. */
  features?: readonly string[];
}

/**
 * The optional parts of the sync protocol this build understands, as it lists them in the handshake:
 * - `reset`: a pull may answer "start over" (`SyncPullResult.reset`).
 */
export const SYNC_FEATURES: readonly string[] = ["reset"];

export interface SyncPullOptions {
  /** The most changes to return; the rest follow on the next pull (`SyncPullResult.hasMore`). */
  limit?: number;
  /**
   * With a pull from the beginning (`cursor` null): how far the client had pulled before, as the cursor its
   * last complete pull ended at, or `""` where it doesn't know. The records it holds may since have been
   * removed, and a target that no longer has all of those removals answers `reset`.
   */
  holds?: SyncCursor;
  /**
   * Answer a field-level change with what its record comes to by all the target has of it (`standing`), rather
   * than as it was pushed; a change that a later one on this pull's way follows may be left out. A
   * `SyncTargetAdapter` with a read rule asks for it, since the rule judges the record. A target that doesn't
   * know it answers the changes as they are.
   */
  merged?: boolean;
}

export interface SyncPushOptions {
  /**
   * These changes are a part of what the client has to push: the rest goes in other pushes, or was refused before. A
   * server that takes this client's pushes as a whole or not at all refuses it (`ATOMIC_PUSH`), and the client sends
   * everything at once. One that doesn't know it (3.0.0-rc.9 and before) takes the part as a push of its own.
   */
  part?: boolean;
  /**
   * Asked about each change before it is stored, by a target that `judges`. An option of this process: it doesn't go
   * over a wire.
   */
  judge?: SyncJudge;
}

/** What is logged of one record. Its answers are of the moment: what is to be kept has to be copied. */
export interface SyncLogged {
  /** What its saves come to, merged as a field-level replica merges them: what it is, or was before it was removed. */
  readonly saved: SyncChange | null;
  /** Its latest removal. */
  readonly removed: SyncChange | null;
  /** The one of the two it stands at; `null` where nothing is logged of it. */
  readonly standing: SyncChange | null;
  /** The record its saves come to with this one more. */
  made(change: SyncChange): JsonObject | undefined;
}

/**
 * Says what may become of a pushed change, given what the log has of its record: the target reads that where nothing else
 * can be stored before this change is, and takes the changes of the push before it into it. Answers the change to
 * store, why it is refused, or `null` where it comes to nothing: the client is then answered what stands, as for a
 * change that is beaten. `as`: `"merged"` for what the target's `merge` made of a change that was judged before, and
 * `"base"` for the logged change it would start that from, which is given to no merge where the answer refuses it.
 * A refusal comes back without what the record stands at (`SyncRejection.current`): whoever judges looks it up.
 */
export type SyncJudge = (
  change: SyncChange,
  logged: SyncLogged,
  as?: "merged" | "base"
) => SyncChange | Pick<SyncRejection, "code" | "message"> | null;

/** Opaque, target-defined checkpoint (a server seq, an HLC timestamp, a token, ...). */
export type SyncCursor = string;

export interface SyncChange {
  model: string;
  uuid: Uuid;
  kind: "saved" | "removed";
  /** The record as it was saved; a removal's is its tombstone, which a target makes itself where it is left out. */
  record?: JsonObject;
  /** Hybrid logical clock / version stamp for ordering and conflict resolution. */
  version: string;
  /**
   * Per-field HLC versions (field name → version), present only in field-level sync (`fieldLevel`).
   * Lets concurrent edits to *different* fields of the same record both survive: the merge keeps, per
   * field, the value from whichever side has the higher field-version. `version` stays the max, for
   * ordering, tombstone arbitration, and the whole-record fallback when a peer isn't field-level.
   */
  fieldVersions?: Record<string, string>;
  /**
   * The version of the record this change was made from, as the client last had it from the server
   * (`null`: the client had none, so the change creates the record). Sent by a client in based mode
   * (`SyncBackendOptions.based`). A target that compares and sets (`BackendSyncTarget`'s
   * `compareAndSet`) accepts the change only while the record still stands at that version; otherwise
   * it merges the two (`merge`) or refuses the change as `STALE_BASE`. Absent: last-write-wins.
   * On a change answered as `SyncPushResult.merged`, the version it was made from there: the pushed
   * change's own `base`, unless it was merged with one that change missed.
   */
  base?: string | null;
  /**
   * The record at `base` (`null`: a removal), sent where the server's log doesn't hold that version: a
   * change of this client's the server stored merged with another, while the client's copy was edited on.
   * Merged from where the log has no record for `base`, and never stored.
   */
  baseRecord?: JsonObject | null;
}

export interface SyncPullResult {
  changes: SyncChange[];
  /** Cursor to pass to the next `pull`. */
  cursor: SyncCursor;
  /** More changes follow the returned cursor (the pull was cut at `SyncPullOptions.limit`). */
  hasMore?: boolean;
  /**
   * "Start over": the target no longer has every removal since the asked cursor (or since what the client
   * `holds`), so its changes alone don't bring the client up to date. The client pulls from the beginning,
   * and what it then holds that no change named is gone, except its own edits it hasn't pushed. The answer
   * is otherwise an ordinary one, for clients that don't know of this (3.0.0-rc.9 and before): they keep
   * records removed that long ago.
   */
  reset?: boolean;
}

export interface SyncPushResult {
  /** Server-acknowledged uuids; the client may drop these from its outbox. */
  acknowledged: Uuid[];
  /**
   * What the server holds in place of changes it rejected as conflicts, for the client's merge policy to resolve; also the
   * removal a record stands at where the server took a field-level change of it that was made without knowing of that
   * (`_deleted` among its `fieldVersions` is older, or missing), whichever of the two is later. Only the client can tell an
   * edit, which brings the record back, from a record it has made anew under the uuid, which it then pushes as that.
   * And in place of a removal that isn't the client's to make, or not any more, the one the record stands at.
   */
  conflicts: SyncChange[];
  /**
   * Changes the server refused outright (a write its access policy denies, a record its model refuses,
   * a version stamped too far ahead of its clock). The rest of the push went through. Retrying a refused
   * change would be refused again, so the client drops it from its outbox and takes the server's version
   * of the record (`current`), or drops its own copy where the server has none it may see.
   */
  rejected?: SyncRejection[];
  /**
   * Changes the server accepted in another form than they were pushed: merged with a change another
   * client made since the change's base, stamped by the server, or restamped past the record's current
   * version. The client stores each as the record (the server's log holds it as such) and drops its own
   * change. Each names the version it was made from (`base`).
   */
  merged?: SyncChange[];
  /**
   * What the server left out of changes it took: the fields among them that are hidden from the client, each record once. They keep
   * their stored values, and the client drops them from its copy.
   */
  ignored?: SyncIgnored[];
}

/** The fields of a pushed record that the server didn't take, for its access policy hides them from the client. The rest went through. */
export interface SyncIgnored {
  model: string;
  uuid: Uuid;
  fields: string[];
}

/** One change a server refused (see `SyncPushResult.rejected`). */
export interface SyncRejection {
  model: string;
  uuid: Uuid;
  /**
   * Why: `FORBIDDEN`, `VALIDATION_FAILED`, `VERSION_AHEAD`, `STALE_BASE` (the record moved on past the
   * change's `base`, and the server could not merge the two; `current` is what it stands at now),
   * `UNIQUE_CONSTRAINT` (it doesn't fit a unique key of a table the server keeps from the log; of an all-or-nothing
   * push, it or another of its changes), or `NOT_APPLIED` (another change of an all-or-nothing push was refused).
   */
  code: string;
  message: string;
  /**
   * The server's current change for the record, as the client may see it, or `null` where it has none
   * the client may see. Absent when the server couldn't look (a target without `latest()`): the client
   * then keeps its copy. Of several refusals of one record in an answer, the last has it.
   */
  current?: SyncChange | null;
}

/**
 * Decides the winner when local and remote disagree. A product decision (LWW / CRDT /
 * server-authoritative), chosen before writing sync code (ARCHITECTURE.md §9).
 */
export type ConflictPolicy = (local: SyncChange, remote: SyncChange) => SyncChange;
