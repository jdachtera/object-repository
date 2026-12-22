import {
  isAggregating,
  isCounting,
  isMultiPatching,
  isTextSearching,
  isVectorSearching,
  type Backend,
  type ChangeEvent,
  type IndexSpec,
  type MultiPatchingBackend,
  type PatchOp,
  type PersistedChange,
  type UnmetRemoval,
  type Unsubscribe
} from "../core/Backend.ts";
import type { Context, JsonObject, JsonValue, SchemaVersioning } from "../core/types.ts";
import type { ExpressionNode } from "../core/QueryPlan.ts";
import { copyStored } from "../core/copy.ts";
import { and, eq, inList } from "../expressions/builders.ts";
import { namedPaths } from "../expressions/names.ts";
import { parse } from "../expressions/parse.ts";
import { parseValue } from "../expressions/values.ts";
import { applyPatch } from "../repository/patch.ts";
import { unchanged } from "../backends/util/unchanged.ts";
import { migrationTarget } from "../core/Backend.ts";
import { BackendJournal, type JournalRow } from "../migrations/journal.ts";
import { checkSchemaCompatibility, enforceSchema, type SchemaAdvertisement } from "../core/schema.ts";
import type { AggregatePlan, QueryPlan } from "../core/QueryPlan.ts";
import { reduceAggregatePlan } from "../expressions/aggregateReduce.ts";
import type { TransportAdapter, WireRequest, WireResponse } from "../core/Transport.ts";
import { executeCommand, CommandError, type CommandMap, type CommandReply } from "./command.ts";
import { ValidationError } from "../properties/schema.ts";
import { RemovalConditionError, ScanLimitError } from "../core/errors.ts";
import { vectorIssue, type VectorMetric } from "../core/vector.ts";
import { nearestRows } from "../repository/nearest.ts";
import { PolicyError, joinsAnotherModel } from "../backends/decorators/PolicyBackend.ts";
import { UniqueConstraintError } from "../backends/util/unique.ts";
import type { AnyProperty, PropertyMap } from "../properties/infer.ts";
import { compactName, isDerivedName as isDerived, derivedTouched, withDerivedDirty, type DerivedField } from "../repository/derived.ts";
import { isFieldName, validateWireRecord, type ModelLookup } from "./validateWrite.ts";
import { FeedSessions, type FeedResumeOptions, type FeedSubscription } from "./feedSessions.ts";

/** The models a server defines: a `RepositoryManager` (or anything that looks up a model's properties). */
export interface ModelSource {
  repository(
    model: string
  ): { readonly properties: PropertyMap; readonly derived?: readonly DerivedField[]; readonly indexes?: readonly IndexSpec[] } | undefined;
}

/**
 * How a `BackendAdapter` serves a backend over a transport: it exposes only the models the server
 * defines and validates every write against them.
 */
export interface BackendAdapterOptions {
  /** The store to serve — usually a `PolicyBackend` (or another decorator stack) over the real one. */
  backend: Backend;
  /**
   * The server's model definitions, usually its `RepositoryManager`. Every record a client persists is
   * checked against its model as a local `save` would build it (types, `required`, defaults, relation
   * shapes, no computed or reserved fields) and refused with `VALIDATION_FAILED` otherwise, and only
   * these models are reachable. Omit it only for a backend that validates on its own.
   */
  models: ModelSource | null;
  /**
   * Narrows which of the defined models a client may reach (default: all of them). Without `models`,
   * the only list of what is exposed. Reserved models (names starting with `_`) are never reachable.
   */
  expose?: Iterable<string>;
  /** Task-based RPC handlers dispatched on the `command` message (the command plane). */
  commands?: CommandMap;
  /**
   * The most rows one `query`/`queryUuids` may return (default 10,000). A request whose result would be
   * larger is refused with `TOO_MANY_ROWS` rather than cut short, so a client never mistakes a partial
   * result for the whole one: page through larger results (`page()`, `limit`). `Infinity` lifts it.
   */
  maxRows?: number;
  /**
   * How many records a client's `nearest()` may read here, on a store without a vector search of its own,
   * before it fails with `ScanLimitError` (default, as in process: 20,000 full vectors, 200,000 compact
   * copies). A client's own `maxScan` doesn't apply: the search runs here, and only its hits are sent.
   */
  maxScan?: number;
  /** The server's schema fingerprint (`manager.fingerprint()`); enables the drift check on handshake. */
  fingerprint?: string;
  /**
   * The server's declared schema versions. When the client advertises them too, compatibility is judged
   * by range instead of fingerprint equality, so a client mid-way through a rolling deploy can connect.
   */
  schema?: SchemaVersioning;
  /**
   * Called with every error a request fails with that the client is told only "An internal error
   * occurred" about (a store or driver error, a bug), so the server can log it. Refusals the client is
   * told about in full (validation, unique keys, the access policy, schema checks) don't come here.
   */
  onError?: (error: unknown, request: WireRequest, ctx: Context) => void;
  /**
   * Let a client whose change feed dropped resume it without a gap (default: on, for 30 s and the last
   * 500 events of each subscriber; `false` turns it off). The events a dropped subscriber misses are
   * kept for it as its own context sees them, so the read policy applies to the replay too.
   */
  feedResume?: FeedResumeOptions | false;
}

