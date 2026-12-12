import type {
  AggregatingBackend,
  Backend,
  ChangeEvent,
  ChangeListener,
  CountingBackend,
  FieldSpec,
  IndexSpec,
  InsertMode,
  LeasingBackend,
  MultiPatchingBackend,
  PatchOp,
  PatchingBackend,
  PersistResult,
  PersistedChange,
  SchemaAwareBackend,
  Unsubscribe,
  UpsertingBackend, PendingQueue
} from "../../core/Backend.ts";
import type { Capabilities, Context, JsonObject, JsonValue, SortKey, Uuid } from "../../core/types.ts";
import type { QueryPlan, Comparator, AggregatePlan, AggregateResultRow, AggregateStage, ExpressionNode, DatePart, TextMode, WindowPlan, WindowFnKind } from "../../core/QueryPlan.ts";
import { RESERVED_MODEL_PREFIX } from "../../core/Backend.ts";
import { generateUuid } from "../../core/uuid.ts";
import type { Expression } from "../../expressions/Expression.ts";
import type { MigrationOp } from "../../migrations/types.ts";
import type { ExpressionVisitor } from "../../expressions/visitor.ts";
import type { ValueExpr, ValueVisitor } from "../../expressions/values.ts";
import { arithFragment, negFragment, concatFragment, coalesceFragment, compareFragment, nullability, numericOperand } from "../sql/valueSql.ts";
import { reduceAggregatePlan } from "../../expressions/aggregateReduce.ts";
import { parse } from "../../expressions/parse.ts";
import { parseValue } from "../../expressions/values.ts";
import { asciiLower, Contains } from "../../expressions/nodes.ts";
import { mapUniqueError, type UniqueIndexInfo } from "./uniqueError.ts";
import { inlineParams, sqlLiteral } from "../util/inlineSql.ts";
import { uniqueScope } from "../util/unique.ts";

/** A value the driver may return synchronously (embedded SQLite) or as a Promise (D1, Turso, WASM). */
export type Awaitable<T> = T | Promise<T>;

/** One write in an atomic batch — a statement plus its bound params. */
export interface SqliteWrite {
  sql: string;
  params: SqliteParam[];
}

/**
 * Minimal structural view of a SQLite driver, so the library never imports a concrete driver and stays
 * bundle-safe for every target. The caller injects the database. Every method may be **sync or async**
 * (`Awaitable`): a synchronous embedded driver (`node:sqlite` `DatabaseSync`, `better-sqlite3`) works
 * unchanged, and an asynchronous one (Cloudflare D1, Turso/libSQL, a WASM build) drops straight in —
 * the backend `await`s through the seam either way, so `await` on a plain value is just a free
 * microtask.
 *
 *   new SQLiteBackend(new DatabaseSync(":memory:"))   // embedded, sync driver
 *   new D1Backend(env.DB)                              // edge, async driver (a thin preset)
 */
export interface SqliteStatement {
  all(...params: SqliteParam[]): Awaitable<unknown[]>;
  run(...params: SqliteParam[]): Awaitable<unknown>;
}
export interface SqliteDatabase {
  exec(sql: string): Awaitable<void>;
  prepare(sql: string): SqliteStatement;
  /**
   * Run a set of writes atomically. Optional: when absent, the backend brackets them with
   * `BEGIN`/`COMMIT` via `exec` (correct on an interactive driver like `node:sqlite`). A batch-only
   * driver with no interactive transaction — Cloudflare D1 — provides this instead (mapping to
   * `db.batch(...)`), and the backend then never issues a bare `BEGIN`.
   */
  batchWrite?(writes: SqliteWrite[]): Awaitable<unknown[] | void>;
}
/**
 * Rows a write changed. node:sqlite / better-sqlite3 report `changes`; Cloudflare D1 nests it as
 * `meta.changes` (its `run()` result is `{ success, meta }`), which the D1 adapter passes through.
 */
function changedRows(result: unknown): number {
  const r = result as { changes?: number | bigint; meta?: { changes?: number } } | undefined;
  return Number(r?.changes ?? r?.meta?.changes ?? 0);
}

export interface SqliteBackendOptions {
  /**
   * Create tables and indexes on first use (default `true`). Set `false` when migrations own the schema:
   * `registerModel` then issues no DDL (it only records unique-index names so constraint failures still map
   * to `UniqueConstraintError`) and queries never `CREATE TABLE`. The migrated index names must match what
   * `registerModel` would have built (`<model>_<index>_idx`).
   */
  ensureSchema?: boolean;
}
type SqliteParam = string | number | bigint | null | Uint8Array;

/** The clause a native write ends with, so it hands back the rows it wrote, as stored (`emitWritten`). */
const RETURNING = "RETURNING uuid, data";

const CAPABILITIES: Capabilities = {
  indexes: true,
  ranges: true,
  sortPushdown: true,
  joins: false, // relations decompose-and-stitch above the backend; JOIN push-down is future
  // One persist is atomic (BEGIN … COMMIT, or one D1 batch), and runs alone on the connection: every
  // operation on an interactive driver queues on the backend's lock (`exclusive`), so nothing else
  // shares its open transaction. There is deliberately no interactive `transaction()`: a user callback
  // holding that lock across its own `await`s would make all other work wait, deadlocking the callback
  // the moment it awaits work outside the transaction. `orm.transaction` batches here instead: each
  // transaction gets a unit of work of its own and commits it as one flush.
  transactions: true,
  changeFeed: true,
  insertOnly: true
};

/**
 * A compiling SQL backend over SQLite (ARCHITECTURE.md §3, §11). Records are stored as
 * `(uuid TEXT PRIMARY KEY, data JSON)`, and the expression AST compiles to a `WHERE` clause via
 * `json_extract`, with `ORDER BY` / `LIMIT` / `OFFSET` and `COUNT(*)` all pushed down to SQL —
 * including filtered counts, which is fuller push-down than the IndexedDB backend. Indexes from
 * property metadata become SQLite expression indexes.
 */
