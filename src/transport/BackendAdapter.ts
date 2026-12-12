import {
  isAggregating,
  isCounting,
  type Backend,
  type ChangeEvent,
  type PersistedChange,
  type Unsubscribe
} from "../core/Backend.ts";
import type { Context, SchemaVersioning } from "../core/types.ts";
import { migrationTarget } from "../core/Backend.ts";
import { BackendJournal, type JournalRow } from "../migrations/journal.ts";
import { checkSchemaCompatibility, enforceSchema, type SchemaAdvertisement } from "../core/schema.ts";
import type { AggregatePlan, QueryPlan } from "../core/QueryPlan.ts";
import { reduceAggregatePlan } from "../expressions/aggregateReduce.ts";
import type { TransportAdapter, WireRequest, WireResponse } from "../core/Transport.ts";
import { executeCommand, CommandError, type CommandMap, type CommandReply } from "./command.ts";
import { ValidationError } from "../properties/schema.ts";
import { PolicyError } from "../backends/decorators/PolicyBackend.ts";
import { UniqueConstraintError } from "../backends/util/unique.ts";
import type { PropertyMap } from "../properties/infer.ts";
import { validateWireRecord, type ModelLookup } from "./validateWrite.ts";

/** The models a server defines: a `RepositoryManager` (or anything that looks up a model's properties). */
export interface ModelSource {
  repository(model: string): { readonly properties: PropertyMap } | undefined;
}

/**
 * How a `BackendAdapter` serves a backend over a transport. Prefer this form to the positional
 * constructor: it exposes only the models the server defines and validates every write against them.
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
  /** The server's schema fingerprint (`manager.fingerprint()`); enables the drift check on handshake. */
  fingerprint?: string;
  /** The server's declared schema versions (see the positional constructor's `schema`). */
  schema?: SchemaVersioning;
  /**
   * Called with every error a request fails with that the client is told only "An internal error
   * occurred" about (a store or driver error, a bug), so the server can log it. Refusals the client is
   * told about in full (validation, unique keys, the access policy, schema checks) don't come here.
   */
  onError?: (error: unknown, request: WireRequest, ctx: Context) => void;
}

const DEFAULT_MAX_ROWS = 10_000;

