import { derivedFieldNames, WORDS_RECORDED } from "../../repository/derived.ts";
import type {
  Backend,
  LeasingBackend,
  ChangeEvent,
  ChangeListener,
  CheckingBackend,
  CountingBackend,
  IndexSpec,
  PersistResult,
  PersistedChange,
  RewritingBackend,
  Rewritten,
  SchemaAwareBackend,
  Unsubscribe, PendingQueue
} from "../../core/Backend.ts";
import type { Capabilities, Context, JsonObject, JsonValue, Uuid } from "../../core/types.ts";
import type { QueryPlan, Comparator } from "../../core/QueryPlan.ts";
import { generateUuid } from "../../core/uuid.ts";
import type { Expression } from "../../expressions/Expression.ts";
import type { MigrationOp } from "../../migrations/types.ts";
import type { ExpressionVisitor } from "../../expressions/visitor.ts";
import { parse } from "../../expressions/parse.ts";
import {
  queuedCheck, queuedRewrite, resolveRewrites, splitQueue, type QueuedCheck, type QueuedRewrite, type Resolved
} from "../util/rewrites.ts";
import { scan, uuidsNamed } from "../util/scan.ts";
import { applyPatch } from "../../repository/patch.ts";
import type { ExpressionNode } from "../../core/QueryPlan.ts";
import type { InsertMode, PatchOp, UnmetRemoval } from "../../core/Backend.ts";
import { pickFields } from "../memory/InMemoryBackend.ts";
import { isKeptFor, keepingFlush, notBegun } from "../util/keptFlush.ts";
import { asStored, namesFields, ontoStored } from "../util/ontoStored.ts";
import { RemovalConditions } from "../util/removals.ts";
import { UniqueConstraintError, sameBatchConflict, uniqueKey, uniqueKeySpec, uniqueKeyValue, uniqueScope } from "../util/unique.ts";
import { ObjectRepositoryError } from "../../core/errors.ts";

const CAPABILITIES: Capabilities = {
  indexes: true,
  ranges: true,
  sortPushdown: false, // ordering/paging are applied in memory after fetch
  joins: false,
  transactions: true,
  changeFeed: true,
  insertOnly: true
};

/** Up to so many records are read one by one whatever the store holds (`byKey`). */
const FEW_KEYS = 20;

/** `DOMStringList` predates the iteration protocol and isn't spreadable under this package's lib set. */
function nameList(list: DOMStringList): string[] {
  const names: string[] = [];
  for (let i = 0; i < list.length; i++) names.push(list.item(i)!);
  return names;
}

/**
 * Thrown when a schema upgrade can't proceed because another connection (typically a second tab) still
 * holds the database open at the previous version. IndexedDB fires `blocked` and then simply waits, so
 * without this the open request never settles and every awaiting read/write hangs forever.
 */
export class SchemaUpgradeBlockedError extends ObjectRepositoryError {
  constructor(
    readonly database: string,
    readonly version: number | undefined
  ) {
    super(
      `Upgrading IndexedDB database "${database}"${version === undefined ? "" : ` to version ${version}`} is blocked by another open connection. Close other tabs using this database and retry.`
    , "SCHEMA_UPGRADE_BLOCKED");
    this.name = "SchemaUpgradeBlockedError";
  }
}

export interface IndexedDBBackendOptions {
  /** Database name. */
  name?: string;
  /** IDBFactory to open with (defaults to the global `indexedDB`; inject `fake-indexeddb` in tests). */
  factory?: IDBFactory;
  /** IDBKeyRange constructor (defaults to the global; inject `fake-indexeddb`'s in tests). */
  keyRange?: typeof IDBKeyRange;
}

/**
 * A compiling backend over IndexedDB (ARCHITECTURE.md §3).
 *
 * This is the other end of the capability spectrum from the in-memory backend: it compiles a
 * filter into an `IDBKeyRange` over a primary key or secondary index (push-down), fetches the
 * narrowed candidate set, then refines with the full in-memory matcher and applies ordering and
 * paging via the shared `scan()` helper. Object stores and indexes are provisioned from the
 * `registerModel` calls the RepositoryManager makes during `define`.
 */
export class IndexedDBBackend implements Backend, SchemaAwareBackend, CountingBackend, LeasingBackend, RewritingBackend, CheckingBackend {
  readonly capabilities = CAPABILITIES;

  private readonly name: string;
  private readonly factory: IDBFactory;
  private readonly keyRange: typeof IDBKeyRange;
  private readonly models = new Map<string, IndexSpec[]>();

  private db: IDBDatabase | null = null;
  /** Indexes a migration dropped (`model\0name`): deleted at the next upgrade, never re-created. */
  private readonly droppedIndexes = new Set<string>();
  /** Models a `dropIndex` ran on: their word-list indexes that no declared index asks for are deleted too. */
  private readonly staleWords = new Set<string>();
  /**
   * Unique indexes an upgrade failed to build (`model\0name\0signature`) — most often because the data
   * already holds duplicates. Demanding them again would re-run the same failing upgrade on every
   * operation, on every model; so the failure is reported once and they are no longer required, until one is
   * registered again with the duplicates gone (`retryUnique`).
   */
  private readonly unbuildable = new Set<string>();
  private openingPromise: Promise<IDBDatabase> | null = null;
  /** Per store in the open database, each present index's name → its definition signature (see `snapshotIndexes`, `indexSignature`). */
  private presentIndexes = new Map<string, Map<string, string>>();

  private saveQueue: PersistedChange[] = [];
  private removeQueue: PersistedChange[] = [];
  private readonly listeners = new Set<ChangeListener>();

  constructor(options: IndexedDBBackendOptions = {}) {
    this.name = options.name ?? "object-repository";
    this.factory = options.factory ?? globalThis.indexedDB;
    this.keyRange = options.keyRange ?? globalThis.IDBKeyRange;
  }

  /**
   * Provision an object store (and its indexes) for a model. Idempotent, and order-independent: a
   * write can land before `define()` does, and `save`/`remove` register the model with an empty index
   * list to guarantee the store exists. First-registration-wins would let that bare call freeze the
   * model at zero indexes and silently discard the real specs `define()` supplies moments later, so
   * later registrations merge by index name and an empty list never downgrades a populated one.
   */
  registeredIndexes(model: string): IndexSpec[] | undefined {
    return this.models.get(model);
  }

