/**
 * Bugs found while porting Zammad (see README.md). Each case is a minimal reproduction, now a regression test:
 * it asserts the *correct* behaviour as a plain `it` (the bugs are fixed). The case still open is written as
 * `it.fails` (zammad-13): it stays green while the bug exists and turns red once it is fixed (flip it to
 * `it`). Every reproduction was run once as a plain `it` and failed for the reason stated in
 * its comment.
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
// zammad-1 (medium) — Postgres orders and compares text by the database collation.
//
// Group.sorted (`order(:name)`), Tag::Item.filter_by_name (`reorder(name: :asc)`), overviews sorted by
// title, and a keyset cursor over a text column all depend on string order. Live Postgres (a stock
// `en_US.utf8` database) sorts "a, äpfel, Ärger, b, B, …" and evaluates `name > 'b'` the same way, while
// the reference and every other engine use code-unit order ("B, Zebra, a, b, z, Ärger, äpfel"). Same
// call, different rows: `sort("name")` and `gt("name", "b")` both disagree. Fix: compare text columns
// with `COLLATE "C"` (or create them that way). Ran as plain `it`: received [a, äpfel, Ärger, b, B, z,
// Zebra] vs expected [B, Zebra, a, b, z, Ärger, äpfel].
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
it("BUG zammad-1: Postgres sorts/compares text by its collation (Group.sorted, filter_by_name)", async () => {
  const { reference, engine } = await both("Postgres", sortedGroups);
  expect(reference.sorted).toEqual(["Billing", "Sales", "Zentrale", "archiv", "sales intern", "Ärger-Management", "äpfel"]);
  expect(engine).toEqual(reference);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-2 (low) — SQLite, MySQL and Mongo order characters outside the BMP by code point.
//
// Tag names and titles carry emoji (and Japanese/Chinese users write fullwidth punctuation, U+FF01…).
// The reference compares UTF-16 code units, so "🔥hot" (a surrogate pair, 0xD83D…) sorts *before*
// "！bang" (U+FF01); SQLite (BINARY), MySQL (utf8mb4_bin) and Mongo compare UTF-8 bytes / code points
// and put it after. Ran as plain `it` on SQLite: [… "！bang", "🔥hot"] vs [… "🔥hot", "！bang"].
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
  // Fixed: the reference orders by code point too (expressions/nodes.ts compareText), so "！bang" first.
  it(`BUG zammad-2: ${name} orders emoji after U+FF01 (code point), the reference before (UTF-16)`, async () => {
    const { reference, engine } = await both(name, sortedTags);
    expect(reference).toEqual(["Störung", "vpn", "！bang", "🔥hot"]);
    expect(engine).toEqual(reference);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-3 (medium) — aggregates over a field with a non-identity codec reduce *runtime* values on the
// reference and IndexedDB, *stored* values everywhere else.
//
// `Ticket::TimeAccounting.total` is `sum(:time_unit)` over a decimal(6,2). The natural port is a
// decimal codec (runtime 1.15 ↔ stored 115). The in-memory reference (and IndexedDB, which also reduces
// in memory) sums the decoded instances → 1.75; SQLite/SQL/Mongo push the SUM down over the stored
// column → 175. Same for a `date()` field: `max(field("close_at"))` is 0 on the reference (a Date is not
// a number) and the epoch elsewhere, and `groupBy("created_at")` keys are Date objects vs numbers
// (strings on Postgres). Filters, by contrast, compare stored values on every engine (`gte(time_unit,
// 30)` matches the same rows everywhere), so the reference is inconsistent with itself. Ran as plain
// `it` on SQLite: { sum: 175, max: 1744675200000 } vs reference { sum: 1.75, max: 0 }.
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
it("BUG zammad-3: sum/max over a codec'd field (decimal time_unit, date) — reference reduces decoded values, SQLite stored", async () => {
  const { reference, engine } = await both("SQLite", codecAggregates);
  expect(engine).toEqual(reference);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-4 (medium) — float SUM differs by engine: SQLite and Mongo sum with error compensation.
//
// A `float()` time_unit summed per ticket: 0.1 + 0.2 + 0.3 is 0.6000000000000001 on the reference,
// IndexedDB, Postgres and MySQL, but 0.6 on SQLite (Kahan–Babuška–Neumaier `sum()` since 3.43) and
// Mongo (`$sum` uses a compensated double-double accumulator). Zammad compares the total with the
// ticket's value (`time_unit.to_d == time_units`), so a port re-saves the ticket on one engine and not
// another. Ran as plain `it` on SQLite and Mongo: { s: 0.6 } vs { s: 0.6000000000000001 }.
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
  it(`BUG zammad-4: ${name} sums 0.1 + 0.2 + 0.3 to 0.6, the reference to 0.6000000000000001`, async () => {
    const { reference, engine } = await both(name, floatSum);
    expect(engine).toEqual(reference);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-5 (medium) — Postgres returns an integer group key as a string.
//
// Tag::Item.recommended groups tags by tag_item_id; ticket statistics group by state_id / group_id.
// `groupBy("tag_item_id")` yields `key: "3"` on live Postgres (a bigint column read through `pg`), `3`
// everywhere else — a `Map` keyed by item id silently misses on Postgres. Ran as plain `it`: received
// "string" vs "number". (Same root cause as osticket-8; still present.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG zammad-5: Postgres groupBy key of an integer column is a string (Tag::Item.recommended)", async () => {
  const backend = await engine("Postgres");
  const orm = new RepositoryManager({ backend });
  const tags = orm.define({ name: "zm_bug_tags", properties: { tag_item_id: integer(), o_id: integer() } });
  await orm.ready();
  [[1, 1], [1, 2], [3, 1]].forEach(([item, o], i) => tags.save(tags.createInstance({ uuid: String(i), tag_item_id: item, o_id: o })));
  await tags.persist();
  const groups = await tags.all().groupBy("tag_item_id", (a) => ({ n: a.count() }));
  expect(groups.map((g) => typeof g.key)).toEqual(["number", "number"]);
});

// zammad-5b (low) — SQLite and MySQL return a boolean group key as 0/1. Grouping articles by `internal`
// (public vs internal replies per agent) gives `key: 0` there and `false` on the reference. Ran as plain
// `it` on SQLite: [0, 1] vs [false, true].
for (const name of ["SQLite", "MySQL"]) {
  it(`BUG zammad-5b: ${name} groupBy key of a boolean column is 0/1 (articles by internal)`, async () => {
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
// zammad-6 (high) — MySQL `text()` is a TEXT column (65,535 bytes).
//
// `ticket_articles.body` is `text, limit: 20.megabytes + 1` and Zammad accepts bodies of up to
// 1,500,000 characters (Ticket::Article#check_body); an HTML newsletter or a forwarded thread routinely
// exceeds 64 KB. On MySQL the insert fails — the article (and, inside a transaction, the whole incoming
// mail) is lost. 30,000 characters of German/CJK text (≈ 75 KB) suffice. Ran as plain `it`: "Data too
// long for column 'body' at row 1". (Same root cause as osticket-7; still present.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG zammad-6: MySQL rejects an article body over 64 KB ('Data too long for column body')", async () => {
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
// zammad-7 (high) — SQLite: `patch` / `patchWhere` with a boolean value throws.
//
// OnlineNotification.mark_as_seen! (`update!(seen: true)`), the Ticket::Article `internal` toggle, user
// deactivation (`active: false`) — every set-based boolean update. `patchWhere(…, { seen: true })` throws
// "Provided value cannot be bound to SQLite parameter 1." on SQLite; `save()` of the same value works.
// Ran as plain `it`: TypeError as quoted. (Same root cause as osticket-6; still present.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG zammad-7: SQLite patchWhere({ seen: true }) throws (OnlineNotification.mark_as_seen!)", async () => {
  const backend = await engine("SQLite");
  const orm = new RepositoryManager({ backend });
  const notifications = orm.define({ name: "zm_bug_notifications", properties: { user_id: integer(), seen: boolean() } });
  await orm.ready();
  notifications.save(notifications.createInstance({ uuid: "1", user_id: USER.agent1, seen: false }));
  await notifications.persist();
  expect(await notifications.patchWhere(and(eq("user_id", USER.agent1), eq("seen", false)), { seen: true })).toBe(1);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-8 (medium) — IndexedDB: any equality filter (or count) on a boolean field declared
// `index: true` throws DataError.
//
// Zammad indexes its flags (`online_notifications.seen`, `ticket_articles.internal`, `ticket_states.
// default_create`, `groups_users.access`…); declaring `seen: boolean({ index: true })` makes every
// `eq("seen", …)` push down to the boolean index, and booleans are not valid IndexedDB keys, so the
// read throws "DataError: Data provided to an operation does not meet requirements." (A boolean index
// in IndexedDB also never contains a record, so it can't serve the query at all.) The fix is to keep
// boolean equality off the index path. Ran as plain `it`: DataError as quoted.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG zammad-8: IndexedDB eq() on an indexed boolean (online_notifications.seen) throws DataError", async () => {
  const backend = await engine("IndexedDB");
  const orm = new RepositoryManager({ backend });
  const notifications = orm.define({ name: "zm_bug_seen_index", properties: { user_id: integer(), seen: boolean({ index: true }) } });
  await orm.ready();
  [false, true, false].forEach((seen, i) => notifications.save(notifications.createInstance({ uuid: String(i), user_id: 3, seen })));
  await notifications.persist();
  expect(await notifications.all().filter(eq("seen", false)).count()).toBe(2);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-9 (medium) — `scalar()` with a string stored form never matches an equality filter on
// Postgres, MySQL and pg-mem.
//
// The documented route for a value the typed factories don't cover — the factories' own doc names "a
// BigInt stored as text" — is `scalar(schema, codec)`. Zammad keeps external ids (ExternalSync
// source_id from Twitter/X, Telegram, WhatsApp — 19-digit snowflakes beyond 2^53) and looks records up
// by them. SQL stores a scalar column JSON-encoded (`"1234…"` with quotes) but binds the filter value
// raw, so `eq("source_id", "1234…")` returns nothing; the reference, SQLite, IndexedDB and Mongo find
// the row. Ran as plain `it` on Postgres: [] vs ["1"].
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
  it(`BUG zammad-9: ${name} eq() on a scalar() string column (BigInt-as-text external id) matches nothing`, async () => {
    const { reference, engine } = await both(name, externalSyncLookup);
    expect(reference).toEqual(["1"]);
    expect(engine).toEqual(reference);
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-10 (low; test engine) — pg-mem: every filter on a `relationToOne` crashes.
//
// Ticket::State.by_category is `Ticket::State.joins(:state_type).where(state_type: { name: … })`; the
// library's one-liner is `filter(inList("state_type.name", [...]))`, which rewrites to a filter on the
// relation reference, pushed down as `("_extra"::jsonb #> '{state_type}') IN (…)`. pg-mem cannot parse
// `#>` ("Unexpected op_compare token"), so any relation filter — dotted path or plain `eq("state_type",
// uuid)` — throws there; live Postgres and the other engines answer it. app.test.ts reads the (tiny)
// states table with the relation eager-loaded instead. Ran as plain `it`: the pg-mem parse error.
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG zammad-10: pg-mem crashes on a relationToOne filter (Ticket::State by state_type.name)", async () => {
  const backend = await engine("Postgres (pg-mem)");
  const orm = new RepositoryManager({ backend });
  const m = defineZammadModels(orm);
  await orm.ready();
  await seedZammad(m);
  const open = await m.states.all().filter(inList("state_type.name", ["new", "open"])).list();
  expect(open.map((s) => s.id).sort()).toEqual([STATE.new, STATE.open]);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-11 (medium) — upsert seeds the match's equality fields into the inserted row on Mongo only.
//
// Ticket::Counter.create_with(content: '0').find_or_create_by(generator: 'Increment') ports to
// `upsert(eq("generator", "Increment"), { setOnInsert: { content: "0" } })`. Mongo inserts
// `{ generator: "Increment", content: "0" }` (its native upsert copies the filter's equality fields), so
// the next call finds the row; every other engine inserts a row *without* `generator` (the documented
// "setOnInsert + set"), so each call inserts another counter and the re-read returns nothing. One call,
// two semantics. Ran as plain `it` on Mongo: count 1 vs reference 2. (Same as osticket-5; still present.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
async function findOrCreateCounter(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const counters = orm.define({ name: "zm_bug_counters", properties: { generator: text(), content: text() } });
  await orm.ready();
  await counters.upsert(eq("generator", "Increment"), { setOnInsert: { content: "0" } });
  await counters.upsert(eq("generator", "Increment"), { setOnInsert: { content: "0" } });
  return { rows: await counters.all().count(), withGenerator: await counters.all().filter(eq("generator", "Increment")).count() };
}
it("BUG zammad-11: Mongo upsert copies the match's equality fields into the new row, other engines don't", async () => {
  const { reference, engine } = await both("Mongo", findOrCreateCounter);
  expect(engine).toEqual(reference);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// zammad-12 (high) — a second process never sees the first one's writes through `list()` / `get()`.
//
// Zammad runs several processes on one database (web workers, the scheduler running
// process_escalation / process_pending, the websocket server). Process B (its own PostgresBackend and
// pool, as a separate process would have) lists the open tickets; the scheduler (process A) closes
// ticket 1; B's next `list()` of the same query still returns ticket 1 and `get("1")` still says "open"
// — while `count()` of the same query already says one fewer. Each Repository caches query results and
// instances, invalidated only by its own backend's change feed. (Within one process, two managers over
// one backend object share that feed: the listing refreshes, but `get()` keeps serving the stale
// instance.) Ran as plain `it` on live Postgres: the stale listing still contained 1. (Same as
// osticket-1.) Fixed: over a store other processes write to, `get()` and `list()` read through to it.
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
// zammad-13 (low; test engine) — pg-mem returns no rows for `col IS NOT NULL AND (col IS NULL OR col NOT
// IN (…))` on an indexed column.
//
// Zammad's selector compiles 'is not' with a `''` value to `(owner_id IS NOT NULL AND owner_id NOT IN
// (?))`; the port is `and(isNotNull("owner_id"), notInList("owner_id", [1]))`, which the library
// compiles to the (correct) SQL above. pg-mem answers [] on the seeded tickets; live Postgres and every
// other engine answer the seven assigned tickets. Each half alone works on pg-mem. The defect is in the
// pg-mem emulator's planner, not the library — reported because the harness holds pg-mem to the
// reference and any app testing on pg-mem hits it. Ran as plain `it`: [] vs [1, 3, 4, 5, 6, 8, 9].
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
// zammad-14 (high) — Mongo: a transaction whose flush hits a unique violation stores everything else.
//
// TicketsController#create wraps ticket, first article and tags in one transaction. If one write
// violates a unique key (here: a tag row duplicating (tag_item, tag_object, o_id), which
// create_unless_added_concurrently would hit under a race), `orm.transaction` throws — and on Mongo the
// ticket and article are stored anyway (the write-batching fallback flushes an unordered bulkWrite that
// applies every other write). The reference, SQLite, IndexedDB, Postgres and MySQL store nothing, as the
// README promises ("commits together … or rolls back … nothing is persisted"). Ran as plain `it`:
// tickets 1 vs 0. (Same as osticket-3; still present.)
// ─────────────────────────────────────────────────────────────────────────────────────────────────
it("BUG zammad-14: Mongo keeps the ticket of a create transaction that failed on a duplicate tag", async () => {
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
