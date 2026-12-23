/**
 * What an application wrote for 3.0.0-rc.9 goes on compiling: a backend, a layer, a dialect, an executor and a sync
 * target of its own, its handlers, and the library's backends where a `Backend` is asked for. Checked under
 * `exactOptionalPropertyTypes`, as an application may be: a member declared `x?: T | undefined` in a class then
 * doesn't fit an interface's `x?: T`, which no other check of this repository would show.
 */
import ts from "typescript";
import { expect, it } from "vitest";

const src = new URL(".", import.meta.url).pathname;

const APPLICATION = `
import type { Backend, Capabilities, ChangeListener, Context, JsonObject, PersistResult, QueryPlan, SyncChange, SyncPullOptions, SyncRejection, SyncTarget } from "./index.js";
import { InMemoryBackend, RepositoryManager } from "./index.js";
import { IndexedDBBackend } from "./backends/indexeddb/index.js";
import { D1Backend, SQLiteBackend } from "./backends/sqlite/index.js";
import { postgresDialect, SqlBackend, type SqlDialect, type SqlExecutor } from "./backends/sql/index.js";
import { PostgresBackend } from "./backends/sql/PostgresBackend.js";
import { MySqlBackend } from "./backends/sql/MySqlBackend.js";
import { MongoBackend } from "./backends/mongo/index.js";
import { HooksBackend, multiWriteBackend, observe, PolicyBackend } from "./backends/decorators/index.js";
import { BackendSyncTarget, InMemorySyncTarget, RemoteSyncTarget, SyncBackend } from "./sync/index.js";
import { RemoteBackend } from "./transport/index.js";
import { BackendAdapter, SyncTargetAdapter } from "./transport/server.js";

/** A store of its own. */
class Store implements Backend {
  readonly capabilities: Capabilities = { ...new InMemoryBackend().capabilities, transactions: false };
  private queue: Array<() => void> = [];
  async query(_plan: QueryPlan, _ctx: Context): Promise<JsonObject[]> { return []; }
  async queryUuids(plan: QueryPlan, ctx: Context): Promise<string[]> { return (await this.query(plan, ctx)).map((row) => String(row.uuid)); }
  save(_model: string, _record: JsonObject, _ctx: Context, _dirty?: readonly string[]): void { this.queue.push(() => {}); }
  remove(_model: string, _record: JsonObject, _ctx: Context): void { this.queue.push(() => {}); }
  async persist(_ctx: Context): Promise<PersistResult> { return { saved: [], removed: [] }; }
  discardPending(): void { this.queue = []; }
  changes(_listener: ChangeListener, _ctx: Context): () => void { return () => {}; }
}
/** A layer of its own, over any. */
const layer = (inner: Backend): Backend => ({
  capabilities: inner.capabilities,
  query: (plan, ctx) => inner.query(plan, ctx),
  queryUuids: (plan, ctx) => inner.queryUuids(plan, ctx),
  save: (model, record, ctx, dirty, insert) => inner.save(model, record, ctx, dirty, insert),
  remove: (model, record, ctx) => inner.remove(model, record, ctx),
  persist: (ctx) => inner.persist(ctx),
  changes: (listener, ctx) => inner.changes(listener, ctx),
  ...(inner.discardPending ? { discardPending: () => inner.discardPending!() } : {})
});
class Audited extends SQLiteBackend {
  override remove(model: string, record: JsonObject, ctx: Context): void { super.remove(model, record, ctx); }
}
const executor: SqlExecutor = { run: async (_sql: string, _params: unknown[]) => [], transaction: async (fn) => fn(executor) };
const dialect: SqlDialect = {
  ...postgresDialect,
  fullText: { index: () => "", match: (columns: readonly string[], config: string) => columns.join() + config, rank: (columns: readonly string[]) => columns.join() },
  createIndex: (model, name, keys, unique) => [model, name, keys.length, unique].join()
};
/** Its own sync target, and a wrapper around another. */
const target: SyncTarget = {
  pull: async (cursor: string | null, _ctx: Context, _options?: SyncPullOptions) => ({ changes: [], cursor: cursor ?? "0" }),
  push: async (changes: SyncChange[], _ctx: Context) => ({ acknowledged: changes.map((change) => change.uuid), conflicts: [] })
};
const wrapper = (inner: SyncTarget): SyncTarget => ({ pull: (cursor, ctx, options) => inner.pull(cursor, ctx, options), push: (changes, ctx) => inner.push(changes, ctx) });
const rejected: SyncRejection[] = [];
const onRejected = (rejection: SyncRejection): void => void rejected.push(rejection);

declare const given: {
  idb: IndexedDBBackend; sqlite: SQLiteBackend; d1: D1Backend; postgres: PostgresBackend; mysql: MySqlBackend; mongo: MongoBackend; remote: RemoteBackend;
  policy: PolicyBackend; hooks: HooksBackend; hub: BackendSyncTarget; memoryHub: InMemorySyncTarget; far: RemoteSyncTarget;
};
const sync = new SyncBackend({ local: given.idb, remote: wrapper(target), onRejected });
export const backends: Backend[] = [
  new Store(), layer(new Store()), new SqlBackend(dialect, executor), given.idb, given.sqlite, given.d1, given.postgres, given.mysql, given.mongo, given.remote, given.policy,
  given.hooks, sync, observe(given.policy, {}), multiWriteBackend({ primary: given.sqlite, secondaries: [given.postgres] })
];
export const targets: SyncTarget[] = [given.hub, given.memoryHub, given.far, target];
export const orm = new RepositoryManager({ backend: new PolicyBackend(new HooksBackend(layer(given.sqlite), {}), {}) });
export const servers = [new BackendAdapter({ backend: given.policy, models: orm }), new SyncTargetAdapter({ target: given.hub, models: orm })];
export { Audited };
`;

