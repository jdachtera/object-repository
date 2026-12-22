import type { Context, JsonObject, SchemaVersioning } from "../core/types.ts";
import { FIELD_VERSIONS_FIELD, SYSTEM_CONTEXT, TOMBSTONE_FIELD, VERSION_FIELD } from "../core/types.ts";
import { checkSchemaCompatibility, enforceSchema, type SchemaAdvertisement } from "../core/schema.ts";
import type { TransportAdapter, WireError, WireRequest, WireResponse, WireUnsubscribe } from "../core/Transport.ts";
import { SYNC_FEATURES } from "../core/SyncTarget.ts";
import type { SyncChange, SyncCursor, SyncPullResult, SyncPushResult, SyncRejection, SyncTarget } from "../core/SyncTarget.ts";
import { hlcPhysicalTime } from "../sync/hlc.ts";
import type { AccessPolicy } from "../backends/decorators/PolicyBackend.ts";
import { PolicyError } from "../backends/decorators/PolicyBackend.ts";
import { ValidationError } from "../properties/schema.ts";
import { errorResponse, type ModelSource } from "./BackendAdapter.ts";
import { validateWireRecord } from "./validateWrite.ts";
import { isDerivedName } from "../repository/derived.ts";

/**
 * How a `SyncTargetAdapter` serves a sync target: it scopes what each client pulls and pushes,
 * validates pushed records, and pages pulls.
 */
export interface SyncTargetAdapterOptions {
  target: SyncTarget;
  /**
   * The server's model definitions (its `RepositoryManager`). Pushed records are validated against
   * them as `BackendAdapter` validates a persist, and only these models sync. `null` syncs every
   * model a client names (except reserved ones) and validates nothing.
   */
  models: ModelSource | null;
  /** Narrows which models sync (default: all of `models`, or every non-reserved model). */
  expose?: Iterable<string>;
  /**
   * The same rules as `PolicyBackend`'s, applied to sync:
   * - `read`: a pulled change whose record the context can't see is left out (a removal carries no
   *   record and is passed on: it reveals only the uuid);
   * - `write`: a pushed change must pass it, and so must the record it replaces — a client can't take
   *   over another's record by pushing a change under its uuid;
   * - `hide`: hidden fields are removed from pulled records and from the conflicts a push returns; a
   *   pushed change that sets one is refused, and one without them keeps the stored values.
   * A policy needs a target with `latest()` (both built-in targets have it).
   */
  policy?: AccessPolicy;
  /** The most changes one pull returns (default 1,000); the client pulls again for the rest. */
  maxChanges?: number;
  /** The most changes one push may carry (default 1,000). */
  maxPush?: number;
  /**
   * How far ahead of the server's clock a pushed version may be, in ms (default 5 minutes). A version
   * is a client's HLC timestamp, and last-write-wins trusts it: a version stamped years ahead would
   * outrank every later write to the record. So a version that isn't a well-formed HLC timestamp, or is
   * further ahead than this, is refused (`VERSION_AHEAD`). `null` accepts any version string (a target
   * with a version scheme of its own).
   */
  maxClockSkewMs?: number | null;
  /** The server's declared schema versions (see `BackendAdapter`). */
  schema?: SchemaVersioning;
  /** The server's schema fingerprint, used when either end declares no version. */
  fingerprint?: string;
  /** Called with each internal error a client is told only "An internal error occurred." about. */
  onError?: (error: unknown, request: WireRequest, ctx: Context) => void;
}

const DEFAULT_MAX_CHANGES = 1_000;
const DEFAULT_MAX_SKEW_MS = 5 * 60 * 1000;

/**
 * What a `SyncTargetAdapter` sends its subscribers when there are changes to pull. It carries no data:
 * the client pulls them, under the same scoping as any pull.
 */
export const SYNC_NOTICE = { kind: "sync" } as const;

interface Subscriber {
  readonly ctx: Context;
  readonly onEvent: (event: unknown) => void;
}

/**
 * Server-side bridge that exposes a `SyncTarget` over a transport (the sync counterpart of
 * `BackendAdapter`). It handles the `pull`/`push` wire methods and nothing else, so it can be served by
 * the same `createRequestListener` / `InProcessTransport` plumbing as a backend adapter. Authentication
 * comes from the `Context` the transport supplies; authorization from the options' `policy`.
 */
export class SyncTargetAdapter implements TransportAdapter {
  private readonly target: SyncTarget;
  private readonly schema?: SchemaVersioning;
  private readonly fingerprint?: string;
  private readonly models?: ModelSource;
  private readonly exposed?: ReadonlySet<string>;
  private readonly policy?: AccessPolicy;
  private readonly maxChanges?: number;
  private readonly maxPush?: number;
  private readonly maxClockSkewMs: number | null = null;
  private readonly onError?: (error: unknown, request: WireRequest, ctx: Context) => void;