function isOptions(value: Backend | BackendAdapterOptions): value is BackendAdapterOptions {
  return typeof (value as Backend).query !== "function" && "backend" in value;
}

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
  private readonly maxPageSize?: number;
  private readonly schema?: SchemaVersioning;
  /** Refuse (rather than clamp) a result over this many rows; set by the options form. */
  private readonly maxRows?: number;
  /** The server's models, when writes are validated against them (the options form). */
  private readonly models?: ModelSource;
  private readonly onError?: (error: unknown, request: WireRequest, ctx: Context) => void;

  constructor(options: BackendAdapterOptions);
  /**
   * @deprecated Pass a `BackendAdapterOptions` object instead: the positional form exposes every
   * non-reserved model, returns unbounded pages unless `maxPageSize` is given, and doesn't validate writes.
   */
  constructor(
    backend: Backend,
    schemaFingerprint?: string,
    commands?: CommandMap,
    allowedModels?: Iterable<string>,
    maxPageSize?: number,
    schema?: SchemaVersioning
  );
  constructor(
    backendOrOptions: Backend | BackendAdapterOptions,
    /** The server's schema fingerprint (`manager.fingerprint()`); enables the drift check on handshake. */
    schemaFingerprint?: string,
    /** Task-based RPC handlers dispatched on the `command` message (the command plane). */
    commands?: CommandMap,
    /**
     * Optional allow-list of model names a client may read/write over the wire. When set, any other
     * model is rejected — the recommended defense-in-depth scoping for a public endpoint. Regardless
     * of this, reserved models (names starting with `_`, e.g. the sync `_outbox`) are never reachable.
     */
    allowedModels?: Iterable<string>,
    /**
     * Optional cap on how many rows one `query`/`queryUuids` may return. A remote client can otherwise
     * ask for an unbounded window (`paging.end` omitted) and dump a whole model in one request; when set
     * this clamps the returned window to `start + maxPageSize`. Unset = unbounded (backward-compatible).
     */
    maxPageSize?: number,
    /**
     * The server's declared schema versions. When the client advertises them too, compatibility is
     * judged by range instead of fingerprint equality — which is what lets a client mid-way through a
     * rolling deploy connect at all, since during a compatibility window the two ends' model
     * definitions legitimately differ.
     */
    schema?: SchemaVersioning
  ) {
    if (isOptions(backendOrOptions)) {
      const options = backendOrOptions;
      this.backend = options.backend;
      this.schemaFingerprint = options.fingerprint;
      this.commands = options.commands;
      this.schema = options.schema;
      this.models = options.models ?? undefined;
      this.onError = options.onError;
      const maxRows = options.maxRows ?? DEFAULT_MAX_ROWS;
      if (!(maxRows >= 1)) throw new Error("BackendAdapter: maxRows must be at least 1 (or Infinity).");
      this.maxRows = maxRows === Infinity ? undefined : Math.floor(maxRows);
      if (options.models === undefined) {
        throw new Error("BackendAdapter: pass `models` (the server's RepositoryManager), or `models: null` for a backend that validates writes itself.");
      }
      this.allowedModels = options.expose ? new Set(options.expose) : undefined;
      return;
    }
    this.backend = backendOrOptions;
    this.schemaFingerprint = schemaFingerprint;
    this.commands = commands;
    this.maxPageSize = maxPageSize;
    this.schema = schema;
    this.allowedModels = allowedModels ? new Set(allowedModels) : undefined;
  }

  private advertisement(): SchemaAdvertisement {
    return {
      ...(this.schemaFingerprint === undefined ? {} : { fingerprint: this.schemaFingerprint }),
      ...(this.schema ?? {})
    };
  }

  /**
   * Clamp a returned window to `maxPageSize` so a client can't request an unbounded bulk read. Under
   * `maxRows` it asks for one row more than allowed instead, so `capped` can tell an oversized result.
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
    if (this.maxPageSize === undefined) return plan;
    const cap = plan.paging.start + this.maxPageSize;
    const end = plan.paging.end === undefined ? cap : Math.min(plan.paging.end, cap);
    return { ...plan, paging: { ...plan.paging, end } };
  }

  /** Refuse a result over `maxRows`: a client must not take a cut-short result for the whole one. */
  private capped<T>(rows: T[]): WireResponse {
    if (this.maxRows !== undefined && rows.length > this.maxRows) {
      return err("TOO_MANY_ROWS", `The result has more than ${this.maxRows} rows; page through it (limit / page()).`);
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
          return ok({ fingerprint: this.schemaFingerprint ?? null, ...(this.schema ?? {}) });
        }
        case "query": {
          const { plan } = request.params as unknown as { plan: QueryPlan };
          if (!this.modelAllowed(plan.model)) return err("FORBIDDEN_MODEL", `Model "${plan.model}" is not exposed.`);
          return this.capped(await this.backend.query(this.clamp(plan), ctx));
        }
        case "queryUuids": {
          const { plan } = request.params as unknown as { plan: QueryPlan };
          if (!this.modelAllowed(plan.model)) return err("FORBIDDEN_MODEL", `Model "${plan.model}" is not exposed.`);
          // Only uuids: not held to `maxRows` (set-based writes and relation loads read them in bulk).
          if (this.maxRows !== undefined) return ok(await this.backend.queryUuids(this.clampedUuids(plan), ctx));
          return this.capped(await this.backend.queryUuids(this.clamp(plan), ctx));
        }
        case "count": {
          const { plan } = request.params as unknown as { plan: QueryPlan };
          if (!this.modelAllowed(plan.model)) return err("FORBIDDEN_MODEL", `Model "${plan.model}" is not exposed.`);
          const whole = { ...plan, paging: { start: 0 } };
          if (isCounting(this.backend)) return ok(await this.backend.count(whole, ctx));
          return ok((await this.backend.queryUuids(whole, ctx)).length);
        }
        case "aggregate": {
          const { plan } = request.params as unknown as { plan: AggregatePlan };
          if (!this.modelAllowed(plan.model)) return err("FORBIDDEN_MODEL", `Model "${plan.model}" is not exposed.`);
          // Reduce next to the data: natively if the store compiles `GROUP BY` / `$group`, else with
          // the shared reference reducer over the filtered rows. Either way only the summary returns.
          if (isAggregating(this.backend)) return this.capped(await this.backend.aggregate(plan, ctx));
          const rows = await this.backend.query({ model: plan.model, where: plan.where, order: [], paging: { start: 0 } }, ctx);
          return this.capped(reduceAggregatePlan(plan, rows));
        }
        case "persist": {
          const { saves, removes } = request.params as unknown as {
            saves: PersistedChange[];
            removes: PersistedChange[];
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
          let checked: PersistedChange[];
          try {
            checked = saves.map((change) => (this.models ? this.checkSave(change, ctx) : change));
          } catch (error) {
            if (error instanceof ValidationError) return errorResponse(error);
            throw error;
          }
          try {
            for (const change of checked) this.backend.save(change.model, change.record, ctx, change.dirty, change.insert);
            for (const change of removes) this.backend.remove(change.model, change.record, ctx);
          } catch (error) {
            // A save refused part-way (a PolicyBackend checks each as it is queued) leaves the ones before
            // it queued — the next request's persist would write them under its own context.
            this.backend.discardPending?.();
            throw error;
          }
          return ok(await this.backend.persist(ctx));
        }
        case "command":
          return this.command(request.params, ctx);
        case "migrationState":
          return ok(await this.migrationState(ctx));
        default:
          return err("UNSUPPORTED_METHOD", `Adapter cannot handle "${request.method}"`);
      }
    } catch (error) {
      if (error instanceof InvalidRequest) return err("INVALID_REQUEST", error.message);
      return this.failure("BACKEND_ERROR", error, request, ctx);
    }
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
   * only the changed columns writes it too; a `dirty` entry must be a field name.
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
    const record = validateWireRecord(this.lookup, change.model, change.record, [], this.hiddenFrom(change.model, ctx));
    if (change.dirty === undefined) return { ...change, record };
    if (!Array.isArray(change.dirty) || change.dirty.some((name) => typeof name !== "string")) {
      throw new ValidationError([{ message: "dirty must be a list of field names." }]);
    }
    const sent = change.record as Record<string, unknown>;
    const filled = Object.keys(record).filter((name) => !(name in sent));
    const declared = this.lookup(change.model) ?? {};
    const dirty = [...new Set([...change.dirty, ...filled])].filter((name) => Object.prototype.hasOwnProperty.call(record, name) || Object.prototype.hasOwnProperty.call(declared, name));
    return { ...change, record, dirty };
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
      if (error instanceof CommandError) return err(error.code, error.message);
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

  subscribe(onEvent: (event: ChangeEvent) => void, ctx: Context): Unsubscribe {
    return this.backend.changes((event) => {
      if (this.modelAllowed(event.model)) onEvent(event);
    }, ctx);
  }
}