  registerModel(model: string, indexes: IndexSpec[]): void | Promise<void> {
    // Declaring an index again is asking for it back, after a migration dropped it.
    for (const index of indexes) this.droppedIndexes.delete(`${model}\0${index.name}`);
    const existing = this.models.get(model);
    if (!existing) {
      this.models.set(model, indexes);
      return;
    }
    if (!indexes.length) return;
    const byName = new Map(existing.map((index) => [index.name, index]));
    for (const index of indexes) byName.set(index.name, index);
    this.models.set(model, [...byName.values()]);
    const failed = indexes.map((index) => builtIndex(model, index)).filter(({ key }) => this.unbuildable.has(key));
    if (failed.length) return this.retryUnique(failed);
  }

  /** Have the unique indexes that failed to build built after all, those whose duplicates a migration has removed since. */
  private async retryUnique(failed: BuiltIndex[]): Promise<void> {
    const blamed = await this.duplicated(failed).catch(() => failed);
    for (const index of failed) if (!blamed.includes(index)) this.unbuildable.delete(index.key);
  }

  async query(plan: QueryPlan, _ctx: Context): Promise<JsonObject[]> {
    const db = await this.ensureOpen(plan.model);
    const expression = parse(plan.where);
    const hint = expression.compile(new IndexHintVisitor(this.indexedProperties(plan.model), this.keyRange));

    const tx = db.transaction(plan.model, "readonly");
    const store = tx.objectStore(plan.model);
    const narrowed = (await this.byKey(store, plan.where)) ?? (hint ? null : await this.byWord(store, plan.where));
    const candidates = narrowed ?? (await this.inRange(store, hint));
    await transactionDone(tx);

    // Push-down only narrows; re-apply the full filter, then order + page.
    const result = scan(candidates, plan);
    return plan.project ? result.map((record) => pickFields(record, plan.project!)) : result;
  }

  private inRange(store: IDBObjectStore, hint: IndexHint | null): Promise<JsonObject[]> {
    const source: IDBObjectStore | IDBIndex = hint && hint.index ? store.index(hint.index) : store;
    return requestResult<JsonObject[]>(hint ? source.getAll(hint.range) : store.getAll());
  }

  /**
   * The records of the uuids a filter names, each read by its key, in the order `getAll()` has them in. `null` for any
   * other filter, and for a list so long beside the store that reading that at once takes less.
   */
  private async byKey(store: IDBObjectStore, where: ExpressionNode): Promise<JsonObject[] | null> {
    const named = uuidsNamed(where);
    if (!named || (named.length > FEW_KEYS && named.length * 4 > (await requestResult<number>(store.count())))) return null;
    const found = await Promise.all(named.sort().map((uuid) => requestResult<JsonObject | undefined>(store.get(uuid))));
    return found.filter((record) => record !== undefined);
  }

  /**
   * The records a `portable` text search has to look at (`QueryCollection.search`: no word list yet, or every
   * word of the query in one of its lists), through the multi-entry indexes over the lists. An index holds no
   * entry for a record without a list, so they answer only once every record has all of them, which counting
   * tells: each list holds `WORDS_RECORDED`. `null` for any other filter, or before then.
   */
  private async byWord(store: IDBObjectStore, where: ExpressionNode): Promise<JsonObject[] | null> {
    const search = wordSearch(where);
    if (!search?.fields.every((field) => store.indexNames.contains(field) && store.index(field).multiEntry)) return null;
    const lists = search.fields.map((field) => store.index(field));
    const count = (list: IDBIndex, word: string) => requestResult<number>(list.count(this.keyRange.only(word)));
    const total = async (word: string) => (await Promise.all(lists.map((list) => count(list, word)))).reduce((sum, n) => sum + n, 0);
    const [all, listed, ...counts] = await Promise.all([
      requestResult<number>(store.count()),
      Promise.all(lists.map((list) => count(list, WORDS_RECORDED))),
      ...search.words.map(total)
    ] as [Promise<number>, Promise<number[]>, ...Array<Promise<number>>]);
    if (listed.some((records) => records !== all)) return null;
    const rarest = search.words[counts.indexOf(Math.min(...counts))]!;
    const holding = await Promise.all(lists.map((list) => requestResult<JsonObject[]>(list.getAll(this.keyRange.only(rarest)))));
    return [...new Map(holding.flat().map((record) => [record.uuid, record])).values()];
  }

  async queryUuids(plan: QueryPlan, ctx: Context): Promise<Uuid[]> {
    // Those of a whole model are its keys, in the order `getAll()` has the records in: none of them has to be read.
    if (plan.where.type === "all" && !plan.order.length && !plan.paging.start && plan.paging.end === undefined) {
      const db = await this.ensureOpen(plan.model);
      const tx = db.transaction(plan.model, "readonly");
      const keys = await requestResult<IDBValidKey[]>(tx.objectStore(plan.model).getAllKeys());
      await transactionDone(tx);
      return keys.map(String);
    }
    const items = await this.query(plan, ctx);
    return items.map((item) => String(item.uuid));
  }

  /**
   * Native count (ARCHITECTURE.md §11): `count()` over the whole store, or `count(range)` over an
   * index when the filter is a single fully-covered comparison. Anything with a residual predicate
   * falls back to a precise in-memory count, so the result is always exact.
   */
  async count(plan: QueryPlan, ctx: Context): Promise<number> {
    const cover = this.coverableRange(plan);
    if (plan.where.type !== "all" && !cover) {
      return (await this.query(plan, ctx)).length;
    }
    const db = await this.ensureOpen(plan.model);
    const tx = db.transaction(plan.model, "readonly");
    const store = tx.objectStore(plan.model);
    const source: IDBObjectStore | IDBIndex = cover && cover.index ? store.index(cover.index) : store;
    const total = await requestResult<number>(cover ? source.count(cover.range) : store.count());
    await transactionDone(tx);
    return total;
  }