  constructor(options: SyncTargetAdapterOptions) {
    if (options.models === undefined) {
      throw new Error("SyncTargetAdapter: pass `models` (the server's RepositoryManager), or `models: null` to sync without validation.");
    }
    if (options.policy && typeof options.target.latest !== "function") {
      throw new Error("SyncTargetAdapter: an access policy needs a target with latest(), to check a push against the record it replaces.");
    }
    this.target = options.target;
    this.schema = options.schema;
    this.fingerprint = options.fingerprint;
    this.models = options.models ?? undefined;
    this.exposed = options.expose ? new Set(options.expose) : undefined;
    this.policy = options.policy;
    this.maxChanges = positive("maxChanges", options.maxChanges ?? DEFAULT_MAX_CHANGES);
    this.maxPush = positive("maxPush", options.maxPush ?? DEFAULT_MAX_CHANGES);
    this.onError = options.onError;
    this.maxClockSkewMs = options.maxClockSkewMs === undefined ? DEFAULT_MAX_SKEW_MS : options.maxClockSkewMs;
  }

  private advertisement(): SchemaAdvertisement {
    return { ...(this.fingerprint === undefined ? {} : { fingerprint: this.fingerprint }), ...(this.schema ?? {}) };
  }

  /** Change-feed subscribers: told when there are changes they may pull. */
  private readonly subscribers = new Set<Subscriber>();
  /** The target's own feed, while anyone subscribes (a target that reports its pushes). */
  private targetFeed: (() => void) | null = null;

  admitSubscriber(schema: SchemaAdvertisement | undefined): WireError | null {
    const refusal = enforceSchema(schema, this.advertisement());
    return refusal && !refusal.compatible ? { code: refusal.code, message: refusal.message } : null;
  }

  /**
   * The change feed every transport host serves (SSE, WebSocket, stream, `DurableObjectSocketHost`): a
   * `SYNC_NOTICE` whenever there are changes this subscriber may pull, and one as soon as it subscribes,
   * so a client that (re)connects catches up on what it missed. `SyncBackend.watch` reconciles on each.
   */
  subscribe(onEvent: (event: unknown) => void, ctx: Context): WireUnsubscribe {
    const subscriber: Subscriber = { ctx, onEvent };
    this.subscribers.add(subscriber);
    if (this.target.subscribe && !this.targetFeed) {
      this.targetFeed = this.target.subscribe((changes) => this.notify(changes), SYSTEM_CONTEXT);
    }
    queueMicrotask(() => {
      if (this.subscribers.has(subscriber)) deliver(subscriber);
    });
    return () => {
      this.subscribers.delete(subscriber);
      if (this.subscribers.size === 0 && this.targetFeed) {
        this.targetFeed();
        this.targetFeed = null;
      }
    };
  }

  /**
   * Tell subscribers there are changes to pull. Pushes through this adapter, and through the target
   * when it reports them, notify on their own; call this when the changelog grew elsewhere (another
   * Worker or process pushed to the same store). With `changes`, only subscribers allowed to see one
   * of them are told; without, every subscriber is.
   */
  notify(changes?: readonly SyncChange[]): void {
    for (const subscriber of [...this.subscribers]) {
      if (changes?.length && !changes.some((change) => this.noticeVisible(change, subscriber.ctx))) continue;
      deliver(subscriber);
    }
  }

  /** Whether a subscriber with `ctx` may hear about `change` (its model is exposed and, for a save, the record readable). */
  private noticeVisible(change: SyncChange, ctx: Context): boolean {
    if (!this.modelAllowed(change.model)) return false;
    return change.kind === "removed" || this.visible(change.model, change.record, ctx);
  }

  private modelAllowed(model: unknown): model is string {
    if (typeof model !== "string" || model.startsWith("_")) return false;
    if (this.models && !this.models.repository(model)) return false;
    return this.exposed ? this.exposed.has(model) : true;
  }

