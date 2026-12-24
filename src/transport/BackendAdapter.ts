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
import { canonicalAggregate, canonicalFilter, canonicalOp, canonicalQuery, MalformedNode } from "../expressions/canonical.ts";
import { namedPaths } from "../expressions/names.ts";
import { parse } from "../expressions/parse.ts";
import { applyPatch } from "../repository/patch.ts";
import { declaredModel } from "../backends/util/declaredModels.ts";
import { registeredAs, registeredIndexes } from "../backends/util/registeredIndexes.ts";
import { unchanged } from "../backends/util/unchanged.ts";
import { migrationTarget } from "../core/Backend.ts";
import { dropOf, flushAlone, StoreQueue } from "../repository/storeQueue.ts";
import { asCommand, type RunningCommand } from "../repository/commandScope.ts";
import { BackendJournal, type JournalRow } from "../migrations/journal.ts";
import type { MigrationOp } from "../migrations/types.ts";
import { checkSchemaCompatibility, enforceSchema, type SchemaAdvertisement } from "../core/schema.ts";
import type { AggregatePlan, QueryPlan } from "../core/QueryPlan.ts";
import { reduceAggregatePlan } from "../expressions/aggregateReduce.ts";
import type { TransportAdapter, WireRequest, WireResponse } from "../core/Transport.ts";
import { executeCommand, CommandError, type CommandMap, type CommandReply } from "./command.ts";
import { DEFAULT_MAX_RESULT_BYTES, fitting } from "./resultSize.ts";
import { ValidationError } from "../properties/schema.ts";
import { isRefusal, RemovalConditionError, ScanLimitError, TransactionConflictError, type ObjectRepositoryError } from "../core/errors.ts";
import { notify } from "../core/notify.ts";
import { vectorIssue, type VectorMetric } from "../core/vector.ts";
import { nearestRows } from "../repository/nearest.ts";
import { PolicyError } from "../backends/decorators/PolicyBackend.ts";
import { UniqueConstraintError } from "../backends/util/unique.ts";
import type { AnyProperty, PropertyMap } from "../properties/infer.ts";
import { compactName, isDerivedName as isDerived, derivedTouched, withDerivedDirty, type DerivedField } from "../repository/derived.ts";
import { isFieldName, validateWireRecord, type ModelLookup } from "./validateWrite.ts";
import { fewSavesEach } from "./repeatedSaves.ts";
import { FeedSessions, type FeedResumeOptions, type FeedSubscription } from "./feedSessions.ts";

/** The models a server defines: a `RepositoryManager` (or anything that looks up a model's properties). */
export interface ModelSource {
  repository(
    model: string
  ):
    | {
        readonly properties: PropertyMap;
        readonly derived?: readonly DerivedField[];
        readonly indexes?: readonly IndexSpec[];
        /** Its renames whose compatibility window is open: the new field, and the old one that holds the value. */
        readonly mirrors?: ReadonlyMap<string, string>;
      }
    | undefined;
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
   * these models are reachable. `null` only for a backend that validates on its own, and then with `expose`: without
   * it a client may name any table of the database.
   */
  models: ModelSource | null;
  /**
   * Narrows which of the defined models a client may reach (default: all of them). With `models: null`,
   * the only list of what is exposed: a server that has neither refuses what it can tell isn't a model (a database's
   * catalog, a registered model's name in another case), and nothing else. Reserved models (names starting with `_`) are
   * never reachable.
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
   * How large the result of one read may be, in characters of its JSON, about (default 64 MiB): each row may hold
   * a lot, and an aggregate may repeat a long text of the request in every one. A larger one is refused with
   * `TOO_MANY_ROWS`, as is, before it writes anything, a patch that would answer with as much. `Infinity` lifts it.
   */
  maxResultBytes?: number;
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
   * occurred" about (a store or driver error, a bug), and with what the host can't send (an answer or a change
   * event with a bigint in it), so the server can log it. Refusals the client is
   * told about in full (validation, unique keys, the access policy, schema checks) don't come here.
   */
  onError?: (error: unknown, request: WireRequest, ctx: Context) => void;
  /**
   * Let a client whose change feed dropped resume it without a gap (default: on, for 30 s and the last
   * 500 events, or 4 MiB of them, of each subscriber; `false` turns it off). The events a dropped subscriber
   * misses are kept for it as its own context sees them, so the read policy applies to the replay too. It
   * resumes only in an equal context: one whose identity or scope has changed starts over.
   */
  feedResume?: FeedResumeOptions | false;
}