  /** An index range that *fully* represents the filter (a lone covered comparison), else null. */
  private coverableRange(plan: QueryPlan): { index: string | null; range: IDBKeyRange } | null {
    const node = plan.where;
    const indexed = this.indexedProperties(plan.model);
    if (node.type === "compare" && indexed.has(node.property)) {
      const range = exactRangeFor(node.comparator, node.value, this.keyRange);
      return range ? { index: indexName(node.property), range } : null;
    }
    if (node.type === "between" && indexed.has(node.property)) {
      const range = exactBoundRange(node.lowerEnd, node.upperEnd, this.keyRange);
      return range ? { index: indexName(node.property), range } : null;
    }
    return null;
  }

  save(model: string, record: JsonObject, _ctx: Context, dirty?: readonly string[], insert?: InsertMode): void {
    this.registerModel(model, []);
    this.saveQueue.push({ model, record, dirty, insert });
  }

  remove(model: string, record: JsonObject, _ctx: Context, where?: ExpressionNode, unmet?: UnmetRemoval): void {
    this.registerModel(model, []);
    this.removeQueue.push(where ? { model, record, where, unmet } : { model, record });
  }

  queueRewrite(model: string, uuid: Uuid, change: (stored: JsonObject) => Rewritten, _ctx: Context): void {
    this.registerModel(model, []);
    this.saveQueue.push(queuedRewrite(model, uuid, change));
  }

  queueCheck(model: string, uuid: Uuid, check: (stored: JsonObject | undefined) => void, _ctx: Context): void {
    this.registerModel(model, []);
    this.saveQueue.push(queuedCheck(model, uuid, check));
  }

  async persist(_ctx: Context): Promise<PersistResult> {
    let saved = this.saveQueue;
    let removed = this.removeQueue;
    this.saveQueue = [];
    this.removeQueue = [];
    const isKept = isKeptFor(this);

    for (const change of saved) {
      if (typeof change.record.uuid !== "string" || change.record.uuid.length === 0) {
        change.record.uuid = generateUuid();
      }
    }

    const models = unique([...saved, ...removed].map((change) => change.model));
    if (models.length > 0) {
      let writing = false;
      try {
        const db = await this.ensureOpen(...models);
        const tx = db.transaction(models, "readwrite");
        writing = true;
        const { checks, rewrites, saves } = splitQueue(saved);
        saved = saves;
        if (checks.length || rewrites.length) {
          const rewritten = await this.applyRewrites(tx, checks, rewrites);
          saved = [...rewritten.saved, ...saves];
          removed = [...rewritten.removed, ...removed];
        }
        // Insert-only writes, decided inside the write transaction (which IndexedDB serializes against every
        // other writer of these stores): against the store and the batch's earlier writes, before anything
        // is written, so "fail" aborts the lot and "ignore" drops the write.
        if (saved.some((change) => change.insert)) saved = await this.applyInsertModes(tx, saved);
        // A record is put whole, but a save of some of its fields writes those alone: into the record as it is now.
        const partial = saved.filter(namesFields);
        if (partial.length) {
          const read = ({ model, record }: PersistedChange) =>
            requestResult<JsonObject | undefined>(tx.objectStore(model).get(String(record.uuid)));
          const stored = await Promise.all(partial.map(read));
          const before = new Map(partial.map((change, i) => [change, stored[i]]));
          saved = ontoStored(saved, (change) => before.get(change));
        }
        // Judged inside the write transaction too, so what they are judged on is what is removed.
        if (removed.some((change) => change.where)) removed = await this.metRemovals(tx, removed, saved);
        // (Only a batch of whole records, without checks, conditions or a unique index to be checked in JS, awaits nothing
        // before its writes are issued.)
        if (saved.some((change) => this.needsUniqueCheck(change))) await this.checkUniqueInJs(tx, saved);
        for (const change of saved) {
          tx.objectStore(change.model).put(change.record);
        }
        for (const change of removed) {
          tx.objectStore(change.model).delete(String(change.record.uuid));
        }
        await transactionDone(tx);
      } catch (error) {
        // Nothing was written (the transaction is all-or-nothing). A failure before the write transaction
        // began — a blocked or failed upgrade, a connection another tab's upgrade closed — is about
        // getting the database open, and the retry the error invites should write the batch: put it
        // back, ahead of anything since. A failure *in* the write is the batch's own (a unique-index
        // conflict, an invalid key; closing a connection never aborts a running transaction), and
        // requeued it would fail the same way every time, sinking every later persist with it.
        if (!writing) {
          if (isKept) throw notBegun(error);
          this.saveQueue = [...saved, ...this.saveQueue];
          this.removeQueue = [...removed, ...this.removeQueue];
          const batch = new Set([...saved, ...removed]);
          throw keepingFlush(error, () => {
            this.saveQueue = this.saveQueue.filter((change) => !batch.has(change));
            this.removeQueue = this.removeQueue.filter((change) => !batch.has(change));
          });
        }
        if ((error as { name?: unknown } | null)?.name === "ConstraintError") throw await this.blameUnique(saved, error);
        throw error;
      }
    }

    for (const change of saved) {
      this.emit({
        model: change.model,
        uuid: String(change.record.uuid),
        kind: "saved",
        record: asStored(structuredClone(change.record))
      });
    }
    for (const change of removed) {
      this.emit({ model: change.model, uuid: String(change.record.uuid), kind: "removed" });
    }

    return { saved, removed };
  }

  /**
   * A native unique index's `ConstraintError` as `UniqueConstraintError`, with the error as `cause`. The
   * error names no index, so the batch's saves are checked again (the write was rolled back): the first
   * whose key a stored record, or an earlier save in the batch, holds names the model and the fields.
   */
  private async blameUnique(saved: PersistedChange[], error: unknown): Promise<UniqueConstraintError | unknown> {
    const blame = (model: string, fields: string[]) => {
      const mapped = new UniqueConstraintError(model, fields);
      (mapped as { cause?: unknown }).cause = error;
      return mapped;
    };
    try {
      const models = unique(saved.map((change) => change.model));
      const db = await this.ensureOpen(...models);
      const tx = db.transaction(models, "readonly");
      const claimed = new Map<string, string>();
      for (const change of saved) {
        const uuid = String(change.record.uuid);
        for (const index of this.uniqueIndexes(change.model)) {
          const spec = uniqueKeySpec(index);
          const key = uniqueKey(change.record, spec);
          if (key === null) continue;
          const fields = index.fields.map((field) => field.path);
          const at = `${change.model}\u0000${index.name}\u0000${key}`;
          if (claimed.has(at) && claimed.get(at) !== uuid) return blame(change.model, fields);
          claimed.set(at, uuid);
          const store = tx.objectStore(change.model);
          if (!store.indexNames.contains(index.name)) continue;
          const values = spec.fields.map((field) => uniqueKeyValue(change.record, field, spec));
          if (!values.every(isValidKey)) continue;
          const holders = await requestResult<JsonObject[]>(store.index(index.name).getAll((values.length === 1 ? values[0] : values) as IDBValidKey));
          if (holders.some((holder) => holder.uuid !== uuid && uniqueKey(holder, spec) === key)) return blame(change.model, fields);
        }
      }
      return models.length === 1 ? blame(models[0]!, []) : error;
    } catch {
      return error;
    }
  }