  async handle(request: WireRequest, ctx: Context): Promise<WireResponse> {
    try {
      if (request.method !== "handshake") {
        // The handshake lets a client fail early; this is what protects the server. A client that
        // skipped it, or a redeploy that raised the floor mid-session, is refused here.
        const refusal = enforceSchema(request.schema, this.advertisement());
        if (refusal && !refusal.compatible) return { ok: false, error: { code: refusal.code, message: refusal.message } };
      }
      switch (request.method) {
        case "pull": {
          const { cursor, limit, holds } = (request.params ?? {}) as { cursor?: SyncCursor | null; limit?: unknown; holds?: unknown };
          if (cursor !== undefined && cursor !== null && typeof cursor !== "string") return fail("INVALID_REQUEST", "A cursor must be a string.");
          // At least 1: a target reads a limit of 0 as "no limit".
          const asked = typeof limit === "number" && Number.isFinite(limit) ? Math.max(1, Math.floor(limit)) : undefined;
          const cap = this.maxChanges === undefined ? asked : Math.min(asked ?? this.maxChanges, this.maxChanges);
          const options = { ...(cap === undefined ? {} : { limit: cap }), ...(typeof holds === "string" ? { holds } : {}) };
          const result = await this.target.pull(cursor ?? null, ctx, options);
          return { ok: true, result: this.scopePull(result, ctx) };
        }
        case "push": {
          const { changes } = (request.params ?? {}) as { changes?: unknown };
          if (changes !== undefined && !Array.isArray(changes)) return fail("INVALID_REQUEST", "push takes an array of changes.");
          const list = (changes ?? []) as SyncChange[];
          if (this.maxPush !== undefined && list.length > this.maxPush) {
            return fail("TOO_MANY_CHANGES", `A push may carry at most ${this.maxPush} changes; push the rest separately.`);
          }
          const { accepted, rejected } = await this.checkPush(list, ctx);
          const result = accepted.length ? await this.target.push(accepted, ctx) : { acknowledged: [], conflicts: [] };
          // A target that reports its own pushes notifies through `targetFeed` instead.
          if (!this.target.subscribe && (result.acknowledged.length || result.merged?.length)) {
            const acknowledged = new Set(result.acknowledged);
            this.notify([...accepted.filter((change) => acknowledged.has(change.uuid)), ...(result.merged ?? [])]);
          }
          const scoped = this.scopeConflicts(result, ctx);
          return { ok: true, result: rejected.length ? { ...scoped, rejected: [...(scoped.rejected ?? []), ...rejected] } : scoped };
        }
        case "handshake": {
          const client = (request.params ?? {}) as SchemaAdvertisement;
          const server = this.advertisement();
          const verdict = checkSchemaCompatibility(client, server);
          if (!verdict.compatible) return { ok: false, error: { code: verdict.code, message: verdict.message } };
          // What the client's own list names is for a later version to use: a name this one doesn't know means nothing here.
          return { ok: true, result: { ...verdict, server, features: SYNC_FEATURES } };
        }
        default:
          return fail("UNSUPPORTED_METHOD", `SyncTargetAdapter handles pull/push/handshake, not "${request.method}".`);
      }
    } catch (error) {
      if (error instanceof ValidationError || error instanceof PolicyError) return errorResponse(error);
      // Anything else (a store or driver error) can name tables, columns or hosts: keep it server-side.
      try {
        this.onError?.(error, request, ctx);
      } catch {
        // a logging hook must not change the answer
      }
      return fail("SYNC_ERROR", "An internal error occurred.");
    }
  }


  private hidden(model: string, ctx: Context): ReadonlySet<string> | null {
    const names = this.policy?.hide?.(model, ctx);
    if (!names || names.length === 0) return null;
    const hidden = new Set(names);
    hidden.delete("uuid");
    return hidden;
  }

  /** Whether `ctx` may see `record` of `model` under the read policy. */
  private visible(model: string, record: JsonObject | undefined, ctx: Context): boolean {
    const filter = this.policy?.read?.(model, ctx) ?? null;
    if (!filter) return true;
    return record !== undefined && filter.match(record);
  }

  /** A change as `ctx` may see it, or `null` when it may not see it at all. */
  private visibleChange(change: SyncChange, ctx: Context): SyncChange | null {
    if (!this.modelAllowed(change.model)) return null;
    if (change.kind === "removed" || !change.record) return change;
    if (!this.visible(change.model, change.record, ctx)) return null;
    // Without the fields hidden from it, nor those a store keeps for itself: a portable index's words of a
    // hidden field would tell it, and a replica computes its own.
    const hidden = this.hidden(change.model, ctx);
    const shown = <T>(fields: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(fields).filter(([key]) => !hidden?.has(key) && !isDerivedName(key)));
    const record = shown(change.record);
    const stamps = record[FIELD_VERSIONS_FIELD];
    if (isVersionMap(stamps)) record[FIELD_VERSIONS_FIELD] = shown(stamps);
    return { ...change, record, ...(change.fieldVersions ? { fieldVersions: shown(change.fieldVersions) } : {}) };
  }

