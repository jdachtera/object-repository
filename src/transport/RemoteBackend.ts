import { remoteError } from "./remoteErrors.ts";
import type { SchemaVersioning } from "../core/types.ts";
import type { JournalRow } from "../migrations/journal.ts";
import { isSchemaRefusal, type SchemaAdvertisement, type SchemaRefusalCode } from "../core/schema.ts";
import type {
  Backend,
  ChangeEvent,
  ChangeListener,
  InsertMode,
  MultiPatchingBackend,
  PatchOp,
  PatchingBackend,
  PersistResult,
  TextSearchingBackend,
  UnmetRemoval,
  UpsertingBackend,
  VectorSearchingBackend,
  PersistedChange,
  Unsubscribe, PendingQueue
} from "../core/Backend.ts";
import type { Capabilities, Context, JsonObject, Uuid } from "../core/types.ts";
import type { AggregatePlan, AggregateResultRow, ExpressionNode, QueryPlan } from "../core/QueryPlan.ts";
import type { Transport, WireRequest, WireResponse, WireUnsubscribe } from "../core/Transport.ts";
import { ObjectRepositoryError } from "../core/errors.ts";
import { and, gt } from "../expressions/builders.ts";
import { parse } from "../expressions/parse.ts";
import { BY_UUID } from "../migrations/paging.ts";
import { isDerivedName, withoutDerived } from "../repository/derived.ts";
import { sameValue } from "../repository/patch.ts";

/**
 * Client side of the transport boundary (ARCHITECTURE.md §10): a `Backend` whose every operation is
 * an RPC to a remote `BackendAdapter` through a `Transport`. Because it satisfies the same `Backend`
 * contract, a `Repository`/`RepositoryManager` can't tell it apart from a local store.
 *
 * Writes are buffered locally and flushed in one `persist` request (unit of work over the wire);
 * the change feed rides the transport's subscribe channel so cache invalidation still works.
 *
 * It is one caller's: the feed is opened once, in the context of whoever listens first, and everybody who listens
 * hears all of it, and of every write made through here. A process that serves several users gives each their own, or
 * has the access rules above it (a `PolicyBackend` over the `RemoteBackend`), where every listener is judged.
 */
export class RemoteBackend implements Backend {
  readonly capabilities: Capabilities;

  private saves: PersistedChange[] = [];
  private removes: PersistedChange[] = [];
  private readonly listeners = new Set<ChangeListener>();
  private subscription?: Unsubscribe;
  /** Sent with every request, so a versioned server can judge each one (set by `handshake`). */
  private advertisement: SchemaAdvertisement | undefined;

  constructor(
    private readonly transport: Transport,
    capabilities: Capabilities
  ) {
    // The client advertises the remote's capabilities (a real deployment would negotiate these on
    // connect); reads come from the remote, so its capabilities are what the planner should see.
    this.capabilities = capabilities;
  }

  /**
   * Check this client can talk to the server before issuing real requests (ARCHITECTURE.md §4, §10, §13).
   *
   * Pass the local fingerprint (`manager.fingerprint()`), and — if this build declares them — its
   * schema versions. When **both** ends advertise a version, compatibility is judged by range and the
   * fingerprint is advisory: during a compatibility window the two ends' model definitions differ on
   * purpose, so equality would reject exactly the deploy the version gate exists to make safe. Without
   * versions on both sides, fingerprint equality rules.
   *
   * Throws `SchemaMismatchError` when the shapes disagree with no versions to interpret them,
   * `SchemaTooOldError` when this client is below the server's supported floor (upgrade the client),
   * and `SchemaTooNewError` when it is ahead of the server (deploy the server first).
   */
  async handshake(fingerprint: string, ctx: Context, schema?: SchemaVersioning): Promise<void> {
    const params: SchemaAdvertisement = { fingerprint, ...(schema ?? {}) };
    this.advertisement = params;
    const reply = expect(await this.transport.request({ method: "handshake", params: { ...params } }, ctx)) as { methods?: unknown } | null;
    this.serve(Array.isArray(reply?.methods) ? reply.methods : []);
    this.rowCap = Infinity; // another server than before, maybe
    for (const listener of [...this.advertisedListeners]) listener();
    // A change feed opened before this (a repository subscribes when it is defined, and the fingerprint
    // needs every model defined) went out without the advertisement, and a versioned server refused
    // it (and may have ended already). Reopen it with the advertisement while anyone listens, so it
    // delivers events from here on.
    if (this.listeners.size > 0) {
      this.subscription?.();
      this.subscription = undefined;
      this.openFeed(ctx);
    }
  }

