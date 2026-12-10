/**
 * Bugs found while porting osTicket (see README.md § Findings). Each is a minimal reproduction, now a regression
 * test written as a plain `it` (the bugs are fixed). Each was run once as a plain `it` and failed for the
 * reason stated in its comment.
 *
 * Engine-specific bugs target the engine directly (`engines.list.find(e => e.name === …)!.open()`) and
 * compare with the in-memory reference where that is the point.
 */
import { expect, it } from "vitest";
import pg from "pg";
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { PostgresBackend } from "../../backends/sql/PostgresBackend.ts";
import { and, eq, gt, inList } from "../../expressions/builders.ts";
import { field, cond, cmp } from "../../expressions/values.ts";
import { liveQuery } from "../../repository/liveQuery.ts";
import { useEngines } from "../../testing/engines.testutil.ts";
import { defineOsticketModels, hasBitMod, ENTRY_FLAG, ATTACH, EVENT, OBJ, type OsticketModels } from "./models.ts";
import { seedHelpdesk, NOW, STATUS } from "./seed.ts";

const engines = useEngines("ost_");
const PG_URL = process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test";

/** A fresh store of the named engine (skips when that live server is not reachable). */
async function engine(name: string, skip: () => void): Promise<Backend> {
  const backend = await engines.list.find((e) => e.name === name)!.open();
  if (!backend) skip();
  return backend!;
}

async function helpdesk(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const m = defineOsticketModels(orm);
  await orm.ready();
  await seedHelpdesk(m);
  return { orm, m };
}