  /**
   * The saves and removals a persist's rewrites come to, from the records as its own readwrite transaction reads
   * them: IndexedDB lets no other writer of these stores in until it ends. Its checks are made on the same records first.
   */
  private async applyRewrites(tx: IDBTransaction, checks: QueuedCheck[], rewrites: QueuedRewrite[]): Promise<Resolved> {
    const read = ({ model, record }: PersistedChange) =>
      requestResult<JsonObject | undefined>(tx.objectStore(model).get(String(record.uuid)));
    const [checked, stored] = await Promise.all([Promise.all(checks.map(read)), Promise.all(rewrites.map(read))]);
    try {
      checks.forEach(({ check }, i) => check(checked[i]));
      return resolveRewrites(rewrites, stored);
    } catch (error) {
      tx.abort();
      throw error;
    }
  }

  /** The batch's saves without the insert-only ones the store (or an earlier insert in it) already holds. */
  private async applyInsertModes(tx: IDBTransaction, queued: PersistedChange[]): Promise<PersistedChange[]> {
    const claimed = new Set<string>();
    const kept: PersistedChange[] = [];
    for (const change of queued) {
      const uuid = String(change.record.uuid);
      const key = `${change.model}\u0000${uuid}`;
      if (change.insert) {
        const taken = claimed.has(key) || (await requestResult<number>(tx.objectStore(change.model).count(uuid))) > 0;
        if (taken) {
          if (change.insert === "fail") {
            tx.abort();
            throw new UniqueConstraintError(change.model, ["uuid"]);
          }
          continue;
        }
      }
      claimed.add(key);
      kept.push(change);
    }
    return kept;
  }

  /** The batch's removals without the conditional ones whose record doesn't match (`Backend.remove`). */
  private async metRemovals(tx: IDBTransaction, removed: PersistedChange[], saved: PersistedChange[]): Promise<PersistedChange[]> {
    const stored = await Promise.all(removed.map((change) => (change.where ? requestResult<JsonObject | undefined>(tx.objectStore(change.model).get(String(change.record.uuid))) : undefined)));
    const conditions = new RemovalConditions(saved);
    try {
      return removed.filter((change, i) => conditions.isMet(change, stored[i]));
    } catch (error) {
      tx.abort(); // nothing of the flush is stored
      throw error;
    }
  }

  /**
   * Enforce in JS the unique keys IndexedDB can't: a partial unique index's (IndexedDB has no partial index,
   * so it is built non-unique, `nativeUnique`), and a full unique index's for a record whose key isn't a
   * valid IndexedDB key — a boolean, or an array holding one, a null or an object — which IndexedDB leaves
   * out of the index altogether. Checked inside the batch's own readwrite transaction, which IndexedDB
   * serializes against every other writer of these stores, so nothing can claim the key in between.
   *
   * As every store writes a batch (and the reference checks it): its saves in the order they were queued,
   * each against the records as the saves before it left them, its removals after all of them. A key is
   * held only by a record the index's predicate matches (`uniqueKey`). On a conflict the transaction is
   * aborted (nothing written) and `UniqueConstraintError` thrown.
   */
  private async checkUniqueInJs(tx: IDBTransaction, saved: PersistedChange[]): Promise<void> {
    for (const model of unique(saved.map((change) => change.model))) {
      const changes = saved.filter((change) => change.model === model);
      const store = tx.objectStore(model);
      let everyRecord: JsonObject[] | undefined;
      const before = new Map<string, JsonObject | undefined>();
      const stored = async (uuid: string): Promise<JsonObject | undefined> => {
        if (!before.has(uuid)) before.set(uuid, await requestResult<JsonObject | undefined>(store.get(uuid)));
        return before.get(uuid);
      };
      for (const index of this.uniqueIndexes(model)) {
        const native = nativeUnique(index);
        const spec = uniqueKeySpec(index);
        const valuesOf = (record: JsonObject) => spec.fields.map((field) => uniqueKeyValue(record, field, spec));
        // A native unique index checks a valid key itself; here, only what it can't.
        const checked = (record: JsonObject) => !native || !valuesOf(record).every(isValidKey);
        if (!changes.some((change) => checked(change.record))) continue;
        const owners = new Map<string, string | null>(); // key → uuid as the batch has left it (null: given up)
        const holding = new Map<string, string | null>(); // uuid → the key it holds as the batch has left it
        const ownerInStore = async (record: JsonObject, key: string): Promise<string | undefined> => {
          // The stored records holding the same values: through the native index where they are valid
          // IndexedDB keys, else by reading the store.
          const values = valuesOf(record);
          const candidates =
            // (A case-insensitive key's index holds the values as written, not folded.)
            !spec.folded && values.every(isValidKey) && store.indexNames.contains(index.name)
              ? await requestResult<JsonObject[]>(store.index(index.name).getAll((values.length === 1 ? values[0] : values) as IDBValidKey))
              : (everyRecord ??= await requestResult<JsonObject[]>(store.getAll()));
          return candidates.find((candidate) => uniqueKey(candidate, spec) === key)?.uuid as string | undefined;
        };
        for (const change of changes) {
          const uuid = String(change.record.uuid);
          const previous = holding.has(uuid) ? holding.get(uuid)! : await stored(uuid).then((record) => (record ? uniqueKey(record, spec) : null));
          if (previous !== null) owners.set(previous, null);
          const key = uniqueKey(change.record, spec);
          holding.set(uuid, key);
          if (key === null) continue;
          if (checked(change.record)) {
            const owner = owners.has(key) ? owners.get(key) : await ownerInStore(change.record, key);
            if (owner !== undefined && owner !== null && owner !== uuid) {
              tx.abort();
              throw new UniqueConstraintError(model, spec.fields);
            }
          }
          owners.set(key, uuid);
        }
      }
    }
  }