  /**
   * Set when the server patches in place (its handshake lists `patchMany`): a Repository then patches
   * through it — an `inc` or a guarded `patchWhere` is one request, run on the server as a compare-and-
   * set. Without it (before the handshake, or an older server) a patch is read here and written back.
   */
  patchMany?: MultiPatchingBackend["patchMany"];
  patch?: PatchingBackend["patch"];
  /**
   * Set when the server upserts (its handshake lists `upsert`): `Repository.upsert` is then one
   * request, which the server runs as a patch or else an insert-only insert, so racing clients on a
   * unique key end with one record, updated by each.
   */
  upsert?: UpsertingBackend["upsert"];

  /**
   * Set when the server searches (its handshake lists them): `nearest()`, or a `search()` through a declared
   * index, is then one request for its hits. Without them the client searches by reads, as on any backend
   * without a search of its own. `null` where the server can't answer this one.
   */
  textSearch?: TextSearchingBackend["textSearch"];
  /** The server says `null` where its store can't. */
  readonly textMatchesAny = true;
  vectorSearch?: VectorSearchingBackend["vectorSearch"];

  private async hits(request: WireRequest, ctx: Context): Promise<Array<{ row: JsonObject; score: number }> | null> {
    const response = await this.send(request, ctx);
    // An older server than the one that shook hands: during a rolling deployment, or after a rollback.
    if (response.error?.code === "UNSUPPORTED_METHOD") return null;
    return expect(response) as Array<{ row: JsonObject; score: number }> | null;
  }

  /** Take up the optional methods the server says it answers. */
  private serve(methods: unknown[]): void {
    if (methods.includes("textSearch")) {
      this.textSearch = (plan, index, query, ctx, options) =>
        this.hits({ method: "textSearch", params: { plan, index, query, ...(options?.match ? { match: options.match } : {}) } }, ctx);
    } else delete this.textSearch;
    if (methods.includes("vectorSearch")) {
      this.vectorSearch = (plan, search, ctx) => this.hits({ method: "vectorSearch", params: { plan, search } }, ctx);
    } else delete this.vectorSearch;
    if (methods.includes("upsert")) {
      this.upsert = async (model, where, set, setOnInsert, ctx) => {
        const written: Uuid[] = [];
        await this.remoteWrite("upsert", { model, where, set, setOnInsert }, ctx, written);
        return written[0];
      };
    } else delete this.upsert;
    if (!methods.includes("patchMany")) {
      delete this.patchMany;
      delete this.patch;
      return;
    }
    this.patchMany = (model, where, ops, ctx, written) => this.remotePatch(model, where, ops, ctx, written);
    this.patch = (model, uuid, ops, ctx) => this.remotePatch(model, { type: "compare", property: "uuid", comparator: "=", value: uuid }, ops, ctx);
  }

  private remotePatch(model: string, where: ExpressionNode, ops: Record<string, PatchOp>, ctx: Context, written?: Uuid[]): Promise<number> {
    return this.remoteWrite("patchMany", { model, where, ops }, ctx, written);
  }