const DEFAULT_MAX_ROWS = 10_000;
const MIB = 1024 * 1024;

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
  private readonly maxResultBytes: number;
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
    this.maxResultBytes = options.maxResultBytes ?? DEFAULT_MAX_RESULT_BYTES;
    if (!(this.maxResultBytes >= 1)) throw new Error("BackendAdapter: maxResultBytes must be at least 1 (or Infinity).");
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
    if (plan.order.length > MOST_KEYS) throw new InvalidRequest(`A sort takes at most ${MOST_KEYS} keys.`);
    // It only saves sending what the client then leaves out by itself, and one longer than any record is looked through for each.
    if (plan.project && plan.project.length > MOST_FIELDS) plan = { ...plan, project: undefined };
    if (this.maxRows !== undefined) {
      const cap = plan.paging.start + this.maxRows + 1;
      const end = plan.paging.end === undefined ? cap : Math.min(plan.paging.end, cap);
      return { ...plan, paging: { ...plan.paging, end } };
    }
    return plan;
  }

  /**
   * An aggregate no larger than is served: it holds every group times every reduction before `capped` sees it, so that
   * 1,500 counts by uuid, 37 KB of a request, held a server for seconds, and a gigabyte, over 10,000 small records.
   */
  private reducible(plan: AggregatePlan): AggregatePlan {
    if (plan.groupBy.length + plan.aggregates.length > MOST_KEYS) {
      const most = `at most ${MOST_KEYS} group keys and reductions together`;
      throw new InvalidRequest(`An aggregate takes ${most}: ask for the others in another request.`);
    }
    return { ...plan, limit: this.maxRows === undefined ? undefined : this.maxRows + 1 };
  }

  /** Refuse a result over `maxRows` or `maxResultBytes`: a client must not take a cut-short result for the whole one. */
  private capped<T>(rows: T[]): WireResponse {
    if (this.maxRows !== undefined && rows.length > this.maxRows) {
      return err("TOO_MANY_ROWS", `The result has more than ${this.maxRows} rows; page through it (limit / page()).`, { maxRows: this.maxRows });
    }
    this.bounded(rows);
    return ok(rows);
  }

  /** Refuse to answer with more than `maxResultBytes`; `sent` as in `fitting`. */
  private bounded<T>(rows: readonly T[], sent?: (row: T) => unknown): void {
    const maxRows = this.maxResultBytes === Infinity ? rows.length : fitting(rows, this.maxResultBytes, sent);
    if (maxRows === rows.length) return;
    const size = this.maxResultBytes >= MIB ? `${Math.round(this.maxResultBytes / MIB)} MiB` : `${this.maxResultBytes} bytes`;
    const message = `The result is larger than ${size} (\`maxResultBytes\`); page through it (limit / page()).`;
    throw new InvalidRequest(message, "TOO_MANY_ROWS", { maxRows });
  }

  /**
   * Reject reserved (`_`-prefixed) models always, anything the server's `models` don't define, and
   * anything outside the allow-list when one is set.
   */
  private modelAllowed(model: string): boolean {
    if (typeof model !== "string" || model.startsWith("_")) return false;
    if (this.models && !this.models.repository(model)) return false;
    if (this.allowedModels) return this.allowedModels.has(model);
    if (this.models) return true;
    // Nothing says which models there are. A policy goes by a model's name, which a database may take for another one.
    const registered = registeredAs(this.backend, model);
    return registered === undefined ? !NO_MODEL.test(model) : registered === model;
  }

  /** The model a request, or its plan, names: one this adapter exposes. */
  private modelOf(source: unknown): string {
    const { model } = (isRecord(source) ? source : {}) as { model?: unknown };
    if (typeof model !== "string" || !this.modelAllowed(model)) throw new InvalidRequest(notExposed(model), "FORBIDDEN_MODEL");
    return model;
  }

  /** What each of a client's removals is conditional on (`Backend.remove`), rebuilt as the filter of a read is. */
  private removalConditions(
    removes: ReadonlyArray<{ model: string; condition?: unknown }>,
    conditions: unknown
  ): (change: { model: string; condition?: unknown }) => { where: ExpressionNode; unmet?: UnmetRemoval } | undefined {
    const known = new Map<string, { where: ExpressionNode; unmet?: UnmetRemoval }>();
    const key = ({ model, condition }: { model: string; condition?: unknown }) => `${String(condition)}\0${model}`;
    for (const change of removes) {
      const { model, condition } = change;
      if (condition === undefined || known.has(key(change))) continue;
      const named = Array.isArray(conditions) && Number.isInteger(condition) ? (conditions[condition as number] as unknown) : undefined;
      if (!isRecord(named) || !(named.unmet === undefined || named.unmet === "ignore" || named.unmet === "fail")) {
        throw new InvalidRequest("A removal's condition must be one of the request's.");
      }
      known.set(key(change), { where: this.readable({ model, where: named.where }).where, unmet: named.unmet });
    }
    return (change) => known.get(key(change));
  }

  /**
   * The plan of a request, rebuilt (`expressions/canonical.ts`): of what a client sends, nothing but the
   * plan's own keys, each of its type, gets past here. A plan is answered from its model's records alone. One
   * that names another model (a semi-join, which a client's repository resolves by a read of its own) would
   * reach past `expose` and that model's read rules.
   */
  private planOf<P>(params: unknown, rebuild: (plan: unknown) => P): P {
    const plan = isRecord(params) ? params.plan : undefined;
    this.modelOf(plan);
    return rebuilt(() => rebuild(plan));
  }

  /** The model and the filter of a write (`planOf`). */
  private readable(params: unknown): { model: string; where: ExpressionNode } {
    return { model: this.modelOf(params), where: rebuilt(() => canonicalFilter((params as { where?: unknown }).where)) };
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
          const plan = this.planOf(request.params, canonicalQuery);
          return this.capped(await this.backend.query(this.clamp(plan), ctx));
        }
        case "queryUuids": {
          const plan = this.planOf(request.params, canonicalQuery);
          this.clamp(plan); // validates the paging
          // Only uuids: not held to `maxRows` (set-based writes and relation loads read them in bulk).
          const uuids = await this.backend.queryUuids(plan, ctx);
          this.bounded(uuids);
          return ok(uuids);
        }
        case "count": {
          const plan = this.planOf(request.params, canonicalQuery);
          const whole = { ...plan, order: [], paging: { start: 0 } };
          if (isCounting(this.backend)) return ok(await this.backend.count(whole, ctx));
          return ok((await this.backend.queryUuids(whole, ctx)).length);
        }
        case "aggregate": {
          const plan = this.reducible(this.planOf(request.params, canonicalAggregate));
          // Reduce next to the data: natively if the store compiles `GROUP BY` / `$group`, else with
          // the shared reference reducer over the filtered rows. Either way only the summary returns.
          if (isAggregating(this.backend)) return this.capped(await this.backend.aggregate(plan, ctx));
          const rows = await this.backend.query({ model: plan.model, where: plan.where, order: [], paging: { start: 0 } }, ctx);
          return this.capped(reduceAggregatePlan(plan, rows));
        }
        case "textSearch": {
          const { model, where, paging } = this.clamp(this.planOf(request.params, canonicalQuery));
          const { index, query, match } = request.params as { index?: unknown; query?: unknown; match?: unknown };
          if (typeof index !== "string" || typeof query !== "string" || !(match === undefined || typeof match === "string")) {
            return err("INVALID_REQUEST", "textSearch takes an index, a query and a match.");
          }
          // `null` is "not here": the client then searches by reads. So it is for a `match` this server doesn't know.
          if (!isTextSearching(this.backend) || !(match === undefined || match === "all" || match === "any")) return ok(null);
          if (match === "any" && !this.backend.textMatchesAny) return ok(null);
          const hits = await this.backend.textSearch({ model, where, order: [], paging }, index, query, ctx, match ? { match } : {});
          return hits ? this.capped(hits) : ok(null);
        }
        case "vectorSearch": {
          const { model, where } = this.planOf(request.params, canonicalQuery);
          const hits = await this.vectorSearch(model, where, (request.params as { search?: unknown }).search, ctx);
          return hits ? this.capped(hits) : ok(null);
        }
        case "persist": {
          const { saves, removes, conditions = [] } = request.params as unknown as {
            saves: PersistedChange[];
            removes: Array<PersistedChange & { condition?: unknown }>;
            conditions?: unknown;
          };
          if (!Array.isArray(saves) || !Array.isArray(removes)) return err("INVALID_RECORD", "persist takes arrays of saves and removes.");
          for (const [at, change] of [...saves, ...removes].entries()) {
            if (typeof change !== "object" || change === null) return err("INVALID_RECORD", "A change must be an object.");
            if (change.insert !== undefined && change.insert !== "fail" && change.insert !== "ignore") {
              return err("INVALID_RECORD", 'insert must be "fail" or "ignore".');
            }
            if (!this.modelAllowed(change.model)) return err("FORBIDDEN_MODEL", notExposed(change.model));
            // Every store stringifies a uuid it deletes or updates by, so `["<uuid>"]` would name a real
            // row while slipping past checks that look for a string. A save may omit it (a fresh insert).
            const uuid = (change.record as { uuid?: unknown } | null)?.uuid;
            const fresh = at < saves.length && (uuid === undefined || uuid === null || uuid === "");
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
          const indexesOf = (model: string) => declaredModel(this.backend, model)?.indexes ?? registeredIndexes(this.backend, model);
          const written = fewSavesEach(checked, indexesOf);
          if (!written) return err("INVALID_REQUEST", "A record is saved too often in one request: save it once, as it is to be.");
          const queue = () => {
            for (const change of written) this.backend.save(change.model, change.record, ctx, change.dirty, change.insert);
            for (const change of removes) {
              const { where, unmet } = conditionOf(change) ?? {};
              this.backend.remove(change.model, { uuid: change.record.uuid! }, ctx, where, unmet); // (a hook reads what it is given)
            }
          };
          const { saved, removed } = await flushAlone(this.backend, queue, ctx);
          return ok({ saved, removed: removed.map(({ model, record }) => ({ model, record: { uuid: record.uuid } })) });
        }
        case "patchMany": {
          if (!isMultiPatching(this.backend)) return err("UNSUPPORTED_METHOD", "This server's store can't patch in place.");
          const { model, where } = this.readable(request.params);
          const ops = this.opsOf(model, (request.params as { ops?: unknown }).ops);
          return ok(await this.patchMany(this.backend, model, where, ops, ctx));
        }
        case "upsert": {
          if (!isMultiPatching(this.backend) || !this.backend.capabilities.insertOnly) return err("UNSUPPORTED_METHOD", "This server's store can't upsert atomically.");
          const { model, where } = this.readable(request.params);
          const { set, setOnInsert } = request.params as { set?: unknown; setOnInsert?: unknown };
          if (!isRecord(set) || !isRecord(setOnInsert)) return err("INVALID_REQUEST", "upsert takes set and setOnInsert records.");
          const sets = Object.fromEntries(Object.entries(set).map(([name, value]) => [name, { kind: "set", value }]));
          const ops = Object.keys(sets).length ? this.opsOf(model, sets) : {};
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
      if (error instanceof InvalidRequest) return err(error.code, error.message, error.details);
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
    const indexes = this.models ? this.models.repository(model)?.indexes : registeredIndexes(this.backend, model);
    const compact = indexes?.some((index) => index.vector?.portable && index.vector.metric === metric && index.fields[0]!.path === field);
    const searched = nearestRows(this.backend, ctx, model, where, {
      ...wanted,
      compact: compact && !exact ? compactName(field) : null,
      // As in process (`runNearest`), but each is read whole and held to be scored: no more of them than
      // rows one query returns by default.
      candidates: Math.min(candidates ?? Math.max(200, wanted.limit * 20), Math.max(most, DEFAULT_MAX_ROWS)),
      maxScan: this.maxScan
    });
    return searched.catch((error: unknown) => {
      // Without models this server may not know of the compact copies that are there. The client may, and then
      // reads them itself, as without this method and under its own `maxScan`.
      if (error instanceof ScanLimitError && !this.models && this.maxScan === undefined) return null;
      throw error;
    });
  }

  /**
   * A client's patch ops, rebuilt (as `planOf`), on stored fields of `model`. The library's own fields are left
   * out: they are computed here (`patchMany`), whatever the client sent.
   */
  private opsOf(model: string, ops: unknown): Record<string, PatchOp> {
    if (!isRecord(ops) || Object.keys(ops).every(isDerived)) throw new InvalidRequest("patchMany takes ops by field.");
    const declared = this.lookup(model);
    const checked: [string, PatchOp][] = [];
    for (const [name, op] of Object.entries(ops)) {
      if (isDerived(name)) continue;
      if (name === "uuid" || name.startsWith("_") || name.includes(".") || name in Object.prototype) throw new InvalidRequest(`"${name}" can't be patched.`);
      const property = declared?.[name] as { kind?: string } | undefined;
      if (this.models && (!property || property.kind === "computed")) throw new InvalidRequest(`"${model}.${name}" isn't a stored field of the model.`);
      checked.push([name, rebuilt(() => canonicalOp(op, name))]);
    }
    return Object.fromEntries(checked);
  }

  /**
   * A client's patch, run here as a compare-and-set: each matching record is read, the ops are applied
   * to it, and the fields they write are checked against the model as a `persist` would check them. What is
   * written is the checked values, only while the fields the ops read still hold what was read (and the
   * record still matches the filter) — else the record is read and tried again. So an `inc` from two
   * clients at once counts both, a guard such as `used + 10 <= cap` lets only as many through as fit,
   * and a value the model refuses is never stored. The store's own `patchMany` does each write, so a
   * `PolicyBackend` judges it as it judges any patch. Resolves the records written: the other fields as they were read for that,
   * which a client that has heard of another write since knows better (`RemoteBackend.news`).
   */
  private async patchMany(
    backend: Backend & MultiPatchingBackend,
    model: string,
    where: ExpressionNode,
    ops: Record<string, PatchOp>,
    ctx: Context
  ): Promise<{ count: number; saved: PersistedChange[] }> {
    const hidden = this.hiddenFrom(model, ctx);
    // What a portable index keeps of the patched fields, recomputed with them. (Not what a policy hides
    // from this caller, nor from fields it hides: the policy computes that itself.)
    const derived = derivedTouched(this.derivedOf(model), Object.keys(ops)).filter((field) => !hidden?.has(field.name));
    // The fields whose current values the result depends on: set and unset depend on none.
    const reads = Object.entries(ops).flatMap(([name, op]) =>
      op.kind === "set" || op.kind === "unset" ? [] : op.kind === "setExpr" ? namedPaths(op.value) : [name]
    );
    reads.push(...derived.map((field) => field.source));
    const filter = parse(where);
    const patched = new Set(Object.keys(ops));
    const saved: PersistedChange[] = [];
    let rows = await backend.query({ model, where, order: [], paging: { start: 0 } }, ctx);
    // The answer: each record as patched, which an expression can make larger than it is.
    this.bounded(rows, (row) => {
      const after = { ...row };
      applyPatch(after, ops);
      return after;
    });
    for (let attempt = 0; rows.length > 0; attempt++) {
      if (attempt === PATCH_ATTEMPTS) throw new Error(`patch on "${model}": the records kept changing under it.`);
      const moved: string[] = [];
      for (const row of rows) {
        const after = copyStored(row);
        applyPatch(after, ops);
        const record: JsonObject = this.models ? validateWireRecord(this.lookup, model, after, [], hidden, derived, patched) : after;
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
        const result = await flushAlone(backend, () => backend.save(model, change.record, ctx, undefined, "fail"), ctx);
        return { count: result.saved.length, saved: result.saved };
      } catch (error) {
        if (!(error instanceof UniqueConstraintError)) throw error;
        conflict = error;
      }
    }
    throw new Error(`upsert on "${model}": the records kept changing under it.`);
  }

  /** A failed request's answer (see `safeError`), reporting an internal error to `onError`. */
  private failure(code: string, error: unknown, request: WireRequest, ctx: Context): WireResponse {
    return safeError(code, error, (internal) => this.report(internal, request, ctx));
  }

  /** Hand an error to `onError`: its own, and what goes wrong in the host (`TransportAdapter.report`). */
  report(error: unknown, request: WireRequest, ctx: Context): void {
    notify(() => this.onError?.(error, request, ctx));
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
    const report = (internal: unknown) => this.report(internal, { method: "command", params }, ctx);
    const changes: ChangeEvent[] = [];
    // Only models the client may see — the change feed's rule: a command that writes the journal, or a
    // concurrent write to a model this adapter doesn't expose, must not hand the client those rows.
    const unsubscribe = this.backend.changes((event) => {
      if (this.modelAllowed(event.model)) changes.push(event);
    }, ctx);
    const { commands } = this;
    const running: RunningCommand = { queues: new Map([[StoreQueue.of(this.backend), this.backend]]) };
    try {
      const value = await asCommand(running, () => executeCommand(commands, name, input, ctx, report));
      running.isDone = true;
      return ok({ value, changes } satisfies CommandReply);
    } catch (error) {
      dropOf(running, error);
      if (error instanceof CommandError) return err(error.code, error.message, error.details);
      return safeError("COMMAND_ERROR", error, report);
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
   * transform's name, a raw SQL statement) are the server's business, and so are those of a model that isn't
   * exposed or of a field hidden from the client, and a migration of nothing else.
   */
  private async migrationState(ctx: Context): Promise<JournalRow[]> {
    const rows = await new BackendJournal(migrationTarget(this.backend), ctx).load();
    const told = (op: MigrationOp): boolean => {
      if (op.kind !== "dropField" && op.kind !== "renameField" && op.kind !== "dropModel") return false;
      if (!this.modelAllowed(op.model)) return false;
      const hidden = this.hiddenFrom(op.model, ctx);
      const fields = op.kind === "dropField" ? [op.field, op.closes?.renamedTo] : op.kind === "renameField" ? [op.from, op.to] : [];
      return !fields.some((name) => name !== undefined && hidden?.has(name));
    };
    return rows
      .filter((row) => row.status === "applied")
      .map((row) => ({ ...row, cursor: null, ops: row.ops.filter(told) }))
      .filter((row) => row.ops.length > 0);
  }

  admitSubscriber(schema: SchemaAdvertisement | undefined): { code: string; message: string } | null {
    const refusal = enforceSchema(schema, this.advertisement());
    return refusal && !refusal.compatible ? { code: refusal.code, message: refusal.message } : null;
  }

  subscribe(onEvent: (event: ChangeEvent, id?: string) => void, ctx: Context, resume?: string | false): FeedSubscription {
    if (this.feeds && resume !== false) return this.feeds.subscribe(onEvent, ctx, resume);
    return this.backend.changes((event) => {
      if (this.modelAllowed(event.model)) onEvent(event);
    }, ctx);
  }

  /** A change told of from outside, as the feed would deliver it to `ctx`: no other models, no hidden fields. */
  published(event: ChangeEvent, ctx: Context): ChangeEvent | null {
    if (!this.modelAllowed(event.model)) return null;
    const hidden = event.record && this.hiddenFrom(event.model, ctx);
    if (!hidden) return event;
    return { ...event, record: Object.fromEntries(Object.entries(event.record!).filter(([name]) => !hidden.has(name))) };
  }

  /** Stop the change-feed sessions kept for subscribers to resume. */
  close(): void {
    this.feeds?.close();
  }
}

/**
 * What a name alone would reach in a database besides models: its catalog (SQLite's, with the pragmas and the statistics it
 * reads as tables, Postgres's, Mongo's), and the table SQLite keeps for a text index, which has the texts of every record.
 */
const NO_MODEL = /^(sqlite_|pragma_|dbstat$|pg_|system\.)|__fts_/i;

/**
 * The most keys a client may sort by, and group keys and reductions it may ask for at once: each is worked out for every
 * record, or group, and held until the last one is.
 */
const MOST_KEYS = 200;

/** The most fields a client's projection may name before it is left out. */
const MOST_FIELDS = 1_000;

/** How often a patch tries a record that keeps changing under it before giving up. */
const PATCH_ATTEMPTS = 64;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A request that can't be served as it is: the client's mistake, answered as such. */
class InvalidRequest extends Error {
  constructor(
    message: string,
    readonly code = "INVALID_REQUEST",
    readonly details?: Record<string, unknown>
  ) {
    super(message);
  }
}

/**
 * What `rebuild` makes of a client's plan, node or op (`expressions/canonical.ts`). One it can't rebuild is the
 * client's mistake, one nested too deep to walk included.
 */
function rebuilt<T>(rebuild: () => T): T {
  try {
    return rebuild();
  } catch (error) {
    throw new InvalidRequest(error instanceof MalformedNode ? error.message : "The request is malformed.");
  }
}

const notExposed = (model: unknown): string => `Model "${typeof model === "string" ? model : typeof model}" is not exposed.`;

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
  if (isRefusal(error)) return errorResponse(error);
  report?.(error);
  return err(code, "An internal error occurred.");
}

/** A refusal the client is told about in full: its code, message, and what rebuilds the typed error. */
export function errorResponse(error: ObjectRepositoryError): WireResponse {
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
  if (error instanceof RemovalConditionError || error instanceof TransactionConflictError) {
    return { ok: false, error: { code: error.code, message: error.message, details: { model: error.model, uuid: error.uuid } } };
  }
  return { ok: false, error: { code: error.code, message: error.message } };
}