export class SQLiteBackend
  implements
    Backend,
    SchemaAwareBackend,
    CountingBackend,
    PatchingBackend,
    MultiPatchingBackend,
    UpsertingBackend,
    AggregatingBackend,
    LeasingBackend
{
  readonly capabilities = CAPABILITIES;

  private readonly db: SqliteDatabase;
  private readonly tables = new Set<string>();
  private readonly uniqueIndexes = new Map<string, UniqueIndexInfo>();
  /** Each registered model's declared fields and their stored-type tags (see `aggregate`). */
  private readonly fieldTypes = new Map<string, Map<string, string>>();
  private saveQueue: PersistedChange[] = [];
  private removeQueue: PersistedChange[] = [];
  private readonly listeners = new Set<ChangeListener>();

  private readonly ensureSchema: boolean;
  /** The tail of the queue of operations on the connection (`exclusive`). */
  private lock: Promise<unknown> = Promise.resolve();

  constructor(database: SqliteDatabase, options: SqliteBackendOptions = {}) {
    this.db = database;
    this.ensureSchema = options.ensureSchema ?? true;
  }

  /**
   * Run `fn` alone on the connection. An interactive driver (`node:sqlite`, better-sqlite3) is one
   * connection, and `persist`/`upsert` keep a BEGIN…COMMIT open across `await`s: anything that ran in
   * that window would join the open transaction — its writes undone by the other call's ROLLBACK, its
   * reads seeing uncommitted rows, its own BEGIN refused. So every operation that touches the database
   * queues here, a promise chain, and runs once the one before it has settled. Nothing run under the
   * lock calls another public method (they would wait on themselves): each takes the lock once, at the
   * top, and works through the private helpers. A batch-only driver (D1) keeps no transaction open
   * across an `await`, so it skips the queue.
   */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.db.batchWrite) return fn();
    const run = this.lock.then(fn);
    this.lock = run.catch(() => undefined);
    return run;
  }

  registerModel(model: string, indexes: IndexSpec[], fields?: FieldSpec[]): Promise<void> {
    if (fields) this.fieldTypes.set(model, new Map(fields.map((field) => [field.name, field.type])));
    return this.exclusive(async () => {
      await this.ensureTable(model);
      for (const index of indexes) {
        this.recordUnique(model, index);
        if (this.ensureSchema) await this.createIndex(model, index);
      }
    });
  }

  /** Remember a unique index's physical name, so a constraint failure maps to `UniqueConstraintError`. */
  private recordUnique(model: string, index: IndexSpec): void {
    if (index.unique) this.uniqueIndexes.set(indexName(model, index.name).slice(1, -1), { model, fields: index.fields.map((f) => f.path) });
  }

  private async createIndex(model: string, index: IndexSpec): Promise<void> {
    // SQLite does compound + direction + unique; TTL/text are Mongo-only and skipped. A unique index's
    // `where` makes it a native partial index: the key is held only by the rows the predicate matches,
    // compiled as a query's filter is, so a row is in scope exactly when such a query would return it.
    // SQLite takes no bound parameter there, so the values are written in as literals; a predicate it
    // can't index (a subquery, from `any`/`contains`) fails the CREATE, and with it `registerModel`. A
    // non-unique index's `where` is skipped: a full index serves the same lookups and refuses nothing.
    if (index.text || index.ttlSeconds !== undefined) return;
    const cols = index.fields.map((f) => `${jsonExtract(f.path)}${f.descending ? " DESC" : ""}`).join(", ");
    let where = "";
    const scope = index.unique ? uniqueScope(index) : undefined; // a test of a key field's presence is implied
    if (scope) {
      const predicate = parse(scope).compile(new SqlVisitor(dataColumn, dataType, true));
      where = ` WHERE ${inlineParams(predicate.sql, predicate.params, (value) => sqlLiteral("sqlite", value))}`;
    }
    await this.db.exec(
      `CREATE ${index.unique ? "UNIQUE " : ""}INDEX IF NOT EXISTS ${indexName(model, index.name)} ON ${ident(model)} (${cols})${where}`
    );
  }

  /**
   * Index DDL, the only migration operations SQLite realizes natively. Registration only ever adds
   * indexes, so without this a migration's `dropIndex` would leave the index — and its constraint —
   * in place while the journal said it had gone. Everything else declines to the reference executor.
   *
   * These are migration-owned DDL, so they run even with `ensureSchema: false` (that option only stops
   * provisioning *on use*). For the same reason `createModel` is lowered when `ensureSchema` is off:
   * registration then issues no DDL, so the reference executor's register-only `createModel` would
   * leave the table missing.
   */
  lowerMigrationOp(op: MigrationOp, _ctx: Context): Promise<{ rows: number } | null> {
    return this.exclusive(() => this.lowerMigrationOpNow(op));
  }

  private async lowerMigrationOpNow(op: MigrationOp): Promise<{ rows: number } | null> {
    if (op.kind === "createModel" && !this.ensureSchema) {
      await this.ensureTable(op.model, true);
      for (const index of op.indexes ?? []) {
        this.recordUnique(op.model, index);
        await this.createIndex(op.model, index);
      }
      return { rows: 0 };
    }
    if (op.kind === "addIndex") {
      await this.ensureTable(op.model, true);
      this.recordUnique(op.model, op.index);
      await this.createIndex(op.model, op.index);
      return { rows: 0 };
    }
    if (op.kind === "dropIndex") {
      await this.db.exec(`DROP INDEX IF EXISTS ${indexName(op.model, op.index)}`);
      this.uniqueIndexes.delete(indexName(op.model, op.index).slice(1, -1));
      return { rows: 0 };
    }
    return null;
  }

  query(plan: QueryPlan, _ctx: Context): Promise<JsonObject[]> {
    return this.exclusive(() => this.queryNow(plan));
  }

  private async queryNow(plan: QueryPlan): Promise<JsonObject[]> {
    await this.ensureTable(plan.model);
    const where = compile(plan.where);
    // The whole stored record even for a projection (`plan.project`): picking fields out with
    // `json_object(..., json_extract(...))` turned an absent field into a JSON null and a boolean into
    // 1/0 (V6), and any form that keeps them as stored parses the blob once per field, which is slower
    // than reading the blob. The repository reads only the fields a selection names.
    const sql =
      `SELECT data FROM ${ident(plan.model)} WHERE ${where.sql}` +
      orderClause(plan.order) +
      pagingClause(plan.paging);
    const rows = await this.db.prepare(sql).all(...coerce(where.params));
    return rows.map((row) => JSON.parse(String((row as { data: unknown }).data)) as JsonObject);
  }

  queryUuids(plan: QueryPlan, _ctx: Context): Promise<Uuid[]> {
    return this.exclusive(() => this.queryUuidsNow(plan));
  }

  private async queryUuidsNow(plan: QueryPlan): Promise<Uuid[]> {
    await this.ensureTable(plan.model);
    const where = compile(plan.where);
    const sql =
      `SELECT uuid FROM ${ident(plan.model)} WHERE ${where.sql}` +
      orderClause(plan.order) +
      pagingClause(plan.paging);
    return (await this.db.prepare(sql).all(...coerce(where.params))).map((row) => String((row as { uuid: unknown }).uuid));
  }

  count(plan: QueryPlan, _ctx: Context): Promise<number> {
    return this.exclusive(() => this.countNow(plan));
  }

  private async countNow(plan: QueryPlan): Promise<number> {
    await this.ensureTable(plan.model);
    const where = compile(plan.where);
    const sql = `SELECT COUNT(*) AS n FROM ${ident(plan.model)} WHERE ${where.sql}`;
    const row = (await this.db.prepare(sql).all(...coerce(where.params)))[0] as { n: number } | undefined;
    return row ? Number(row.n) : 0;
  }

  /**
   * `GROUP BY` push-down. A `sum`/`avg`/`min`/`max` pushes down only over an operand the model's declared
   * field types prove numeric (`numericOperand`): the reference ignores every value that isn't a number,
   * and SQLite's MAX of text is the text (`Number()` of it NaN) and its SUM reads '42' as 42 and a boolean
   * as 1. Any other operand — or a model registered without its fields — reduces in memory over the
   * stored rows with the reference, `reduceAggregatePlan`.
   */
  async aggregate(plan: AggregatePlan, ctx: Context): Promise<AggregateResultRow[]> {
    const types = this.fieldTypes.get(plan.model);
    const numeric = plan.aggregates.every(
      (agg) => agg.op === "count" || agg.op === "countDistinct" || numericOperand(agg.value!, (path) => types?.get(path))
    );
    if (!numeric) {
      const rows = await this.query({ model: plan.model, where: plan.where, order: [], paging: { start: 0 } }, ctx);
      return reduceAggregatePlan(plan, rows);
    }
    return this.exclusive(() => this.aggregateNow(plan));
  }

  private async aggregateNow(plan: AggregatePlan): Promise<AggregateResultRow[]> {
    await this.ensureTable(plan.model);
    const where = compile(plan.where);
    // SELECT lists group columns first, then aggregate columns; params bind in that order, then the
    // WHERE params. `GROUP BY` uses ordinal positions so a computed key's params aren't bound twice.
    const groupParams: JsonValue[] = [];
    // A key over a dotted path into an embedded value has no declared type to decode by, and `json_extract`
    // gives a boolean as 1/0 and an object or array as JSON text. Its `json_type` is selected and grouped
    // on beside it, as a class (boolean, object/array, anything else), so the key comes back as the stored
    // JSON value, `true` stays apart from `1` and an object apart from a string of its JSON text. A stored
    // null and an absent path stay one group (both NULL in the 'other' class), as in the reference.
    const typed = plan.groupBy.map((node) => node.type === "field" && node.path.includes("."));
    const typeCols: string[] = [];
    const groupCols = plan.groupBy.map((node, i) => {
      const sql = parseValue(node).compile(SQL_VALUES);
      groupParams.push(...sql.params);
      if (typed[i]) typeCols.push(`${jsonTypeClass(dataType((node as { path: string }).path))} AS t${i}`);
      return `${sql.sql} AS g${i}`;
    });
    const aggParams: JsonValue[] = [];
    const aggCols = plan.aggregates.map((agg, i) => {
      const sql = aggregateSql(agg);
      aggParams.push(...sql.params);
      return `${sql.sql} AS a${i}`;
    });
    const keyCount = groupCols.length + typeCols.length;
    const groupBy = keyCount ? ` GROUP BY ${Array.from({ length: keyCount }, (_, i) => i + 1).join(", ")}` : "";
    const sql =
      `SELECT ${[...groupCols, ...typeCols, ...aggCols].join(", ")} FROM ${ident(plan.model)} WHERE ${where.sql}` + groupBy;
    const rows = (await this.db
      .prepare(sql)
      .all(...coerce([...groupParams, ...aggParams, ...where.params]))) as Record<string, unknown>[];
    return rows.map((row) => ({
      key: plan.groupBy.map((_, i) => {
        const raw = row[`g${i}`] as JsonValue;
        if (!typed[i]) return raw;
        const type = row[`t${i}`];
        if (type === "boolean") return Number(raw) === 1;
        return type === "json" ? (JSON.parse(String(raw)) as JsonValue) : raw;
      }),
      values: Object.fromEntries(plan.aggregates.map((agg, i) => [agg.name, Number(row[`a${i}`] ?? 0)]))
    }));
  }

  /** Ranking window functions via SQLite `OVER (…)` (3.25+); partition/order over `json_extract` values. */
  window(plan: WindowPlan, _ctx: Context): Promise<JsonObject[] | null> {
    return this.exclusive(() => this.windowNow(plan));
  }

  private async windowNow(plan: WindowPlan): Promise<JsonObject[]> {
    await this.ensureTable(plan.model);
    const where = compile(plan.where);
    const params: JsonValue[] = [];
    const partitionParts = plan.partitionBy.map((node) => {
      const s = parseValue(node).compile(SQL_VALUES);
      params.push(...s.params);
      return s.sql;
    });
    const orderParts = plan.order.map((k) => `${jsonExtract(k.property)} ${k.descending ? "DESC" : "ASC"}`);
    const over = `OVER (${partitionParts.length ? `PARTITION BY ${partitionParts.join(", ")}` : ""}${
      partitionParts.length && orderParts.length ? " " : ""
    }${orderParts.length ? `ORDER BY ${orderParts.join(", ")}` : ""})`;
    const winCols = plan.functions.map((fn, i) => `${SQLITE_WINDOW_FN[fn.kind]} ${over} AS w${i}`).join(", ");
    const sql = `SELECT data, ${winCols} FROM ${ident(plan.model)} WHERE ${where.sql}`;
    const rows = (await this.db.prepare(sql).all(...coerce([...params, ...where.params]))) as Record<string, unknown>[];
    return rows.map((row) => {
      const decoded = JSON.parse(String(row.data)) as JsonObject;
      plan.functions.forEach((fn, i) => (decoded[fn.name] = Number(row[`w${i}`] ?? 0)));
      return decoded;
    });
  }

  /**
   * The native writes — `patch`, `patchMany` and `upsert` — announce what they wrote on the change feed,
   * as `persist()` does: a `saved` event per row, carrying the row as stored after the write (read back
   * with `RETURNING`, SQLite 3.35+), so live queries re-run and every other repository on this backend
   * drops its cached results and refreshes its write baseline. Each runs under the lock (`exclusive`),
   * so its statement never lands inside another call's open transaction, and is announced once the lock
   * is released: the write has committed by then, and nothing can roll it back.
   */
  async patch(model: string, uuid: Uuid, ops: Record<string, PatchOp>, _ctx: Context): Promise<void> {
    const update = patchDataExpr(ops);
    const rows = await this.exclusive(async () => {
      await this.ensureTable(model);
      return this.mapUnique(() =>
        this.db.prepare(`UPDATE ${ident(model)} SET data = ${update.expr} WHERE uuid = ? ${RETURNING}`).all(...update.params, uuid)
      );
    });
    this.emitWritten(model, rows);
  }

  async upsert(model: string, where: ExpressionNode, set: JsonObject, setOnInsert: JsonObject, ctx: Context): Promise<void> {
    // Announced only once the write has committed: a rolled-back upsert wrote nothing.
    const rows = await this.exclusive(() => this.mapUnique(() => this.upsertRaw(model, where, set, setOnInsert, ctx)));
    this.emitWritten(model, rows);
  }

  private async upsertRaw(model: string, where: ExpressionNode, set: JsonObject, setOnInsert: JsonObject, _ctx: Context): Promise<unknown[]> {
    await this.ensureTable(model);
    const w = compile(where);
    const readThenWrite = async () => {
      const found = (await this.db
        .prepare(`SELECT uuid FROM ${ident(model)} WHERE ${w.sql} LIMIT 1`)
        .all(...coerce(w.params)))[0] as { uuid: string } | undefined;
      if (found) {
        const { expr, params } = setFieldsExpr(set);
        return this.db.prepare(`UPDATE ${ident(model)} SET data = ${expr} WHERE uuid = ? ${RETURNING}`).all(...params, found.uuid);
      }
      const doc = { ...setOnInsert, ...set };
      return this.db.prepare(`INSERT INTO ${ident(model)} (uuid, data) VALUES (?, ?) ${RETURNING}`).all(String(doc.uuid), JSON.stringify(doc));
    };
    if (this.db.batchWrite) {
      // A batch-only driver (D1) has no interactive transaction — read then write, not atomic against
      // a concurrent writer. Make the key `unique` so the store rejects a racing duplicate insert.
      return readThenWrite();
    }
    // `BEGIN IMMEDIATE` takes the write lock up front, so the read-then-write is atomic against other
    // writers (SQLite serializes writers) — no insert/update race.
    await this.db.exec("BEGIN IMMEDIATE");
    try {
      const rows = await readThenWrite();
      await this.db.exec("COMMIT");
      return rows;
    } catch (error) {
      await this.db.exec("ROLLBACK");
      throw error;
    }
  }

  async patchMany(model: string, where: ExpressionNode, ops: Record<string, PatchOp>, _ctx: Context): Promise<number> {
    const update = patchDataExpr(ops);
    const w = compile(where);
    // SET params bind before WHERE params (they appear first in the statement). `RETURNING` yields one
    // row per row the UPDATE wrote — the count SQLite reports as changes, a matched row rewritten to an
    // identical value included, so a conditional patch whose guard held still counts.
    const rows = await this.exclusive(async () => {
      await this.ensureTable(model);
      return this.mapUnique(() =>
        this.db.prepare(`UPDATE ${ident(model)} SET data = ${update.expr} WHERE ${w.sql} ${RETURNING}`).all(...update.params, ...coerce(w.params))
      );
    });
    this.emitWritten(model, rows);
    return rows.length;
  }

  /** A `saved` event for each row a native write returned (`RETURNING uuid, data`). */
  private emitWritten(model: string, rows: unknown[]): void {
    for (const row of rows as { uuid: unknown; data: unknown }[]) {
      this.emit({ model, uuid: String(row.uuid), kind: "saved", record: JSON.parse(String(row.data)) as JsonObject });
    }
  }

  save(model: string, record: JsonObject, _ctx: Context, dirty?: readonly string[], insert?: InsertMode): void {
    // Just queue — tables are ensured in `persist` (an async driver can't be awaited from a sync
    // `save`). No column to scope down to (one JSON blob column, ARCHITECTURE.md §12), so `dirty` is
    // accepted for interface uniformity but unused; every write is a full-record replace.
    this.saveQueue.push({ model, record, dirty, insert });
  }

  remove(model: string, record: JsonObject, _ctx: Context): void {
    this.removeQueue.push({ model, record });
  }

  async persist(_ctx: Context): Promise<PersistResult> {
    const queued = this.saveQueue;
    const removed = this.removeQueue;
    this.saveQueue = [];
    this.removeQueue = [];

    for (const change of queued) {
      if (typeof change.record.uuid !== "string" || change.record.uuid.length === 0) {
        change.record.uuid = generateUuid();
      }
    }
    const writes: SqliteWrite[] = [];
    for (const change of queued) {
      // "fail" is a bare INSERT (a duplicate uuid raises and aborts the whole batch); "ignore" is a
      // no-op on conflict, and its change count tells us below whether the row really went in.
      const onConflict =
        change.insert === "fail" ? "" : change.insert === "ignore" ? "ON CONFLICT(uuid) DO NOTHING" : "ON CONFLICT(uuid) DO UPDATE SET data = excluded.data";
      writes.push({
        sql: `INSERT INTO ${ident(change.model)} (uuid, data) VALUES (?, ?) ${onConflict}`.trimEnd(),
        params: [String(change.record.uuid), JSON.stringify(change.record)]
      });
    }
    for (const change of removed) {
      writes.push({ sql: `DELETE FROM ${ident(change.model)} WHERE uuid = ?`, params: [String(change.record.uuid)] });
    }
    // The queue was taken above, synchronously, so a save made after this call goes to the next persist.
    // The writes themselves wait their turn on the connection (`exclusive`) and are announced after it.
    const counts = await this.exclusive(async () => {
      for (const model of new Set([...queued, ...removed].map((c) => c.model))) await this.ensureTable(model);
      return this.mapUnique(() => this.runAtomic(writes));
    });
    // Writes are ordered saves-then-removes, so counts[i] lines up with queued[i]. A driver that
    // reports no counts (a fake batch) is treated as "everything written".
    const saved = queued.filter((change, i) => change.insert !== "ignore" || counts[i] === undefined || counts[i]! > 0);

    for (const change of saved) {
      this.emit({ model: change.model, uuid: String(change.record.uuid), kind: "saved", record: change.record });
    }
    for (const change of removed) {
      this.emit({ model: change.model, uuid: String(change.record.uuid), kind: "removed" });
    }
    return { saved, removed };
  }

  /**
   * Run a set of writes atomically. A driver that provides `batchWrite` (D1) owns the atomicity
   * (`db.batch`); otherwise the writes are bracketed with `BEGIN`/`COMMIT` via `exec` (interactive
   * drivers like `node:sqlite`), rolling back on error.
   */
  private async runAtomic(writes: SqliteWrite[]): Promise<(number | undefined)[]> {
    if (writes.length === 0) return [];
    if (this.db.batchWrite) {
      const results = await this.db.batchWrite(writes);
      return writes.map((_, i) => (Array.isArray(results) && results[i] !== undefined ? changedRows(results[i]) : undefined));
    }
    await this.db.exec("BEGIN");
    try {
      const counts: number[] = [];
      for (const write of writes) counts.push(changedRows(await this.db.prepare(write.sql).run(...write.params)));
      await this.db.exec("COMMIT");
      return counts;
    } catch (error) {
      await this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Surface a raw unique-index violation as the typed `UniqueConstraintError` (the revision guard needs it). */
  private async mapUnique<T>(run: () => Awaitable<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      throw mapUniqueError(error, this.uniqueIndexes) ?? error;
    }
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

  /**
   * One conditional upsert: the claim lands only if the row is absent, expired, or already ours. A
   * single statement is atomic on its own, so this holds on a batch-only driver (D1) as well.
   */
  acquireLease(model: string, key: string, owner: string, now: number, ttlMs: number, _ctx: Context): Promise<boolean> {
    return this.exclusive(() => this.acquireLeaseNow(model, key, owner, now, ttlMs));
  }

  private async acquireLeaseNow(model: string, key: string, owner: string, now: number, ttlMs: number): Promise<boolean> {
    await this.ensureTable(model);
    const table = ident(model);
    const data = JSON.stringify({ uuid: key, owner, expiresAt: now + ttlMs });
    await this.db
      .prepare(
        `INSERT INTO ${table} (uuid, data) VALUES (?, ?) ON CONFLICT(uuid) DO UPDATE SET data = excluded.data ` +
          `WHERE COALESCE(json_extract(${table}.data, '$.expiresAt'), 0) <= ? OR json_extract(${table}.data, '$.owner') = ?`
      )
      .run(key, data, now, owner);
    const rows = (await this.db.prepare(`SELECT json_extract(data, '$.owner') AS owner FROM ${table} WHERE uuid = ?`).all(key)) as {
      owner: unknown;
    }[];
    return rows[0]?.owner === owner;
  }

  releaseLease(model: string, key: string, owner: string, _ctx: Context): Promise<void> {
    return this.exclusive(async () => {
      await this.ensureTable(model);
      const table = ident(model);
      await this.db.prepare(`DELETE FROM ${table} WHERE uuid = ? AND json_extract(data, '$.owner') = ?`).run(key, owner);
    });
  }

  changes(listener: ChangeListener, _ctx: Context): Unsubscribe {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ChangeEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  /**
   * `CREATE TABLE IF NOT EXISTS`, once per model. Skipped with `ensureSchema: false` — except for the
   * migration runner's own journal/state tables (`_object_repository_*`), which no user migration
   * creates, and for migration-owned DDL (`force`): migrations own the schema, so `migrate()` must still
   * be able to build it.
   */
  private async ensureTable(model: string, force = false): Promise<void> {
    if (this.tables.has(model)) return;
    if (!this.ensureSchema && !force && !model.startsWith(RESERVED_MODEL_PREFIX)) return;
    await this.db.exec(`CREATE TABLE IF NOT EXISTS ${ident(model)} (uuid TEXT PRIMARY KEY, data TEXT NOT NULL)`);
    this.tables.add(model);
  }
}

// --- SQL compilation (the ExpressionVisitor seam, ARCHITECTURE.md §3) -----------------------

interface Sql {
  sql: string;
  params: JsonValue[];
}

const SQL_OP: Record<Comparator, string> = {
  "=": "=",
  "!=": "<>",
  ">": ">",
  "<": "<",
  ">=": ">=",
  "<=": "<="
};

class SqlVisitor implements ExpressionVisitor<Sql> {
  // `column` resolves a property to a SQL expression. At the top level it reads the `data` blob;
  // inside an `any` (json_each) it reads each array element via the `value` column.
  constructor(
    private readonly column: (property: string) => string = dataColumn,
    // Parallel to `column`, but yields a `json_type(...)` expression — used by `exists` to tell an
    // absent path (NULL type) apart from a present null value (`'null'` type).
    private readonly typeColumn: (property: string) => string = dataType,
    // A partial index's predicate: SQLite refuses a subquery there, so an IN list is written out, a
    // placeholder per value (inlined as literals by `createIndex`), not bound as one `json_each` list.
    private readonly inlineLists = false
  ) {}

  all(): Sql {
    return { sql: "1=1", params: [] };
  }
  compare(property: string, comparator: Comparator, value: JsonValue): Sql {
    const col = this.column(property);
    const type = this.typeColumn(property);
    // A null comparand, as the reference compares it: equal only to a stored null (never to an absent
    // field), and unordered, so `<=`/`>=` hold only where `=` does.
    if (value === null) {
      if (comparator === "!=") return { sql: `${type} IS NOT 'null'`, params: [] };
      return comparator === "<" || comparator === ">" ? { sql: "0=1", params: [] } : { sql: `${type} = 'null'`, params: [] };
    }
    // The reference compares type-exactly; SQLite orders every TEXT after every number and reads a JSON
    // boolean as 1/0, so a field whose stored type isn't fixed (a `scalar()`, a dotted path into an
    // `embedded()`) is held to the comparand's JSON type.
    const guard = typeGuard(type, value);
    // `!=` holds for a missing field, a value of another type, or another value of the same type.
    if (comparator === "!=") {
      if (guard) return { sql: `NOT COALESCE(${guard} AND ${col} = ?, 0)`, params: [value] };
      return { sql: `(${col} <> ? OR ${col} IS NULL)`, params: [value] };
    }
    const test = `${col} ${SQL_OP[comparator]} ?`;
    return { sql: guard ? `(${guard} AND ${test})` : test, params: [value] };
  }
  expr(left: ValueExpr, comparator: Comparator, right: ValueExpr): Sql {
    return compareValues(comparator, left, right);
  }
  any(property: string, predicate: Expression): Sql {
    const sub = predicate.compile(new SqlVisitor(elementColumn, elementType));
    return {
      sql: `EXISTS (SELECT 1 FROM json_each(${this.column(property)}) WHERE ${sub.sql})`,
      params: sub.params
    };
  }
  in(property: string, values: JsonValue[]): Sql {
    if (values.length === 0) return { sql: "0=1", params: [] };
    // `json_each` yields SQL NULL for a JSON null member, which `IN` never matches; the reference treats
    // null as an ordinary member, so it is split out and tested against the stored JSON type instead.
    const present = values.filter((value) => value !== null);
    const hasNull = present.length < values.length;
    const nullTest = `${this.typeColumn(property)} = 'null'`;
    if (present.length === 0) return { sql: nullTest, params: [] };
    const list = this.typedIn(property, present);
    return hasNull ? { sql: `(${list.sql} OR ${nullTest})`, params: list.params } : list;
  }
  nin(property: string, values: JsonValue[]): Sql {
    if (values.length === 0) return { sql: "1=1", params: [] }; // nothing excluded → matches all
    const present = values.filter((value) => value !== null);
    const type = this.typeColumn(property);
    // A list holding null: a stored null is excluded and an absent path is kept (undefined is not null),
    // and the NULL left in `NOT IN` by the null member is gone because it was split out.
    if (present.length === 0) return { sql: `${type} IS NOT 'null'`, params: [] };
    // Not a member: a missing field, a stored null (unless null is in the list), or a value no member
    // of its JSON type equals.
    const list = this.typedIn(property, present);
    const outside = `NOT COALESCE(${list.sql}, 0)`;
    return present.length < values.length ? { sql: `(${outside} AND ${type} IS NOT 'null')`, params: list.params } : { sql: outside, params: list.params };
  }
  /**
   * `col IN list` over null-free members, each member matched only by a value of its own JSON type: SQLite
   * reads a JSON boolean as 1/0, so `true` would match a stored 1, and an untyped field holds any type.
   */
  private typedIn(property: string, values: JsonValue[]): Sql {
    const type = this.typeColumn(property);
    const groups = new Map<string, JsonValue[]>();
    for (const value of values) {
      const guard = typeGuard(type, value) ?? "";
      const members = groups.get(guard);
      if (members) members.push(value);
      else groups.set(guard, [value]);
    }
    const parts = [...groups].map(([guard, members]) => {
      const list = this.listTest(property, "IN", members);
      return guard ? { sql: `(${guard} AND ${list.sql})`, params: list.params } : list;
    });
    return parts.length === 1 ? parts[0]! : { sql: `(${parts.map((part) => part.sql).join(" OR ")})`, params: parts.flatMap((part) => part.params) };
  }
  /** `col IN list` / `col NOT IN list` over null-free members; `NOT IN` keeps a missing field, as the reference does. */
  private listTest(property: string, op: "IN" | "NOT IN", values: JsonValue[]): Sql {
    const col = this.column(property);
    const list = this.inlineLists ? placeholderList(values) : valueList();
    const params = this.inlineLists ? [...new Set(values)] : [jsonList(values)];
    // `NOT IN` is NULL (excluded) when the column is NULL; OR-ing `IS NULL` makes a missing field
    // match, as the in-memory reference does (`undefined` is not in the list).
    return { sql: op === "IN" ? `${col} IN ${list}` : `(${col} IS NULL OR ${col} NOT IN ${list})`, params };
  }
  contains(property: string, value: JsonValue): Sql {
    return {
      sql: `EXISTS (SELECT 1 FROM json_each(${this.column(property)}) WHERE value = ?)`,
      params: [value]
    };
  }
  between(property: string, lowerEnd: JsonValue, upperEnd: JsonValue): Sql {
    // Both ends of one JSON type, which the value must have too (see `compare`); otherwise nothing is
    // between them, as in the reference.
    const guard = typeGuard(this.typeColumn(property), lowerEnd);
    if (lowerEnd === null || upperEnd === null || typeof lowerEnd !== typeof upperEnd) {
      return lowerEnd === null && upperEnd === null ? { sql: `${this.typeColumn(property)} = 'null'`, params: [] } : { sql: "0=1", params: [] };
    }
    const test = `${this.column(property)} BETWEEN ? AND ?`;
    return { sql: guard ? `(${guard} AND ${test})` : test, params: [lowerEnd, upperEnd] };
  }
  exists(property: string, shouldExist: boolean): Sql {
    // `json_type` is NULL only when the path is absent; a stored null yields `'null'`, so this
    // distinguishes present-but-null from missing, matching the in-memory and Mongo semantics.
    return { sql: `${this.typeColumn(property)} IS ${shouldExist ? "NOT NULL" : "NULL"}`, params: [] };
  }
  isNull(property: string, negated: boolean): Sql {
    // `json_extract` yields SQL NULL for BOTH an absent path and a stored JSON null, so `IS NULL`
    // is exactly the reference's null-or-absent `getPath(...) == null`.
    return { sql: `${this.column(property)} IS ${negated ? "NOT NULL" : "NULL"}`, params: [] };
  }
  size(property: string, length: number): Sql {
    // Guard on the JSON type so non-arrays / missing paths never match (e.g. `size 0` on a missing
    // field), matching Mongo `$size` (which only matches actual arrays of that length).
    return {
      sql: `(${this.typeColumn(property)} = 'array' AND json_array_length(${this.column(property)}) = ?)`,
      params: [length]
    };
  }
  textmatch(property: string, value: string, mode: TextMode, caseInsensitive: boolean): Sql {
    const col = this.column(property);
    if (value === "") return { sql: `typeof(${col}) = 'text'`, params: [] }; // empty matches any string
    // Only a string matches, as in the reference: `instr` would read a number as its text.
    const match = this.textMatch(col, value, mode, caseInsensitive);
    return { sql: `(${this.typeColumn(property)} = 'text' AND ${match.sql})`, params: match.params };
  }
  private textMatch(col: string, value: string, mode: TextMode, caseInsensitive: boolean): Sql {
    // For case-insensitive, lower BOTH sides: stock SQLite `lower()` is ASCII-only, so it matches the
    // `asciiLower`-folded needle and the in-memory reference. The needle is a bound value (no LIKE
    // wildcards to escape) used with `instr`/`substr` — exact, literal substring matching.
    const target = caseInsensitive ? `lower(${col})` : col;
    const needle = caseInsensitive ? asciiLower(value) : value;
    switch (mode) {
      case "prefix":
        return { sql: `instr(${target}, ?) = 1`, params: [needle] };
      case "suffix":
        return { sql: `substr(${target}, -length(?)) = ?`, params: [needle, needle] };
      case "substring":
        return { sql: `instr(${target}, ?) > 0`, params: [needle] };
    }
  }
  and(expressions: readonly Expression[]): Sql {
    return combine(expressions, "AND", this);
  }
  or(expressions: readonly Expression[]): Sql {
    // A disjunction of `contains` over one array — what a filter across a to-many relation becomes, one
    // per matching target (Repository.preprocessWhere) — is one membership test against a bound list:
    // a term and a parameter each would pass the bound-parameter limit and SQLite's expression depth
    // (1,000) with as many targets.
    const first = expressions[0];
    if (expressions.length > 1 && first instanceof Contains && expressions.every((e) => e instanceof Contains && e.property === first.property)) {
      const values = expressions.map((e) => (e as Contains).value);
      return { sql: `EXISTS (SELECT 1 FROM json_each(${this.column(first.property)}) WHERE value IN ${valueList()})`, params: [jsonList(values)] };
    }
    return combine(expressions, "OR", this);
  }
  not(expression: Expression): Sql {
    // Two-valued, as the reference negates: an inner test that is NULL (an absent field) counts as false.
    const inner = expression.compile(this);
    return { sql: `NOT COALESCE((${inner.sql}), 0)`, params: inner.params };
  }
}

function combine(expressions: readonly Expression[], joiner: "AND" | "OR", visitor: SqlVisitor): Sql {
  if (expressions.length === 0) return { sql: joiner === "AND" ? "1=1" : "0=1", params: [] };
  const parts = expressions.map((expression) => expression.compile(visitor));
  return {
    sql: `(${parts.map((part) => part.sql).join(` ${joiner} `)})`,
    params: parts.flatMap((part) => part.params)
  };
}

/**
 * The right side of an IN list bound as one parameter: the list as JSON, read back by `json_each`, which
 * yields each element as `json_extract` yields a stored value (an integer, a real or text; a boolean as
 * 1/0, an object or array as its JSON text), so membership is as type-exact as a placeholder per value.
 * One parameter however long the list: SQLite refuses a statement with more than 32,766, and D1 one with
 * more than 100. (A null member never reaches the list: `in`/`nin` split it out and test `json_type` instead.)
 */
function valueList(): string {
  return "(SELECT value FROM json_each(?))";
}

/** An IN list with a placeholder per distinct value, for where no subquery may stand (a partial index). */
function placeholderList(values: readonly JsonValue[]): string {
  return `(${[...new Set(values)].map(() => "?").join(", ")})`;
}

/** An IN list as the JSON array `valueList` binds, each value once (membership is a set: `1` and `"1"` stay two). */
function jsonList(values: readonly JsonValue[]): string {
  return JSON.stringify([...new Set(values)]);
}

function compile(where: QueryPlan["where"]): Sql {
  return parse(where).compile(new SqlVisitor());
}

const AGG_FN: Record<Exclude<AggregateStage["op"], "count" | "countDistinct">, string> = {
  sum: "TOTAL",
  avg: "AVG",
  min: "MIN",
  max: "MAX"
};

const SQLITE_WINDOW_FN: Record<WindowFnKind, string> = { rowNumber: "ROW_NUMBER()", rank: "RANK()", denseRank: "DENSE_RANK()" };

/**
 * One aggregate column. `count` → `COUNT(*)`; the rest reduce a value expression and `COALESCE` to 0
 * so an empty / all-null group matches the in-memory reference (which returns 0). SQL's `SUM`/`AVG`/
 * `MIN`/`MAX` already ignore NULLs and `AVG` divides by the non-null count — the same null semantics.
 */
function aggregateSql(agg: AggregateStage): Sql {
  if (agg.op === "count") return { sql: "COUNT(*)", params: [] };
  const value = parseValue(agg.value!).compile(SQL_VALUES);
  // COUNT(DISTINCT x) skips NULL — matches the reference's distinct count over present values.
  if (agg.op === "countDistinct") return { sql: `COUNT(DISTINCT ${value.sql})`, params: value.params };
  return { sql: `COALESCE(${AGG_FN[agg.op]}(${value.sql}), 0)`, params: value.params };
}

/**
 * Build the `SET data = ...` expression for a patch (shared by `patch` and `patchMany`). One atomic
 * nested `json_set`/`json_remove`; inc/mul reference `json_extract(data, ...)` — the pre-update value
 * — so the arithmetic happens DB-side, and `json_remove` drops a key (a no-op if already absent).
 */
/**
 * SQL building a new JSON array for `push`/`addToSet`/`pull`. `current` is the `json_extract` of the
 * field; the new values bind as a JSON-array param (`?`). Ordering is preserved.
 *
 * `json_each` hands an element back as a plain SQL value: an object or array as its JSON text, `true`
 * and `false` as 1 and 0. `elementSql` turns each back into JSON by its `type`, or the rebuilt array
 * would hold objects as strings and booleans as numbers. Membership (`addToSet`, `pull`) compares
 * `elementKey`, the element's JSON text, which is the reference's `sameValue` (`JSON.stringify`
 * equality): `true` is not `1`, and a `null` element is matched (a bare `NOT IN` with a NULL never is).
 * The result is wrapped in `json(...)`: a bare subquery result is TEXT, so `json_set` would store the
 * array as a JSON *string* instead of a nested array (the subtype is lost across the subquery).
 */
function arrayOpSql(kind: "push" | "addToSet" | "pull", current: string): string {
  const existing = `COALESCE(${current}, json('[]'))`;
  const elementKey =
    "CASE type WHEN 'true' THEN 'true' WHEN 'false' THEN 'false' WHEN 'null' THEN 'null' " +
    "WHEN 'text' THEN json_quote(value) ELSE CAST(value AS TEXT) END";
  const elementSql =
    "CASE t WHEN 'true' THEN json('true') WHEN 'false' THEN json('false') " +
    "WHEN 'object' THEN json(value) WHEN 'array' THEN json(value) ELSE value END";
  const rows = (source: string, s: number) => `SELECT ${s} AS s, key AS k, value, type AS t, ${elementKey} AS e FROM json_each(${source})`;
  const keys = (source: string) => `SELECT ${elementKey} FROM json_each(${source})`;
  const rebuild = (union: string) => `json((SELECT json_group_array(${elementSql}) FROM (${union}) ORDER BY s, k))`;
  if (kind === "pull") return rebuild(`SELECT * FROM (${rows(existing, 0)}) WHERE e NOT IN (${keys("?")})`);
  const newRows =
    kind === "addToSet"
      ? `SELECT * FROM (${rows("?", 1)}) WHERE e NOT IN (${keys(existing)})`
      : rows("?", 1);
  return rebuild(`${rows(existing, 0)} UNION ALL ${newRows}`);
}

/**
 * A stored value as a `json_set` argument. An object, an array or a boolean binds as its JSON text read
 * through `json(?)`, so `json_set` keeps its JSON type: the record then holds what `persist()`'s
 * `JSON.stringify` writes, `true` and not `1`. (A boolean can't be bound at all — node:sqlite and
 * better-sqlite3 refuse it — and the 1/0 a filter binds would be stored as the number `1.0`.) A string,
 * a number or null binds as itself.
 */
function jsonSetArg(value: JsonValue): { sql: string; param: SqliteParam } {
  return typeof value === "boolean" || (value !== null && typeof value === "object")
    ? { sql: "json(?)", param: JSON.stringify(value) }
    : { sql: "?", param: value };
}

/** Build `json_set(data, '$.f', ?, …)` applying a flat field→value map (see `jsonSetArg`). */
function setFieldsExpr(fields: JsonObject): { expr: string; params: SqliteParam[] } {
  const params: SqliteParam[] = [];
  let expr = "data";
  for (const [field, value] of Object.entries(fields)) {
    const arg = jsonSetArg(value);
    expr = `json_set(${expr}, '$.${path(field)}', ${arg.sql})`;
    params.push(arg.param);
  }
  return { expr, params };
}

function patchDataExpr(ops: Record<string, PatchOp>): { expr: string; params: SqliteParam[] } {
  const params: SqliteParam[] = [];
  let expr = "data";
  for (const [fieldName, op] of Object.entries(ops)) {
    const jsonPath = `'${memberPath(fieldName)}'`;
    const current = `json_extract(data, ${jsonPath})`;
    if (op.kind === "unset") {
      expr = `json_remove(${expr}, ${jsonPath})`;
      continue;
    }
    let valueSql: string;
    if (op.kind === "set") {
      const arg = jsonSetArg(op.value);
      valueSql = arg.sql;
      params.push(arg.param);
    } else if (op.kind === "setExpr") {
      // The compiled value expression reads `json_extract(data, …)` of the original `data` column,
      // so every computed field sees the pre-update row (snapshot semantics).
      const value = parseValue(op.value).compile(SQL_VALUES);
      valueSql = value.sql;
      params.push(...coerce(value.params));
    } else if (op.kind === "push" || op.kind === "addToSet" || op.kind === "pull") {
      // Rebuild the array with a subquery over `json_each` of the *original* column (snapshot), so
      // ordering is preserved. `addToSet` adds a value given twice once, as the reference does.
      valueSql = arrayOpSql(op.kind, current);
      const values =
        op.kind === "addToSet" ? [...new Map(op.values.map((v) => [JSON.stringify(v), v])).values()] : op.values;
      params.push(JSON.stringify(values));
    } else {
      valueSql = `COALESCE(${current}, 0) ${op.kind === "inc" ? "+" : "*"} ?`;
      params.push(op.by);
    }
    expr = `json_set(${expr}, ${jsonPath}, ${valueSql})`;
  }
  return { expr, params };
}

/**
 * A date part's operand as epoch ms. SQLite's arithmetic reads text by its numeric prefix — "2020-01-01"
 * as 2020 — where the reference reads it with `Number()`, which gives NaN and so no date. Text counts
 * as `Number()` reads it: trimmed of whitespace, empty as 0, otherwise only when the whole of it is a
 * number, taken here as a JSON number with an optional leading "+" (so ".5", "5." and hex, which
 * `Number()` also reads, are no date on SQLite).
 */
function epochOperand(inner: Sql): Sql {
  const x = `(${inner.sql})`;
  const t = `trim(${x}, ' ' || char(9, 10, 11, 12, 13, 160, 65279))`;
  const u = `(CASE WHEN substr(${t}, 1, 1) = '+' AND substr(${t}, 2, 1) <> '-' THEN substr(${t}, 2) ELSE ${t} END)`;
  const sql =
    `(CASE WHEN typeof(${x}) <> 'text' THEN ${x} WHEN ${t} = '' THEN 0 ` +
    `WHEN json_valid(${u}) AND json_type(${u}) IN ('integer', 'real') THEN ${u} + 0 END)`;
  const uses = sql.split(x).length - 1;
  return { sql, params: Array.from({ length: uses }, () => inner.params).flat() };
}

/** Compiles value expressions to SQL arithmetic (ARCHITECTURE.md §11). The arithmetic / concat /
 *  coalesce operators (null-coercion + the divide-by-zero guard) come from the shared `valueSql`
 *  assembler so they stay in exact parity with the columnar Postgres/MySQL compiler. */
const SQL_VALUES: ValueVisitor<Sql> = {
  field: (path) => ({ sql: dataColumn(path), params: [] }),
  lit: (value) => ({ sql: "?", params: [value] }),
  arith: (op, operands) => arithFragment(op, operands.map((operand) => operand.compile(SQL_VALUES))),
  neg: (operand) => negFragment(operand.compile(SQL_VALUES)),
  concat: (operands) => concatFragment(operands.map((operand) => operand.compile(SQL_VALUES)), (sqls) => `(${sqls.join(" || ")})`),
  coalesce: (operands) => coalesceFragment(operands.map((operand) => operand.compile(SQL_VALUES))),
  datepart: (part, operand, timezone) => {
    if (timezone) throw new Error(`SQLite can't extract a date part in timezone "${timezone}" — strftime has no IANA support. Use a UTC date part, or Postgres/MySQL/Mongo/in-memory.`);
    const inner = operand.compile(SQL_VALUES);
    // Stored value is epoch ms → `/1000.0` to seconds for `unixepoch`; `dayOfWeek` (%w is 0–6, Sun=0)
    // is shifted to 1–7 to match Mongo / the in-memory reference.
    const ms = epochOperand(inner);
    const extracted = `CAST(strftime('${SQL_DATE_FMT[part]}', (${ms.sql}) / 1000.0, 'unixepoch') AS INTEGER)`;
    return { sql: part === "dayOfWeek" ? `(${extracted} + 1)` : extracted, params: ms.params };
  },
  datestring: (format, operand, timezone) => {
    if (timezone) throw new Error(`SQLite can't format a date in timezone "${timezone}" — strftime has no IANA support.`);
    const ms = epochOperand(operand.compile(SQL_VALUES));
    // The format is a bound param appearing before the operand's params in the SQL text.
    return { sql: `strftime(?, (${ms.sql}) / 1000.0, 'unixepoch')`, params: [format, ...ms.params] };
  },
  vcompare: (op, left, right) => compareValues(op, left, right),
  vand: (operands) => boolCombine(operands, "AND", "1"),
  vor: (operands) => boolCombine(operands, "OR", "0"),
  vnot: (operand) => {
    const inner = truth(operand);
    return { sql: `(NOT ${inner.sql})`, params: inner.params };
  },
  cond: (test, then, otherwise) => {
    const parts = [truth(test), then.compile(SQL_VALUES), otherwise.compile(SQL_VALUES)];
    return {
      sql: `CASE WHEN ${parts[0]!.sql} THEN ${parts[1]!.sql} ELSE ${parts[2]!.sql} END`,
      params: parts.flatMap((part) => part.params)
    };
  },
  switch: (branches, otherwise) => {
    const params: JsonValue[] = [];
    const whens = branches
      .map((branch) => {
        const when = truth(branch.when);
        const then = branch.then.compile(SQL_VALUES);
        params.push(...when.params, ...then.params);
        return `WHEN ${when.sql} THEN ${then.sql}`;
      })
      .join(" ");
    const dflt = otherwise.compile(SQL_VALUES);
    params.push(...dflt.params);
    return { sql: `CASE ${whens} ELSE ${dflt.sql} END`, params };
  }
};

/**
 * Compare two value expressions as the reference does (`compareJson`): two-valued, with a missing field
 * read as null — `json_extract` gives SQL NULL for an absent path and a JSON null alike. The rule is the
 * shared one (`compareFragment`), so the columnar Postgres/MySQL compiler makes the same comparison.
 */
function compareValues(op: Comparator, left: ValueExpr, right: ValueExpr): Sql {
  return compareFragment(op, left.compile(SQL_VALUES), nullability(left.serialize()), right.compile(SQL_VALUES), nullability(right.serialize()));
}

/** Join boolean operands with AND/OR; an empty set is the identity (`1` = true / `0` = false). */
/**
 * A value as the reference reads it for `cond`/`switch`/`vand`/`vor`/`vnot` (`truthy`): false, null, 0 and
 * a missing value are false; anything else is true, every string included (SQLite would read 'abc' as 0
 * in a boolean context). A JSON boolean reads back as 1/0. Two-valued: a NULL is false, never unknown.
 */
function truth(expr: ValueExpr): Sql {
  const value = expr.compile(SQL_VALUES);
  // A comparison or a combination of tests is 0/1 already, never NULL (`compareValues`, and the operands
  // here are read through `truth`).
  const type = expr.serialize().type;
  if (type === "vcompare" || type === "vand" || type === "vor" || type === "vnot") return value;
  // Read once: any TEXT is unequal to the integer 0, so every string is true; NULL is false.
  return { sql: `COALESCE((${value.sql}) <> 0, 0)`, params: value.params };
}

/**
 * The test that a stored value (`type`: its `json_type`) has the JSON type of `value`: a number either
 * integer or real, a boolean true or false. `null` for a null, array or object comparand.
 */
function typeGuard(type: string, value: JsonValue): string | null {
  switch (typeof value) {
    case "number":
      return `${type} IN ('integer', 'real')`;
    case "string":
      return `${type} = 'text'`;
    case "boolean":
      return `${type} IN ('true', 'false')`;
    default:
      return null;
  }
}

function boolCombine(operands: readonly ValueExpr[], joiner: "AND" | "OR", empty: string): Sql {
  if (operands.length === 0) return { sql: empty, params: [] };
  const parts = operands.map((operand) => truth(operand));
  return { sql: `(${parts.map((part) => part.sql).join(` ${joiner} `)})`, params: parts.flatMap((part) => part.params) };
}

const SQL_DATE_FMT: Record<DatePart, string> = {
  year: "%Y",
  month: "%m",
  dayOfMonth: "%d",
  dayOfWeek: "%w",
  hour: "%H",
  minute: "%M",
  second: "%S"
};

/** Top-level column: the `uuid` primary key directly, else a `json_extract` of the data blob. */
function dataColumn(property: string): string {
  return property === "uuid" ? "uuid" : jsonExtract(property);
}

/** A `json_type` expression folded to a group-key class: 'boolean', 'json' (object or array) or 'other'. */
function jsonTypeClass(type: string): string {
  return `CASE ${type} WHEN 'true' THEN 'boolean' WHEN 'false' THEN 'boolean' WHEN 'object' THEN 'json' WHEN 'array' THEN 'json' ELSE 'other' END`;
}

/** Top-level `json_type` of a property — NULL when the path is absent (presence test for `exists`). */
function dataType(property: string): string {
  return property === "uuid" ? "typeof(uuid)" : `json_type(data, '$.${path(property)}')`;
}

/** Column inside a json_each: the element itself (`value`), or a field of an object element. */
function elementColumn(property: string): string {
  return property === "value" ? "value" : `json_extract(value, '$.${path(property)}')`;
}

/**
 * `json_type` of a json_each element (or a field of an object element) — the element-context peer of
 * `dataType`. The element's own type is json_each's `type` column: `value` holds a string element as
 * bare SQL text, which `json_type(value)` refuses as malformed JSON.
 */
function elementType(property: string): string {
  return property === "value" ? "type" : `json_type(value, '$.${path(property)}')`;
}

function jsonExtract(property: string): string {
  return `json_extract(data, '$.${path(property)}')`;
}

function orderClause(order: SortKey[]): string {
  if (order.length === 0) return "";
  const keys = order.map((key) => `${dataColumn(key.property)} ${key.descending ? "DESC" : "ASC"}`);
  return ` ORDER BY ${keys.join(", ")}`;
}

function pageBound(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`Invalid paging bound ${JSON.stringify(value)}: expected a non-negative integer.`);
  }
  return value;
}