const DRIVERS = `
import { Decimal128, ObjectId, type Db } from "mongodb";
import type { Client, Pool } from "pg";
import type { Connection as MySqlConnection, Pool as MySqlPool } from "mysql2/promise";
import type { DatabaseSync } from "node:sqlite";
import { SQLiteBackend } from "./backends/sqlite/index.js";
import { PostgresBackend } from "./backends/sql/PostgresBackend.js";
import { MySqlBackend } from "./backends/sql/MySqlBackend.js";
import { MongoBackend, objectIdIdentity } from "./backends/mongo/index.js";

declare const given: { db: Db; pool: Pool; client: Client; mysql: MySqlPool; connection: MySqlConnection; sqlite: DatabaseSync };
export const backends = [
  new MongoBackend(given.db), new MongoBackend(given.db, undefined, { decimal128: Decimal128 }), new MongoBackend(given.db, objectIdIdentity(ObjectId)),
  new PostgresBackend(given.pool), new PostgresBackend(given.client), new MySqlBackend(given.mysql), new MySqlBackend(given.connection), new SQLiteBackend(given.sqlite)
];
`;

/** What the compiler says of `code`, as a module of this directory. */
function errorsOf(code: string, more: ts.CompilerOptions = {}): string[] {
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ["lib.es2022.d.ts", "lib.dom.d.ts"],
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    ...more
  };
  const file = `${src}application.ts`;
  const host = ts.createCompilerHost(options);
  const { getSourceFile, fileExists } = host;
  host.getSourceFile = (name, ...rest) => (name === file ? ts.createSourceFile(name, code, ts.ScriptTarget.ES2022) : getSourceFile.call(host, name, ...rest));
  host.fileExists = (name) => name === file || fileExists.call(host, name);
  const program = ts.createProgram([file], options, host);
  const errors = program.getSemanticDiagnostics(program.getSourceFile(file));
  return errors.map((error) => `${ts.flattenDiagnosticMessageText(error.messageText, "\n")} at: ${code.slice(error.start, error.start! + 60)}`);
}

it("code an application wrote for 3.0.0-rc.9 compiles, under exactOptionalPropertyTypes too", () => {
  expect(errorsOf(APPLICATION)).toEqual([]);
  expect(errorsOf(APPLICATION, { exactOptionalPropertyTypes: true })).toEqual([]);
}, 120_000);

it("each driver's own client is taken as it is, without a cast", () => {
  expect(errorsOf(DRIVERS)).toEqual([]);
}, 120_000);