  /**
   * Send a write. It may hold what this client's portable indexes keep (`__words_title`): a server without
   * `models` stores what it is sent, and one of this version with them computes its own. A server before 3.0.0
   * refuses such a field instead, with the whole write before any of it is stored. It is then sent again
   * without them, request by request, since the next one may be answered by another server.
   */
  private async write(method: "persist" | WholeWrite, params: WriteParams, ctx: Context): Promise<unknown> {
    this.persisting++;
    let response: WireResponse;
    try {
      response = await this.send({ method, params }, ctx);
      if (refusesOwnField(response, params)) response = await this.send({ method, params: withoutOwnFields(params) }, ctx);
    } finally {
      this.persisting--;
    }
    return expect(response);
  }

  /** A write the server runs whole (`patchMany`, `upsert`), its records reported as this client's own. */
  private async remoteWrite(method: WholeWrite, params: WriteParams, ctx: Context, written?: Uuid[]): Promise<number> {
    const since: Told = new Map();
    this.toldSince.add(since);
    let result: { count: number; saved: PersistedChange[] };
    try {
      result = (await this.write(method, params, ctx)) as typeof result;
    } finally {
      this.toldSince.delete(since);
    }
    const fields = Object.keys(params.ops ?? params.set ?? {});
    this.report(result.saved.flatMap((change) => news(change, fields, since) ?? []), []);
    written?.push(...result.saved.map((change) => String(change.record.uuid)));
    return result.count;
  }

  private send(request: WireRequest, ctx: Context): Promise<WireResponse> {
    return this.transport.request(this.advertisement ? { ...request, schema: this.advertisement } : request, ctx);
  }

  /**
   * A server refuses a result over its `maxRows`, which a client's page can be: `nearest()`, a relation's
   * records and a copy each choose a size without knowing it. So a read that says how many rows it takes
   * is asked for in parts once it was refused (`queryInParts`). One that doesn't stays refused.
   */
  async query(plan: QueryPlan, ctx: Context): Promise<JsonObject[]> {
    const bound = inUuidOrder(plan) ? boundOf(plan) : undefined;
    if (bound !== undefined && bound > this.rowCap) return this.queryInParts(plan, bound, ctx);
    const response = await this.send({ method: "query", params: { plan } }, ctx);
    if (bound === undefined || !this.tooMany(response, bound)) return expect(response) as JsonObject[];
    return this.queryInParts(plan, bound, ctx);
  }

  /** The most rows the server has said it serves at once, as far as this client was refused. */
  private rowCap = Infinity;

  /** Whether the server refused `size` rows as too many, and what it takes instead (`rowCap`). */
  private tooMany(response: WireResponse, size: number): boolean {
    if (response.ok || response.error?.code !== "TOO_MANY_ROWS" || size <= 1) return false;
    const said = Number(response.error.details?.maxRows ?? /more than (\d+) rows/.exec(response.error.message)?.[1]);
    this.rowCap = said >= 1 && said < size ? said : Math.floor(size / 2);
    return true;
  }

  /** `plan`'s rows, by uuid, in parts the server serves: each takes up after the last uuid of the one before. */
  private async queryInParts(plan: QueryPlan, bound: number, ctx: Context): Promise<JsonObject[]> {
    const rows: JsonObject[] = [];
    while (rows.length < bound) {
      const size = Math.min(this.rowCap, bound - rows.length);
      const last = rows[rows.length - 1];
      const where = last ? and(parse(plan.where), gt("uuid", String(last.uuid))).serialize() : plan.where;
      const start = last ? 0 : plan.paging.start;
      const part: QueryPlan = { ...plan, where, order: BY_UUID, paging: { start, end: start + size } };
      const response = await this.send({ method: "query", params: { plan: part } }, ctx);
      if (this.tooMany(response, size)) continue;
      const found = expect(response) as JsonObject[];
      for (const row of found) rows.push(row);
      if (found.length < size) break;
    }
    return rows;
  }

  private readonly advertisedListeners = new Set<() => void>();

  onSchemaAdvertised(listener: () => void): () => void {
    this.advertisedListeners.add(listener);
    return () => this.advertisedListeners.delete(listener);
  }