  /** Whether a saved record has a unique key IndexedDB can't check itself (`checkUniqueInJs`). */
  private needsUniqueCheck(change: PersistedChange): boolean {
    // A full unique index needs it only for a key it can't hold: one with a value (not null or absent,
    // which hold no key) that isn't a valid IndexedDB key.
    return this.uniqueIndexes(change.model).some((index) => {
      if (!nativeUnique(index)) return true;
      const spec = uniqueKeySpec(index);
      return uniqueKey(change.record, spec) !== null && !index.fields.every((field) => isValidKey(uniqueKeyValue(change.record, field.path)));
    });
  }

  /** A model's unique indexes (not a Mongo-only text/TTL index). */
  private uniqueIndexes(model: string): IndexSpec[] {
    return (this.models.get(model) ?? []).filter((index) => index.unique && !index.text && index.ttlSeconds === undefined && index.fields.length > 0);
  }

  /** Read and claim inside one readwrite transaction, which IndexedDB serializes against every other. */
  async acquireLease(model: string, key: string, owner: string, now: number, ttlMs: number, _ctx: Context): Promise<boolean> {
    const db = await this.ensureOpen(model);
    const tx = db.transaction(model, "readwrite");
    const store = tx.objectStore(model);
    const held = await requestResult<JsonObject | undefined>(store.get(key));
    const free = !held || String(held.owner) === owner || Number(held.expiresAt ?? 0) <= now;
    if (free) store.put({ ...held, uuid: key, owner, expiresAt: now + ttlMs });
    await transactionDone(tx);
    return free;
  }

  async releaseLease(model: string, key: string, owner: string, _ctx: Context): Promise<void> {
    const db = await this.ensureOpen(model);
    const tx = db.transaction(model, "readwrite");
    const store = tx.objectStore(model);
    const held = await requestResult<JsonObject | undefined>(store.get(key));
    if (held && String(held.owner) === owner) store.delete(key);
    await transactionDone(tx);
  }

  /**
   * `dropIndex`, the one migration operation that needs native help here: registration only ever adds
   * indexes, so the reference executor alone would leave the index — and its constraint — in place.
   * The index is deleted in a version-change upgrade, the only place IndexedDB allows it.
   */
  async lowerMigrationOp(op: MigrationOp, _ctx: Context): Promise<{ rows: number } | null> {
    if (op.kind !== "dropIndex") return null;
    this.models.set(op.model, (this.models.get(op.model) ?? []).filter((index) => index.name !== op.index));
    this.droppedIndexes.add(`${op.model}\0${op.index}`);
    this.staleWords.add(op.model); // the ones no index left asks for go with it
    await this.ensureOpen(op.model);
    return { rows: 0 };
  }

  /** Patch one record (see `patchMany`); a uuid that names none patches nothing. */
  patch(model: string, uuid: Uuid, ops: Record<string, PatchOp>, ctx: Context): Promise<number> {
    return this.patchMany(model, { type: "compare", property: "uuid", comparator: "=", value: uuid }, ops, ctx);
  }

  /**
   * Apply `ops` to every record matching `where` inside one readwrite transaction: IndexedDB runs
   * readwrite transactions over a store one at a time, so the records read here can't change before
   * they are written back — concurrent `inc`s all count, and a `where` guard admits one writer. The ops
   * are applied as the reference applies them (`applyPatch`). Returns the number of records patched.
   */
  async patchMany(model: string, where: ExpressionNode, ops: Record<string, PatchOp>, _ctx: Context): Promise<number> {
    const db = await this.ensureOpen(model);
    const plan: QueryPlan = { model, where, order: [], paging: { start: 0 } };
    const hint = parse(where).compile(new IndexHintVisitor(this.indexedProperties(model), this.keyRange));
    const tx = db.transaction(model, "readwrite");
    const store = tx.objectStore(model);
    const candidates = (await this.byKey(store, where)) ?? (await this.inRange(store, hint));
    const saved: PersistedChange[] = scan(candidates, plan).map((record) => {
      applyPatch(record, ops);
      return { model, record };
    });
    try {
      if (saved.some((change) => this.needsUniqueCheck(change))) await this.checkUniqueInJs(tx, saved);
      for (const change of saved) store.put(change.record);
      await transactionDone(tx);
    } catch (error) {
      if ((error as { name?: unknown } | null)?.name === "ConstraintError") throw await this.blameUnique(saved, error);
      throw error;
    }
    for (const change of saved) {
      this.emit({ model, uuid: String(change.record.uuid), kind: "saved", record: asStored(structuredClone(change.record)) });
    }
    return saved.length;
  }

  discardPending(): void {
    this.saveQueue = [];
    this.removeQueue = [];
  }

  takePending(): PendingQueue {
    const taken = { saves: this.saveQueue, removes: this.removeQueue };
    this.saveQueue = [];
    this.removeQueue = [];
    return taken as unknown as PendingQueue;
  }

  restorePending(taken: PendingQueue): void {
    const { saves, removes } = taken as unknown as Record<"saves" | "removes", never[]>;
    this.saveQueue = [...saves, ...this.saveQueue];
    this.removeQueue = [...removes, ...this.removeQueue];
  }

  changes(listener: ChangeListener, _ctx: Context): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Close the database connection. */
  close(): void {
    this.db?.close();
    this.db = null;
  }