const DEFAULT_MAX_ROWS = 10_000;

/**
 * Server side of the transport boundary (ARCHITECTURE.md §10): wraps a real `Backend`, decodes a
 * `WireRequest`, dispatches to the backend, and encodes the result. Writes arrive batched on the
 * `persist` message (the client buffers `save`/`remove` locally and flushes them together), so the
 * boundary is one round-trip per unit of work.
 *
 * Authentication (establishing `ctx`) and authorization (a PolicyBackend below this adapter) live
 * outside it — see §8.
 */
export class BackendAdapter implements TransportAdapter {
  private readonly allowedModels?: ReadonlySet<string>;
  private readonly backend: Backend;
  private readonly schemaFingerprint?: string;
  private readonly commands?: CommandMap;
  private readonly schema?: SchemaVersioning;
  /** Refuse a result over this many rows (undefined: no cap). */
  private readonly maxRows?: number;
  private readonly maxScan?: number;
  /** The server's models, when writes are validated against them. */
  private readonly models?: ModelSource;
  private readonly onError?: (error: unknown, request: WireRequest, ctx: Context) => void;
  /** The change-feed sessions a dropped subscriber can resume (`feedResume`). */
  private readonly feeds?: FeedSessions;

  constructor(options: BackendAdapterOptions) {
    this.backend = options.backend;
    if (options.feedResume !== false) {
      this.feeds = new FeedSessions(
        (listener, ctx) =>
          this.backend.changes((event) => {
            if (this.modelAllowed(event.model)) listener(event);
          }, ctx),
        options.feedResume ?? {}
      );
    }
    this.schemaFingerprint = options.fingerprint;
    this.commands = options.commands;
    this.schema = options.schema;
    this.models = options.models ?? undefined;
    this.onError = options.onError;
    const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
    if (!(maxRows >= 1)) throw new Error("BackendAdapter: maxRows must be at least 1 (or Infinity).");
    this.maxRows = maxRows === Infinity ? undefined : Math.floor(maxRows);
    if (options.maxScan !== undefined && !(options.maxScan >= 1)) throw new Error("BackendAdapter: maxScan must be at least 1.");
    this.maxScan = options.maxScan;
    if (options.models === undefined) {
      throw new Error("BackendAdapter: pass `models` (the server's RepositoryManager), or `models: null` for a backend that validates writes itself.");
    }
    this.allowedModels = options.expose ? new Set(options.expose) : undefined;
  }

  private advertisement(): SchemaAdvertisement {
    return {
      ...(this.schemaFingerprint === undefined ? {} : { fingerprint: this.schemaFingerprint }),
      ...(this.schema ?? {})
    };
  }

  /**
   * Validate the paging a client sent. Under `maxRows` the plan asks for one row more than allowed, so
   * `capped` can tell an oversized result.
   */
  private clamp(plan: QueryPlan): QueryPlan {
    const asked = (plan.paging ?? {}) as { start?: unknown; end?: unknown };
    if (
      !Number.isInteger(asked.start) ||
      (asked.start as number) < 0 ||
      (asked.end !== undefined && (!Number.isInteger(asked.end) || (asked.end as number) < (asked.start as number)))
    ) {
      throw new InvalidRequest("paging.start must be a non-negative integer, and paging.end an integer.");
    }
    if (this.maxRows !== undefined) {
      const cap = plan.paging.start + this.maxRows + 1;
      const end = plan.paging.end === undefined ? cap : Math.min(plan.paging.end, cap);
      return { ...plan, paging: { ...plan.paging, end } };
    }
    return plan;
  }

  /** Refuse a result over `maxRows`: a client must not take a cut-short result for the whole one. */
  private capped<T>(rows: T[]): WireResponse {
    if (this.maxRows !== undefined && rows.length > this.maxRows) {
      return err("TOO_MANY_ROWS", `The result has more than ${this.maxRows} rows; page through it (limit / page()).`, { maxRows: this.maxRows });
    }
    return ok(rows);
  }

  /**
   * Reject reserved (`_`-prefixed) models always, anything the server's `models` don't define, and
   * anything outside the allow-list when one is set.
   */
  private modelAllowed(model: string): boolean {
    if (typeof model !== "string" || model.startsWith("_")) return false;
    if (this.models && !this.models.repository(model)) return false;
    return this.allowedModels ? this.allowedModels.has(model) : true;
  }