  /** The server's applied migrations, as far as closing compatibility windows needs them. */
  async readMigrationJournal(ctx: Context): Promise<JournalRow[]> {
    return expect(await this.send({ method: "migrationState", params: {} }, ctx)) as JournalRow[];
  }

  /** Count on the server, so a count never moves the rows (and isn't refused by the server's row cap). */
  async count(plan: QueryPlan, ctx: Context): Promise<number> {
    return expect(await this.send({ method: "count", params: { plan } }, ctx)) as number;
  }

  async queryUuids(plan: QueryPlan, ctx: Context): Promise<Uuid[]> {
    const response = await this.send({ method: "queryUuids", params: { plan } }, ctx);
    return expect(response) as Uuid[];
  }

  /**
   * Push a grouped aggregate down across the wire (ARCHITECTURE.md §11): the server reduces
   * (`GROUP BY` / `$group`, or its own reference scan) and returns only the summary rows, so the
   * network carries the result — not the whole table. Implementing this makes `RemoteBackend` an
   * `AggregatingBackend`, so `Repository.runAggregate` picks the push-down path over the transport.
   */
  async aggregate(plan: AggregatePlan, ctx: Context): Promise<AggregateResultRow[]> {
    const response = await this.send({ method: "aggregate", params: { plan } }, ctx);
    return expect(response) as AggregateResultRow[];
  }

  save(model: string, record: JsonObject, _ctx: Context, dirty?: readonly string[], insert?: InsertMode): void {
    // `insert` must reach the server's `save`, else `create({onConflict})` silently becomes an upsert.
    const change: PersistedChange = { model, record };
    if (dirty) change.dirty = dirty;
    if (insert) change.insert = insert;
    this.saves.push(change);
  }

  remove(model: string, record: JsonObject, _ctx: Context, where?: ExpressionNode, unmet?: UnmetRemoval): void {
    this.removes.push(where ? { model, record, where, unmet } : { model, record });
  }

  async persist(ctx: Context): Promise<PersistResult> {
    // Each removal names its condition by its place in a list, since many share one. A server that doesn't know of
    // them removes the records as it did before.
    const conditions: NonNullable<WriteParams["conditions"]> = [];
    const removes = this.removes.map(({ where, unmet, ...change }) => {
      if (!where) return change;
      let condition = conditions.findIndex((other) => other.where === where && other.unmet === unmet);
      if (condition < 0) condition = conditions.push({ where, ...(unmet ? { unmet } : {}) }) - 1;
      return { ...change, condition };
    });
    const params = { saves: this.saves, removes, ...(conditions.length ? { conditions } : {}) };
    this.saves = [];
    this.removes = [];
    const result = (await this.write("persist", params, ctx)) as PersistResult;
    this.report(result.saved, result.removed);
    return result;
  }

  /** Announce this client's own writes, from a reply (see `persist`). */
  private report(saved: PersistedChange[], removed: PersistedChange[]): void {
    // This client's own write is reported from the reply, before `persist` resolves — the
    // `Backend.changes` contract — whether or not a feed is open: a feed can be refused or not served
    // (HttpTransport's subscribe returns a handle either way), and an open one delivers on another
    // channel, usually after `persist` has resolved. Each event is reported once: one the feed
    // already delivered while the persist was in flight is not reported again, and one it will deliver
    // later is skipped when it arrives (`echoes`).
    const events: ChangeEvent[] = [
      ...saved.map((change): ChangeEvent => ({ model: change.model, uuid: String(change.record.uuid), kind: "saved", record: change.record })),
      ...removed.map((change): ChangeEvent => ({ model: change.model, uuid: String(change.record.uuid), kind: "removed" }))
    ];
    const unreported = events.filter((event) => !take(this.fedDuringPersist, echoKey(event)));
    if (this.persisting === 0) this.fedDuringPersist.clear(); // only this window's feed events count
    if (this.subscription) for (const event of unreported) expectEcho(this.echoes, event);
    for (const event of unreported) this.fanout(event);
  }

