/**
 * Bugs found while porting Zammad, kept as regression tests: each case asserts the correct behaviour.
 * zammad-13, a pg-mem defect, is still open and written as `it.fails`: it stays green while the bug exists
 * and turns red once it is fixed (then flip it to `it`).
 *
 * Engine-specific cases open that engine directly; cross-engine ones compare an engine with the
 * in-memory reference. Model names carry the `zm_` prefix the harness drops between cases.
 */
import { expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { ScalarProperty } from "../../properties/ScalarProperty.ts";
import { text, integer, float, boolean, date, scalar } from "../../properties/factories.ts";
import { and, eq, gt, inList, isNotNull, notInList } from "../../expressions/builders.ts";
import { field } from "../../expressions/values.ts";
import { useEngines } from "../../testing/engines.testutil.ts";
import { PostgresBackend } from "../../backends/sql/PostgresBackend.ts";
import pg from "pg";
import { defineZammadModels } from "./models.ts";
import { seedZammad, STATE, USER, GROUP, at } from "./seed.ts";

const engines = useEngines("zm_");

/** A fresh store of the named engine (fails rather than skips: these cases need it). */
async function engine(name: string): Promise<Backend> {
  const backend = await engines.list.find((e) => e.name === name)!.open();
  if (!backend) throw new Error(`${name} is not reachable`);
  return backend;
}

/** Run `scenario` on the reference and on `name`; return both results. */
async function both<T>(name: string, scenario: (backend: Backend) => Promise<T>): Promise<{ reference: T; engine: T }> {
  const reference = await scenario(engines.reference());
  const backend = await engine(name);
  try {
    return { reference, engine: await scenario(backend) };
  } finally {
    (backend as Partial<{ close(): void }>).close?.();
  }
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-1 — Postgres orders and compares text in code-point order, as the reference does.
//
// Group.sorted (`order(:name)`), Tag::Item.filter_by_name (`reorder(name: :asc)`), overviews sorted by title,
// and a keyset cursor over a text column all depend on string order: `sort("name")` and `gt("name", "b")`
// must give "B, Zebra, a, b, z, Ärger, äpfel" on every engine, whatever the database collation.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
const groupNames = ["Sales", "sales intern", "Ärger-Management", "Zentrale", "archiv", "Billing", "äpfel"];
async function sortedGroups(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const groups = orm.define({ name: "zm_bug_groups", properties: { name: text() } });
  await orm.ready();
  groupNames.forEach((name, i) => groups.save(groups.createInstance({ uuid: String(i), name })));
  await groups.persist();
  return {
    sorted: (await groups.all().sort("name").list()).map((g) => g.name),
    after: (await groups.all().filter(gt("name", "S")).list()).map((g) => g.name).sort()
  };
}
it("zammad-1: Postgres sorts/compares text in code-point order, as the reference does (Group.sorted, filter_by_name)", async () => {
  const { reference, engine } = await both("Postgres", sortedGroups);
  expect(reference.sorted).toEqual(["Billing", "Sales", "Zentrale", "archiv", "sales intern", "Ärger-Management", "äpfel"]);
  expect(engine).toEqual(reference);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-2 — every engine orders characters outside the BMP by code point.
//
// Tag names and titles carry emoji, and Japanese/Chinese users write fullwidth punctuation (U+FF01…):
// "！bang" (U+FF01) sorts before "🔥hot" (U+1F525), although the emoji's UTF-16 surrogates would sort first.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
async function sortedTags(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const items = orm.define({ name: "zm_bug_tag_items", properties: { name: text() } });
  await orm.ready();
  ["vpn", "！bang", "🔥hot", "Störung"].forEach((name, i) => items.save(items.createInstance({ uuid: String(i), name })));
  await items.persist();
  return (await items.all().sort("name").list()).map((i) => i.name);
}
for (const name of ["SQLite", "MySQL", "Mongo"]) {
  // The reference orders by code point too (expressions/nodes.ts compareText), so "！bang" first.
  it(`zammad-2: ${name} and the reference both order emoji after U+FF01 (code point)`, async () => {
    const { reference, engine } = await both(name, sortedTags);
    expect(reference).toEqual(["Störung", "vpn", "！bang", "🔥hot"]);
    expect(engine).toEqual(reference);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-3 — aggregates over a field with a non-identity codec agree between the reference (which reduces
// in memory) and the engines that push them down.
//
// `Ticket::TimeAccounting.total` is `sum(:time_unit)` over a decimal(6,2); the natural port is a decimal
// codec (runtime 1.15 ↔ stored 115). Likewise `max(field("close_at"))` over a `date()` field.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
const decimal2 = () =>
  new ScalarProperty<number, number>({
    schema: { "~standard": { version: 1, vendor: "zammad-fixture", validate: (v) => (typeof v === "number" ? { value: v } : { issues: [{ message: "number" }] }) } },
    codec: { encode: (v) => Math.round(v * 100), decode: (s) => s / 100 },
    type: "integer"
  });
async function codecAggregates(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const ta = orm.define({ name: "zm_bug_time_accountings", properties: { ticket_id: integer(), time_unit: decimal2(), created_at: date() } });
  await orm.ready();
  [0.1, 0.2, 0.3, 1.15].forEach((u, i) => ta.save(ta.createInstance({ uuid: String(i), ticket_id: 1, time_unit: u, created_at: new Date(Date.UTC(2025, i, 15)) })));
  await ta.persist();
  return ta.all().aggregate((a) => ({ sum: a.sum("time_unit"), max: a.max(field("created_at")) }));
}
it("zammad-3: sum/max over a codec'd field (decimal time_unit, date) agree between SQLite and the reference", async () => {
  const { reference, engine } = await both("SQLite", codecAggregates);
  expect(engine).toEqual(reference);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-4 — float SUM is the same on every engine.
//
// A `float()` time_unit summed per ticket: 0.1 + 0.2 + 0.3. Zammad compares the total with the ticket's
// value (`time_unit.to_d == time_units`), so a different last bit would re-save the ticket on one engine
// and not another.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
async function floatSum(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const ta = orm.define({ name: "zm_bug_float_units", properties: { ticket_id: integer(), time_unit: float() } });
  await orm.ready();
  [0.1, 0.2, 0.3].forEach((u, i) => ta.save(ta.createInstance({ uuid: String(i), ticket_id: 1, time_unit: u })));
  await ta.persist();
  return ta.all().aggregate((a) => ({ s: a.sum("time_unit") }));
}
for (const name of ["SQLite", "Mongo"]) {
  it(`zammad-4: ${name} sums 0.1 + 0.2 + 0.3 to the same float as the reference`, async () => {
    const { reference, engine } = await both(name, floatSum);
    expect(engine).toEqual(reference);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-5 — Postgres returns an integer group key as a number.
//
// Tag::Item.recommended groups tags by tag_item_id; ticket statistics group by state_id / group_id.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("zammad-5: Postgres groupBy key of an integer column is a number (Tag::Item.recommended)", async () => {
  const backend = await engine("Postgres");
  const orm = new RepositoryManager({ backend });
  const tags = orm.define({ name: "zm_bug_tags", properties: { tag_item_id: integer(), o_id: integer() } });
  await orm.ready();
  [[1, 1], [1, 2], [3, 1]].forEach(([item, o], i) => tags.save(tags.createInstance({ uuid: String(i), tag_item_id: item, o_id: o })));
  await tags.persist();
  const groups = await tags.all().groupBy("tag_item_id", (a) => ({ n: a.count() }));
  expect(groups.map((g) => typeof g.key)).toEqual(["number", "number"]);
});

// zammad-5b — SQLite and MySQL return a boolean group key as false/true (articles grouped by `internal`).
for (const name of ["SQLite", "MySQL"]) {
  it(`zammad-5b: ${name} groupBy key of a boolean column is false/true (articles by internal)`, async () => {
    const backend = await engine(name);
    const orm = new RepositoryManager({ backend });
    const articles = orm.define({ name: "zm_bug_articles", properties: { internal: boolean(), ticket_id: integer() } });
    await orm.ready();
    [false, true, false].forEach((internal, i) => articles.save(articles.createInstance({ uuid: String(i), internal, ticket_id: 1 })));
    await articles.persist();
    const groups = await articles.all().groupBy("internal", (a) => ({ n: a.count() }));
    expect(groups.map((g) => g.key).sort()).toEqual([false, true]);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-6 — MySQL `text()` holds more than 64 KB.
//
// `ticket_articles.body` is `text, limit: 20.megabytes + 1`, and Zammad accepts bodies of up to 1,500,000
// characters; an HTML newsletter or a forwarded thread routinely exceeds 64 KB. 30,000 characters of
// German/CJK text (≈ 75 KB) suffice.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("zammad-6: MySQL stores an article body over 64 KB", async () => {
  const backend = await engine("MySQL");
  const orm = new RepositoryManager({ backend });
  const articles = orm.define({ name: "zm_bug_long_articles", properties: { ticket_id: integer(), body: text() } });
  await orm.ready();
  const body = "Grüße 你好 ".repeat(3_000); // 27,000 chars, 45,000 bytes … doubled below: 90,000 bytes
  articles.save(articles.createInstance({ uuid: "1", ticket_id: 1, body: body + body }));
  await articles.persist();
  expect((await articles.get("1"))!.body.length).toBe(54_000);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-7 — SQLite: `patch` / `patchWhere` with a boolean value works.
//
// OnlineNotification.mark_as_seen! (`update!(seen: true)`), the Ticket::Article `internal` toggle, user
// deactivation (`active: false`) — every set-based boolean update.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("zammad-7: SQLite patchWhere({ seen: true }) writes the boolean (OnlineNotification.mark_as_seen!)", async () => {
  const backend = await engine("SQLite");
  const orm = new RepositoryManager({ backend });
  const notifications = orm.define({ name: "zm_bug_notifications", properties: { user_id: integer(), seen: boolean() } });
  await orm.ready();
  notifications.save(notifications.createInstance({ uuid: "1", user_id: USER.agent1, seen: false }));
  await notifications.persist();
  expect(await notifications.patchWhere(and(eq("user_id", USER.agent1), eq("seen", false)), { seen: true })).toBe(1);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-8 — IndexedDB: an equality filter (or count) on a boolean field declared `index: true` works.
//
// Zammad indexes its flags (`online_notifications.seen`, `ticket_articles.internal`, …). Booleans are not
// valid IndexedDB keys, so boolean equality must stay off the index path.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("zammad-8: IndexedDB eq() on an indexed boolean (online_notifications.seen) counts the matching rows", async () => {
  const backend = await engine("IndexedDB");
  const orm = new RepositoryManager({ backend });
  const notifications = orm.define({ name: "zm_bug_seen_index", properties: { user_id: integer(), seen: boolean({ index: true }) } });
  await orm.ready();
  [false, true, false].forEach((seen, i) => notifications.save(notifications.createInstance({ uuid: String(i), user_id: 3, seen })));
  await notifications.persist();
  expect(await notifications.all().filter(eq("seen", false)).count()).toBe(2);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-9 — `scalar()` with a string stored form matches an equality filter on Postgres, MySQL and pg-mem.
//
// `scalar(schema, codec)` is the documented route for "a BigInt stored as text". Zammad keeps external ids
// (ExternalSync source_id from X, Telegram, WhatsApp — 19-digit snowflakes beyond 2^53) and looks records
// up by them; SQL stores a scalar column JSON-encoded, so the filter must compare the encoded value.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
const bigIdSchema = {
  "~standard": {
    version: 1 as const,
    vendor: "zammad-fixture",
    validate: (v: unknown) => (typeof v === "bigint" ? { value: v } : { issues: [{ message: "bigint" }] })
  }
};
async function externalSyncLookup(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const syncs = orm.define({
    name: "zm_bug_external_syncs",
    properties: { source: text(), source_id: scalar<bigint, string>(bigIdSchema, { encode: (v) => v.toString(), decode: (s) => BigInt(s) }), o_id: integer() }
  });
  await orm.ready();
  syncs.save(syncs.createInstance({ uuid: "1", source: "Twitter", source_id: 1_789_012_345_678_901_234n, o_id: 42 }));
  syncs.save(syncs.createInstance({ uuid: "2", source: "Twitter", source_id: 1_789_012_345_678_901_235n, o_id: 43 }));
  await syncs.persist();
  return (await syncs.all().filter(and(eq("source", "Twitter"), eq("source_id", "1789012345678901234"))).list()).map((s) => s.uuid);
}
for (const name of ["Postgres", "MySQL", "Postgres (pg-mem)"]) {
  it(`zammad-9: ${name} eq() on a scalar() string column (BigInt-as-text external id) finds the row`, async () => {
    const { reference, engine } = await both(name, externalSyncLookup);
    expect(reference).toEqual(["1"]);
    expect(engine).toEqual(reference);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-10 (test engine) — pg-mem answers a filter on a `relationToOne`.
//
// Ticket::State.by_category is `Ticket::State.joins(:state_type).where(state_type: { name: … })`; the
// library's one-liner is `filter(inList("state_type.name", [...]))`, which rewrites to a filter on the
// relation reference's JSON path. (app.test.ts reads the tiny states table with the relation eager-loaded.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("zammad-10: pg-mem answers a relationToOne filter (Ticket::State by state_type.name)", async () => {
  const backend = await engine("Postgres (pg-mem)");
  const orm = new RepositoryManager({ backend });
  const m = defineZammadModels(orm);
  await orm.ready();
  await seedZammad(m);
  const open = await m.states.all().filter(inList("state_type.name", ["new", "open"])).list();
  expect(open.map((s) => s.id).sort()).toEqual([STATE.new, STATE.open]);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-11 — upsert treats the match's equality fields the same on every engine.
//
// Ticket::Counter.create_with(content: '0').find_or_create_by(generator: 'Increment') ports to
// `upsert(eq("generator", "Increment"), { setOnInsert: { content: "0" } })`; the next call must find the
// same row on Mongo as on the reference.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
async function findOrCreateCounter(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const counters = orm.define({ name: "zm_bug_counters", properties: { generator: text(), content: text() } });
  await orm.ready();
  await counters.upsert(eq("generator", "Increment"), { setOnInsert: { content: "0" } });
  await counters.upsert(eq("generator", "Increment"), { setOnInsert: { content: "0" } });
  return { rows: await counters.all().count(), withGenerator: await counters.all().filter(eq("generator", "Increment")).count() };
}
it("zammad-11: Mongo upsert treats the match's equality fields as the reference does", async () => {
  const { reference, engine } = await both("Mongo", findOrCreateCounter);
  expect(engine).toEqual(reference);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-12 — a second process sees the first one's writes through `list()` / `get()`.
//
// Zammad runs several processes on one database (web workers, the scheduler running process_escalation /
// process_pending, the websocket server). Process B (its own PostgresBackend and pool) lists the open
// tickets; the scheduler (process A) closes ticket 1; B's next `list()` and `get("1")` must see it closed.
// Over a store other processes write to, `get()` and `list()` read through to it.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("zammad-12: a web worker's list()/get() see the scheduler closing a ticket (live Postgres)", async () => {
  const backend = await engine("Postgres");
  const scheduler = new RepositoryManager({ backend });
  const a = defineZammadModels(scheduler);
  await scheduler.ready();
  await seedZammad(a);
  const pool = new pg.Pool({ connectionString: process.env.PG_URL ?? "postgres://test:test@127.0.0.1:5432/test" });
  try {
    const worker = new RepositoryManager({ backend: new PostgresBackend(pool) });
    const b = defineZammadModels(worker);
    await worker.ready();
    const openQuery = () => b.tickets.all().filter(inList("state_id", [STATE.new, STATE.open]));
    const before = (await openQuery().list()).map((t) => t.id);
    expect((await b.tickets.get("1"))!.state_id).toBe(STATE.open);
    expect(before).toContain(1);
    const one = (await a.tickets.get("1"))!;
    a.tickets.save({ ...one, state_id: STATE.closed, close_at: at(0) });
    await a.tickets.persist();
    expect(await openQuery().count()).toBe(before.length - 1); // the count is fresh …
    expect((await openQuery().list()).map((t) => t.id)).not.toContain(1); // … and so is the listing
    expect((await b.tickets.get("1"))!.state_id).toBe(STATE.closed); // … and the instance
  } finally {
    await pool.end();
  }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-13 (test engine, open) — pg-mem returns no rows for `col IS NOT NULL AND (col IS NULL OR col NOT
// IN (…))` on an indexed column.
//
// Zammad's selector compiles 'is not' to `(owner_id IS NOT NULL AND owner_id NOT IN (?))`; the port is
// `and(isNotNull("owner_id"), notInList("owner_id", [1]))`, which the library compiles to the (correct) SQL
// above. pg-mem answers [] on the seeded tickets; live Postgres and every other engine answer the seven
// assigned tickets, and each half alone works on pg-mem. The defect is in pg-mem's planner.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it.fails("BUG zammad-13: pg-mem returns nothing for isNotNull(owner_id) AND notInList(owner_id, [1])", async () => {
  const backend = await engine("Postgres (pg-mem)");
  const orm = new RepositoryManager({ backend });
  const m = defineZammadModels(orm);
  await orm.ready();
  await seedZammad(m);
  const assigned = await m.tickets.all().filter(and(isNotNull("owner_id"), notInList("owner_id", [USER.system]))).list();
  expect(assigned.map((t) => t.id).sort((x, y) => x - y)).toEqual([1, 3, 4, 5, 6, 8, 9]);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-14 — Mongo: a transaction whose flush hits a unique violation stores nothing.
//
// TicketsController#create wraps ticket, first article and tags in one transaction. If one write violates a
// unique key (a tag row duplicating (tag_item, tag_object, o_id), which create_unless_added_concurrently would
// hit under a race), `orm.transaction` throws and the ticket and article must not be stored.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("zammad-14: Mongo stores no ticket from a create transaction that failed on a duplicate tag", async () => {
  const backend = await engine("Mongo");
  const orm = new RepositoryManager({ backend });
  const m = defineZammadModels(orm);
  await orm.ready();
  await seedZammad(m);
  await expect(
    orm.transaction(async (tx) => {
      const tickets = tx.repository<typeof m.tickets>("zm_tickets");
      const tags = tx.repository<typeof m.tags>("zm_tags");
      tickets.save(tickets.createInstance({ uuid: "60", id: 60, number: "31060", title: "new", group_id: GROUP.Users, state_id: STATE.new, priority_id: 2, owner_id: USER.system, customer_id: USER.nicole, created_at: at(0), updated_at: at(0) }));
      // ticket 1 already carries "printer" (item 1): a second row for the same triple
      tags.save(tags.createInstance({ uuid: "61", id: 61, tag_item_id: 1, tag_object_id: 1, o_id: 1, created_by_id: USER.agent1, created_at: at(0) }));
    })
  ).rejects.toThrow();
  const check = defineZammadModels(new RepositoryManager({ backend }));
  expect(await check.tickets.all().filter(eq("id", 60)).count()).toBe(0);
});

// A smoke check that the relation filter zammad-10 needs does work on live Postgres (so the defect is
// pg-mem's, not the library's SQL).
it("zammad-10 control: the same relation filter works on live Postgres", async () => {
  const backend = await engine("Postgres");
  const orm = new RepositoryManager({ backend });
  const m = defineZammadModels(orm);
  await orm.ready();
  await seedZammad(m);
  const open = await m.states.all().filter(inList("state_type.name", ["new", "open"])).list();
  expect(open.map((s) => s.id).sort()).toEqual([STATE.new, STATE.open]);
});