  /**
   * The model and the filter of a request, or of its plan: a model this adapter exposes, and a filter every
   * backend can evaluate on that model's records alone. One that names another model (a semi-join, which a
   * client's repository resolves by a read of its own) would reach past `expose` and that model's read rules.
   */
  private readable(source: unknown): { model: string; where: ExpressionNode } {
    const { model, where } = (isRecord(source) ? source : {}) as { model?: unknown; where?: unknown };
    if (typeof model !== "string" || !this.modelAllowed(model)) throw new InvalidRequest(`Model "${String(model)}" is not exposed.`, "FORBIDDEN_MODEL");
    try {
      parse(where as ExpressionNode).serialize(); // reaches every node of it
    } catch {
      throw new InvalidRequest("The filter is missing or malformed.");
    }
    if (joinsAnotherModel(where as ExpressionNode)) throw new InvalidRequest("A filter can't name another model: read that model first.");
    return { model, where: where as ExpressionNode };
  }

  /** What each of a client's removals is conditional on (`Backend.remove`), checked as the filter of a read is. */
  private removalConditions(removes: ReadonlyArray<{ model: string; condition?: unknown }>, conditions: unknown): (change: { condition?: number }) => { where: ExpressionNode; unmet?: UnmetRemoval } | undefined {
    const checked = new Set<string>();
    for (const { model, condition } of removes) {
      if (condition === undefined || checked.has(`${String(condition)}\0${model}`)) continue;
      const named = Array.isArray(conditions) && Number.isInteger(condition) ? (conditions[condition as number] as unknown) : undefined;
      if (!isRecord(named) || !(named.unmet === undefined || named.unmet === "ignore" || named.unmet === "fail")) {
        throw new InvalidRequest("A removal's condition must be one of the request's.");
      }
      this.readable({ model, where: named.where });
      checked.add(`${String(condition)}\0${model}`);
    }
    return ({ condition }) => (condition === undefined ? undefined : (conditions as Array<{ where: ExpressionNode; unmet?: UnmetRemoval }>)[condition]);
  }

  private planOf<P extends QueryPlan | AggregatePlan>(params: unknown): P {
    const plan = isRecord(params) ? params.plan : undefined;
    this.readable(plan);
    return plan as P;
  }

  /** What `model`'s portable indexes keep, as the server declares them. */
  private derivedOf(model: string): readonly DerivedField[] {
    return this.models?.repository(model)?.derived ?? [];
  }

  private readonly lookup: ModelLookup = (model) => this.models?.repository(model)?.properties;