  discardPending(): void {
    this.saves = [];
    this.removes = [];
  }

  takePending(): PendingQueue {
    const taken = { saves: this.saves, removes: this.removes };
    this.saves = [];
    this.removes = [];
    return taken as unknown as PendingQueue;
  }

  restorePending(taken: PendingQueue): void {
    const { saves, removes } = taken as unknown as Record<"saves" | "removes", never[]>;
    this.saves = [...saves, ...this.saves];
    this.removes = [...removes, ...this.removes];
  }

  changes(listener: ChangeListener, ctx: Context): Unsubscribe {
    this.listeners.add(listener);
    // One shared upstream subscription fans out to every listener; opened lazily, closed when the
    // last listener leaves. Transports without push (plain HTTP) simply never deliver upstream events
    // — but `deliverChanges` (command replies) still reaches the listeners.
    if (!this.subscription) this.openFeed(ctx);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0 && this.subscription) {
        this.subscription();
        this.subscription = undefined;
      }
    };
  }

  /** Open the one upstream subscription, carrying this client's schema advertisement once known. */
  private openFeed(ctx: Context): void {
    if (!this.transport.subscribe) return;
    const handle: WireUnsubscribe = this.transport.subscribe(
      { method: "changes", params: {}, ...(this.advertisement ? { schema: this.advertisement } : {}) },
      (event) => {
        if (!isChange(event)) return;
        if (isEcho(this.echoes, event)) return; // this client's own write, already reported
        if (this.persisting > 0) note(this.fedDuringPersist, echoKey(event), { at: Date.now() });
        this.fanout(event);
      },
      ctx,
      () => {
        // Refused, not served, or ended: no echo will come, and the reply is the only report. (Only
        // for this feed: a feed reopened since — after the handshake, say — is the one that counts.)
        if (this.subscription !== handle) return;
        this.subscription = undefined;
        this.echoes.clear();
      }
    );
    this.subscription = handle;
  }

  /**
   * Deliver change events observed out-of-band — e.g. the events a command's writes produced, returned
   * with its reply — to the local listeners, so they invalidate query caches exactly like a
   * live-subscription event would. This is what makes a command-triggered mutation drive the same
   * reactive reloads as a normal write, even over request/response HTTP with no subscription.
   */
  deliverChanges(events: ChangeEvent[]): void {
    for (const event of events) if (isChange(event)) this.fanout(event);
  }

  /** For each patch and upsert on its way: what the listeners have been told since it was sent (`news`). */
  private readonly toldSince = new Set<Told>();

  private fanout(event: ChangeEvent): void {
    for (const told of this.toldSince) {
      const key = recordKey(event.model, event.uuid);
      const before = told.get(key);
      if (before) before.push(event);
      else told.set(key, [event]);
    }
    for (const listener of this.listeners) listener(event);
  }

  /**
   * Per record (`model` + uuid), the events this client reported from its own persist replies, in order,
   * which the feed will deliver again: one is skipped when it arrives next for that record. Any other
   * event for the record arriving first (another writer's, even an older one the feed is late with) drops
   * the expectation, so the echo is delivered and the record ends where the server's order leaves it.
   * `fedDuringPersist` holds the feed events delivered while a persist is in flight (an in-process feed
   * delivers before the reply), which that persist's reply then doesn't report again; it is cleared once
   * no persist is in flight. An expectation is forgotten after `ECHO_TTL_MS`, and all of them when the
   * feed ends or is refused.
   */
  private readonly echoes = new Map<string, Array<{ key: string; at: number }>>();
  private readonly fedDuringPersist = new Map<string, Array<{ at: number }>>();
  private persisting = 0;

}

type WholeWrite = "patchMany" | "upsert";

/** The parts of a write that hold fields: the records of a `persist`, the ops of a patch, both halves of an upsert. */
interface WriteParams {
  saves?: PersistedChange[];
  removes?: PersistedChange[];
  /** What the removals are conditional on. */
  conditions?: Array<{ where: ExpressionNode; unmet?: UnmetRemoval }>;
  model?: string;
  where?: ExpressionNode;
  ops?: Record<string, PatchOp>;
  set?: JsonObject;
  setOnInsert?: JsonObject;
}