  private scopePull(result: SyncPullResult, ctx: Context): SyncPullResult {
    const changes: SyncChange[] = [];
    for (const change of result.changes) {
      const visible = this.visibleChange(change, ctx);
      if (visible) changes.push(visible);
    }
    return { ...result, changes };
  }

  private scopeConflicts(result: SyncPushResult, ctx: Context): SyncPushResult {
    const conflicts: SyncChange[] = [];
    for (const change of result.conflicts ?? []) {
      const visible = this.visibleChange(change, ctx);
      if (visible) conflicts.push(visible);
    }
    const scoped: SyncPushResult = { ...result, conflicts };
    // A target that compares and sets answers merged changes and refusals with the stored record: as the client may see it.
    if (result.merged) {
      const merged: SyncChange[] = [];
      for (const change of result.merged) {
        const visible = this.visibleChange(change, ctx);
        if (visible) merged.push(visible);
      }
      scoped.merged = merged;
    }
    if (result.rejected) {
      scoped.rejected = result.rejected.map((rejection) =>
        rejection.current ? { ...rejection, current: this.visibleChange(rejection.current, ctx) } : rejection
      );
    }
    return scoped;
  }

  /**
   * Check every pushed change before any reaches the target: its model, its record against the
   * server's model, the access policy against both the record and the one it replaces, and no hidden
   * field set. A record without its hidden fields takes them from the stored record.
   */
  private async checkPush(changes: SyncChange[], ctx: Context): Promise<{ accepted: SyncChange[]; rejected: SyncRejection[] }> {
    const accepted: SyncChange[] = [];
    const rejected: SyncRejection[] = [];
    for (const change of changes) {
      try {
        accepted.push(await this.checkChange(change, ctx));
      } catch (error) {
        if (!(error instanceof ValidationError || error instanceof PolicyError)) throw error;
        const model = typeof change?.model === "string" ? change.model : "";
        const uuid = typeof change?.uuid === "string" ? change.uuid : "";
        // What the client should hold instead: the server's own version, as the client may see it.
        // `null`: the server has nothing for it the client may see. Left out: it couldn't look.
        let current: SyncChange | null | undefined;
        if (this.target.latest && this.modelAllowed(model) && uuid) {
          const stored = await this.target.latest(model, uuid, ctx);
          current = stored ? this.visibleChange(stored, ctx) : null;
        }
        rejected.push({ model, uuid, code: error.code, message: error.message, ...(current !== undefined ? { current } : {}) });
      }
    }
    return { accepted, rejected };
  }