  async handle(request: WireRequest, ctx: Context): Promise<WireResponse> {
    try {
      if (request.method !== "handshake") {
        const refusal = enforceSchema(request.schema, this.advertisement());
        if (refusal && !refusal.compatible) return err(refusal.code, refusal.message);
      }
      switch (request.method) {
        case "handshake": {
          const client = request.params as unknown as SchemaAdvertisement;
          const server: SchemaAdvertisement = {
            ...(this.schemaFingerprint === undefined ? {} : { fingerprint: this.schemaFingerprint }),
            ...(this.schema ?? {})
          };
          const verdict = checkSchemaCompatibility(client, server);
          if (!verdict.compatible) return err(verdict.code, verdict.message);
          // The optional methods this server answers, so a client uses them only where they are served.
          const methods = isMultiPatching(this.backend) ? (this.backend.capabilities.insertOnly ? ["patchMany", "upsert"] : ["patchMany"]) : [];
          methods.push("vectorSearch");
          if (isTextSearching(this.backend)) methods.push("textSearch");
          return ok({ fingerprint: this.schemaFingerprint ?? null, ...(this.schema ?? {}), methods });
        }
        case "query": {
          const plan = this.planOf<QueryPlan>(request.params);
          return this.capped(await this.backend.query(this.clamp(plan), ctx));
        }
        case "queryUuids": {
          const plan = this.planOf<QueryPlan>(request.params);
          // Only uuids: not held to `maxRows` (set-based writes and relation loads read them in bulk).
          if (this.maxRows !== undefined) return ok(await this.backend.queryUuids(this.clampedUuids(plan), ctx));
          return this.capped(await this.backend.queryUuids(this.clamp(plan), ctx));
        }
        case "count": {
          const plan = this.planOf<QueryPlan>(request.params);
          const whole = { ...plan, paging: { start: 0 } };
          if (isCounting(this.backend)) return ok(await this.backend.count(whole, ctx));
          return ok((await this.backend.queryUuids(whole, ctx)).length);
        }
        case "aggregate": {
          const plan = this.planOf<AggregatePlan>(request.params);
          // Reduce next to the data: natively if the store compiles `GROUP BY` / `$group`, else with
          // the shared reference reducer over the filtered rows. Either way only the summary returns.
          if (isAggregating(this.backend)) return this.capped(await this.backend.aggregate(plan, ctx));
          const rows = await this.backend.query({ model: plan.model, where: plan.where, order: [], paging: { start: 0 } }, ctx);
          return this.capped(reduceAggregatePlan(plan, rows));
        }
        case "textSearch": {
          const { model, where, paging } = this.clamp(this.planOf<QueryPlan>(request.params));
          const { index, query, match } = request.params as { index?: unknown; query?: unknown; match?: unknown };
          if (typeof index !== "string" || typeof query !== "string" || !(match === undefined || typeof match === "string")) {
            return err("INVALID_REQUEST", "textSearch takes an index, a query and a match.");
          }
          // `null` is "not here": the client then searches by reads. So it is for a `match` this server doesn't know.
          if (!isTextSearching(this.backend) || !(match === undefined || match === "all" || match === "any")) return ok(null);
          const hits = await this.backend.textSearch({ model, where, order: [], paging }, index, query, ctx, match ? { match } : {});
          return hits ? this.capped(hits) : ok(null);
        }
        case "vectorSearch": {
          const { model, where } = this.planOf<QueryPlan>(request.params);
          const hits = await this.vectorSearch(model, where, (request.params as { search?: unknown }).search, ctx);
          return hits ? this.capped(hits) : ok(null);
        }
        case "persist": {
          const { saves, removes, conditions = [] } = request.params as unknown as {
            saves: PersistedChange[];
            removes: Array<PersistedChange & { condition?: number }>;
            conditions?: Array<{ where: ExpressionNode; unmet?: UnmetRemoval }>;
          };
          if (!Array.isArray(saves) || !Array.isArray(removes)) return err("INVALID_RECORD", "persist takes arrays of saves and removes.");
          for (const change of [...saves, ...removes]) {
            if (typeof change !== "object" || change === null) return err("INVALID_RECORD", "A change must be an object.");
            if (change.insert !== undefined && change.insert !== "fail" && change.insert !== "ignore") {
              return err("INVALID_RECORD", 'insert must be "fail" or "ignore".');
            }
            if (!this.modelAllowed(change.model)) return err("FORBIDDEN_MODEL", `Model "${change.model}" is not exposed.`);
            // Every store stringifies a uuid it deletes or updates by, so `["<uuid>"]` would name a real
            // row while slipping past checks that look for a string. A save may omit it (a fresh insert).
            const uuid = (change.record as { uuid?: unknown } | null)?.uuid;
            const fresh = saves.includes(change) && (uuid === undefined || uuid === null || uuid === "");
            if (!fresh && (typeof uuid !== "string" || !uuid)) return err("INVALID_RECORD", "A record's uuid must be a non-empty string.");
          }
          const conditionOf = this.removalConditions(removes, conditions);
          let checked: PersistedChange[];
          try {
            checked = saves.map((change) => (this.models ? this.checkSave(change, ctx) : change));
          } catch (error) {
            if (error instanceof ValidationError) return errorResponse(error);
            throw error;
          }
          try {
            for (const change of checked) this.backend.save(change.model, change.record, ctx, change.dirty, change.insert);
            for (const change of removes) {
              const { where, unmet } = conditionOf(change) ?? {};
              this.backend.remove(change.model, change.record, ctx, where, unmet);
            }
          } catch (error) {
            // A save refused part-way (a PolicyBackend checks each as it is queued) leaves the ones before
            // it queued — the next request's persist would write them under its own context.
            this.backend.discardPending?.();
            throw error;
          }
          const { saved, removed } = await this.backend.persist(ctx);
          return ok({ saved, removed: removed.map(({ model, record }) => ({ model, record: { uuid: record.uuid } })) });
        }
        case "patchMany": {
          if (!isMultiPatching(this.backend)) return err("UNSUPPORTED_METHOD", "This server's store can't patch in place.");
          const { model, where } = this.readable(request.params);
          const { ops } = request.params as { ops?: unknown };
          const refused = this.refuseOps(model, ops);
          if (refused) return err("INVALID_REQUEST", refused);
          return ok(await this.patchMany(this.backend, model, where, ops as Record<string, PatchOp>, ctx));
        }
        case "upsert": {
          if (!isMultiPatching(this.backend) || !this.backend.capabilities.insertOnly) return err("UNSUPPORTED_METHOD", "This server's store can't upsert atomically.");
          const { model, where } = this.readable(request.params);
          const { set, setOnInsert } = request.params as { set?: unknown; setOnInsert?: unknown };
          if (!isRecord(set) || !isRecord(setOnInsert)) return err("INVALID_REQUEST", "upsert takes set and setOnInsert records.");
          const ops: Record<string, PatchOp> = Object.fromEntries(Object.entries(set).map(([name, value]): [string, PatchOp] => [name, { kind: "set", value: value as JsonValue }]));
          if (Object.keys(ops).length) {
            const refused = this.refuseOps(model, ops);
            if (refused) return err("INVALID_REQUEST", refused);
          }
          try {
            return ok(await this.upsert(this.backend, model, where, ops, { ...setOnInsert, ...set } as JsonObject, ctx));
          } catch (error) {
            if (error instanceof ValidationError) return errorResponse(error);
            throw error;
          }
        }
        case "command":
          return this.command(request.params, ctx);
        case "migrationState":
          return ok(await this.migrationState(ctx));
        default:
          return err("UNSUPPORTED_METHOD", `Adapter cannot handle "${request.method}"`);
      }
    } catch (error) {
      if (error instanceof InvalidRequest) return err(error.code, error.message);
      return this.failure("BACKEND_ERROR", error, request, ctx);
    }
  }