/** Changes told of, in order, by record (`recordKey`). */
type Told = Map<string, ChangeEvent[]>;

const recordKey = (model: string, uuid: Uuid): string => `${model}\u0000${uuid}`;

/**
 * What the answer to a patch of `fields` says that this client hasn't been told `since` it was sent. The server has read the
 * record before it wrote: another write in between is told of on the feed, or by its own answer, and the other fields aren't
 * to go back to what they were before that. Nothing, where something told of holds the patch already, or is the removal.
 */
function news(change: PersistedChange, fields: string[], since: Told): PersistedChange | undefined {
  const { model, record } = change;
  const told = since.get(recordKey(model, String(record.uuid)));
  const last = told?.[told.length - 1];
  if (!last) return change;
  const holds = (stored: JsonObject) => fields.every((name) => sameValue(stored[name] ?? null, record[name] ?? null));
  if (!last.record || told!.some((event) => event.record && holds(event.record))) return undefined;
  const patched = Object.entries(record).filter(([name]) => fields.includes(name));
  const others = Object.entries(last.record).filter(([name]) => !fields.includes(name));
  return { ...change, record: Object.fromEntries([...others, ...patched]) };
}

/** Whether the server refused a write for a field of the library's own that is in it. */
function refusesOwnField({ error }: WireResponse, { saves = [], ops, set, setOnInsert }: WriteParams): boolean {
  if (error?.code !== "VALIDATION_FAILED" && error?.code !== "INVALID_REQUEST") return false;
  return [...saves.map((change) => change.record), ops, set, setOnInsert].some((fields) => Object.keys(fields ?? {}).some((name) => isDerivedName(name) && error.message.includes(name)));
}

/** `params` without the fields that are the library's own. */
function withoutOwnFields({ saves, ops, set, setOnInsert, ...rest }: WriteParams): WriteParams {
  return {
    ...rest,
    ...(saves && { saves: saves.map((change) => ({ ...change, record: withoutDerived(change.record), ...(change.dirty && { dirty: change.dirty.filter((name) => !isDerivedName(name)) }) })) }),
    ...(ops && { ops: withoutDerived(ops as JsonObject) as Record<string, PatchOp> }),
    ...(set && { set: withoutDerived(set) }),
    ...(setOnInsert && { setOnInsert: withoutDerived(setOnInsert) })
  };
}

/** Whether `plan` may be read by ascending uuid: in that order, or in none. */
function inUuidOrder({ order }: QueryPlan): boolean {
  return order.length === 0 || (order.length === 1 && order[0]!.property === "uuid" && !order[0]!.descending && !order[0]!.expr);
}

/** The most rows `plan` can return, as far as it says: its page, or the uuids it lists. */
function boundOf({ where, paging }: QueryPlan): number | undefined {
  const listed = (node: ExpressionNode): number => {
    if (node.type === "in" && node.property === "uuid") return node.values.length;
    return node.type === "and" ? Math.min(...node.expressions.map(listed)) : Infinity;
  };
  const bound = Math.min(listed(where), (paging.end ?? Infinity) - paging.start);
  return bound === Infinity ? undefined : bound;
}

/** Whether what a server sent as a change names a record, as every listener takes for granted. */
function isChange(event: unknown): event is ChangeEvent {
  const { model, uuid } = (event ?? {}) as { model?: unknown; uuid?: unknown };
  return typeof model === "string" && typeof uuid === "string";
}

/** How long a reported write waits for its echo on the feed before it is forgotten. */
const ECHO_TTL_MS = 60_000;

/**
 * Add what happened now to its key's list, and forget what is over `ECHO_TTL_MS` old. A key moves to the end of the map
 * with each, so the oldest come first and the others needn't be looked at: a persist or a busy feed adds thousands.
 */