function pagingClause(paging: QueryPlan["paging"]): string {
  // Bounds are interpolated, and over a transport they come from the client: whole numbers only. An
  // empty or inverted window is `LIMIT 0` — SQLite reads a negative LIMIT as "no limit" and would
  // hand back every row, past any page-size cap.
  const start = pageBound(paging.start);
  if (paging.end !== undefined) return ` LIMIT ${Math.max(0, pageBound(paging.end) - start)} OFFSET ${start}`;
  if (start > 0) return ` LIMIT -1 OFFSET ${start}`;
  return "";
}

/** Coerce JSON params to SQLite-bindable values (booleans → 1/0, objects → JSON text). */
function coerce(params: JsonValue[]): SqliteParam[] {
  return params.map((value) => {
    if (typeof value === "boolean") return value ? 1 : 0;
    if (value !== null && typeof value === "object") return JSON.stringify(value);
    return value;
  });
}

/** Identifiers (model names) are developer-controlled, but validate to keep SQL injection-free. */
/**
 * An index's physical name. Developer-supplied names may contain characters that aren't valid in a
 * bare identifier (a compound index named "songId-userId"); those fold to `_` before quoting.
 */
function indexName(model: string, name: string): string {
  return ident(`${model}_${name}_idx`.replace(/[^A-Za-z0-9_]/g, "_"));
}

function ident(name: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error(`Invalid SQL identifier: ${JSON.stringify(name)}`);
  }
  return `"${name}"`;
}

/**
 * The JSON path of a patch target. A patch key names a top-level property, literally: the reference
 * (`applyPatch`) writes `record["meta.on"]`, so a dotted key is one quoted member, not a nested path.
 */
function memberPath(property: string): string {
  const checked = path(property);
  return checked.includes(".") ? `$."${checked}"` : `$.${checked}`;
}

function path(property: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(property)) {
    throw new Error(`Invalid property path: ${JSON.stringify(property)}`);
  }
  return property;
}