  /** Check one pushed change (see `checkPush`); throws `ValidationError` or `PolicyError` to refuse it. */
  private async checkChange(change: SyncChange, ctx: Context): Promise<SyncChange> {
    {
      if (typeof change !== "object" || change === null) throw new ValidationError([{ message: "A change must be an object." }]);
      const { model, uuid, kind } = change;
      if (!this.modelAllowed(model)) throw new PolicyError(`Model "${String(model)}" is not exposed.`);
      if (typeof uuid !== "string" || !uuid || uuid.includes("\u0000")) throw new ValidationError([{ message: "A change's uuid must be a non-empty string." }]);
      if (kind !== "saved" && kind !== "removed") throw new ValidationError([{ message: `A change's kind must be "saved" or "removed".` }]);
      if (typeof change.version !== "string") throw new ValidationError([{ message: "A change's version must be a string." }]);
      this.checkVersion(change.version);
      if (change.base !== undefined && change.base !== null && typeof change.base !== "string") {
        throw new ValidationError([{ message: "A change's base must be a version string or null." }]);
      }
      for (const stamp of Object.values(change.fieldVersions ?? {})) this.checkVersion(stamp);
      if (change.fieldVersions !== undefined && !isVersionMap(change.fieldVersions)) {
        throw new ValidationError([{ message: "A change's fieldVersions must map field names to versions." }]);
      }
      const fieldVersions = change.fieldVersions && withoutOwn(change.fieldVersions);
      const hidden = this.hidden(model, ctx);
      const checkRecord = (sent: unknown, missing: string): JsonObject => {
        if (typeof sent !== "object" || sent === null || Array.isArray(sent)) throw new ValidationError([{ message: missing }]);
        // The sync layer's own bookkeeping rides in the record; the rest is the model's data.
        const own = withoutOwn(sent as JsonObject);
        const { [VERSION_FIELD]: _stamp, [FIELD_VERSIONS_FIELD]: _versions, [TOMBSTONE_FIELD]: _tombstone, ...data } = own;
        const checked = this.models ? validateWireRecord((name) => this.models!.repository(name)?.properties, model, data, [], hidden ?? undefined) : { ...data };
        if (checked.uuid !== undefined && checked.uuid !== null && checked.uuid !== "" && checked.uuid !== uuid) {
          throw new ValidationError([{ message: "A change's record must carry the change's uuid." }]);
        }
        const set = hidden && Object.keys(checked).find((key) => hidden.has(key));
        if (set) throw new PolicyError(`Write to "${model}.${set}" denied for the current context.`);
        return checked;
      };
      let record: JsonObject | undefined;
      // The record the client's edit was made from, where the log doesn't have it: what a merge starts from.
      let baseRecord: JsonObject | null | undefined;
      if (change.baseRecord !== undefined) {
        baseRecord = change.baseRecord === null ? null : { ...checkRecord(change.baseRecord, "A change's baseRecord must be a record or null."), uuid };
      }
      if (kind === "saved") {
        record = checkRecord(change.record, `A saved change of "${model}" needs its record.`);
        // The record's identity and stamps are the change's: a replica compares against what the record
        // carries, so a stamp of the client's own choosing would outrank later changes there.
        record.uuid = uuid;
        record[VERSION_FIELD] = change.version;
        if (fieldVersions) record[FIELD_VERSIONS_FIELD] = fieldVersions;
      }
      if (hidden && fieldVersions && Object.keys(fieldVersions).some((key) => hidden.has(key))) {
        throw new PolicyError(`Write to a hidden field of "${model}" denied for the current context.`);
      }
      if (this.policy) {
        const stored = await this.target.latest!(model, uuid, ctx);
        if (stored && stored.kind === "saved" && stored.record) {
          if (!this.visible(model, stored.record, ctx) || (this.policy.write && !this.policy.write(model, stored.record, ctx))) {
            throw new PolicyError(`Write to "${model}" denied for the current context: record ${JSON.stringify(uuid)} is not writable by it.`);
          }
          for (const name of hidden ?? []) {
            if (stored.record[name] === undefined) continue;
            if (record) record[name] = stored.record[name]!;
            if (baseRecord) baseRecord[name] = stored.record[name]!;
          }
        }
        // A removal is judged by the record it removes (above); one that removes nothing removes nothing.
        if (kind === "saved" && this.policy.write && !this.policy.write(model, record as JsonObject, ctx)) {
          throw new PolicyError(`Write to "${model}" denied for the current context.`);
        }
      }
      // A removal's record is only its tombstone: built here, so a client can't slip data in with it.
      const tombstone: JsonObject = { uuid, [VERSION_FIELD]: change.version, [TOMBSTONE_FIELD]: true };
      return {
        ...change,
        record: kind === "saved" ? record : tombstone,
        ...(fieldVersions ? { fieldVersions } : {}),
        ...(baseRecord !== undefined ? { baseRecord } : {})
      };
    }
  }

  /** Refuse a version the server can't place in time, or one too far ahead of its clock. */
  private checkVersion(version: string): void {
    if (this.maxClockSkewMs === null) return;
    const physical = hlcPhysicalTime(version);
    if (physical === null) throw new VersionAheadError(`A change's version must be an HLC timestamp, not ${JSON.stringify(version)}.`);
    if (physical > Date.now() + this.maxClockSkewMs) {
      throw new VersionAheadError(`A change's version (${version}) is ahead of the server's clock by more than ${this.maxClockSkewMs}ms.`);
    }
  }
}

/** A pushed version the server won't take (see `SyncTargetAdapterOptions.maxClockSkewMs`). */
class VersionAheadError extends ValidationError {
  readonly code = "VERSION_AHEAD";
  constructor(message: string) {
    super([{ message }]);
    this.name = "VersionAheadError";
  }
}

function positive(name: string, value: number): number | undefined {
  if (!(value > 0)) throw new Error(`SyncTargetAdapter: ${name} must be a positive number (or Infinity).`);
  return value === Infinity ? undefined : Math.floor(value);
}

/** `fields` without those the library keeps for itself (`__…`): each store its own, whatever a client sends. */
function withoutOwn<T>(fields: Record<string, T>): Record<string, T> {
  return Object.fromEntries(Object.entries(fields).filter(([key]) => !isDerivedName(key)));
}

function isVersionMap(value: unknown): value is Record<string, string> {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((v) => typeof v === "string");
}

function fail(code: string, message: string): WireResponse {
  return { ok: false, error: { code, message } };
}

function deliver(subscriber: Subscriber): void {
  try {
    subscriber.onEvent(SYNC_NOTICE);
  } catch {
    // a host's send failing is the host's to handle; other subscribers still hear about it
  }
}