  /**
   * A client's `nearest()`, run here so that only its hits cross the wire: by the store's own search, else
   * by the portable one over this server's compact copies or full vectors. Either reads through the
   * backend served, so under its read rules, and refuses a field it hides. `null` for a metric it doesn't know.
   */
  private async vectorSearch(model: string, where: ExpressionNode, search: unknown, ctx: Context): Promise<Array<{ row: JsonObject; score: number }> | null> {
    const { field, vector, metric, limit, candidates, exact = false } = (isRecord(search) ? search : {}) as Record<string, unknown>;
    const properties = this.lookup(model);
    const property = typeof field === "string" && properties && Object.prototype.hasOwnProperty.call(properties, field) ? (properties[field] as AnyProperty) : undefined;
    const dimensions = property?.kind === "scalar" ? property.dimensions : undefined;
    if (typeof field !== "string" || (this.models ? dimensions === undefined : !isFieldName(field))) throw new InvalidRequest(`"${model}.${String(field)}" isn't a vector field of the model.`);
    const issue = vectorIssue(vector, dimensions ?? (Array.isArray(vector) ? vector.length : 0));
    if (issue) throw new InvalidRequest(`vectorSearch: ${issue}.`);
    const counts = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1;
    if (!counts(limit) || !(candidates === undefined || counts(candidates))) throw new InvalidRequest("vectorSearch: limit and candidates must be whole numbers of 1 or more.");
    if (typeof exact !== "boolean" || typeof metric !== "string") throw new InvalidRequest("vectorSearch takes a metric, and exact as true or false.");
    if (metric !== "cosine" && metric !== "dot" && metric !== "euclidean") return null;
    const query = vector as number[];
    if (metric === "cosine" && query.every((value) => Math.fround(value) === 0)) throw new InvalidRequest("vectorSearch: an all-zero vector has no direction to compare by cosine.");

    // One more than may be served, so that `capped` can tell.
    const most = this.maxRows === undefined ? Infinity : this.maxRows + 1;
    const wanted = { field, vector: query, metric: metric as VectorMetric, limit: Math.min(limit, most) };
    if (isVectorSearching(this.backend)) {
      const plan: QueryPlan = { model, where, order: [], paging: { start: 0 } };
      const hits = await this.backend.vectorSearch(plan, { ...wanted, exact, ...(candidates === undefined ? {} : { candidates }) }, ctx);
      if (hits) return hits;
    }
    const compact = this.models?.repository(model)?.indexes?.some((index) => index.vector?.portable && index.vector.metric === metric && index.fields[0]!.path === field);
    return nearestRows(this.backend, ctx, model, where, {
      ...wanted,
      compact: compact && !exact ? compactName(field) : null,
      // As in process (`runNearest`), but each is read whole and held to be scored: no more of them than
      // rows one query returns by default.
      candidates: Math.min(candidates ?? Math.max(200, wanted.limit * 20), Math.max(most, DEFAULT_MAX_ROWS)),
      maxScan: this.maxScan
    });
  }

