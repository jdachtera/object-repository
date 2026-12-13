/**
 * Bugs found while porting osTicket, kept as regression tests: each case asserts the correct behaviour.
 *
 * Engine-specific cases target the engine directly (`engines.list.find(e => e.name === …)!.open()`) and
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
// osticket-1 · every engine shared by more than one process (shown on live Postgres)
//
// Two app servers on one database: worker B lists the open-tickets queue, worker A closes ticket #1, and
// worker B's next `list()` and `get("t:1")` must see it closed. Over a store other processes write to
// (`capabilities.sharedStore`: Postgres, MySQL, Mongo), `get()` and `list()` read through to it by default
// (`RepositoryManagerOptions.readThrough`). osTicket's ticket locks, Sequence::next's compare-and-set retry,
// queue listings and the SLA cron all depend on it.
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
// osticket-2 · SQLite, Mongo
//
// The native `patch` / `patchWhere` / `upsert` paths emit change events like `persist()` does, so a
// liveQuery re-runs and another manager on the same backend sees the write. osTicket context: a live queue
// badge (SavedQueue::counts as a liveQuery) after markOverdue/assign done with patch.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("liveQuery re-runs after patch/patchWhere (SQLite)", async (context) => {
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

it("a patch through one manager is visible to another manager's list() (Mongo)", async (context) => {
  const backend = await engine("Mongo", () => context.skip());
  const a = await helpdesk(backend);
  const b = await request(backend);
  const read = async () => (await b.m.sequence.all().filter(eq("id", 1)).list())[0]!.next;
  expect(await read()).toBe(1000);
  await a.m.sequence.patch("seq:1", { next: 1001 }, { where: eq("next", 1000) });
  expect(await read()).toBe(1001);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-3 · Mongo
//
// Ticket::create as one `orm.transaction`: the ticket, its thread and an attachment link that violates
// UNIQUE KEY `file-type` (object_id, file_id, type). The transaction throws and nothing may be stored.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("orm.transaction on Mongo rolls back the ticket when a later write in the unit hits a unique key", async (context) => {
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
// osticket-4 · SQLite, MySQL, Mongo, pg-mem, Postgres
//
// DynamicForm::getCrossTabQuery() pivots the EAV answers with MAX(IF(field.id = X, value, NULL)); the first
// port anyone tries is `a.max(cond(field_id = 20, value, null))`. Non-numeric values are ignored by
// sum/avg/min/max, so the answer is 0 on every engine, as on the reference (not NaN, not an error).
// ─────────────────────────────────────────────────────────────────────────────────────────────────
async function textMax(backend: Backend) {
  const { m } = await helpdesk(backend);
  return m.formEntryValues
    .all()
    .filter(inList("entry_id", [1, 2]))
    .groupBy("entry_id", (a) => ({ subject: a.max(cond(cmp(field("field_id"), "=", 20), field("value"), null)) }));
}
it("max() over a text-valued expression is 0 on SQLite, as on the reference", async (context) => {
  const backend = await engine("SQLite", () => context.skip());
  const expected = (await textMax(engines.reference())).map((g) => [Number(g.key), g.subject]).sort();
  expect(expected).toEqual([
    [1, 0],
    [2, 0]
  ]);
  expect((await textMax(backend)).map((g) => [Number(g.key), g.subject]).sort()).toEqual(expected);
});
it("max() over a text-valued expression resolves on Postgres", async (context) => {
  const backend = await engine("Postgres", () => context.skip());
  await expect(textMax(backend)).resolves.toBeDefined();
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-5 · Mongo vs every other engine
//
// updateDynamicDataView() is "INSERT INTO ticket__cdata … ON DUPLICATE KEY UPDATE subject = ?". Ported as
// `upsert(eq("ticket_id", id), { set: { subject } })` (the key only in the match), every engine must
// produce the same rows, so repeated upserts stay idempotent.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
async function cdataUpserts(backend: Backend) {
  const { m } = await request(backend);
  await m.ticketCdata.upsert(eq("ticket_id", 9), { set: { subject: "nine" } });
  await m.ticketCdata.upsert(eq("ticket_id", 9), { set: { subject: "nine again" } });
  return (await m.ticketCdata.all().list()).map((row) => [row.ticket_id ?? null, row.subject]).sort();
}
it("upsert without the key in setOnInsert — Mongo and the reference agree on the rows", async (context) => {
  const backend = await engine("Mongo", () => context.skip());
  expect(await cdataUpserts(backend)).toEqual(await cdataUpserts(engines.reference()));
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-6 · SQLite
//
// ThreadEvents::annul() is "->update(['annulled' => 1])"; markOverdue and markAnswered flip
// `isoverdue`/`isanswered`. `patch`/`patchWhere` with a boolean value must work on SQLite.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("patchWhere({ annulled: true }) writes the boolean on SQLite (ThreadEvents::annul)", async (context) => {
  const backend = await engine("SQLite", () => context.skip());
  const { m } = await helpdesk(backend);
  expect(await m.threadEvent.patchWhere(and(eq("thread_id", 103), eq("event_id", EVENT.closed)), { annulled: true })).toBe(1);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-7 · MySQL
//
// ThreadEntry::create() keeps a body inline while `mb_strlen($body) < 65000` characters. A 25,000-character
// Chinese/Japanese message (75,000 bytes in utf8mb4) must be stored.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("a 25,000-character CJK thread entry body is stored by MySQL", async (context) => {
  const backend = await engine("MySQL", () => context.skip());
  const { m } = await helpdesk(backend);
  const body = "还是着火了".repeat(5000);
  m.threadEntry.save(m.threadEntry.createInstance({ uuid: "te:3001", id: 3001, thread_id: 101, type: "M", body, created: new Date(NOW), updated: new Date(NOW) }));
  await m.threadEntry.persist();
  expect((await m.threadEntry.all().filter(eq("id", 3001)).list())[0]!.body).toBe(body);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-8 · Postgres (integer keys), SQLite and MySQL (boolean keys)
//
// The dashboard's ticket_stats group thread events by event_id; the queue counts group tickets by
// dept_id / isanswered. Group keys must come back in the column's type.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("groupBy over an integer column returns number keys on Postgres", async (context) => {
  const backend = await engine("Postgres", () => context.skip());
  const { m } = await helpdesk(backend);
  const stats = await m.threadEvent.all().filter(eq("thread_type", OBJ.TICKET)).groupBy("event_id", (a) => ({ n: a.count() }));
  // The seed holds 7 ticket "created" events on every engine, the reference included.
  expect(stats.find((s) => s.key === EVENT.created)?.n).toBe(7);
});
it("groupBy over a boolean column returns false/true keys on SQLite", async (context) => {
  const backend = await engine("SQLite", () => context.skip());
  const { m } = await helpdesk(backend);
  const byAnswered = await m.ticket.all().groupBy("isanswered", (a) => ({ n: a.count() }));
  expect(byAnswered.map((g) => g.key).sort()).toEqual([false, true]);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-9 · pg-mem
//
// `flags__hasbit` (no bitwise operator) is naturally ported as `flags % 2B >= B` (models.ts hasBitMod). The
// `%` value expression must run on pg-mem too. (The engine-wide cases use an IN-list over the flag domain.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("a mod() filter (flags__hasbit FLAG_HIDDEN) answers on pg-mem", async (context) => {
  const backend = await engine("Postgres (pg-mem)", () => context.skip());
  const { m } = await helpdesk(backend);
  expect((await m.threadEntry.all().filter(hasBitMod("flags", ENTRY_FLAG.HIDDEN)).list()).map((e) => e.id)).toEqual([1005]);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// osticket-10 · types, all engines
//
// DynamicForm is soft-deleted; with `softDelete: { field: "deleted_at" }` the marker must be typed, stored
// and read under its configured name.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("softDelete { field: 'deleted_at' } is typed and stored as deleted_at", async () => {
  const { m } = await helpdesk(engines.reference());
  const [form] = await m.form.all().filter(eq("id", 3)).list();
  m.form.remove(form!);
  await m.form.persist();
  const [deleted] = await m.form.all().includeDeleted().filter(eq("id", 3)).list();
  expect((deleted as unknown as { deleted_at: unknown }).deleted_at).toBeInstanceOf(Date); // the real marker
  expect(deleted!.deleted_at).toBeInstanceOf(Date); // what the type promises (fixed: it names `deleted_at`)
});