/** A malformed request: the client's mistake, answered as such. */
class InvalidRequest extends Error {}

function ok(result: unknown): WireResponse {
  return { ok: true, result: result as WireResponse["result"] };
}

function err(code: string, message: string): WireResponse {
  return { ok: false, error: { code, message } };
}

/**
 * Map a thrown error to a wire error without leaking backend internals. A `ValidationError` is client
 * input feedback (safe and useful to surface); everything else — SQL/Mongo driver errors, connection
 * failures, constraint messages naming columns — is collapsed to a generic message so it can't reveal
 * schema or infrastructure. The full error should be logged server-side by the caller.
 */
function safeError(code: string, error: unknown, report?: (error: unknown) => void): WireResponse {
  // The client's own answers — its input refused, a unique key taken, the access policy — go back in
  // full, with their code and details, so the client can rebuild the typed error (`RemoteBackend`).
  if (error instanceof ValidationError || error instanceof UniqueConstraintError || error instanceof PolicyError) {
    return errorResponse(error);
  }
  report?.(error);
  return err(code, "An internal error occurred.");
}

/** A refusal the client is told about in full: its code, message, and what rebuilds the typed error. */
export function errorResponse(error: ValidationError | UniqueConstraintError | PolicyError): WireResponse {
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
  return { ok: false, error: { code: error.code, message: error.message } };
}