  /** Why a client's patch ops can't be run, or `null` when they are well-formed for `model`. */
  private refuseOps(model: string, ops: unknown): string | null {
    if (typeof ops !== "object" || ops === null || Array.isArray(ops) || Object.keys(ops).every(isDerived)) return "patchMany takes ops by field.";
    const declared = this.lookup(model);
    for (const [name, op] of Object.entries(ops as Record<string, unknown>)) {
      if (isDerived(name)) continue; // computed here (`patchMany`), whatever the client sent
      if (name === "uuid" || name.startsWith("_") || name.includes(".") || name in Object.prototype) return `"${name}" can't be patched.`;
      const property = declared?.[name] as { kind?: string } | undefined;
      if (this.models && (!property || property.kind === "computed")) return `"${model}.${name}" isn't a stored field of the model.`;
      const { kind, value, by, values } = (op ?? {}) as { kind?: unknown; value?: unknown; by?: unknown; values?: unknown };
      if (kind === "set" || kind === "unset") continue;
      if (kind === "inc" || kind === "mul") {
        if ((typeof by === "number" && Number.isFinite(by)) || (typeof by === "string" && by !== "")) continue;
        return `${kind} on "${name}" takes a finite number.`;
      }
      if (kind === "push" || kind === "addToSet" || kind === "pull") {
        if (Array.isArray(values)) continue;
        return `${kind} on "${name}" takes a list of values.`;
      }
      if (kind === "setExpr") {
        try {
          parseValue(value as never);
          continue;
        } catch {
          return `The value expression for "${name}" is malformed.`;
        }
      }
      return `"${String(kind)}" isn't a patch op.`;
    }
    return null;
  }

  /**
   * A client's patch, run here as a compare-and-set: each matching record is read, the ops are applied
   * to it, and the result is checked against the model as a `persist` would check the record. What is
   * written is the checked values, only while the fields the ops read still hold what was read (and the
   * record still matches the filter) — else the record is read and tried again. So an `inc` from two
   * clients at once counts both, a guard such as `used + 10 <= cap` lets only as many through as fit,
   * and a value the model refuses is never stored. The store's own `patchMany` does each write, so a
   * `PolicyBackend` judges it as it judges any patch. Resolves the records written, as they now read.
   */
  private async patchMany(
    backend: Backend & MultiPatchingBackend,
    model: string,
    where: ExpressionNode,
    ops: Record<string, PatchOp>,
    ctx: Context
  ): Promise<{ count: number; saved: PersistedChange[] }> {
    const hidden = this.hiddenFrom(model, ctx);
    ops = Object.fromEntries(Object.entries(ops).filter(([name]) => !isDerived(name)));
    // What a portable index keeps of the patched fields, recomputed with them. (Not what a policy hides
    // from this caller, nor from fields it hides: the policy computes that itself.)
    const derived = derivedTouched(this.derivedOf(model), Object.keys(ops)).filter((field) => !hidden?.has(field.name));
    // The fields whose current values the result depends on: set and unset depend on none.
    const reads = Object.entries(ops).flatMap(([name, op]) =>
      op.kind === "set" || op.kind === "unset" ? [] : op.kind === "setExpr" ? namedPaths(op.value) : [name]
    );
    reads.push(...derived.map((field) => field.source));
    const filter = parse(where);
    const saved: PersistedChange[] = [];
    let rows = await backend.query({ model, where, order: [], paging: { start: 0 } }, ctx);
    for (let attempt = 0; rows.length > 0; attempt++) {
      if (attempt === PATCH_ATTEMPTS) throw new Error(`patch on "${model}": the records kept changing under it.`);
      const moved: string[] = [];
      for (const row of rows) {
        const after = copyStored(row);
        applyPatch(after, ops);
        const record: JsonObject = this.models ? validateWireRecord(this.lookup, model, after, [], hidden, derived) : after;
        // Built with `Object.fromEntries`, which defines each client-chosen name as an own property: no
        // name can reach a prototype setter (`refuseOps` refuses those names besides).
        const writes: Record<string, PatchOp> = Object.fromEntries(
          [...Object.keys(ops), ...derived.map((field) => field.name)].map((name): [string, PatchOp] => [name, record[name] === undefined ? { kind: "unset" } : { kind: "set", value: record[name]! }])
        );
        const guard = and(filter, eq("uuid", String(row.uuid)), unchanged(row, reads));
        if ((await backend.patchMany(model, guard.serialize(), writes, ctx)) === 0) {
          moved.push(String(row.uuid));
          continue;
        }
        const kept = Object.entries(row).filter(([name]) => !Object.prototype.hasOwnProperty.call(writes, name));
        const set = Object.entries(writes).flatMap(([name, op]) => (op.kind === "set" ? [[name, op.value] as [string, JsonValue]] : []));
        saved.push({ model, record: Object.fromEntries([...kept, ...set]) as JsonObject });
      }
      rows = moved.length ? await backend.query({ model, where: and(filter, inList("uuid", moved)).serialize(), order: [], paging: { start: 0 } }, ctx) : [];
    }
    return { count: saved.length, saved };
  }