  private emit(event: ChangeEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private indexedProperties(model: string): Set<string> {
    const set = new Set<string>(["uuid"]); // primary key is always range-queryable
    for (const index of this.models.get(model) ?? []) {
      if (index.text || index.vector || index.ttlSeconds !== undefined) continue; // not built here
      // Only single-field indexes whose name matches the field push down a range (`store.index(field)`);
      // compound / custom-named indexes are still built but not used for range narrowing.
      if (index.fields.length === 1 && index.fields[0]!.path === index.name) set.add(index.name);
    }
    return set;
  }

  // --- connection management -----------------------------------------------------------------

  private ensureOpen(...required: string[]): Promise<IDBDatabase> {
    for (const model of required) this.registerModel(model, []);
    if (this.db && this.hasAllStores(this.db)) {
      return Promise.resolve(this.db);
    }
    if (!this.openingPromise) {
      this.openingPromise = this.reopen()
        .catch((error: unknown) => Promise.reject(notBegun(error)))
        .finally(() => {
          this.openingPromise = null;
        });
    }
    return this.openingPromise;
  }

  /**
   * Is the open database already provisioned for everything declared? Stores *and* indexes: comparing
   * store names alone means an index added to an existing model never triggers a version bump, so it
   * is never created and every query that would have used it silently falls back to a full scan.
   *
   * Compares against `presentIndexes`, snapshotted at open time, so this hot-path check needs no
   * transaction of its own.
   */
  private hasAllStores(db: IDBDatabase): boolean {
    for (const [model, indexes] of this.models) {
      if (!db.objectStoreNames.contains(model)) return false;
      const present = this.presentIndexes.get(model);
      for (const name of present?.keys() ?? []) if (this.droppedIndexes.has(`${model}\0${name}`)) return false;
      for (const { name } of wordIndexes(indexes)) if (present?.get(name) !== WORD_SIGNATURE) return false;
      for (const index of indexes) {
        if (index.text || index.vector || index.ttlSeconds !== undefined) continue; // not expressible in IndexedDB
        // A definition changed under the same name (`unique` switched on) counts as missing, so the
        // index is rebuilt rather than left enforcing the old definition.
        const { signature, key } = builtIndex(model, index);
        if (this.unbuildable.has(key)) continue;
        if (present?.get(index.name) !== signature) return false;
      }
    }
    return true;
  }

  /** Record which indexes each store actually has, so `hasAllStores` can answer synchronously. */
  private snapshotIndexes(db: IDBDatabase): void {
    this.presentIndexes = new Map();
    const stores = nameList(db.objectStoreNames);
    if (!stores.length) return;
    const tx = db.transaction(stores, "readonly");
    for (const store of stores) {
      const objectStore = tx.objectStore(store);
      this.presentIndexes.set(
        store,
        new Map(
          nameList(objectStore.indexNames).map((name) => {
            const index = objectStore.index(name);
            return [name, index.multiEntry ? WORD_SIGNATURE : indexSignature(index.keyPath, index.unique)];
          })
        )
      );
    }
  }

  private async reopen(): Promise<IDBDatabase> {
    if (!this.db) {
      this.db = await this.open();
    }
    if (!this.hasAllStores(this.db)) {
      const nextVersion = this.db.version + 1;
      this.db.close();
      // Cleared before awaiting: if the upgrade fails, a closed handle must not stay behind as `this.db`
      // — a closed database still lists its stores, so it would keep passing `hasAllStores`.
      this.forget();
      this.db = await this.open(nextVersion);
    }
    return this.db;
  }

  /** Whether the object store exists, asked of the database at its current version: no upgrade. */
  async hasModel(model: string): Promise<boolean> {
    if (this.db) return this.db.objectStoreNames.contains(model);
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.factory.open(this.name);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      return db.objectStoreNames.contains(model);
    } finally {
      db.close();
    }
  }

  /** Which of these unique indexes would cover duplicate values in the data as it stands. */
  private async duplicated<T extends { model: string; keyPath: string | string[] }>(candidates: T[]): Promise<T[]> {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = this.factory.open(this.name); // the current version: no upgrade
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const blamed: T[] = [];
      for (const candidate of candidates) {
        if (!db.objectStoreNames.contains(candidate.model)) continue;
        const tx = db.transaction(candidate.model, "readonly");
        const rows = await requestResult<JsonObject[]>(tx.objectStore(candidate.model).getAll());
        const seen = new Set<string>();
        for (const row of rows) {
          const key = indexKeyOf(row, candidate.keyPath);
          if (key === undefined) continue; // not indexed, so it can't collide
          if (seen.has(key)) {
            blamed.push(candidate);
            break;
          }
          seen.add(key);
        }
      }
      return blamed;
    } finally {
      db.close();
    }
  }

  /** Drop the current connection's state, so the next operation opens afresh. */
  private forget(): void {
    this.db = null;
    this.presentIndexes = new Map();
  }

  private open(version?: number): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const request =
        version === undefined ? this.factory.open(this.name) : this.factory.open(this.name, version);

      const attempted: BuiltIndex[] = [];
      request.onupgradeneeded = () => {
        const db = request.result;
        const tx = request.transaction;
        for (const [model, indexes] of this.models) {
          const created = !db.objectStoreNames.contains(model);
          const store = created ? db.createObjectStore(model, { keyPath: "uuid" }) : tx!.objectStore(model);
          for (const name of nameList(store.indexNames)) {
            const unused = this.staleWords.has(model) && isWordList(name) && !wordIndexes(indexes).some((list) => list.name === name);
            if (unused || this.droppedIndexes.has(`${model}\0${name}`)) store.deleteIndex(name);
          }
          for (const { name } of wordIndexes(indexes)) {
            if (!store.indexNames.contains(name)) store.createIndex(name, name, { multiEntry: true });
          }
          for (const index of indexes) {
            if (index.text || index.vector || index.ttlSeconds !== undefined) continue; // not expressible in IndexedDB
            const built = builtIndex(model, index);
            const { keyPath, signature } = built;
            if (this.unbuildable.has(built.key)) continue; // failed before: leave whatever is there alone
            if (store.indexNames.contains(index.name)) {
              const existing = store.index(index.name);
              if (indexSignature(existing.keyPath, existing.unique) === signature) continue;
              store.deleteIndex(index.name); // redefined under the same name: rebuild it
            }
            store.createIndex(index.name, keyPath, { unique: nativeUnique(index) });
            // A new store is empty, so its unique indexes can't be what failed.
            if (nativeUnique(index) && !created) attempted.push(built);
          }
        }
      };
      // `blocked` fires when another connection still holds the previous version. IndexedDB then just
      // waits — so without this the request never settles and every caller awaiting it hangs.
      let settled = false;
      request.onblocked = () => {
        settled = true;
        reject(new SchemaUpgradeBlockedError(this.name, version));
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) {
          // The caller was already told this open was blocked. When the blocker finally lets go the
          // request still succeeds — close that late connection instead of leaking it or letting it
          // overwrite the state of whatever connection is current by now.
          db.close();
          return;
        }
        settled = true;
        // Symmetrically: don't be the connection that blocks someone else's upgrade. A peer tab
        // bumping the version fires `versionchange` here; closing lets it proceed, and forgetting the
        // handle makes the next operation here reopen at the new version instead of failing on a
        // closed connection until the page reloads.
        const release = () => {
          db.close();
          if (this.db === db) this.forget();
        };
        db.onversionchange = release;
        db.onclose = release;
        this.snapshotIndexes(db);
        resolve(db);
      };
      request.onerror = () => {
        settled = true;
        const error = request.error ?? new Error("Failed to open IndexedDB");
        if (!attempted.length) {
          reject(error);
          return;
        }
        // The upgrade aborted as a whole, so it doesn't say which index was to blame. Look: an index is
        // unbuildable only if the data it would cover really holds duplicates. Those alone stop being
        // required, so the next operation opens instead of failing the same way — and the error names
        // them, since their constraint is now not in force. A failure with no duplicates behind it
        // (a full disk, say) marks nothing: it is reported as it is.
        void this.duplicated(attempted).then(
          (blamed) => {
            if (!blamed.length) return reject(error);
            for (const candidate of blamed) this.unbuildable.add(candidate.key);
            const names = blamed.map((candidate) => `${candidate.model}.${candidate.name}`);
            reject(new Error(`IndexedDB upgrade failed building unique index(es) ${names.join(", ")}: the data holds duplicate values. They are not enforced until the data is fixed. (${String((error as Error).message ?? error)})`));
          },
          () => reject(error)
        );
      };
    });
  }
}

