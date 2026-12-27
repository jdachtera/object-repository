import type { ChangeEvent } from "../core/Backend.ts";
import type { Context, JsonObject, SchemaVersioning } from "../core/types.ts";
import { FIELD_VERSIONS_FIELD, SYSTEM_CONTEXT, TOMBSTONE_FIELD, VERSION_FIELD } from "../core/types.ts";
import { checkSchemaCompatibility, enforceSchema, type SchemaAdvertisement } from "../core/schema.ts";
import type { TransportAdapter, WireError, WireRequest, WireResponse, WireUnsubscribe } from "../core/Transport.ts";
import { SYNC_FEATURES } from "../core/SyncTarget.ts";
import type { SyncChange, SyncCursor, SyncPullResult, SyncPushResult, SyncRejection, SyncTarget } from "../core/SyncTarget.ts";
import type { SyncIgnored, SyncJudge, SyncLogged } from "../core/SyncTarget.ts";
import { fnv1a } from "../core/hash.ts";
import { notify } from "../core/notify.ts";
import { MAX_VERSION, NO_TEXT, hlcInPlace, hlcIsUnfit, hlcPhysicalTime, isLonger } from "../sync/hlc.ts";
import { fieldOf, hasField, LoggedRecord, loggedRecords, putField, recordKey, restamped } from "../sync/merge.ts";
import { answerRefused } from "../sync/refusedPush.ts";
import type { AccessPolicy } from "../backends/decorators/PolicyBackend.ts";
import { PolicyError } from "../backends/decorators/PolicyBackend.ts";
import { hiddenNames, mayWrite, readRule } from "../backends/util/ruleAnswers.ts";
import { ValidationError } from "../properties/schema.ts";
import { errorResponse, type ModelSource } from "./BackendAdapter.ts";
import { DEFAULT_MAX_RESULT_BYTES, fitting } from "./resultSize.ts";
import { validateWireRecord } from "./validateWrite.ts";
import type { AnyProperty } from "../properties/infer.ts";
import { parse } from "../expressions/parse.ts";
import { substituteNode } from "../repository/mirror.ts";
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
   * - `hide`: hidden fields are removed from pulled records and from the conflicts a push returns. A pushed change is
   *   taken without them, and they keep their stored values: a device sends the whole record with each edit, and may hold
   *   what it pulled before the field was hidden from it. The answer names them (`SyncPushResult.ignored`).
   *
   * With field-level sync the record judged is the one all the log's changes of it come to, not the latest change,
   * which holds its device's values of the fields it didn't set: that is what a pull sends, what a push replaces, and
   * what it makes of the record has to pass `write` too. So the target reads the changes of the records a pull or a
   * push names: run its `compact()` now and then. A removed record is judged by what it was before.
   * A policy needs a target with `latest()`, and for field-level sync one with `standing()` (both built-in targets
   * have them).
   */
  policy?: AccessPolicy;
  /**
   * The most changes one pull returns (default 1,000), and fewer where they are large (more than 64 MiB together);
   * the client pulls again for the rest.
   */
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

/**
 * A field of a removal's record in the log, for one of a record of which the log had nothing to judge it by: who sent it
 * (a hash), and the version of the removal it goes over that did count (`""`: none). It counts for that user alone.
 */
const UNJUDGED = "__unjudged";
type Unjudged = { by: string; over: string };

/**
 * How long (bytes) the name of a model and a record's uuid may be; a version, `MAX_VERSION`. A log has them in keys and
 * sorts by them, and what is too long for that fails with everything it is among: the next push of the record, whoever's
 * it is, or everybody's first pull. (Postgres takes 2,704 bytes in one key, which the three are in together.)
 */
const [MAX_MODEL, MAX_UUID] = [255, 1_800];

/**
 * What a database has no place for in a text (`NO_TEXT`), or sorts otherwise than a client: also the characters whose
 * UTF-16 is above that of those past U+FFFF. (Not asked of the versions of fields, by which no database sorts. A device
 * sends those of a whole record, also of fields that another one set under a version a server up to 3.0.0-rc.9 took.)
 */