  /**
   * A client's upsert, race-free where the match is unique: the matching records are patched
   * (`patchMany`, a checked compare-and-set); when none matches, the record is inserted as a
   * `create()` would insert it (`onConflict: "fail"`, checked as a persisted record is). An insert
   * another writer beat is answered by patching again, now that its record is there. One that still
   * matches nothing (a record the caller can't see holds the key) fails with the conflict.
   */
  private async upsert(
    backend: Backend & MultiPatchingBackend,
    model: string,
    where: ExpressionNode,
    ops: Record<string, PatchOp>,
    insert: JsonObject,
    ctx: Context
  ): Promise<{ count: number; saved: PersistedChange[] }> {
    let conflict: unknown;
    for (let attempt = 0; attempt < PATCH_ATTEMPTS; attempt++) {
      if (Object.keys(ops).length) {
        const patched = await this.patchMany(backend, model, where, ops, ctx);
        if (patched.count > 0) return patched;
      } else if ((await backend.query({ model, where, order: [], paging: { start: 0, end: 1 } }, ctx)).length) {
        return { count: 0, saved: [] }; // nothing to set on a record that is there
      }
      if (conflict) throw conflict;
      const change = this.models ? this.checkSave({ model, record: insert, insert: "fail" }, ctx) : { model, record: insert, insert: "fail" as const };
      try {
        backend.save(model, change.record, ctx, undefined, "fail");
        const result = await backend.persist(ctx);
        return { count: result.saved.length, saved: result.saved };
      } catch (error) {
        backend.discardPending?.();
        if (!(error instanceof UniqueConstraintError)) throw error;
        conflict = error;
      }
    }
    throw new Error(`upsert on "${model}": the records kept changing under it.`);
  }

  /** A uuid query's window under `maxRows`: as asked, and well-formed. */
  private clampedUuids(plan: QueryPlan): QueryPlan {
    this.clamp(plan); // validates the paging
    return plan;
  }

  /** A failed request's answer (see `safeError`), reporting an internal error to `onError`. */
  private failure(code: string, error: unknown, request: WireRequest, ctx: Context): WireResponse {
    return safeError(code, error, (internal) => this.report(internal, request, ctx));
  }

  private report(error: unknown, request: WireRequest, ctx: Context): void {
    try {
      this.onError?.(error, request, ctx);
    } catch {
      // a logging hook must not change the answer
    }
  }

  /**
   * A client's save, checked against the server's model (`validateWireRecord`) and in its canonical
   * stored form. A field the check filled (a default) joins the `dirty` hint, so a store that writes
   * only the changed columns writes it too; a `dirty` entry must be a field name. One the record doesn't
   * hold is a field the save removes, declared or not (a store that writes only `dirty` keeps it otherwise).
   */
  /**
   * Fields the backend hides from `ctx` (a `PolicyBackend`'s `hide`): the context can't set them, so
   * the check neither requires them nor fills their defaults — the backend keeps the stored values.
   */
  private hiddenFrom(model: string, ctx: Context): ReadonlySet<string> | undefined {
    const backend = this.backend as Backend & { hiddenFields?(model: string, ctx: Context): ReadonlySet<string> | null };
    return backend.hiddenFields?.(model, ctx) ?? undefined;
  }

  private checkSave(change: PersistedChange, ctx: Context): PersistedChange {
    const derived = this.derivedOf(change.model);
    const record = validateWireRecord(this.lookup, change.model, change.record, [], this.hiddenFrom(change.model, ctx), derived);
    if (change.dirty === undefined) return { ...change, record };
    if (!Array.isArray(change.dirty) || change.dirty.some((name) => typeof name !== "string")) {
      throw new ValidationError([{ message: "dirty must be a list of field names." }]);
    }
    const sent = change.record as Record<string, unknown>;
    const filled = Object.keys(record).filter((name) => !(name in sent));
    const declared = this.lookup(change.model) ?? {};
    const dirty = [...new Set([...change.dirty, ...filled])].filter((name) => Object.prototype.hasOwnProperty.call(declared, name) || (name !== "uuid" && isFieldName(name)));
    // What a portable index keeps is written with its source, and only then (`withDerivedDirty`): the client
    // may not know to list it, or may hold an outdated record.
    return { ...change, record, dirty: withDerivedDirty(derived, dirty) };
  }

  /**
   * Run a command, capturing the change events its writes emit so the client can invalidate the same
   * caches a normal write would (and drive reactive reloads even without a live subscription). Over-
   * capture is safe — a client just refreshes a few extra queries — so a shared change feed is fine.
   */
  private async command(params: unknown, ctx: Context): Promise<WireResponse> {
    if (!this.commands) return err("UNSUPPORTED_METHOD", "This adapter has no commands registered.");
    const { name, input } = (params ?? {}) as { name?: unknown; input?: unknown };
    const changes: ChangeEvent[] = [];
    // Only models the client may see — the change feed's rule: a command that writes the journal, or a
    // concurrent write to a model this adapter doesn't expose, must not hand the client those rows.
    const unsubscribe = this.backend.changes((event) => {
      if (this.modelAllowed(event.model)) changes.push(event);
    }, ctx);
    try {
      const value = await executeCommand(this.commands, name, input, ctx);
      return ok({ value, changes } satisfies CommandReply);
    } catch (error) {
      if (error instanceof CommandError) return err(error.code, error.message, error.details);
      return safeError("COMMAND_ERROR", error, (internal) => this.report(internal, { method: "command", params: params as never }, ctx));
    } finally {
      unsubscribe();
    }
  }