/** Compiles an expression to an `IDBKeyRange` over an index when one applies (ARCHITECTURE.md §3). */
interface IndexHint {
  /** Index name, or `null` to range over the primary key (uuid). */
  index: string | null;
  range: IDBKeyRange;
}

class IndexHintVisitor implements ExpressionVisitor<IndexHint | null> {
  constructor(
    private readonly indexed: Set<string>,
    private readonly keyRange: typeof IDBKeyRange
  ) {}

  all(): IndexHint | null {
    return null;
  }

  compare(property: string, comparator: Comparator, value: JsonValue): IndexHint | null {
    if (!this.indexed.has(property)) return null;
    const range = rangeFor(comparator, value, this.keyRange);
    return range ? { index: indexName(property), range } : null;
  }

  between(property: string, lowerEnd: JsonValue, upperEnd: JsonValue): IndexHint | null {
    if (!this.indexed.has(property)) return null;
    const range = boundRange(lowerEnd, upperEnd, this.keyRange);
    return range ? { index: indexName(property), range } : null;
  }

  // `in`/`contains`/`or`/`not`/`expr` aren't a single contiguous range — fall back to a scan.
  in(): IndexHint | null {
    return null;
  }
  nin(): IndexHint | null {
    return null;
  }
  expr(): IndexHint | null {
    return null;
  }
  any(): IndexHint | null {
    return null;
  }
  contains(): IndexHint | null {
    return null;
  }
  exists(): IndexHint | null {
    return null;
  }
  isNull(): IndexHint | null {
    return null; // no single-range hint; the shared scan() refines with IsNull.match
  }
  size(): IndexHint | null {
    return null;
  }
  textmatch(): IndexHint | null {
    return null;
  }
  or(): IndexHint | null {
    return null;
  }
  not(): IndexHint | null {
    return null;
  }

  // For AND, any one indexable conjunct narrows the candidate set; the rest is refined in memory. One on the
  // key narrows it most, wherever it stands (an access policy's read filter comes first).
  and(expressions: readonly Expression[]): IndexHint | null {
    const hints = expressions.map((expression) => expression.compile(this)).filter((hint) => hint !== null);
    return hints.find((hint) => hint.index === null) ?? hints[0] ?? null;
  }
}

function indexName(property: string): string | null {
  return property === "uuid" ? null : property;
}

/**
 * Whether an index range bounded by `value` selects what the reference does. IndexedDB orders string
 * keys by UTF-16 code unit, the reference (like every other store) by code point; the two orders agree
 * against a bound with no code unit at or above 0xD800 (surrogates and U+E000–U+FFFF), so a bound with
 * one gets no index range — the store is scanned and `scan()` filters it exactly.
 */
function orderedLikeTheReference(value: unknown): boolean {
  return typeof value !== "string" || !/[\uD800-\uFFFF]/.test(value);
}

/**
 * Whether IndexedDB can use `value` as a key: a string, a number other than NaN, a Date, or an array of
 * keys. Anything else — a boolean, null, an object — is not one: an index leaves out every record whose
 * value at its key path isn't a key, and `IDBKeyRange` refuses one with a DataError.
 */
function isValidKey(value: unknown): value is IDBValidKey {
  return (
    typeof value === "string" ||
    (typeof value === "number" && !Number.isNaN(value)) ||
    value instanceof Date ||
    (Array.isArray(value) && value.every(isValidKey))
  );
}

/**
 * The index range a comparison against `value` reads, or `null` (no push-down: the query scans the store
 * and `count()` counts in memory). A comparand that isn't a key declines, `eq("seen", false)` on an
 * indexed boolean say: the index holds no record with a boolean there, so it can't serve the query, and
 * building the range would throw.
 */
function rangeFor(
  comparator: Comparator,
  value: JsonValue,
  keyRange: typeof IDBKeyRange
): IDBKeyRange | null {
  if (!isValidKey(value)) return null;
  if (comparator !== "=" && !orderedLikeTheReference(value)) return null;
  switch (comparator) {
    case "=":
      return keyRange.only(value);
    case ">":
      return keyRange.lowerBound(value, true);
    case ">=":
      return keyRange.lowerBound(value, false);
    case "<":
      return keyRange.upperBound(value, true);
    case "<=":
      return keyRange.upperBound(value, false);
    case "!=":
      return null; // not a contiguous range
  }
}

/**
 * `rangeFor`, clamped to the comparand's own type, or `null`, for `count()`, which takes a covered range
 * as the exact answer where `query()` re-filters it. Key order is Number < Date < String < Array, so an
 * unclamped `gt(v, 5)` also counts every string and array, and `lt(v, "b")` every number, on an indexed
 * field holding several types; the reference treats a cross-type comparison as false. Only a number or
 * string comparand is covered (equality is exact for any key).
 */