const SORTS_OTHERWISE = /[\u0000\uE000-\uFFFF]|\p{Cs}/u;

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
  /** The last push under way that names a record, by its `recordKey` (`inTurn`). */
  private readonly pushing = new Map<string, Promise<void>>();
  /** The last notice that waited for a look at the records it is of. */
  private noticing: Promise<void> = Promise.resolve();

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
    if (!this.policy?.read || !this.target.standing || !this.subscribers.size || !changes?.some((change) => change.fieldVersions)) return this.tell(changes);
    // Field by field: who may hear of it is told by the record as it stands. If that can't be read, a notice too
    // many (it says nothing) is better than a replica left behind.
    const { target } = this;
    const named = changes.filter((change) => this.modelAllowed(change.model));
    this.noticing = Promise.resolve()
      .then(() => target.standing!(named, SYSTEM_CONTEXT))
      .then((logged) => [...loggedRecords(logged).values()].map((record) => record.standing!), () => undefined)
      .then((standing) => void (standing?.length === 0 || this.tell(standing)))
      .catch(() => undefined); // the push went through all the same
  }

  /** Of a change told of from outside, a subscriber gets what it gets of any: a notice, if it may pull the record. */
  published(event: ChangeEvent, ctx: Context): unknown {
    return this.modelAllowed(event.model) && (!event.record || this.visible(event.model, event.record, ctx)) ? SYNC_NOTICE : null;
  }

  private tell(changes?: readonly SyncChange[]): void {
    for (const subscriber of [...this.subscribers]) {
      try {
        if (changes?.length && !changes.some((change) => this.noticeVisible(change, subscriber.ctx))) continue;
      } catch {
        continue; // a rule that throws for this one (nobody is signed in, say) keeps nothing from the others: its pulls tell why
      }
      deliver(subscriber);
    }
  }

  /** Whether a subscriber with `ctx` may hear about `change` (its model is exposed and, for a save, the record readable). */
  private noticeVisible(change: SyncChange, ctx: Context): boolean {
    if (!this.modelAllowed(change.model)) return false;
    return change.kind === "removed" || this.visible(change.model, change.record, ctx);
  }

  private modelAllowed(model: unknown): model is string {
    if (typeof model !== "string" || !model || model.startsWith("_") || NO_TEXT.test(model) || isLonger(model, MAX_MODEL)) return false;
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
          const options = { ...(cap === undefined ? {} : { limit: cap }), ...(typeof holds === "string" ? { holds } : {}), ...(this.policy?.read ? { merged: true } : {}) };
          let result = await this.target.pull(cursor ?? null, ctx, options);
          // Large changes: fewer at a time, and the client pulls the rest as it does after any page.
          for (let most = result.changes.length; most > 1 && fitting(result.changes, DEFAULT_MAX_RESULT_BYTES) < result.changes.length; ) {
            most = Math.floor(most / 2);
            result = await this.target.pull(cursor ?? null, ctx, { ...options, limit: most });
          }
          return { ok: true, result: this.scopePull(result, ctx) };
        }
        case "push": {
          const { changes, part } = (request.params ?? {}) as { changes?: unknown; part?: unknown };
          if (changes !== undefined && !Array.isArray(changes)) return fail("INVALID_REQUEST", "push takes an array of changes.");
          const list = (changes ?? []) as SyncChange[];
          if (this.maxPush !== undefined && list.length > this.maxPush) {
            return fail("TOO_MANY_CHANGES", `A push may carry at most ${this.maxPush} changes; push the rest separately.`);
          }
          const atomic = this.target.atomic?.(ctx) ?? false;
          if (atomic && part === true) return fail("ATOMIC_PUSH", "A push is taken as a whole or not at all here: push all there is at once.");
          return { ok: true, result: await this.take(list, atomic, ctx) };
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
      this.report(error, request, ctx);
      return fail("SYNC_ERROR", "An internal error occurred.");
    }
  }

  /** Hand an error to `onError`: its own, and what goes wrong in the host (`TransportAdapter.report`). */
  report(error: unknown, request: WireRequest, ctx: Context): void {
    notify(() => this.onError?.(error, request, ctx));
  }

  /** The fields hidden from `ctx`, both halves of one being renamed, whose copy stays in the log once that is done. */
  private hidden(model: string, ctx: Context): ReadonlySet<string> | null {
    const names = this.policy && hiddenNames(this.policy, model, ctx);
    if (!names) return null;
    const hidden = new Set(names);
    for (const [name, property] of Object.entries(this.models?.repository(model)?.properties ?? {})) {
      const renamed = (property as AnyProperty & { mirrors?: string }).mirrors;
      if (renamed && (hidden.has(name) || hidden.has(renamed))) hidden.add(name).add(renamed);
    }
    hidden.delete("uuid");
    return hidden;
  }

  /** The renames of `model` in progress: a rule that names the new field is asked about the old one's value. */
  private mirrors(model: string): ReadonlyMap<string, string> {
    return this.models?.repository(model)?.mirrors ?? new Map();
  }

  /** Whether `ctx` may see `record` of `model` under the read policy. */
  private visible(model: string, record: JsonObject | undefined, ctx: Context): boolean {
    const filter = this.policy && readRule(this.policy, model, ctx);
    if (!filter) return true;
    if (record === undefined) return false;
    const mirrors = this.mirrors(model);
    return (mirrors.size ? parse(substituteNode(filter.serialize(), mirrors)) : filter).match(record);
  }

  /** Whether `ctx` may write `record` of `model` under the write policy. */
  private writable(model: string, record: JsonObject, ctx: Context): boolean {
    if (!this.policy) return true;
    const mirrors = this.mirrors(model);
    if (!mirrors.size) return mayWrite(this.policy, model, record, ctx);
    // `authoritative`, without a copy of the record: a push may have a thousand small changes of a large one.
    const before = [...mirrors.keys()].map((name) => [name, fieldOf(record, name)] as const);
    const held = [...mirrors].map(([canonical, legacy]) => [canonical, fieldOf(record, legacy)] as const);
    try {
      for (const [canonical, value] of held) putField(record, canonical, value);
      return mayWrite(this.policy, model, record, ctx);
    } finally {
      for (const [name, value] of before) putField(record, name, value);
    }
  }

  /** A change as `ctx` may see it, or `null` when it may not see it at all. */
  private visibleChange(stored: SyncChange, ctx: Context): SyncChange | null {
    // (What a merge started from is the server's alone: it has the stored values of the hidden fields.)
    const { baseRecord: _baseRecord, ...change } = stored;
    if (!this.modelAllowed(change.model)) return null;
    if (!change.record) return change;
    if (change.kind === "removed") return { ...change, record: withoutOwn(change.record) };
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

  /**
   * A push's answer as `ctx` may see it. It has each record once, however many changes of it were pushed: with every one
   * of them, a small push would have an answer of any size. (A client takes the last there is of a record.) A removal the
   * record was pushed without knowing of comes besides what the record is stored as.
   */
  private async scopeConflicts(result: SyncPushResult, ctx: Context): Promise<SyncPushResult> {
    const isRemoval = ({ kind }: SyncChange): boolean => kind === "removed";
    const conflicts = [...lastOfEach(result.conflicts.filter((change) => !isRemoval(change))), ...lastOfEach(result.conflicts.filter(isRemoval))];
    const merged = lastOfEach(result.merged);
    // Field by field, what beat a change is the record as it stands (now, with what else of this push went through).
    const refused = lastOfEach(result.rejected).flatMap((rejection) => rejection.current ?? []);
    const beaten = [...conflicts, ...refused].filter((change) => change.fieldVersions);
    const logged = this.policy?.read && beaten.length ? await this.logOf(beaten, ctx) : new Map<string, LoggedRecord>();
    const current = (change: SyncChange): SyncChange | null =>
      this.visibleChange((change.fieldVersions && logged.get(recordKey(change))?.standing) || change, ctx);
    return {
      ...result,
      conflicts: conflicts.flatMap((change) => current(change) ?? []),
      // A target that compares and sets answers merged changes and refusals with the stored record: as the client may see it.
      ...(result.merged ? { merged: merged.flatMap((change) => this.visibleChange(change, ctx) ?? []) } : {}),
      ...(result.rejected ? { rejected: withCurrent(result.rejected, (rejection) => rejection.current && current(rejection.current)) } : {})
    };
  }

  /**
   * Have the target store what it may of a push, and resolve its answer as `ctx` may see it. Each change is checked by
   * itself first, and then held to the policy by what its record is at the moment it is stored: by the target, which knows
   * that moment (`SyncPushOptions.judge`), or here, for one that doesn't ask.
   */
  private async take(changes: readonly SyncChange[], atomic: boolean, ctx: Context): Promise<SyncPushResult> {
    const accepted: SyncChange[] = [];
    const refused: SyncRejection[] = [];
    /** Of each record, what was left out of its changes as it is hidden from `ctx`. */
    const ignored = new Map<string, SyncIgnored>();
    const ignore = ({ model, uuid }: Pick<SyncChange, "model" | "uuid">, fields: readonly string[]): void => {
      const key = recordKey({ model, uuid });
      if (fields.length) ignored.set(key, { model, uuid, fields: [...new Set([...(ignored.get(key)?.fields ?? []), ...fields])] });
    };
    for (const change of changes) {
      try {
        const { taken, leftOut } = this.checkChange(change, ctx);
        accepted.push(taken);
        ignore(taken, leftOut);
      } catch (error) {
        const [model, uuid] = [change?.model, change?.uuid].map((name) => (typeof name === "string" ? name : "")) as [string, string];
        refused.push({ model, uuid, ...refusal(error) });
      }
    }
    if (atomic && refused.length) return { acknowledged: [], conflicts: [], rejected: await this.allRefused(accepted, refused, ctx) };
    const push = async (list: SyncChange[], judge?: SyncJudge): Promise<SyncPushResult> =>
      list.length ? this.target.push(list, ctx, judge && { judge }).catch(answerRefused) : { acknowledged: [], conflicts: [] };
    const judge = this.policy && this.judge(ctx, ignored);
    const answer =
      !judge || this.target.judges
        ? await push(accepted, judge)
        : await this.inTurn(accepted, () => this.judged(accepted, judge, push, atomic, ctx));
    // What a judge refused is told with what the record is once the push is stored, as what was refused before that.
    const looked = answer.rejected?.filter(({ current }) => current === undefined) ?? [];
    refused.push(...looked);
    // A target that reports its own pushes notifies through `targetFeed` instead.
    if (!this.target.subscribe && (answer.acknowledged.length || answer.merged?.length)) {
      const acknowledged = new Set(answer.acknowledged);
      this.notify([...accepted.filter((change) => acknowledged.has(change.uuid)), ...(answer.merged ?? [])]);
    }
    await this.noticing; // a host may end with the answer (a Worker)
    const told = answer.rejected?.filter((rejection) => !looked.includes(rejection)) ?? [];
    const { rejected, ignored: _theirs, ...result } = await this.scopeConflicts({ ...answer, rejected: told }, ctx);
    const all = [...rejected!, ...(await this.lookedUp(refused, ctx))];
    for (const each of answer.ignored ?? []) {
      // The target is another server's. (It may name one that this one gave its default.)
      const own = changes.filter((change) => change?.uuid === each.uuid && change.model === each.model);
      const sent = new Set(own.flatMap(({ record, fieldVersions }) => [...Object.keys(record ?? {}), ...Object.keys(fieldVersions ?? {})]));
      ignore(each, each.fields.filter((name) => sent.has(name)));
    }
    // (Of a change that wasn't taken, there is more to tell than that.)
    const [acknowledged, merged] = [new Set(answer.acknowledged), new Set(answer.merged?.map(recordKey))];
    const without = [...ignored].filter(([key, { uuid }]) => acknowledged.has(uuid) || merged.has(key)).map(([, each]) => each);
    return { ...result, ...(all.length ? { rejected: all } : {}), ...(without.length ? { ignored: without } : {}) };
  }

  /** `push`, to a target that doesn't judge: by what it has of the records before. */
  private async judged(
    changes: readonly SyncChange[],
    judge: SyncJudge,
    push: (list: SyncChange[]) => Promise<SyncPushResult>,
    atomic: boolean,
    ctx: Context
  ): Promise<SyncPushResult> {
    const logged = await this.logOf(changes, ctx);
    const accepted: SyncChange[] = [];
    const conflicts: SyncChange[] = [];
    const rejected: SyncRejection[] = [];
    for (const change of changes) {
      const record = logged.get(recordKey(change)) ?? new LoggedRecord();
      logged.set(recordKey(change), record);
      const verdict = judge(change, record);
      if (!verdict) conflicts.push(record.standing!);
      else if ("code" in verdict) rejected.push({ model: change.model, uuid: change.uuid, ...verdict });
      else {
        accepted.push(verdict);
        // The next change of the record in this push is judged by what this one leaves. (Not one that names its base:
        // whether that is taken, and as what, is the target's to say.)
        if (change.fieldVersions || change.base === undefined) record.add(verdict);
      }
    }
    if (atomic && rejected.length) return { acknowledged: [], conflicts, rejected: await this.allRefused(accepted, rejected, ctx) };
    const result = await push(accepted);
    conflicts.unshift(...(result.conflicts ?? []));
    rejected.unshift(...(result.rejected ?? []));
    return { ...result, conflicts, ...(rejected.length ? { rejected } : {}) };
  }

  /**
   * Run `push`, which looks at the records `changes` are of and then stores the changes, once the pushes under way that
   * name one of them are done. What one of those stored in between would be replaced unseen: a record that became
   * another's, or the new value of a field that is hidden from this client.
   */
  private async inTurn<T>(changes: readonly SyncChange[], push: () => Promise<T>): Promise<T> {
    const keys = new Set(changes.map(recordKey));
    const run = Promise.all(new Set([...keys].map((key) => this.pushing.get(key)))).then(push);
    const done = run.then(() => undefined, () => undefined);
    for (const key of keys) this.pushing.set(key, done);
    try {
      return await run;
    } finally {
      for (const key of keys) if (this.pushing.get(key) === done) this.pushing.delete(key);
    }
  }

  /**
   * The refusals of an all-or-nothing push some changes of which were refused: of all of them. A stamp too far ahead
   * keeps its edit, which comes again under another; so either all of them do, or none.
   */
  private async allRefused(others: readonly SyncChange[], refused: readonly SyncRejection[], ctx: Context): Promise<SyncRejection[]> {
    const again = refused.every(({ code }) => code === "VERSION_AHEAD");
    const why = again
      ? { code: "VERSION_AHEAD", message: "Another change of this push is stamped ahead of the server's clock; none was stored." }
      : { code: "NOT_APPLIED", message: "Another change of this push was refused; none was stored." };
    const all = refused.map((each) => (each.code === "VERSION_AHEAD" ? { ...each, ...why } : each));
    return this.lookedUp([...all, ...others.map(({ model, uuid }) => ({ model, uuid, ...why }))], ctx);
  }

  /**
   * These refusals with what the client should hold instead: the server's own version, as the client may see it; `null`
   * where the server has nothing for it that it may see. Left out where the server can't look.
   */
  private async lookedUp(refused: readonly SyncRejection[], ctx: Context): Promise<SyncRejection[]> {
    if (!this.target.standing && !this.target.latest) return [...refused];
    const known = ({ model, uuid }: SyncRejection): boolean => this.modelAllowed(model) && uuid !== "" && !NO_TEXT.test(uuid);
    const logged = await this.logOf(refused.filter(known), ctx);
    return withCurrent(refused, (rejection) => {
      if (!known(rejection)) return undefined;
      const standing = logged.get(recordKey(rejection))?.standing;
      return standing ? this.visibleChange(standing, ctx) : null;
    });
  }

  /** What the target has logged of the records `changes` name, by `recordKey`. */
  private async logOf(changes: ReadonlyArray<Pick<SyncChange, "model" | "uuid">>, ctx: Context): Promise<Map<string, LoggedRecord>> {
    const { target } = this;
    const named = [...new Map(changes.map(({ model, uuid }) => [recordKey({ model, uuid }), { model, uuid }])).values()];
    if (!named.length) return new Map();
    if (target.standing) return loggedRecords(await target.standing(named, ctx));
    const latest = target.latest ? await Promise.all(named.map(({ model, uuid }) => target.latest!(model, uuid, ctx))) : [];
    return loggedRecords(latest.filter((change) => change !== null));
  }

  /** The policy as a target asks it about each change it is to store under `ctx`. `ignored`: what was left out of the changes, by record. */
  private judge(ctx: Context, ignored: ReadonlyMap<string, SyncIgnored>): SyncJudge {
    return (change, logged, as) => {
      try {
        if (as !== "base") return this.authorize(change, logged, as === "merged", ctx, ignored.get(recordKey(change))?.fields);
        // A merge is told what its base was: of a record that was another's then, it would tell that on.
        if (this.visible(change.model, change.record, ctx)) return change;
        throw new PolicyError(`"${change.model}" can't be merged from there.`);
      } catch (error) {
        return refusal(error);
      }
    };
  }

  /**
   * Hold a pushed change to the policy, given what is logged of its record; throws `PolicyError` to refuse it. The record
   * must be the context's to write as it stands, and so must what the change makes of it: merged field by field, a value
   * the change didn't set is the stored one, whatever it carries for it. It has to pass as it was sent, too: a table
   * the server keeps from the log is made from that. Answers the change with the values the record has of the fields that are
   * hidden from it. (`leftOut`: those of them that it was sent with.)
   *
   * A removed record is still whose it was: what it held is in the log, and an edit later than the removal brings it back.
   * So all that is said of it is judged by the record from before, whether it brings it back or not, but for a change that
   * makes it anew. One that isn't the context's to say, and that changes nothing now, comes to nothing (`null`).
   *
   * Where the log has nothing of the record but a removal, or nothing at all, nobody can say whose it was. A removal is
   * taken all the same (a device may have made the record and removed it before it ever synced), but holds back only its
   * own user (`UNJUDGED`): another's change made before it is stored past it. A field-level save that doesn't
   * bring the record back comes to nothing: it would lie in wait for one that does.
   */
  private authorize(sent: SyncChange, logged: SyncLogged, merged: boolean, ctx: Context, leftOut: readonly string[] = []): SyncChange | null {
    const { model, uuid, kind, fieldVersions } = sent;
    const denied = (why = "."): PolicyError => new PolicyError(`Write to "${model}" denied for the current context${why}`);
    const named = `record ${JSON.stringify(uuid)}`;
    if (merged) {
      if (kind === "removed" || this.writable(model, sent.record!, ctx)) return sent;
      throw denied(`: merged with what the server has of it, ${named} is not writable by it.`);
    }
    const removal = logged.standing?.kind === "removed" ? logged.standing.version : null;
    const unjudged = removal === null ? undefined : (logged.standing!.record?.[UNJUDGED] as Unjudged | undefined);
    const by = fnv1a(JSON.stringify(ctx.identity?.id ?? null));
    const held = kind === "saved" && unjudged && unjudged.by !== by && sent.version <= removal! && sent.version > unjudged.over;
    const change = held ? restamped(sent, hlcInPlace(removal!, "server")) : sent;
    const isRemoved = removal !== null && (kind === "removed" || change.version <= removal); // still, with this change
    const madeAfter = fieldVersions && hasField(fieldVersions, TOMBSTONE_FIELD) ? fieldVersions[TOMBSTONE_FIELD]! : "";
    const anew = removal !== null && kind === "saved" && (!fieldVersions || (madeAfter >= removal && !isRemoved));
    const before = anew ? undefined : logged.saved?.record;
    const kept: JsonObject = {}; // the stored values of the fields hidden from it
    if (before) {
      if (!this.visible(model, before, ctx) || !this.writable(model, before, ctx)) {
        if (isRemoved) return null;
        throw denied(`: ${named} is not writable by it.`);
      }
      for (const name of this.hidden(model, ctx) ?? []) if (hasField(before, name)) kept[name] = before[name]!;
    }
    const own = {
      ...change,
      ...(kind === "saved" ? { record: { ...change.record, ...kept } } : {}),
      ...(change.baseRecord ? { baseRecord: { ...change.baseRecord, ...kept } } : {})
    };
    if (kind === "removed") {
      if (before) return own; // judged by the record it removes, above
      return { ...own, record: { ...own.record, [UNJUDGED]: { by, over: unjudged?.over ?? removal ?? "" } } };
    }
    if (fieldVersions && isRemoved && !before) return null;
    // A new record has no stored value of a hidden field. Without one that its model requires it can't be taken.
    const properties: Record<string, AnyProperty & { required?: boolean }> = this.models?.repository(model)?.properties ?? {};
    const unmet = before ? undefined : leftOut.find((name) => hasField(properties, name) && properties[name]!.required);
    if (unmet !== undefined) throw new PolicyError(`Write to "${model}.${unmet}" denied for the current context.`);
    if (!this.writable(model, own.record!, ctx)) throw denied();
    if (fieldVersions && !this.writable(model, logged.made(own)!, ctx)) {
      throw denied(`: with what the server has of it, ${named} is not writable by it.`);
    }
    return own;
  }

  /**
   * Check one pushed change by itself; throws `ValidationError` or `PolicyError` to refuse it. Answers it without the fields
   * that are hidden from `ctx`, and the names of those (`leftOut`).
   *
   * Whether the user has changed one or the device just had it isn't told apart by the stored value: a client could try
   * values until one is taken for the hidden one.
   */
  private checkChange(change: SyncChange, ctx: Context): { taken: SyncChange; leftOut: string[] } {
    {
      if (typeof change !== "object" || change === null) throw new ValidationError([{ message: "A change must be an object." }]);
      const { model, uuid, kind } = change;
      if (!this.modelAllowed(model)) throw new PolicyError(`Model "${String(model)}" is not exposed.`);
      if (typeof uuid !== "string" || !uuid || NO_TEXT.test(uuid)) {
        throw new ValidationError([{ message: "A change's uuid must be a non-empty string." }]);
      }
      if (isLonger(uuid, MAX_UUID)) throw new ValidationError([{ message: `A change's uuid can't be longer than ${MAX_UUID} bytes.` }]);
      if (kind !== "saved" && kind !== "removed") throw new ValidationError([{ message: `A change's kind must be "saved" or "removed".` }]);
      if (typeof change.version !== "string") throw new ValidationError([{ message: "A change's version must be a string." }]);
      this.checkVersion(change.version);
      if (change.base !== undefined && change.base !== null && typeof change.base !== "string") {
        throw new ValidationError([{ message: "A change's base must be a version string or null." }]);
      }
      for (const stamp of Object.values(change.fieldVersions ?? {})) this.checkVersion(stamp, NO_TEXT);
      if (change.fieldVersions !== undefined && !isVersionMap(change.fieldVersions)) {
        throw new ValidationError([{ message: "A change's fieldVersions must map field names to versions." }]);
      }
      // Its version is the highest, or a removal later than the change wouldn't be later than all it says: a field of it
      // could outlast that, and turn up in a record another user makes under the uuid.
      if (Object.values(change.fieldVersions ?? {}).some((stamp) => stamp > change.version)) {
        throw new ValidationError([{ message: "A change's version must be at least as high as those of its fields." }]);
      }
      // A name every object answers to is no field, as in the record (`validateWireRecord`), unless it is declared. (Others
      // that a record can't have say nothing: up to 3.0.0-rc.9 clients send versions of `_version` and of paths, too.)
      const declared = this.models?.repository(model)?.properties;
      const isOdd = (name: string): boolean => (name in Object.prototype && !hasField(declared!, name)) || name.includes("\u0000");
      const odd = declared && Object.keys(change.fieldVersions ?? {}).find(isOdd);
      if (odd !== undefined) {
        throw new ValidationError([{ message: `A change's fieldVersions name ${JSON.stringify(odd)}, which can't be a field.` }]);
      }
      const hidden = this.hidden(model, ctx);
      const withoutHidden = <T>(fields: Record<string, T>): Record<string, T> =>
        hidden ? Object.fromEntries(Object.entries(fields).filter(([name]) => !hidden.has(name))) : fields;
      // (A removal is of the whole record.)
      const fieldVersions = kind === "saved" && change.fieldVersions ? withoutHidden(withoutOwn(change.fieldVersions)) : undefined;
      const checkRecord = (sent: unknown, missing: string): JsonObject => {
        if (typeof sent !== "object" || sent === null || Array.isArray(sent)) throw new ValidationError([{ message: missing }]);
        // The sync layer's own bookkeeping rides in the record; the rest is the model's data.
        const own = withoutOwn(sent as JsonObject);
        const { [VERSION_FIELD]: _stamp, [FIELD_VERSIONS_FIELD]: _versions, [TOMBSTONE_FIELD]: _tombstone, ...all } = own;
        const data = withoutHidden(all);
        const checked = this.models ? validateWireRecord((name) => this.models!.repository(name)?.properties, model, data, [], hidden ?? undefined) : { ...data };
        if (checked.uuid !== undefined && checked.uuid !== null && checked.uuid !== "" && checked.uuid !== uuid) {
          throw new ValidationError([{ message: "A change's record must carry the change's uuid." }]);
        }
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
      // A removal's record is only its tombstone: built here, so a client can't slip data in with it.
      const tombstone: JsonObject = { uuid, [VERSION_FIELD]: change.version, [TOMBSTONE_FIELD]: true };
      const sent = kind === "saved" ? [...Object.keys(change.record!), ...Object.keys(change.fieldVersions ?? {})] : [];
      // Of the change itself only what is known of one: the rest would be passed on to whoever pulls it.
      const taken: SyncChange = {
        model,
        uuid,
        kind,
        version: change.version,
        ...(change.base !== undefined ? { base: change.base } : {}),
        record: kind === "saved" ? record : tombstone,
        ...(fieldVersions ? { fieldVersions } : {}),
        ...(baseRecord !== undefined ? { baseRecord } : {})
      };
      return { taken, leftOut: hidden ? [...new Set(sent)].filter((name) => hidden.has(name)) : [] };
    }
  }

  /** Refuse a version the server can't place in time, one too far ahead of its clock, or one a store can't keep in its place. */
  private checkVersion(version: string, unfit = SORTS_OTHERWISE): void {
    if (typeof version === "string" && hlcIsUnfit(version, unfit)) {
      const why = `at most ${MAX_VERSION} bytes long, without NUL or a character from U+E000 to U+FFFF`;
      throw new VersionAheadError(`A change's version has to be ${why}: give the device another nodeId.`);
    }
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

/** The last of these for each record they are of. */
function lastOfEach<T extends Pick<SyncChange, "model" | "uuid">>(list: readonly T[] = []): T[] {
  return [...new Map(list.map((each) => [recordKey(each), each])).values()];
}

/** Refusals with what the server has instead, the last one of each record; the others say nothing of it. */
function withCurrent(
  refused: readonly SyncRejection[],
  current: (rejection: SyncRejection) => SyncChange | null | undefined
): SyncRejection[] {
  const last = new Set(lastOfEach(refused));
  return refused.map((rejection) => {
    const { current: _current, ...rest } = rejection;
    const has = last.has(rejection) ? current(rejection) : undefined;
    return has === undefined ? rest : { ...rest, current: has };
  });
}

/** Why a change is refused that was found to be, by the policy or the model; anything else thrown is the server's to see to. */
function refusal(error: unknown): Pick<SyncRejection, "code" | "message"> {
  if (!(error instanceof ValidationError || error instanceof PolicyError)) throw error;
  return { code: error.code, message: error.message };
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
