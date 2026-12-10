import type { SchemaVersioning } from "../core/types.ts";
import type { JournalRow } from "../migrations/journal.ts";
import { isSchemaRefusal, type SchemaAdvertisement, type SchemaRefusalCode } from "../core/schema.ts";
import type {
  Backend,
  ChangeEvent,
  ChangeListener,
  InsertMode,
  PersistResult,
  PersistedChange,
  Unsubscribe, PendingQueue
} from "../core/Backend.ts";
import type { Capabilities, Context, JsonObject, Uuid } from "../core/types.ts";
import type { AggregatePlan, AggregateResultRow, QueryPlan } from "../core/QueryPlan.ts";
import type { Transport, WireRequest, WireResponse } from "../core/Transport.ts";

/**
 * Client side of the transport boundary (ARCHITECTURE.md §10): a `Backend` whose every operation is
 * an RPC to a remote `BackendAdapter` through a `Transport`. Because it satisfies the same `Backend`
 * contract, a `Repository`/`RepositoryManager` can't tell it apart from a local store — that is the
 * whole point of the symmetry.
 *
 * Writes are buffered locally and flushed in one `persist` request (unit of work over the wire);
 * the change feed rides the transport's subscribe channel so cache invalidation still works.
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
   * versions on both sides, fingerprint equality still rules, unchanged.
   *
   * Throws `SchemaMismatchError` when the shapes disagree with no versions to interpret them,
   * `SchemaTooOldError` when this client is below the server's supported floor (upgrade the client),
   * and `SchemaTooNewError` when it is ahead of the server (deploy the server first).
   */
  async handshake(fingerprint: string, ctx: Context, schema?: SchemaVersioning): Promise<void> {
    const params: SchemaAdvertisement = { fingerprint, ...(schema ?? {}) };
    this.advertisement = params;
    expect(await this.transport.request({ method: "handshake", params: { ...params } }, ctx));
    for (const listener of [...this.advertisedListeners]) listener();
    // A change feed opened before this (a repository subscribes when it is defined, and the fingerprint
    // needs every model defined) went out without the advertisement, and a versioned server refused
    // it. Reopen it with the advertisement, so it delivers events from here on.
    if (this.subscription) {
      this.subscription();
      this.subscription = undefined;
      this.openFeed(ctx);
    }
  }

  private send(request: WireRequest, ctx: Context): Promise<WireResponse> {
    return this.transport.request(this.advertisement ? { ...request, schema: this.advertisement } : request, ctx);
  }

  async query(plan: QueryPlan, ctx: Context): Promise<JsonObject[]> {
    const response = await this.send({ method: "query", params: { plan } }, ctx);
    return expect(response) as JsonObject[];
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

  remove(model: string, record: JsonObject, _ctx: Context): void {
    this.removes.push({ model, record });
  }

  async persist(ctx: Context): Promise<PersistResult> {
    const params = { saves: this.saves, removes: this.removes };
    this.saves = [];
    this.removes = [];
    const response = await this.send({ method: "persist", params }, ctx);
    const result = expect(response) as PersistResult;
    // With no upstream feed (a transport without push), nothing else would tell this client's caches
    // about its own write: report it from the reply. With one, the server's events are the report, and
    // reporting the reply as well would deliver each event twice.
    if (!this.subscription) {
      for (const change of result.saved) this.fanout({ model: change.model, uuid: String(change.record.uuid), kind: "saved", record: change.record });
      for (const change of result.removed) this.fanout({ model: change.model, uuid: String(change.record.uuid), kind: "removed" });
    }
    return result;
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
    this.subscription = this.transport.subscribe(
      { method: "changes", params: {}, ...(this.advertisement ? { schema: this.advertisement } : {}) },
      (event) => this.fanout(event as ChangeEvent),
      ctx
    );
  }

  /**
   * Deliver change events observed out-of-band — e.g. the events a command's writes produced, returned
   * with its reply — to the local listeners, so they invalidate query caches exactly like a
   * live-subscription event would. This is what makes a command-triggered mutation drive the same
   * reactive reloads as a normal write, even over request/response HTTP with no subscription.
   */
  deliverChanges(events: ChangeEvent[]): void {
    for (const event of events) this.fanout(event);
  }

  private fanout(event: ChangeEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

/**
 * The server can't serve this client's schema. The base of every schema refusal, so one `instanceof`
 * catches them all; thrown as itself when the shapes disagree with no versions to interpret them by,
 * or when a version is invalid.
 */
export class SchemaMismatchError extends Error {
  constructor(
    message: string,
    readonly code: SchemaRefusalCode = "SCHEMA_MISMATCH"
  ) {
    super(message);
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
    throw new Error(error ? `${error.code}: ${error.message}` : "Remote backend request failed");
  }
  return response.result;
}