async function request(backend: Backend): Promise<{ orm: RepositoryManager; m: OsticketModels }> {
  const orm = new RepositoryManager({ backend });
  const m = defineOsticketModels(orm);
  await orm.ready();
  return { orm, m };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-1 · high · every engine shared by more than one process (shown on live Postgres)
//
// Two app servers (or two Node workers) on one database: worker B lists the open-tickets queue, worker A
// closes ticket #1, worker B lists the queue again — and is served its cached result: ticket #1 still
// "open", `get("t:1")` still status 1, while `count()` on the very same query (which is not cached) says 4.
// Each Repository keeps a query-result cache and an identity map that are invalidated only by the
// in-process change feed, so writes by another process are never seen, and nothing in the public API
// bypasses or expires them (only `select()`/`count()` happen to go to the store). For osTicket this breaks
// every cross-request invariant: ticket locks (acquireLock reads the lock row), Sequence::next's
// compare-and-set retry (the re-read never changes, so it loops), queue listings, SLA cron.
// Should: return what the store holds (re-query, or bound the cache to a unit of work).
// Cause: src/repository/Repository.ts runQuery() (`this.cache.getResult(hash)`), get()
// (`this.cache.getInstance(uuid)`), invalidation only in the `backend.changes(...)` listener (constructor).
// Confirmed as a plain `it`: count() was 4, but get() returned status 1 and list() [1, 2, 4, 5, 6].
// Fixed: over a store other processes write to (`capabilities.sharedStore`: Postgres, MySQL, Mongo),
// `get()` and `list()` read through to it by default (`RepositoryManagerOptions.readThrough`).
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("a second process's list()/get() see a ticket another process closed (Postgres)", async (context) => {
  const backend = await engine("Postgres", () => context.skip());
  const workerA = await helpdesk(backend);
  const pool = new pg.Pool({ connectionString: PG_URL });
  try {
    const workerB = await request(new PostgresBackend(pool)); // another process: its own pool and backend
    const openQueue = () => workerB.m.ticket.all().filter(eq("status_id", STATUS.open));
    expect((await openQueue().list()).map((t) => t.ticket_id).sort()).toEqual([1, 2, 4, 5, 6]);
    expect((await workerB.m.ticket.get("t:1"))!.status_id).toBe(STATUS.open);

    const [t1] = await workerA.m.ticket.all().filter(eq("ticket_id", 1)).list();
    t1!.status_id = STATUS.closed;
    workerA.m.ticket.save(t1!);
    await workerA.m.ticket.persist();

    expect(await openQueue().count()).toBe(4); // the store's truth, reached by an uncached path
    expect({
      get: (await workerB.m.ticket.get("t:1"))!.status_id,
      list: (await openQueue().list()).map((t) => t.ticket_id).sort()
    }).toEqual({ get: STATUS.closed, list: [2, 4, 5, 6] });
  } finally {
    await pool.end();
  }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-2 · high · SQLite, Mongo
//
// The native `patch` / `patchWhere` / `upsert` paths of SQLiteBackend and MongoBackend write without
// emitting a change event, unlike their `persist()` (and unlike every engine without native patch, where
// the fallback goes through persist). So a liveQuery never re-runs after a patch, and any other manager on
// the same backend keeps its cached result. osTicket context: a live queue badge (SavedQueue::counts as a
// liveQuery) misses markOverdue/assign done with patch; Sequence::next's compare-and-set retry loop in a
// second request re-reads the stale counter forever (app.test.ts reads with select() to avoid it).
// Should: emit "saved" for each patched record (or the repository should notify after a native patch).
// Cause: src/backends/sqlite/SQLiteBackend.ts patch()/patchMany()/upsert(), src/backends/mongo/MongoBackend.ts
// patch()/patchMany()/upsert() — no this.emit(); Repository.patch() only clears its own result cache.
// Confirmed as a plain `it`: SQLite live snapshot stayed [] (expected [2, 5]); Mongo second manager read 0.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG: liveQuery does not re-run after patch/patchWhere (SQLite)", async (context) => {
  const backend = await engine("SQLite", () => context.skip());
  const { m } = await helpdesk(backend);
  const live = liveQuery(m.ticket.all().filter(gt("sort", 0)));
  const stop = live.subscribe(() => {});
  try {
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(live.getSnapshot().data).toEqual([]);
    await m.ticket.patch("t:5", { sort: 3 });
    await m.ticket.patchWhere(eq("ticket_id", 2), { sort: 4 });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(live.getSnapshot().data!.map((t) => t.ticket_id).sort()).toEqual([2, 5]);
  } finally {
    stop();
  }
});

it("BUG: a patch through one manager is invisible to another manager's cached list() (Mongo)", async (context) => {
  const backend = await engine("Mongo", () => context.skip());
  const a = await helpdesk(backend);
  const b = await request(backend);
  const read = async () => (await b.m.sequence.all().filter(eq("id", 1)).list())[0]!.next;
  expect(await read()).toBe(1000);
  await a.m.sequence.patch("seq:1", { next: 1001 }, { where: eq("next", 1000) });
  expect(await read()).toBe(1001);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-3 · high · Mongo
//
// Ticket::create as one `orm.transaction`: the ticket, its thread and an attachment link that violates
// UNIQUE KEY `file-type` (object_id, file_id, type). The transaction throws — but on Mongo the ticket and
// thread are already committed (the flush is an unordered bulkWrite, so every write that doesn't fail is
// applied). The reference, SQLite, IndexedDB, MySQL and Postgres store nothing. The README promises
// "everything the callback queues commits together … or rolls back and re-throws — nothing is persisted".
// Should: all-or-nothing (check unique keys before writing, as the reference does, or use a session
// transaction), or refuse `transaction()` on a non-transactional Mongo.
// Cause: src/backends/mongo/MongoBackend.ts persist() (unordered bulkWrite; capabilities.transactions = false)
// reached through RepositoryManager.transaction()'s write-batching fallback.
// Confirmed as a plain `it`: the ticket count was 1 (expected 0).
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG: orm.transaction on Mongo keeps the ticket when a later write in the unit hits a unique key", async (context) => {
  const backend = await engine("Mongo", () => context.skip());
  const { orm, m } = await helpdesk(backend);
  const outcome = await orm
    .transaction(async (tx) => {
      const tickets = tx.repository<typeof m.ticket>("ost_ticket");
      const threads = tx.repository<typeof m.thread>("ost_thread");
      const attachments = tx.repository<typeof m.attachment>("ost_attachment");
      tickets.save(tickets.createInstance({ uuid: "t:50", ticket_id: 50, number: "001050", status_id: STATUS.open, created: new Date(NOW) }));
      threads.save(threads.createInstance({ uuid: "th:150", id: 150, object_id: 50, object_type: OBJ.TICKET, created: new Date(NOW) }));
      // the same (object_id, file_id, type) as seed attachment #1
      attachments.save(attachments.createInstance({ uuid: "att:50", id: 50, object_id: 1001, file_id: 1, type: ATTACH.THREAD_ENTRY }));
    })
    .then(
      () => "committed",
      () => "rolled back"
    );
  expect(outcome).toBe("rolled back");
  const after = await request(backend);
  expect(await after.m.ticket.all().filter(eq("ticket_id", 50)).count()).toBe(0);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-4 · medium · SQLite, MySQL, Mongo, pg-mem (NaN), Postgres (throws)
//
// DynamicForm::getCrossTabQuery() pivots the EAV answers with MAX(IF(field.id = X, coalesce(value_id,
// value), NULL)) — the first thing a port tries is `groupBy("entry_id", a => ({ subject: a.max(cond(
// field_id = 20, value, null)) }))`. The aggregators accept any value expression, and the documented
// reference semantics ignore non-numeric values (aggregateReduce.ts: "non-numeric / missing values are
// ignored by sum/avg/min/max"), so the reference returns 0. Pushed down, SQL's MAX returns the string,
// which `Number()` turns into NaN on SQLite/MySQL/pg-mem/Mongo; live Postgres refuses the query
// ("COALESCE types text and integer cannot be matched").
// Should: one result everywhere — reject a non-numeric operand, or ignore it in the push-down too.
// Cause: src/backends/sql/compile.ts compileAggregate (`COALESCE(MAX(<expr>), 0)`), SqlBackend.aggregate /
// SQLiteBackend.aggregate / MongoBackend.aggregate (`Number(row.aN)`).
// Confirmed as a plain `it`: SQLite returned NaN (expected 0); Postgres threw the COALESCE error.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
async function textMax(backend: Backend) {
  const { m } = await helpdesk(backend);
  return m.formEntryValues
    .all()
    .filter(inList("entry_id", [1, 2]))
    .groupBy("entry_id", (a) => ({ subject: a.max(cond(cmp(field("field_id"), "=", 20), field("value"), null)) }));
}
it("BUG: max() over a text-valued expression is NaN on SQLite where the reference says 0", async (context) => {
  const backend = await engine("SQLite", () => context.skip());
  const expected = (await textMax(engines.reference())).map((g) => [Number(g.key), g.subject]).sort();
  expect(expected).toEqual([
    [1, 0],
    [2, 0]
  ]);
  expect((await textMax(backend)).map((g) => [Number(g.key), g.subject]).sort()).toEqual(expected);
});
it("BUG: max() over a text-valued expression throws on Postgres", async (context) => {
  const backend = await engine("Postgres", () => context.skip());
  await expect(textMax(backend)).resolves.toBeDefined();
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-5 · medium · Mongo vs every other engine
//
// updateDynamicDataView() is "INSERT INTO ticket__cdata SET subject = ?, ticket_id = ? ON DUPLICATE KEY
// UPDATE subject = ?". Ported as `upsert(eq("ticket_id", id), { set: { subject } })` (the key only in the
// match), the engines disagree: Mongo seeds the inserted row with the match's equality fields (its
// native upsert does), so the second upsert updates that row; the reference, SQLite, IndexedDB, Postgres
// and MySQL insert a row *without* ticket_id, which the same upsert can never match again — every
// answer edit adds another orphan cdata row. Should: one semantics everywhere (seeding the equality
// fields, as Mongo and SQL's ON DUPLICATE KEY do, is the one that makes repeated upserts idempotent).
// Cause: src/repository/Repository.ts upsert() — the insert is built from setOnInsert + set only (both
// the read-then-write branch and `encodedInsert` for native upserts), while MongoBackend.upsert's
// updateOne({ upsert: true }) adds the filter's equality fields.
// Confirmed as a plain `it`: the reference had 2 rows [[null, "nine"], [null, "nine again"]], Mongo 1.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
async function cdataUpserts(backend: Backend) {
  const { m } = await request(backend);
  await m.ticketCdata.upsert(eq("ticket_id", 9), { set: { subject: "nine" } });
  await m.ticketCdata.upsert(eq("ticket_id", 9), { set: { subject: "nine again" } });
  return (await m.ticketCdata.all().list()).map((row) => [row.ticket_id ?? null, row.subject]).sort();
}
it("BUG: upsert without the key in setOnInsert — Mongo seeds the match fields, the reference does not", async (context) => {
  const backend = await engine("Mongo", () => context.skip());
  expect(await cdataUpserts(backend)).toEqual(await cdataUpserts(engines.reference()));
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-6 · medium · SQLite
//
// ThreadEvents::annul() is "->update(['annulled' => 1])"; markOverdue/clearOverdue and markAnswered flip
// `isoverdue`/`isanswered`. Ported as patchWhere/patch with a boolean value, SQLite throws "Provided value
// cannot be bound to SQLite parameter 1" (every other engine stores it). Should: bind booleans as 0/1 (or
// JSON true/false) like save() does. Cause: src/backends/sqlite/SQLiteBackend.ts patchDataExpr() binds
// op.value unconverted. Confirmed as a plain `it`: TypeError "Provided value cannot be bound …".
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG: patchWhere({ annulled: true }) throws on SQLite (ThreadEvents::annul)", async (context) => {
  const backend = await engine("SQLite", () => context.skip());
  const { m } = await helpdesk(backend);
  expect(await m.threadEvent.patchWhere(and(eq("thread_id", 103), eq("event_id", EVENT.closed)), { annulled: true })).toBe(1);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-7 · high · MySQL
//
// ThreadEntry::create() keeps a body inline while `mb_strlen($body) < 65000` *characters* and spills longer
// ones to an attachment. `text()` maps to MySQL TEXT, which holds 65,535 *bytes*: a 25,000-character
// Chinese/Japanese message (75,000 bytes in utf8mb4) — well under osTicket's own threshold — is refused
// with "Data too long for column 'body'". Every other engine stores it. Should: a column that holds what
// the other engines hold (LONGTEXT), or honour text({ length }). Cause: src/backends/sql/dialect.ts
// MYSQL_TYPES.text = "text" (the comment there says "no length cap").
// Confirmed as a plain `it`: "Data too long for column 'body' at row 1".
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG: a 25,000-character CJK thread entry body is refused by MySQL (TEXT = 64 KiB)", async (context) => {
  const backend = await engine("MySQL", () => context.skip());
  const { m } = await helpdesk(backend);
  const body = "还是着火了".repeat(5000);
  m.threadEntry.save(m.threadEntry.createInstance({ uuid: "te:3001", id: 3001, thread_id: 101, type: "M", body, created: new Date(NOW), updated: new Date(NOW) }));
  await m.threadEntry.persist();
  expect((await m.threadEntry.all().filter(eq("id", 3001)).list())[0]!.body).toBe(body);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-8 · medium · Postgres (integer keys → strings), SQLite and MySQL (boolean keys → 0/1)
//
// The dashboard's ticket_stats group thread events by event_id; the queue counts group tickets by
// dept_id / isanswered. groupBy() returns the raw driver value as the key: live Postgres returns a
// bigint column as the string "1" (typed number), SQLite and MySQL return a boolean() key as 0/1 (typed
// boolean), so `stats.find(s => s.key === EVENT.created)` misses. app.test.ts coerces with Number().
// Should: decode group keys through the column's codec as query rows are. Cause:
// src/backends/sql/SqlBackend.ts aggregate() and src/backends/sqlite/SQLiteBackend.ts aggregate()
// (`key: plan.groupBy.map((_, i) => row[`g${i}`])`, no decodeValue).
// Confirmed as plain `it`s: Postgres keys were ["1", …]; SQLite keys were [0, 1].
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG: groupBy over an integer column returns string keys on Postgres", async (context) => {
  const backend = await engine("Postgres", () => context.skip());
  const { m } = await helpdesk(backend);
  const stats = await m.threadEvent.all().filter(eq("thread_type", OBJ.TICKET)).groupBy("event_id", (a) => ({ n: a.count() }));
  // The seed holds 7 ticket "created" events on every engine, the reference included (the 6 first pinned
  // here was a miscount the string key hid: the lookup missed before it could compare).
  expect(stats.find((s) => s.key === EVENT.created)?.n).toBe(7);
});
it("BUG: groupBy over a boolean column returns 0/1 keys on SQLite", async (context) => {
  const backend = await engine("SQLite", () => context.skip());
  const { m } = await helpdesk(backend);
  const byAnswered = await m.ticket.all().groupBy("isanswered", (a) => ({ n: a.count() }));
  expect(byAnswered.map((g) => g.key).sort()).toEqual([false, true]);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-9 · low · pg-mem
//
// `flags__hasbit` (no bitwise operator) is naturally ported as `flags % 2B >= B` (models.ts hasBitMod).
// It agrees on the reference, SQLite, IndexedDB, Postgres, MySQL and Mongo, but on pg-mem every `%`
// value expression fails: the Postgres dialect emits `trunc(x * 1.0 / y)` and pg-mem has no
// trunc(float). The engine-wide cases therefore use an IN-list over the flag domain instead.
// Should: a formula pg-mem can run (e.g. `x - y * floor(x / y)` with an integer cast, or `%` on integer
// columns), or decline to push down there. Cause: src/backends/sql/valueSql.ts (mod formula) +
// postgresDialect.truncate. Confirmed as a plain `it`: "function trunc(float) does not exist".
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG: a mod() filter (flags__hasbit FLAG_HIDDEN) crashes pg-mem", async (context) => {
  const backend = await engine("Postgres (pg-mem)", () => context.skip());
  const { m } = await helpdesk(backend);
  expect((await m.threadEntry.all().filter(hasBitMod("flags", ENTRY_FLAG.HIDDEN)).list()).map((e) => e.id)).toEqual([1005]);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-10 · low (types) · all engines
//
// DynamicForm is soft-deleted; with `softDelete: { field: "deleted_at" }` (osTicket-style snake_case
// columns) the marker is stored and read back as `deleted_at`, but the model type still declares
// `deletedAt` (always undefined at runtime) and has no `deleted_at`, so the application must read the
// marker through a cast. Should: type the marker under its configured name. Cause:
// src/repository/RepositoryManager.ts define() overloads (`SoftDeleteProperties` hard-codes deletedAt).
// Confirmed as a plain `it`: `deletedAt` was undefined.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG: softDelete { field: 'deleted_at' } is typed as deletedAt (undefined at runtime)", async () => {
  const { m } = await helpdesk(engines.reference());
  const [form] = await m.form.all().filter(eq("id", 3)).list();
  m.form.remove(form!);
  await m.form.persist();
  const [deleted] = await m.form.all().includeDeleted().filter(eq("id", 3)).list();
  expect((deleted as unknown as { deleted_at: unknown }).deleted_at).toBeInstanceOf(Date); // the real marker
  expect(deleted!.deleted_at).toBeInstanceOf(Date); // what the type promises (fixed: it names `deleted_at`)
});