function note<Entry extends { at: number }>(entries: Map<string, Entry[]>, key: string, entry: Entry): void {
  const isOld = (other: Entry): boolean => entry.at - other.at >= ECHO_TTL_MS;
  const list = entries.get(key) ?? [];
  while (list.length && isOld(list[0]!)) list.shift();
  list.push(entry);
  entries.delete(key);
  entries.set(key, list);
  for (const [oldest, others] of entries) {
    if (!isOld(others[others.length - 1]!)) break;
    entries.delete(oldest);
  }
}

/** Expect `event`'s echo on the feed (`isEcho`). */
function expectEcho(echoes: Map<string, Array<{ key: string; at: number }>>, event: ChangeEvent): void {
  note(echoes, recordKey(event.model, event.uuid), { key: echoKey(event), at: Date.now() });
}

/** Whether a feed event is the next expected echo of its record; any other event for it drops the expectation. */
function isEcho(echoes: Map<string, Array<{ key: string; at: number }>>, event: ChangeEvent): boolean {
  const record = recordKey(event.model, event.uuid);
  const pending = echoes.get(record);
  if (!pending) return false;
  const next = pending.shift();
  const echo = !!next && Date.now() - next.at < ECHO_TTL_MS && next.key === echoKey(event);
  if (!echo || !pending.length) echoes.delete(record);
  return echo;
}

/** Take one live occurrence of `key`, if there is one. */
function take(entries: Map<string, Array<{ at: number }>>, key: string): boolean {
  const live = (entries.get(key) ?? []).filter(({ at }) => Date.now() - at < ECHO_TTL_MS);
  const taken = live.shift() !== undefined;
  if (live.length) entries.set(key, live);
  else entries.delete(key);
  return taken;
}

/** An event's identity for echo matching: model, uuid, kind and the record, keys in a fixed order. */
function echoKey(event: ChangeEvent): string {
  const record = "record" in event ? (event as { record?: unknown }).record : undefined;
  return JSON.stringify([event.model, event.uuid, event.kind, sorted(record)]);
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sorted((value as Record<string, unknown>)[key])]));
}

/**
 * The server can't serve this client's schema. The base of every schema refusal, so one `instanceof`
 * catches them all; thrown as itself when the shapes disagree with no versions to interpret them by,
 * or when a version is invalid.
 */
export class SchemaMismatchError extends ObjectRepositoryError {
  constructor(
    message: string,
    readonly code: SchemaRefusalCode = "SCHEMA_MISMATCH"
  ) {
    super(message, code);
    this.name = "SchemaMismatchError";
  }
}

/**
 * Thrown when this build is below the server's supported floor — the server has already released the
 * contracts that destroyed the shape this client still expects. The client must upgrade; there is no
 * way for the server to serve it.
 */
export class SchemaTooOldError extends SchemaMismatchError {
  constructor(message: string) {
    super(message, "SCHEMA_TOO_OLD");
    this.name = "SchemaTooOldError";
  }
}

/** Thrown when this build is *ahead* of the server — the rollout ran backwards; the server must lead. */
export class SchemaTooNewError extends SchemaMismatchError {
  constructor(message: string) {
    super(message, "SCHEMA_TOO_NEW");
    this.name = "SchemaTooNewError";
  }
}

function expect(response: WireResponse): unknown {
  if (!response.ok) {
    const error = response.error;
    // A schema refusal can come back on any request once the server enforces it — a redeploy that
    // raised the floor mid-session — so it is typed here, not only at the handshake.
    if (error && isSchemaRefusal(error.code)) {
      if (error.code === "SCHEMA_TOO_OLD") throw new SchemaTooOldError(error.message);
      if (error.code === "SCHEMA_TOO_NEW") throw new SchemaTooNewError(error.message);
      throw new SchemaMismatchError(error.message, error.code);
    }
    throw remoteError(error, "Remote backend request failed");
  }
  return response.result;
}