  /** Forward the backend's change feed to a transport subscriber (server→client push, §7). */
  /**
   * Stream change events — only for models this adapter exposes. The backend's feed carries every
   * model, including reserved ones (the sync outbox, the migration journal and lease) and any outside
   * the allow-list; forwarding those would publish exactly what `query` refuses to return.
   */
  /**
   * The applied journal rows a client needs to follow closed compatibility windows, stripped to their
   * structural ops. The journal itself is a reserved model no client may query: its other ops (a
   * transform's name, a raw SQL statement) are the server's business.
   */
  private async migrationState(ctx: Context): Promise<JournalRow[]> {
    const rows = await new BackendJournal(migrationTarget(this.backend), ctx).load();
    return rows
      .filter((row) => row.status === "applied")
      .map((row) => ({
        ...row,
        cursor: null,
        ops: row.ops.filter((op) => op.kind === "dropField" || op.kind === "renameField" || op.kind === "dropModel")
      }));
  }

  admitSubscriber(schema: SchemaAdvertisement | undefined): { code: string; message: string } | null {
    const refusal = enforceSchema(schema, this.advertisement());
    return refusal && !refusal.compatible ? { code: refusal.code, message: refusal.message } : null;
  }

  subscribe(onEvent: (event: ChangeEvent, id?: string) => void, ctx: Context, resume?: string): FeedSubscription {
    if (this.feeds) return this.feeds.subscribe(onEvent, ctx, resume);
    return this.backend.changes((event) => {
      if (this.modelAllowed(event.model)) onEvent(event);
    }, ctx);
  }

  /** Stop the change-feed sessions kept for subscribers to resume. */
  close(): void {
    this.feeds?.close();
  }
}

/** How often a patch tries a record that keeps changing under it before giving up. */
const PATCH_ATTEMPTS = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A request that can't be served as it is: the client's mistake, answered as such. */
class InvalidRequest extends Error {
  constructor(
    message: string,
    readonly code = "INVALID_REQUEST"
  ) {
    super(message);
  }
}

function ok(result: unknown): WireResponse {
  return { ok: true, result: result as WireResponse["result"] };
}

function err(code: string, message: string, details?: Record<string, unknown>): WireResponse {
  return { ok: false, error: details ? { code, message, details } : { code, message } };
}

/**
 * Map a thrown error to a wire error without leaking backend internals. A `ValidationError` is client
 * input feedback (safe and useful to surface); everything else — SQL/Mongo driver errors, connection
 * failures, constraint messages naming columns — is collapsed to a generic message so it can't reveal
 * schema or infrastructure. The full error should be logged server-side by the caller.
 */
function safeError(code: string, error: unknown, report?: (error: unknown) => void): WireResponse {
  // The client's own answers — its input refused, a unique key taken, the access policy, a search too
  // large — go back in full, with their code and details, so the client can rebuild the typed error (`RemoteBackend`).
  if (error instanceof ValidationError || error instanceof UniqueConstraintError || error instanceof PolicyError || error instanceof ScanLimitError || error instanceof RemovalConditionError) {
    return errorResponse(error);
  }
  report?.(error);
  return err(code, "An internal error occurred.");
}

/** A refusal the client is told about in full: its code, message, and what rebuilds the typed error. */
export function errorResponse(error: ValidationError | UniqueConstraintError | PolicyError | ScanLimitError | RemovalConditionError): WireResponse {
  if (error instanceof ValidationError) {
    const issues = error.issues.map((issue) => ({
      message: issue.message,
      ...(issue.path ? { path: issue.path.map((segment) => (typeof segment === "object" ? segment.key : segment)) } : {})
    }));
    return { ok: false, error: { code: error.code, message: error.message, details: { issues } } };
  }
  if (error instanceof UniqueConstraintError) {
    return { ok: false, error: { code: error.code, message: error.message, details: { model: error.model, fields: error.fields } } };
  }
  if (error instanceof ScanLimitError) {
    return { ok: false, error: { code: error.code, message: error.message, details: { model: error.model, maxScan: error.maxScan } } };
  }
  if (error instanceof RemovalConditionError) {
    return { ok: false, error: { code: error.code, message: error.message, details: { model: error.model, uuid: error.uuid } } };
  }
  return { ok: false, error: { code: error.code, message: error.message } };
}