function exactRangeFor(comparator: Comparator, value: JsonValue, keyRange: typeof IDBKeyRange): IDBKeyRange | null {
  const range = rangeFor(comparator, value, keyRange);
  if (!range || comparator === "=") return range;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const [low, high] = typeClass(value);
  const open = comparator === ">" || comparator === "<";
  try {
    return comparator === ">" || comparator === ">="
      ? keyRange.bound(value, high, open, typeof value === "string")
      : keyRange.bound(low, value, false, open);
  } catch {
    return null; // no key is below "", nor above Infinity: an empty range, as in `boundRange`
  }
}

/** `boundRange`, clamped as `exactRangeFor` is: both ends must be numbers, or both strings. */
function exactBoundRange(lowerEnd: JsonValue, upperEnd: JsonValue, keyRange: typeof IDBKeyRange): IDBKeyRange | null {
  const range = boundRange(lowerEnd, upperEnd, keyRange);
  return range && typeof lowerEnd === typeof upperEnd && (typeof lowerEnd === "number" || typeof lowerEnd === "string") ? range : null;
}

/** The lowest and highest key of a number's or string's type class (the first Array key, `[]`, is just past strings). */
function typeClass(value: number | string): [low: number | string, high: number | unknown[]] {
  return typeof value === "number" ? [-Infinity, Infinity] : ["", []];
}

/**
 * The inclusive range `between` reads, or `null` (no push-down) when an end isn't a key (see `rangeFor`)
 * or the range is empty: `bound` refuses a lower end above the upper one with a DataError, where the
 * reference just matches nothing — and a scan then finds nothing.
 */
function boundRange(lowerEnd: JsonValue, upperEnd: JsonValue, keyRange: typeof IDBKeyRange): IDBKeyRange | null {
  if (!isValidKey(lowerEnd) || !isValidKey(upperEnd)) return null;
  if (!orderedLikeTheReference(lowerEnd) || !orderedLikeTheReference(upperEnd)) return null;
  try {
    return keyRange.bound(lowerEnd, upperEnd, false, false);
  } catch {
    return null; // both ends are keys, so the only refusal left is lower > upper: an empty range
  }
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    // The transaction's own `error` isn't set until it aborts; the request that failed carries the
    // cause (a `ConstraintError` for a write a unique index refused), which is what the caller needs.
    tx.onerror = (event) => reject((event.target as IDBRequest | null)?.error ?? tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/** Compound → an array keyPath; single-field → the field path. */
function indexKeyPath(index: IndexSpec): string | string[] {
  return index.fields.length === 1 ? index.fields[0]!.path : index.fields.map((field) => field.path);
}

/**
 * Whether IndexedDB enforces the index's uniqueness itself. Not for a partial unique index (one with a
 * `where` that does more than test a key field's presence, `uniqueScope`): IndexedDB has no partial
 * index, and a native unique one would refuse the records the predicate leaves out. That one is built
 * non-unique, and `persist` checks its key (`checkUniqueInJs`).
 */
function nativeUnique(index: IndexSpec): boolean {
  // A case-insensitive key is checked in JS (`checkUniqueInJs`): the native index holds raw values.
  return !!index.unique && uniqueScope(index) === undefined && !index.fields.some((field) => field.caseInsensitive);
}

/** A declared index as this database builds it. `key`: its name and definition, for `unbuildable`. */
interface BuiltIndex {
  model: string;
  name: string;
  keyPath: string | string[];
  signature: string;
  key: string;
}

function builtIndex(model: string, index: IndexSpec): BuiltIndex {
  const keyPath = indexKeyPath(index);
  const signature = indexSignature(keyPath, nativeUnique(index));
  return { model, name: index.name, keyPath, signature, key: `${model}\0${index.name}\0${signature}` };
}

/** The multi-entry indexes over the word lists of `portable` text indexes, each named as its list. */
function wordIndexes(indexes: readonly IndexSpec[]): Array<{ name: string }> {
  return [...new Set(indexes.flatMap((index) => (index.text ? derivedFieldNames(index) : [])))].map((name) => ({ name }));
}

const isWordList = (name: string): boolean => name.startsWith("__words_");

const WORD_SIGNATURE = "words";

/**
 * The word lists and words that an `or(isNull(list)…, and(or(contains(list, word)…)…))` among a filter's
 * conjuncts asks for: every word in one of the lists.
 */
function wordSearch(node: ExpressionNode): { fields: string[]; words: string[] } | null {
  if (node.type === "and") {
    for (const child of node.expressions) {
      const found = wordSearch(child);
      if (found) return found;
    }
    return null;
  }
  if (node.type !== "or" || node.expressions.length < 2) return null;
  const missing = node.expressions.slice(0, -1);
  const holds = node.expressions[node.expressions.length - 1]!;
  const fields = missing.flatMap((child) => (child.type === "isNull" && !child.negated ? [child.property] : []));
  if (fields.length !== missing.length || !fields.every(isWordList)) return null;
  const words: string[] = [];
  for (const child of holds.type === "and" ? holds.expressions : [holds]) {
    const parts = child.type === "or" ? child.expressions : [child];
    const word = parts[0]?.type === "contains" ? parts[0].value : undefined;
    if (typeof word !== "string" || !parts.every((part) => part.type === "contains" && part.value === word && fields.includes(part.property))) return null;
    words.push(word);
  }
  return words.length ? { fields, words } : null;
}

/** What makes two index definitions the same index: the key path and uniqueness. */
function indexSignature(keyPath: string | string[], unique: boolean): string {
  return `${JSON.stringify(keyPath)}|${unique ? "unique" : ""}`;
}

/**
 * The key a record has under an index's key path, as a comparable string — or `undefined` when the
 * record isn't in the index (a missing path, or a value IndexedDB can't use as a key).
 */
function indexKeyOf(record: JsonObject, keyPath: string | string[]): string | undefined {
  const at = (path: string): unknown => path.split(".").reduce<unknown>((value, part) => (value as Record<string, unknown> | undefined)?.[part], record);
  const values = Array.isArray(keyPath) ? keyPath.map(at) : [at(keyPath)];
  if (!values.every(isValidKey)) return undefined;
  return JSON.stringify(values);
}
