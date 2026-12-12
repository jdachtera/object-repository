/**
 * Zammad on object-repository — the application's own data-layer operations, replayed on every engine
 * (in-memory reference, SQLite, IndexedDB, pg-mem, live Postgres, live MySQL 8, live Mongo).
 *
 * Each case ports one code path of Zammad (zammad/zammad @ dbc79b82a02c2b9000096b57fb1321af11228218; the
 * Ruby file and method are named above the case) against the models in models.ts and the system in
 * seed.ts, and is labelled the way docs/QUERY_SURFACE.md does:
 *
 *   SUPPORTED — expressible with the public API; `onEveryEngine` holds every engine to the reference, and
 *               where given, the reference is also held to what Zammad itself returns for the seed.
 *   GAP       — not expressible (or only with an unreasonable workaround). The test pins the workaround
 *               that does work on every engine; the comment says what is missing and what it costs.
 *
 * Bugs (expressible, but an engine or the reference is wrong) are reproduced in bugs.test.ts with
 * `it.fails`; where a case here steps around one, the comment names it (zammad-N).
 */
import { expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import {
  and,
  or,
  not,
  eq,
  neq,
  gt,
  lt,
  lte,
  inList,
  notInList,
  contains,
  isNull,
  isNotNull,
  startsWith,
  includesText
} from "../../expressions/builders.ts";
import { field } from "../../expressions/values.ts";
import { set, unset } from "../../repository/patch.ts";
import { text, integer, boolean, array, date } from "../../properties/factories.ts";
import { useEngines, onEveryEngine } from "../../testing/engines.testutil.ts";
import { defineZammadModels, defineTickets, nullableDate, type ZammadModels, type Access } from "./models.ts";
import {
  seedZammad,
  NOW,
  MIN,
  HOUR,
  DAY,
  at,
  OBJECT,
  OBJECT_NAMES,
  STATE,
  SENDER,
  ARTICLE_TYPE,
  USER,
  ROLE,
  GROUP
} from "./seed.ts";

const engines = useEngines("zm_");

/** One Zammad case on every engine; when `expected` is given the reference is also held to it. */
function zmCase(title: string, expected: unknown, scenario: (backend: Backend) => Promise<unknown>): void {
  onEveryEngine(engines, title, async (backend) => {
    const result = await scenario(backend);
    if (expected !== undefined) expect(result).toEqual(expected);
    return result;
  });
}

/** A fresh manager with every model defined — one Zammad process. */
async function open(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const m = defineZammadModels(orm);
  await orm.ready();
  return { orm, m };
}

/** A process on a seeded system. */
async function system(backend: Backend) {
  const opened = await open(backend);
  await seedZammad(opened.m);
  return opened;
}

const byNum = (a: number, b: number) => a - b;
/** Code-unit string order (the reference's); used where Postgres' collation would disagree (zammad-1). */
const byStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const ms = (d: Date | null | undefined): number | null => (d ? d.getTime() : null);

/** AUTO_INCREMENT stand-in: MAX(id) + 1 (the library allocates no ids). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function nextId(repo: { all(): { aggregate(build: (a: any) => any): Promise<any> } }): Promise<number> {
  const { top } = await repo.all().aggregate((a) => ({ top: a.max("id") }));
  return Number(top) + 1;
}

/** Ticket::State.by_category — the state ids whose state type is in the category (state_type eager-loaded). */
const CATEGORY: Record<string, string[]> = {
  open: ["new", "open", "pending reminder", "pending action"],
  work_on: ["new", "open"],
  pending_reminder: ["pending reminder"],
  pending_action: ["pending action"],
  merged: ["merged"]
};
async function stateIdsByCategory(m: ZammadModels, category: string): Promise<number[]> {
  // Zammad joins ticket_states → ticket_state_types; the relation filter `state_type.name` would be the
  // one-liner, but it crashes pg-mem (bugs.test.ts zammad-10) — the states table is tiny (Zammad caches
  // it), so it is read whole with the relation eager-loaded and filtered here.
  const states = await m.states.all().filter(eq("active", true)).list();
  return states.filter((s) => CATEGORY[category]!.includes(s.state_type?.name ?? "")).map((s) => s.id).sort(byNum);
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Ticket numbers — app/models/ticket/number/increment.rb, ticket/number.rb
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * Ticket::Number::Increment.generate:
 *   counter = Ticket::Counter.create_with(content: '0').find_or_create_by(generator: 'Increment')
 *   counter.with_lock { counter.update(content: counter.content.to_i.next.to_s) }
 * The counter is a *string* column advanced under a row lock (SELECT … FOR UPDATE).
 */
async function counterNext(m: ZammadModels): Promise<number> {
  // find_or_create_by → upsert on the unique generator (the key is in setOnInsert: see zammad-11)
  await m.counters.upsert(eq("generator", "Increment"), { setOnInsert: { generator: "Increment", content: "0" } });
  for (let attempt = 0; attempt < 50; attempt++) {
    // `select` re-reads the store (a `list()` could serve this manager's cached result — see zammad-12)
    const [row] = await m.counters.all().filter(eq("generator", "Increment")).select({ uuid: true, content: true });
    const next = String(Number(row!.content) + 1);
    // with_lock → compare-and-set on the string value; a lost race re-reads and retries
    if (await m.counters.patch(row!.uuid, { content: next }, { where: eq("content", row!.content) })) return Number(next);
  }
  throw new Error("counter contention");
}

/** Increment.generate's formatting: system_id + zero padding to min_size + counter (no checksum). */
function formatNumber(counter: number, systemId = "31", minSize = 5): string {
  const tail = String(counter);
  const padding = Math.min(99, Math.max(0, minSize - systemId.length - tail.length));
  return systemId + "0".repeat(padding) + tail;
}

/** Ticket::Number.generate: 49_999.times { number = adapter.generate; return number if !Ticket.exists?(number:) } */
async function generateNumber(m: ZammadModels): Promise<string> {
  for (let i = 0; i < 49_999; i++) {
    const number = formatNumber(await counterNext(m));
    if ((await m.tickets.all().filter(eq("number", number)).count()) === 0) return number;
  }
  throw new Error("The new ticket number could not be generated.");
}

// GAP — no row lock (`with_lock` / SELECT … FOR UPDATE) and no atomic increment-and-return; the counter
// being a string column rules out `inc()` even where it is atomic. Workaround pinned: a compare-and-set
// conditional patch on the string + retry. Two "processes" (two managers) that both read the counter
// before either writes: the first CAS wins, the second finds the guard failed and retries — on every
// engine. The guard is atomic only where the backend has `patchMany` (SQL, SQLite, Mongo); on the
// in-memory reference and IndexedDB it is read-then-write (documented), so truly concurrent callers can
// both win there — pinned by the next case.
zmCase(
  "GAP Ticket::Number::Increment.generate: string counter under with_lock → CAS retry; Ticket.exists? skip; unique number",
  {
    numbers: ["31010", "31012", "31013", "31014"],
    counter: "14",
    duplicateRejected: true,
    race: { aWon: true, bFirstTry: false, bRetry: "31016" }
  },
  async (backend) => {
    const { m } = await system(backend);
    // the seeded system already handed out 31001…31009
    await m.counters.upsert(eq("generator", "Increment"), { setOnInsert: { generator: "Increment", content: "9" } });
    // an imported ticket already holds 31011: generate skips it (Ticket.exists?)
    m.tickets.save(m.tickets.createInstance({ uuid: "50", id: 50, number: "31011", title: "imported", group_id: GROUP.Users, state_id: STATE.closed, priority_id: 2, owner_id: USER.system, customer_id: USER.nicole, created_at: at(0), updated_at: at(0) }));
    await m.tickets.persist();
    const numbers: string[] = [];
    numbers.push(await generateNumber(m), await generateNumber(m), await generateNumber(m), await generateNumber(m));
    const [counter] = await m.counters.all().select({ content: true });

    // add_index :tickets, [:number], unique: true
    let duplicateRejected = false;
    try {
      m.tickets.save(m.tickets.createInstance({ uuid: "51", id: 51, number: "31001", title: "dup", group_id: GROUP.Users, state_id: STATE.new, priority_id: 2, owner_id: USER.system, customer_id: USER.nicole, created_at: at(0), updated_at: at(0) }));
      await m.tickets.persist();
    } catch {
      duplicateRejected = true;
    }

    // two Zammad processes (a web worker and the scheduler), each on its own manager, read "14" …
    const a = await open(backend);
    const b = await open(backend);
    const [seenA] = await a.m.counters.all().filter(eq("generator", "Increment")).select({ uuid: true, content: true });
    const [seenB] = await b.m.counters.all().filter(eq("generator", "Increment")).select({ uuid: true, content: true });
    // … A commits first; B's guard no longer holds, so B re-reads and takes the next value
    const aWon = (await a.m.counters.patch(seenA!.uuid, { content: "15" }, { where: eq("content", seenA!.content) })) !== null;
    const bFirstTry = (await b.m.counters.patch(seenB!.uuid, { content: "15" }, { where: eq("content", seenB!.content) })) !== null;
    const bRetry = formatNumber(await counterNext(b.m));
    return { numbers, counter: counter!.content, duplicateRejected, race: { aWon, bFirstTry, bRetry } };
  }
);

// GAP (pinned on the reference only: the result is engine-dependent by design) — without `patchMany`
// the conditional patch is read-then-write, so two *concurrent* CAS calls through two managers both
// "win" on the in-memory store: two tickets would get the same number (and the second create then fails
// on the unique index). SQL/SQLite/Mongo run guard + write as one statement and hand out 15 and 16.
it("SUPPORTED (was a GAP) Ticket::Number concurrency: the in-memory CAS is atomic (two processes get 31015 and 31016)", async () => {
  const backend = engines.reference();
  const { m } = await open(backend);
  await m.counters.upsert(eq("generator", "Increment"), { setOnInsert: { generator: "Increment", content: "14" } });
  const a = await open(backend);
  const b = await open(backend);
  const raced = (await Promise.all([counterNext(a.m), counterNext(b.m)])).map((n) => formatNumber(n));
  expect(raced.sort()).toEqual(["31015", "31016"]);
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Ticket + first article as one unit — TicketsController#create, Ticket::Article, Tag.tag_update,
// History (HasHistory), Ticket#compute_articles_count
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED — the whole create (ticket, first article, history row, tag items + tags, article_count) in
// one `orm.transaction`; a failure inside the callback (an article without a body — Zammad's
// `null: false`) leaves nothing behind on every engine. Ids are allocated before the transaction: on a
// non-transactional backend the reads inside it do not see its own queued writes.
zmCase(
  "SUPPORTED TicketsController#create: ticket + article + history + tags in one transaction (and rollback)",
  {
    ticket: { number: "31010", title: "Neue Störung 🚨", state_id: STATE.new, article_count: 1, owner_id: USER.system },
    articles: [[100, SENDER.Customer, ARTICLE_TYPE.web, false]],
    tags: ["Störung", "urgent"],
    history: [["created", "Ticket", 10]],
    failed: { error: true, tickets: 0, articles: 0, items: 0 }
  },
  async (backend) => {
    const { orm, m } = await system(backend);
    await m.counters.upsert(eq("generator", "Increment"), { setOnInsert: { generator: "Increment", content: "9" } });
    m.historyTypes.save(m.historyTypes.createInstance({ uuid: "1", id: 1, name: "created" }));
    m.historyObjects.save(m.historyObjects.createInstance({ uuid: "1", id: 1, name: "Ticket" }));
    await m.historyTypes.persist();

    async function createTicket(id: number, title: string, body: string | undefined, tagNames: string[]) {
      const number = await generateNumber(m);
      const articleId = 100 + (id - 10);
      // Tag::Item.lookup_by_name_and_create, resolved before the unit of work
      const known = await m.tagItems.all().filter(inList("name", tagNames)).list();
      let itemId = await nextId(m.tagItems);
      let tagId = await nextId(m.tags);
      const historyId = await nextId(m.histories);
      await orm.transaction(async (tx) => {
        const tickets = tx.repository<typeof m.tickets>("zm_tickets");
        const articles = tx.repository<typeof m.articles>("zm_ticket_articles");
        const items = tx.repository<typeof m.tagItems>("zm_tag_items");
        const tags = tx.repository<typeof m.tags>("zm_tags");
        const histories = tx.repository<typeof m.histories>("zm_histories");
        tickets.save(tickets.createInstance({ uuid: String(id), id, number, title, group_id: GROUP.Users, state_id: STATE.new, priority_id: 2, owner_id: USER.system, customer_id: USER.nicole, organization_id: 1, article_count: 1, created_at: at(0), updated_at: at(0), created_by_id: USER.nicole, updated_by_id: USER.nicole }));
        articles.save(articles.createInstance({ uuid: String(articleId), id: articleId, ticket_id: id, type_id: ARTICLE_TYPE.web, sender_id: SENDER.Customer, from: "Nicole Braun <nicole.braun@zammad.org>", subject: title, body: body as string, created_at: at(0), updated_at: at(0), created_by_id: USER.nicole }));
        for (const name of tagNames) {
          let item = known.find((k) => k.name === name);
          if (!item) {
            item = items.createInstance({ uuid: String(itemId), id: itemId, name, name_downcase: name.toLowerCase() });
            items.save(item);
            itemId++;
          }
          tags.save(tags.createInstance({ uuid: String(tagId), id: tagId++, tag_item_id: item.id, tag_object_id: 1, o_id: id, created_by_id: USER.nicole, created_at: at(0) }));
        }
        histories.save(histories.createInstance({ uuid: String(historyId), id: historyId, history_type_id: 1, history_object_id: 1, o_id: id, created_by_id: USER.nicole, created_at: at(0) }));
      });
    }

    await createTicket(10, "Neue Störung 🚨", "Seit heute früh geht nichts mehr.", ["Störung", "urgent"]);
    let error = false;
    try {
      await createTicket(11, "Broken", undefined, ["never-created"]);
    } catch {
      error = true;
    }

    const ticket = (await m.tickets.get("10"))!;
    const articles = await m.articles.all().filter(eq("ticket_id", 10)).sort("id").list();
    const tagRows = await m.tags.all().filter(and(eq("tag_object_id", 1), eq("o_id", 10))).sort("id").list();
    const itemNames = new Map((await m.tagItems.all().filter(inList("id", tagRows.map((t) => t.tag_item_id))).list()).map((i) => [i.id, i.name]));
    const history = await m.histories.all().filter(eq("o_id", 10)).list();
    return {
      ticket: { number: ticket.number, title: ticket.title, state_id: ticket.state_id, article_count: ticket.article_count, owner_id: ticket.owner_id },
      articles: articles.map((a) => [a.id, a.sender_id, a.type_id, a.internal]),
      tags: tagRows.map((t) => itemNames.get(t.tag_item_id)),
      history: history.map((h) => ["created", "Ticket", h.o_id]),
      failed: {
        error,
        tickets: await m.tickets.all().filter(eq("id", 11)).count(),
        articles: await m.articles.all().filter(eq("ticket_id", 11)).count(),
        items: await m.tagItems.all().filter(eq("name", "never-created")).count()
      }
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Articles — app/models/ticket.rb (has_many :articles, reorder(:created_at, :id)),
// ticket/article.rb (last_customer_agent_article, non_system, without_system_notifications),
// TicketPolicy / Ticket::ArticlePolicy (customers never see internal articles), Ticket#get_references
// ═════════════════════════════════════════════════════════════════════════════════════════════════

async function seedThread(m: ZammadModels) {
  const t0 = -3 * HOUR;
  const rows: Array<[number, number, number, number, boolean, Record<string, unknown> | undefined, string]> = [
    // id, offset, sender, type, internal, preferences, message_id
    [200, t0, SENDER.Customer, ARTICLE_TYPE.email, false, undefined, "<cust-1@example.org>"],
    [201, t0 + MIN, SENDER.System, ARTICLE_TYPE.note, false, { delivery_message: true, notification: true }, ""],
    [202, t0 + 2 * MIN, SENDER.Agent, ARTICLE_TYPE.email, false, { send_auto_response: false }, "<agent-1@zammad.example>"],
    [203, t0 + 2 * MIN, SENDER.Agent, ARTICLE_TYPE.note, true, {}, ""], // same created_at as 202
    [204, t0 + 3 * MIN, SENDER.System, ARTICLE_TYPE.email, false, undefined, "<auto-reply@zammad.example>"],
    [205, t0 + 3 * MIN, SENDER.Customer, ARTICLE_TYPE.web, false, {}, ""] // same created_at as 204
  ];
  for (const [id, offset, sender, type, internal, preferences, messageId] of rows) {
    m.articles.save(
      m.articles.createInstance({
        uuid: String(id),
        id,
        ticket_id: 1,
        sender_id: sender,
        type_id: type,
        internal,
        body: `article ${id}`,
        ...(preferences ? { preferences } : {}),
        ...(messageId ? { message_id: messageId } : {}),
        ...(id === 202 ? { in_reply_to: "<cust-1@example.org>" } : {}),
        created_at: at(offset),
        updated_at: at(offset)
      })
    );
  }
  await m.articles.persist();
}

// SUPPORTED — ordered has_many with created_at ties (the port adds `id` as the tiebreaker Zammad's
// reorder(:created_at, :id) has), "last customer/agent article" (NOT IN + ORDER BY … DESC LIMIT 1),
// the system-sender exclusions — including `preferences NOT LIKE '%delivery_message%'` on a serialized
// text column, with NULL preferences — and the customer's view without internal articles.
zmCase(
  "SUPPORTED Ticket#articles, last_customer_agent_article, non_system, without_system_notifications, customer view",
  {
    thread: [200, 201, 202, 203, 204, 205],
    lastCustomerAgent: 205,
    nonSystemCount: 4,
    withoutSystemNotifications: [200, 202, 203, 205],
    customerView: [200, 201, 202, 204, 205],
    references: ["<auto-reply@zammad.example>", "<agent-1@zammad.example>", "<cust-1@example.org>"]
  },
  async (backend) => {
    const { m } = await system(backend);
    await seedThread(m);
    const thread = await m.articles.all().filter(eq("ticket_id", 1)).sort("created_at").sort("id").list();
    // Ticket::Article.where('ticket_id = ? AND sender_id NOT IN (?)', id, system).reorder(created_at: :desc).first
    const [last] = await m.articles.all().filter(and(eq("ticket_id", 1), notInList("sender_id", [SENDER.System]))).sort("created_at", true).sort("id", true).slice(0, 1).list();
    const nonSystemCount = await m.articles.all().filter(and(eq("ticket_id", 1), neq("sender_id", SENDER.System))).count();
    // where('sender_id != ? OR (type_id = ? AND (preferences IS NULL OR preferences NOT LIKE ?))', system, note, '%delivery_message%')
    const withoutSystem = await m.articles
      .all()
      .filter(
        and(
          eq("ticket_id", 1),
          or(neq("sender_id", SENDER.System), and(eq("type_id", ARTICLE_TYPE.note), or(isNull("preferences"), not(includesText("preferences", "delivery_message")))))
        )
      )
      .sort("id")
      .list();
    const customerView = await m.articles.all().filter(and(eq("ticket_id", 1), eq("internal", false))).sort("created_at").sort("id").list();
    // Ticket#get_references: select('in_reply_to, message_id').where(ticket_id: id).reorder(id: :desc)
    const refs = await m.articles.all().filter(and(eq("ticket_id", 1), isNotNull("message_id"))).sort("id", true).select({ message_id: true });
    return {
      thread: thread.map((a) => a.id),
      lastCustomerAgent: last!.id,
      nonSystemCount,
      withoutSystemNotifications: withoutSystem.map((a) => a.id),
      customerView: customerView.map((a) => a.id),
      references: refs.map((r) => r.message_id)
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Scheduler jobs — app/models/ticket.rb: process_pending, process_escalation, process_auto_unassign;
// lib/escalation.rb (assign_reset)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED — Ticket::State.by_category through the state_type relation; process_pending: tickets in a
// "pending action" state whose pending_time has passed move to the state's next_state_id (a `patchWhere`
// per state, with a `date()` set through the codec); due "pending reminder" tickets are listed for the
// reminder notification.
zmCase(
  "SUPPORTED Ticket::State.by_category + Ticket.process_pending (pending action → next state, reminders due)",
  {
    open: [STATE.new, STATE.open, STATE.pendingReminder, STATE.pendingClose],
    workOn: [STATE.new, STATE.open],
    moved: 1,
    after: [[4, STATE.pendingReminder], [5, STATE.closed]],
    updatedBy: [[5, USER.system, NOW]],
    reminders: [4]
  },
  async (backend) => {
    const { m } = await system(backend);
    const open = await stateIdsByCategory(m, "open");
    const workOn = await stateIdsByCategory(m, "work_on");
    // Ticket::State.where(state_type_id: pending_action).where.not(next_state_id: nil)
    const actionIds = await stateIdsByCategory(m, "pending_action");
    const actionStates = await m.states.all().filter(and(inList("id", actionIds), isNotNull("next_state_id"))).list();
    let moved = 0;
    for (const state of actionStates) {
      // where(state_id: next_state_map.keys, pending_time: ..Time.current) → state_id = next_state_map[state_id]
      moved += await m.tickets.patchWhere(and(eq("state_id", state.id), lte("pending_time", NOW)), {
        state_id: state.next_state_id!,
        updated_by_id: USER.system,
        updated_at: new Date(NOW)
      });
    }
    const reminderIds = await stateIdsByCategory(m, "pending_reminder");
    const reminders = await m.tickets.all().filter(and(inList("state_id", reminderIds), lte("pending_time", NOW))).sort("id").list();
    const after = await m.tickets.all().filter(inList("id", [4, 5])).sort("id").list();
    const updated = await m.tickets.all().filter(eq("updated_by_id", USER.system)).list();
    return {
      open,
      workOn,
      moved,
      after: after.map((t) => [t.id, t.state_id]),
      updatedBy: updated.map((t) => [t.id, t.updated_by_id, ms(t.updated_at)]),
      reminders: reminders.map((t) => t.id)
    };
  }
);

// GAP — nullable scalars. Zammad's escalation timestamps are `null: true` and Escalation#assign_reset sets
// four of them to nil; `process_escalation` reads `where(escalation_at: ..15.minutes.from_now)` (NULLs
// never match). No factory takes a `nullable` option and `date()` rejects null (pinned below: a patch
// to null throws on every engine). Workaround pinned: the exported `ScalarProperty` class with a
// null-tolerant epoch codec and the internal `"date"` type tag (models.ts `nullableDate`) — null
// round-trips, `isNull` / `lte` push down, and the model type is `Date | null`.
zmCase(
  "GAP Ticket.process_escalation + Escalation#assign_reset: nullable timestamps (date() can't hold null)",
  {
    due: [[1, "escalation"], [2, "warning"]],
    reset: { escalation_at: null, first_response_escalation_at: null },
    unescalated: [1, 3, 4, 5, 6, 7, 8, 9],
    dateRejectsNull: true,
    unsetWorks: true
  },
  async (backend) => {
    const { m } = await system(backend);
    // where(escalation_at: ..15.minutes.from_now).find_each — escalation vs escalation_warning
    // Read now: the instances are the records' own, which the patch below brings up to date.
    const due = (await m.tickets.all().filter(lte("escalation_at", NOW + 15 * MIN)).sort("escalation_at").sort("id").list()).map((t) => [
      t.id,
      t.escalation_at!.getTime() < NOW ? "escalation" : "warning"
    ]);
    // the ticket is answered and closed: assign_reset nulls every escalation timestamp
    await m.tickets.patch("1", { escalation_at: null, first_response_escalation_at: null, update_escalation_at: null, close_escalation_at: null, state_id: STATE.closed });
    const one = (await m.tickets.get("1"))!;
    // ticket 2 escalates in 10 minutes and stays; ticket 3, 7 escalate later than the window
    const unescalated = await m.tickets.all().filter(or(isNull("escalation_at"), gt("escalation_at", NOW + 15 * MIN))).sort("id").list();

    // the boundary: a plain date() column cannot be set to null …
    let dateRejectsNull = false;
    try {
      await m.tickets.patch("2", { created_at: null as unknown as Date });
    } catch {
      dateRejectsNull = true;
    }
    // … only removed (absent), which reads back as `undefined`, not `null`
    const probe = new RepositoryManager({ backend }).define({ name: "zm_escalation_probe", properties: { at: date(), nullable: nullableDate() } });
    probe.save(probe.createInstance({ uuid: "p", at: new Date(NOW), nullable: null }));
    await probe.persist();
    await probe.patch("p", { at: unset() });
    const unsetWorks = (await probe.all().filter(and(isNull("at"), isNull("nullable"))).count()) === 1;
    return {
      due,
      reset: { escalation_at: one.escalation_at ?? null, first_response_escalation_at: one.first_response_escalation_at ?? null },
      unescalated: unescalated.map((t) => t.id).filter((id) => id !== 2),
      dateRejectsNull,
      unsetWorks
    };
  }
);

// SUPPORTED — process_auto_unassign: active groups with `assignment_timeout IS NOT NULL AND != 0`, then
// tickets in a work_on state, `owner_id != 1`, in the group, `last_owner_update_at IS NOT NULL`, LIMIT 600;
// the minutes since the last assignment are compared in the app (as Zammad does).
zmCase(
  "SUPPORTED Ticket.process_auto_unassign (nullable timeout, != , IS NOT NULL, LIMIT, elapsed minutes in app)",
  { groups: [GROUP.Support], unassigned: [3], owners: [[3, USER.system], [9, USER.agent1]] },
  async (backend) => {
    const { m } = await system(backend);
    const workOn = await stateIdsByCategory(m, "work_on");
    const groups = await m.groups.all().filter(and(eq("active", true), isNotNull("assignment_timeout"), neq("assignment_timeout", 0))).sort("id").list();
    const unassigned: number[] = [];
    for (const group of groups) {
      const candidates = await m.tickets
        .all()
        .filter(and(inList("state_id", workOn), neq("owner_id", USER.system), eq("group_id", group.id), isNotNull("last_owner_update_at")))
        .sort("id")
        .slice(0, 600)
        .list();
      for (const ticket of candidates) {
        if ((NOW - ticket.last_owner_update_at!.getTime()) / 60_000 <= group.assignment_timeout!) continue;
        await m.tickets.patch(ticket.uuid, { owner_id: USER.system, updated_by_id: USER.system, updated_at: new Date(NOW) });
        unassigned.push(ticket.id);
      }
    }
    const owners = await m.tickets.all().filter(inList("id", [3, 9])).sort("id").list();
    return { groups: groups.map((g) => g.id), unassigned, owners: owners.map((t) => [t.id, t.owner_id]) };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Group access — app/models/concerns/has_groups.rb (group_ids_access, group_names_access_map),
// user/permissions.rb, role.rb (with_permissions, permission_ids_by_name), permission.rb (with_parents)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/** Permission.with_parents("ticket.agent") → ["ticket", "ticket.agent"]. */
const withParents = (name: string): string[] => name.split(".").map((_, i, parts) => parts.slice(0, i + 1).join("."));

/** User#permissions?(name): an active role holding an active permission named `name` or one of its parents. */
async function hasPermission(m: ZammadModels, userId: number, name: string): Promise<boolean> {
  const user = await m.users.get(String(userId));
  if (!user?.active) return false;
  const wanted = withParents(name);
  return user.roles.some((r) => r.active && r.permissions.some((p) => p.active && wanted.includes(p.name)));
}

/** HasGroups#group_ids_access: direct groups_users rows ∪ roles_groups of active roles, active groups only. */
async function groupIdsAccess(m: ZammadModels, userId: number, access: Access | Access[]): Promise<number[]> {
  const user = await m.users.get(String(userId));
  if (!user?.active) return [];
  if (!(await hasPermission(m, userId, "ticket.agent"))) return [];
  const wanted = [...new Set([...(Array.isArray(access) ? access : [access]), "full"])];
  const direct = await m.userGroups.all().filter(and(eq("user_id", userId), inList("access", wanted))).list();
  const roleIds = user.roles.filter((r) => r.active).map((r) => r.id);
  const viaRoles = roleIds.length ? await m.roleGroups.all().filter(and(inList("role_id", roleIds), inList("access", wanted))).list() : [];
  const candidate = [...new Set([...direct, ...viaRoles].map((row) => row.group_id))];
  if (candidate.length === 0) return [];
  const active = await m.groups.all().filter(and(inList("id", candidate), eq("active", true))).list();
  return active.map((g) => g.id).sort(byNum);
}

// SUPPORTED — the join table with a payload (`groups_users.access`), `| [:full]`, the union with
// `roles_groups` of *active* roles, `groups.active = true`, and the ticket.agent permission gate
// (users → roles → permissions, with Permission.with_parents). Also group_names_access_map.
zmCase(
  "SUPPORTED HasGroups#group_ids_access / group_names_access_map (join payload, role union, active flags)",
  {
    agent1Read: [GROUP.Users, GROUP.Sales, GROUP.Support, GROUP.Support2nd],
    agent1Change: [GROUP.Users, GROUP.Support],
    agent1Overview: [GROUP.Users, GROUP.Support],
    agent2Overview: [GROUP.Support],
    agent2Change: [GROUP.SalesEmea],
    retired: [],
    customer: [],
    agent1Map: [["Sales", ["read"]], ["Support", ["full"]], ["Users", ["full"]]]
  },
  async (backend) => {
    const { m } = await system(backend);
    // group_names_access_map: groups.access.where(active: true).pluck(:name, :access) — direct rows only
    const rows = await m.userGroups.all().filter(eq("user_id", USER.agent1)).list();
    const activeGroups = new Map((await m.groups.all().filter(and(inList("id", rows.map((r) => r.group_id)), eq("active", true))).list()).map((g) => [g.id, g.name]));
    const map = new Map<string, string[]>();
    for (const row of rows) {
      const name = activeGroups.get(row.group_id);
      if (name) map.set(name, [...(map.get(name) ?? []), row.access].sort(byStr));
    }
    return {
      agent1Read: await groupIdsAccess(m, USER.agent1, "read"),
      agent1Change: await groupIdsAccess(m, USER.agent1, "change"),
      agent1Overview: await groupIdsAccess(m, USER.agent1, "overview"),
      agent2Overview: await groupIdsAccess(m, USER.agent2, "overview"),
      agent2Change: await groupIdsAccess(m, USER.agent2, "change"),
      retired: await groupIdsAccess(m, USER.retired, "read"),
      customer: await groupIdsAccess(m, USER.nicole, "read"),
      agent1Map: [...map.entries()].sort((a, b) => byStr(a[0], b[0]))
    };
  }
);

// SUPPORTED — User.with_permissions('ticket.agent') (Role.with_permissions + joins(:roles_users)), and
// User#permissions_with_child_elements (`name = ? OR name LIKE 'x.%'` — a dotted-name hierarchy).
// Roles ↔ permissions and users ↔ roles are `relationToMany`; filtering through them (`contains` of the
// related uuids, which the library also produces for a dotted `roles.permissions.name` path) runs on
// every engine. The two-hop dotted path matches a user through *any* role, so it cannot express
// Zammad's `roles.active = true` on the same role — the port resolves the roles first (semi-join).
zmCase(
  "SUPPORTED User.with_permissions + permissions_with_child_elements (two many-to-many hops, name-prefix hierarchy)",
  {
    roles: [ROLE.Agent],
    agents: [USER.admin, USER.agent1, USER.agent2],
    dottedTwoHop: [USER.admin, USER.agent1, USER.agent2, USER.retired],
    adminChildren: ["admin", "admin.group", "ticket.agent", "user_preferences", "user_preferences.notifications"]
  },
  async (backend) => {
    const { m } = await system(backend);
    // Role.permission_ids_by_name → Permission.with_parents; Role.with_permissions (active role, active permission)
    const permissions = await m.permissions.all().filter(and(inList("name", withParents("ticket.agent")), eq("active", true))).list();
    const roles = await m.roles
      .all()
      .filter(and(eq("active", true), or(...permissions.map((p) => contains("permissions", p.uuid)))))
      .sort("id")
      .list();
    // User.with_permissions: joins(:roles_users).where(users: { active: true }, roles_users: { role_id: }).distinct.reorder(:id)
    const agents = await m.users
      .all()
      .filter(and(eq("active", true), or(...roles.map((r) => contains("roles", r.uuid)))))
      .sort("id")
      .list();
    // the relation-path one-liner (no active filters: they'd apply to *some* role, not the same one)
    const dotted = await m.users.all().filter(eq("roles.permissions.name", "ticket.agent")).sort("id").list();
    // permissions_with_child_elements for the admin: own permission names, each as `= name OR LIKE 'name.%'`
    const admin = (await m.users.get(String(USER.admin)))!;
    const own = [...new Set(admin.roles.filter((r) => r.active).flatMap((r) => r.permissions.filter((p) => p.active).map((p) => p.name)))];
    const children = await m.permissions
      .all()
      .filter(and(eq("active", true), or(...own.flatMap((name) => [eq("name", name), startsWith("name", `${name}.`)]))))
      .list();
    return {
      roles: roles.map((r) => r.id),
      agents: agents.map((u) => u.id),
      dottedTwoHop: dotted.map((u) => u.id),
      adminChildren: children.map((p) => p.name).sort(byStr)
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Overviews — app/models/ticket/overviews.rb (index, _index_tickets, _db_query_params),
// lib/selector/sql.rb ('is' / 'is not' with pre_condition current_user.id)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED — an overview: the selector condition (state in the open category, owner = current user, or
// group in the user's overview groups), `ORDER BY [group_by,] order_by direction LIMIT
// ui_ticket_overview_ticket_limit`, the overview count, and a keyset walk of the same order with ties
// (tickets 2/3, 4/5 and 6/7/9 share created_at — Zammad adds no tiebreaker; the port adds `id`, and
// `page()` appends uuid). Zammad's 'is not' → `(col IS NULL OR col NOT IN (…))` is `notInList`.
zmCase(
  "SUPPORTED Ticket::Overviews.index: selector + ORDER BY group_by, order_by + LIMIT + count; keyset pages over ties",
  {
    myTickets: { count: 2, tickets: [1, 3] },
    open: { count: 5, tickets: [9, 7, 4] },
    grouped: [[STATE.new, 7], [STATE.open, 1], [STATE.open, 3], [STATE.open, 9], [STATE.pendingReminder, 4]],
    pages: [[1, 2], [3, 4], [5, 6], [7, 9], [8]],
    assigned: [1, 3, 4, 5, 6, 8, 9]
  },
  async (backend) => {
    const { m } = await system(backend);
    const open = await stateIdsByCategory(m, "open");
    const overviewGroups = await groupIdsAccess(m, USER.agent1, "overview");
    const limit = 3; // Setting ui_ticket_overview_ticket_limit (2000 in production)

    // "My Assigned Tickets": state in open, owner_id = current_user.id; order created_at ASC
    const mine = m.tickets.all().filter(and(inList("state_id", open), eq("owner_id", USER.agent1), inList("group_id", overviewGroups)));
    // "Open Tickets": state in open, group within the user's overview groups; order created_at DESC
    const openOverview = m.tickets.all().filter(and(inList("state_id", open), inList("group_id", [...overviewGroups, GROUP.Support2nd])));
    // group_by state: ORDER BY tickets.state_id, tickets.created_at
    const grouped = await openOverview.sort("state_id").sort("created_at").sort("id").list();
    // keyset pages through every ticket by created_at (ties resolved by uuid)
    const pages: number[][] = [];
    let page = await m.tickets.all().sort("created_at").page({ limit: 2 });
    pages.push(page.items.map((t) => t.id));
    while (page.hasMore) {
      page = await m.tickets.all().sort("created_at").page({ limit: 2, after: page.nextCursor });
      pages.push(page.items.map((t) => t.id));
    }
    // 'is not' owner_id [1] → (owner_id IS NULL OR owner_id NOT IN (1)) — notInList's own semantics. (The
    // `''` variant, `owner_id IS NOT NULL AND owner_id NOT IN (1)`, returns nothing on pg-mem: zammad-13.)
    const assigned = await m.tickets.all().filter(notInList("owner_id", [USER.system])).sort("id").list();
    return {
      myTickets: { count: await mine.count(), tickets: (await mine.sort("created_at").sort("id").slice(0, limit).list()).map((t) => t.id) },
      open: { count: await openOverview.count(), tickets: (await openOverview.sort("created_at", true).sort("id", true).slice(0, limit).list()).map((t) => t.id) },
      grouped: grouped.map((t) => [t.state_id, t.id]),
      pages,
      assigned: assigned.map((t) => t.id)
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// The group tree — app/models/group.rb (guess_name_last_and_parent, all_parents, all_children,
// check_parent_not_in_subtree, check_max_depth, update_path, update_path_children),
// concerns/has_recursive_cte_query.rb
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/** Group#all_parents — nearest first, cycle-guarded, bounded (Zammad: one recursive CTE; here one query per level). */
async function allParents(m: ZammadModels, groupId: number): Promise<Array<{ id: number; name_last: string }>> {
  const out: Array<{ id: number; name_last: string }> = [];
  const seen = new Set([groupId]);
  let current = await m.groups.all().filter(eq("id", groupId)).list();
  while (current[0]?.parent_id !== undefined && out.length < 99) {
    const parentId: number = current[0].parent_id;
    if (seen.has(parentId)) break;
    seen.add(parentId);
    current = await m.groups.all().filter(eq("id", parentId)).list();
    if (current[0]) out.push({ id: current[0].id, name_last: current[0].name_last });
  }
  return out;
}

/** Group#all_children with the CTE's depth column — breadth-first, one `parent_id IN (…)` per level. */
async function allChildren(m: ZammadModels, groupId: number): Promise<Array<{ id: number; depth: number }>> {
  const out: Array<{ id: number; depth: number }> = [];
  const seen = new Set([groupId]);
  let frontier = [groupId];
  for (let depth = 1; frontier.length && depth <= 99; depth++) {
    const level = await m.groups.all().filter(inList("parent_id", frontier)).sort("id").list();
    frontier = level.map((g) => g.id).filter((id) => !seen.has(id));
    for (const id of frontier) {
      seen.add(id);
      out.push({ id, depth });
    }
  }
  return out;
}

/** Group#path / update_path: the names of the ancestors, root first, joined with '::'. */
async function groupPath(m: ZammadModels, parentId: number | undefined, nameLast: string): Promise<string> {
  if (parentId === undefined) return nameLast;
  const parents = await allParents(m, parentId);
  const [parent] = await m.groups.all().filter(eq("id", parentId)).list();
  return [...parents.reverse().map((p) => p.name_last), parent!.name_last, nameLast].join("::");
}

const MAX_DEPTH = 10;

/** Group save with Zammad's validations: subtree check, depth checks, path rewrite of every descendant. */
async function moveGroup(m: ZammadModels, orm: RepositoryManager, groupId: number, newParentId: number): Promise<string> {
  const [group] = await m.groups.all().filter(eq("id", groupId)).list();
  if (newParentId === groupId) return "This group cannot be moved into itself.";
  const children = await allChildren(m, groupId);
  if (children.some((c) => c.id === newParentId)) return "This group cannot be moved into one of its children.";
  const newDepth = (await allParents(m, newParentId)).length + 1;
  if (newDepth >= MAX_DEPTH) return "This group exceeds the allowed nesting depth.";
  const deepest = Math.max(0, ...children.map((c) => c.depth));
  if (newDepth + deepest >= MAX_DEPTH) return "This group's children would exceed the allowed nesting depth.";
  // before_save :update_path + after_save :update_path_children, as one unit
  const ordered = [group!, ...(await m.groups.all().filter(inList("id", children.map((c) => c.id))).list())];
  const depthOf = new Map(children.map((c) => [c.id, c.depth]));
  ordered.sort((x, y) => (depthOf.get(x.id) ?? 0) - (depthOf.get(y.id) ?? 0));
  const names = new Map<number, string>();
  names.set(groupId, `${await groupPath(m, newParentId, group!.name_last)}`);
  for (const g of ordered.slice(1)) names.set(g.id, `${names.get(g.parent_id!)}::${g.name_last}`);
  await orm.transaction(async (tx) => {
    const groups = tx.repository<typeof m.groups>("zm_groups");
    for (const g of ordered) {
      const name = names.get(g.id)!;
      groups.save({ ...g, ...(g.id === groupId ? { parent_id: newParentId } : {}), name, name_lower: name.toLowerCase() });
    }
  });
  return "ok";
}

// SUPPORTED — a parent_id tree whose `name` is the materialized path. Create by path name
// (guess_name_last_and_parent), ancestors and descendants with depth (Zammad: a recursive CTE; here
// one query per level, ≤ 10 levels), the cycle check, the depth limit, and a move that rewrites every
// descendant's path in one transaction. The case-insensitive `LOWER(name)` unique key is the shadow
// column (see the GAP below).
zmCase(
  "SUPPORTED Group tree: create by path, all_parents, all_children(depth), move + path rewrite, cycle and depth checks",
  {
    created: { id: 8, parent_id: GROUP.SalesEmea, name_last: "Nordics" },
    parents: ["EMEA", "Sales"],
    children: [[GROUP.SalesEmea, 1], [GROUP.SalesDach, 2], [8, 2]],
    move: "ok",
    paths: [
      [GROUP.Sales, "Sales"],
      [GROUP.SalesEmea, "Support::EMEA"],
      [GROUP.SalesDach, "Support::EMEA::DACH"],
      [GROUP.Support, "Support"],
      [8, "Support::EMEA::Nordics"]
    ],
    intoChild: "This group cannot be moved into one of its children.",
    intoSelf: "This group cannot be moved into itself.",
    tooDeep: "This group's children would exceed the allowed nesting depth.",
    lookupLower: [GROUP.SalesDach]
  },
  async (backend) => {
    const { orm, m } = await system(backend);
    // Group.create(name: 'Sales::EMEA::Nordics') → name_last + parent from the path
    const name = "Sales::EMEA::Nordics";
    const split = name.split("::");
    const [parent] = await m.groups.all().filter(eq("name", split.slice(0, -1).join("::"))).list();
    const id = await nextId(m.groups);
    m.groups.save(m.groups.createInstance({ uuid: String(id), id, name, name_lower: name.toLowerCase(), name_last: split.at(-1)!, parent_id: parent!.id, created_at: at(0) }));
    await m.groups.persist();
    const created = (await m.groups.get(String(id)))!;

    const parents = await allParents(m, GROUP.SalesDach);
    const children = await allChildren(m, GROUP.Sales);
    const move = await moveGroup(m, orm, GROUP.SalesEmea, GROUP.Support);
    const paths = await m.groups.all().filter(inList("id", [GROUP.Sales, GROUP.SalesEmea, GROUP.SalesDach, GROUP.Support, 8])).sort("id").list();
    const intoChild = await moveGroup(m, orm, GROUP.Support, GROUP.SalesDach);
    const intoSelf = await moveGroup(m, orm, GROUP.Support, GROUP.Support);
    // a chain 8 levels deep under Users; moving Support (2 levels below it) beneath it breaks the limit
    let chainParent: number = GROUP.Users;
    for (let level = 0; level < 7; level++) {
      const cid = 20 + level;
      const cname = await groupPath(m, chainParent, `L${level}`);
      m.groups.save(m.groups.createInstance({ uuid: String(cid), id: cid, name: cname, name_lower: cname.toLowerCase(), name_last: `L${level}`, parent_id: chainParent, created_at: at(0) }));
      await m.groups.persist();
      chainParent = cid;
    }
    const tooDeep = await moveGroup(m, orm, GROUP.Support, chainParent);
    // a lookup the way LOWER(name) = LOWER(?) would do it
    const lookupLower = await m.groups.all().filter(eq("name_lower", "SUPPORT::emea::Dach".toLowerCase())).list();
    return {
      created: { id: created.id, parent_id: created.parent_id, name_last: created.name_last },
      parents: parents.map((p) => p.name_last),
      children: children.map((c) => [c.id, c.depth]),
      move,
      paths: paths.map((g) => [g.id, g.name]),
      intoChild,
      intoSelf,
      tooDeep,
      lookupLower: lookupLower.map((g) => g.id)
    };
  }
);

// GAP — case-insensitive uniqueness. Zammad declares `add_index :groups, 'LOWER(name)', unique: true` (also
// users.login, roles, organizations, ticket states, triggers, macros, …) and `validates :name,
// uniqueness: { case_sensitive: false }`. The library has no expression index and no case-insensitive
// collation option (MySQL tables are utf8mb4_bin), so a `unique` text column accepts "Support" and
// "support" on every engine (pinned). Workaround pinned: a lower-cased shadow column carrying the unique
// constraint, filled by the app on every write (Zammad does exactly this for tag_items.name_downcase).
// JS `toLowerCase()` also folds non-ASCII ("ÄRZTE" → "ärzte"), which PG's LOWER() does too.
zmCase(
  "GAP LOWER(name) unique index: plain unique accepts case variants; lower-cased shadow column rejects them",
  { plain: ["accepted", "accepted"], shadowGroup: "rejected", shadowOrg: "rejected", shadowLogin: "rejected", groups: 7, orgs: 2 },
  async (backend) => {
    const { m } = await system(backend);
    const plain = new RepositoryManager({ backend }).define({ name: "zm_plain_unique", properties: { name: text({ unique: true }) } });
    const attempt = async (write: () => Promise<unknown>) => {
      try {
        await write();
        return "accepted";
      } catch {
        return "rejected";
      }
    };
    const plainResults = [
      await attempt(async () => {
        plain.save(plain.createInstance({ uuid: "a", name: "Support" }));
        await plain.persist();
      }),
      await attempt(async () => {
        plain.save(plain.createInstance({ uuid: "b", name: "support" }));
        await plain.persist();
      })
    ];
    // each rejected write is attempted on a fresh process: a failed persist leaves nothing queued to retry
    const fresh = async () => (await open(backend)).m;
    const g = await fresh();
    const shadowGroup = await attempt(async () => {
      g.groups.save(g.groups.createInstance({ uuid: "99", id: 99, name: "support", name_lower: "support", name_last: "support", created_at: at(0) }));
      await g.groups.persist();
    });
    const o = await fresh();
    const shadowOrg = await attempt(async () => {
      o.organizations.save(o.organizations.createInstance({ uuid: "99", id: 99, name: "ÄRZTE OHNE GRENZEN", name_lower: "ÄRZTE OHNE GRENZEN".toLowerCase(), created_at: at(0), updated_at: at(0) }));
      await o.organizations.persist();
    });
    const u = await fresh();
    const shadowLogin = await attempt(async () => {
      u.users.save(u.users.createInstance({ uuid: "99", id: 99, login: "Agent1@Example.com", login_lower: "agent1@example.com", created_at: at(0), updated_at: at(0) }));
      await u.users.persist();
    });
    const check = await fresh();
    return { plain: plainResults, shadowGroup, shadowOrg, shadowLogin, groups: await check.groups.all().count(), orgs: await check.organizations.all().count() };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Tags — app/models/tag.rb (tag_add, tag_remove, tag_update, tag_list, tag_references,
// create_unless_added_concurrently), tag/item.rb (lookup_by_name_and_create, recommended,
// filter_by_name, rename), tag/object.rb; lib/selector/sql.rb ('contains all' / 'contains one' / … on tags)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/** Tag::Object / Tag::Item .lookup_by_name_and_create (Tag::Item fills name_downcase). */
async function tagObjectId(m: ZammadModels, name: string): Promise<number> {
  const [found] = await m.tagObjects.all().filter(eq("name", name.trim())).list();
  if (found) return found.id;
  const id = await nextId(m.tagObjects);
  m.tagObjects.save(m.tagObjects.createInstance({ uuid: String(id), id, name: name.trim() }));
  await m.tagObjects.persist();
  return id;
}
async function tagItemId(m: ZammadModels, name: string): Promise<number> {
  const [found] = await m.tagItems.all().filter(eq("name", name.trim())).list();
  if (found) return found.id;
  const id = await nextId(m.tagItems);
  m.tagItems.save(m.tagItems.createInstance({ uuid: String(id), id, name: name.trim(), name_downcase: name.trim().toLowerCase() }));
  await m.tagItems.persist();
  return id;
}

/** Tag.tag_list: joins(:tag_item, :tag_object).where(...).reorder('tags.id, tag_items.name').pluck('tag_items.name') */
async function tagList(m: ZammadModels, object: string, oId: number): Promise<string[]> {
  const [obj] = await m.tagObjects.all().filter(eq("name", object)).list();
  if (!obj) return [];
  const rows = await m.tags.all().filter(and(eq("tag_object_id", obj.id), eq("o_id", oId))).sort("id").list();
  const names = new Map((await m.tagItems.all().filter(inList("id", rows.map((r) => r.tag_item_id))).list()).map((i) => [i.id, i.name]));
  return rows.map((r) => names.get(r.tag_item_id)!);
}

async function tagAdd(m: ZammadModels, object: string, oId: number, item: string, createdBy: number): Promise<void> {
  const objectId = await tagObjectId(m, object);
  const itemId = await tagItemId(m, item);
  if ((await tagList(m, object, oId)).includes(item.trim())) return; // return true if duplicate
  const id = await nextId(m.tags);
  m.tags.save(m.tags.createInstance({ uuid: String(id), id, tag_item_id: itemId, tag_object_id: objectId, o_id: oId, created_by_id: createdBy, created_at: at(0) }));
  await m.tags.persist();
}

async function tagRemove(m: ZammadModels, object: string, oId: number, item: string): Promise<void> {
  const objectId = await tagObjectId(m, object);
  const itemId = await tagItemId(m, item);
  for (const row of await m.tags.all().filter(and(eq("tag_object_id", objectId), eq("tag_item_id", itemId), eq("o_id", oId))).list()) m.tags.remove(row);
  await m.tags.persist();
}

/** Tag.tag_update: diff the given names against tag_list; add the new ones, destroy the dropped ones. */
async function tagUpdate(m: ZammadModels, object: string, oId: number, items: string[], createdBy: number): Promise<void> {
  const given = items.map((i) => i.trim());
  const old = await tagList(m, object, oId);
  for (const name of given.filter((g) => !old.includes(g))) await tagAdd(m, object, oId, name, createdBy);
  const removed = old.filter((o) => !given.includes(o));
  if (removed.length) {
    const objectId = await tagObjectId(m, object);
    const itemIds = await Promise.all(removed.map((name) => tagItemId(m, name)));
    for (const row of await m.tags.all().filter(and(eq("tag_object_id", objectId), inList("tag_item_id", itemIds), eq("o_id", oId))).list()) m.tags.remove(row);
    await m.tags.persist();
  }
}

/** Tag.tag_references(tag:, object:) → [[object name, o_id], …] */
async function tagReferences(m: ZammadModels, tag: string, object?: string): Promise<Array<[string, number]>> {
  const [item] = await m.tagItems.all().filter(eq("name", tag)).list();
  if (!item) return [];
  const objects = new Map((await m.tagObjects.all().list()).map((o) => [o.id, o.name]));
  const objectFilter = object ? [eq("tag_object_id", [...objects].find(([, n]) => n === object)?.[0] ?? -1)] : [];
  const rows = await m.tags.all().filter(and(eq("tag_item_id", item.id), ...objectFilter)).list();
  return rows.map((r): [string, number] => [objects.get(r.tag_object_id)!, r.o_id]).sort((a, b) => byStr(a[0], b[0]) || a[1] - b[1]);
}

// SUPPORTED — the polymorphic tag store: (tag_item, tag_object, o_id) under a composite unique key,
// lookup-or-create of items and objects, insertion-ordered tag_list, remove, the tag_update diff, and
// references across object types. Item names are case-sensitive ("Printer" ≠ "printer").
zmCase(
  "SUPPORTED Tag.tag_add / tag_list / tag_remove / tag_update / tag_references (polymorphic o_id, composite unique)",
  {
    initial: ["printer", "Störung", "VIP"],
    added: ["Printer"],
    items: 7,
    afterRemove: ["printer", "Störung"],
    afterUpdate: ["billing", "urgent"],
    storung: [["Ticket", 1], ["Ticket", 3], ["Ticket", 4], ["Ticket", 7]],
    printer: [["KnowledgeBase::Answer::Translation", 1], ["Ticket", 1]]
  },
  async (backend) => {
    const { m } = await system(backend);
    const initial = await tagList(m, "Ticket", 1);
    await tagAdd(m, "Ticket", 5, " Printer ", USER.agent1);
    await tagAdd(m, "Ticket", 5, "Printer", USER.agent1); // duplicate: no-op
    const added = await tagList(m, "Ticket", 5);
    await tagRemove(m, "Ticket", 1, "VIP");
    const afterRemove = await tagList(m, "Ticket", 1);
    await tagUpdate(m, "Ticket", 2, ["billing", "urgent "], USER.agent1);
    const afterUpdate = await tagList(m, "Ticket", 2);
    await tagAdd(m, "KnowledgeBase::Answer::Translation", 1, "printer", USER.admin);
    return {
      initial,
      added,
      items: await m.tagItems.all().count(),
      afterRemove,
      afterUpdate,
      storung: await tagReferences(m, "Störung", "Ticket"),
      printer: await tagReferences(m, "printer")
    };
  }
);

// GAP — insert-if-absent. Tag.create_unless_added_concurrently relies on the unique index raising
// RecordNotUnique, which it rescues: the first writer's row wins. `create({ onConflict: "ignore" })` is
// that primitive, but only the in-memory and SQLite stores have it (`capabilities.insertOnly`); it throws
// on Postgres, MySQL, Mongo and IndexedDB. And the unique violation itself surfaces as a different error
// on each engine (`UniqueConstraintError` on the reference/SQLite, a DOM `ConstraintError` on IndexedDB,
// the raw driver error on Postgres/MySQL/Mongo — `uniquePreCheck` maps it, but as a racy read-before-write
// the harness doesn't enable), so the app can't tell "someone else added it" from a real failure.
// Workaround pinned: surrogate uuids + the composite unique index, catching *any* error and re-reading.
// The natural-key alternative (uuid = the triple) never errors but is last-writer-wins: the second
// request silently replaces the first request's row (created_by_id changes) — also pinned.
zmCase(
  "GAP Tag.create_unless_added_concurrently: no portable insert-if-absent / unique error; catch-all + re-read",
  { surrogate: { secondFailed: true, rows: [[100, USER.agent1]] }, naturalKey: { rows: [["5:1:6", USER.agent2]] } },
  async (backend) => {
    await system(backend);
    // two requests both passed the "already tagged?" check for ticket 6 + "vpn", then both insert
    const requestA = (await open(backend)).m;
    const requestB = (await open(backend)).m;
    requestA.tags.save(requestA.tags.createInstance({ uuid: "100", id: 100, tag_item_id: 5, tag_object_id: 1, o_id: 6, created_by_id: USER.agent1, created_at: at(0) }));
    await requestA.tags.persist();
    let secondFailed = false;
    try {
      requestB.tags.save(requestB.tags.createInstance({ uuid: "101", id: 101, tag_item_id: 5, tag_object_id: 1, o_id: 6, created_by_id: USER.agent2, created_at: at(0) }));
      await requestB.tags.persist();
    } catch {
      secondFailed = true; // rescue ActiveRecord::RecordNotUnique → nil (any error, in the port)
    }
    const check = (await open(backend)).m;
    const rows = await check.tags.all().filter(and(eq("o_id", 6), eq("tag_item_id", 5))).list();

    // natural-key uuids instead: both saves "succeed", the second one overwrites
    const natural = new RepositoryManager({ backend }).define({ name: "zm_tags_natural", properties: { tag_item_id: integer(), o_id: integer(), created_by_id: integer() } });
    natural.save(natural.createInstance({ uuid: "5:1:6", tag_item_id: 5, o_id: 6, created_by_id: USER.agent1 }));
    await natural.persist();
    const natural2 = new RepositoryManager({ backend }).define({ name: "zm_tags_natural", properties: { tag_item_id: integer(), o_id: integer(), created_by_id: integer() } });
    natural2.save(natural2.createInstance({ uuid: "5:1:6", tag_item_id: 5, o_id: 6, created_by_id: USER.agent2 }));
    await natural2.persist();
    const naturalRows = await new RepositoryManager({ backend }).define({ name: "zm_tags_natural", properties: { tag_item_id: integer(), o_id: integer(), created_by_id: integer() } }).all().list();
    return {
      surrogate: { secondFailed, rows: rows.map((r) => [r.id, r.created_by_id]) },
      naturalKey: { rows: naturalRows.map((r) => [r.uuid, r.created_by_id]) }
    };
  }
);

// SUPPORTED — Tag::Item.recommended (LEFT OUTER JOIN tags GROUP BY id ORDER BY COUNT(tags.tag_item_id)
// DESC, name ASC) as a `groupBy` over tags merged with the item list (unused items count 0) and ordered in
// the app; filter_by_name (`name_downcase LIKE '%q%'` ORDER BY name). Group keys go through Number()
// because Postgres returns them as strings (zammad-5); text ordering is done in the app because Postgres
// orders by its collation (zammad-1). No ORDER BY an aggregate / joined column in the library.
zmCase(
  "SUPPORTED Tag::Item.recommended (left join + group + order by count) and filter_by_name",
  {
    recommended: [["Störung", 4], ["VIP", 4], ["billing", 1], ["printer", 1], ["vpn", 1], ["Zubehör", 0]],
    stoe: ["Störung"],
    i: ["VIP", "billing", "printer"]
  },
  async (backend) => {
    const { m } = await system(backend);
    await tagItemId(m, "Zubehör"); // an item nobody uses
    await tagAdd(m, "Ticket", 9, "VIP", USER.agent1);
    const counts = new Map((await m.tags.all().groupBy("tag_item_id", (a) => ({ n: a.count() }))).map((g) => [Number(g.key), g.n]));
    const items = await m.tagItems.all().list();
    const recommended = items
      .map((i): [string, number] => [i.name, counts.get(i.id) ?? 0])
      .sort((a, b) => b[1] - a[1] || byStr(a[0], b[0]));
    const filterByName = async (query: string) =>
      (await m.tagItems.all().filter(includesText("name_downcase", query.trim().toLowerCase())).list()).map((i) => i.name).sort(byStr);
    return { recommended, stoe: await filterByName("STÖ"), i: await filterByName("i") };
  }
);

// SUPPORTED — Tag::Item.rename: renaming onto an existing item merges (tags re-pointed, a tag the object
// already carries under the target name is removed, the old item destroyed); otherwise a plain rename that
// keeps name_downcase in step.
zmCase(
  "SUPPORTED Tag::Item.rename (merge into an existing item, or plain rename)",
  {
    items: [[1, "printer"], [2, "VIP"], [3, "billing"], [5, "VPN"]],
    lists: [[1, ["printer", "VIP"]], [3, ["printer", "VIP"]], [4, ["VPN", "printer"]], [7, ["printer"]]],
    downcase: ["vpn"]
  },
  async (backend) => {
    const { orm, m } = await system(backend);
    async function rename(itemId: number, newName: string) {
      const name = newName.trim();
      const [old] = await m.tagItems.all().filter(eq("id", itemId)).list();
      const [existing] = await m.tagItems.all().filter(eq("name", name)).list();
      if (old!.name === name) return;
      if (existing) {
        const moved = await m.tags.all().filter(eq("tag_item_id", old!.id)).list();
        const already = await m.tags.all().filter(and(eq("tag_item_id", existing.id), inList("o_id", moved.map((t) => t.o_id)))).list();
        await orm.transaction(async (tx) => {
          const tags = tx.repository<typeof m.tags>("zm_tags");
          const items = tx.repository<typeof m.tagItems>("zm_tag_items");
          for (const tag of moved) {
            if (already.some((a) => a.o_id === tag.o_id && a.tag_object_id === tag.tag_object_id)) tags.remove(tag);
            else tags.save({ ...tag, tag_item_id: existing.id });
          }
          items.remove(old!);
        });
        return;
      }
      m.tagItems.save({ ...old!, name, name_downcase: name.toLowerCase() });
      await m.tagItems.persist();
    }
    await rename(4, "printer"); // "Störung" → "printer": merge
    await rename(5, " VPN "); // plain rename
    const items = await m.tagItems.all().sort("id").list();
    const lists: Array<[number, string[]]> = [];
    for (const t of [1, 3, 4, 7]) lists.push([t, await tagList(m, "Ticket", t)]);
    const downcase = (await m.tagItems.all().filter(eq("name", "VPN")).list()).map((i) => i.name_downcase);
    return { items: items.map((i) => [i.id, i.name]), lists, downcase };
  }
);

// SUPPORTED — the selector's tag operators: 'contains all' is relational division (`tickets.id IN (SELECT
// o_id … WHERE tag_items.name IN (?) GROUP BY o_id HAVING COUNT(*) = ?)`): a `groupBy` over the matching
// tags with the HAVING applied in the app; 'contains one' a semi-join; the '… not' forms an anti-join
// (`notInList`). Combined with another condition (state in the open category).
zmCase(
  "SUPPORTED selector tags 'contains all' / 'contains one' / 'contains all not' / 'contains one not'",
  { all: [1, 3], one: [2, 4], allNot: [2, 4, 5, 6, 7, 8, 9], oneNot: [2, 5, 6, 8, 9], allAndOpen: [1, 3] },
  async (backend) => {
    const { m } = await system(backend);
    const ticketObject = await tagObjectId(m, "Ticket");
    const taggedWith = async (names: string[], all: boolean): Promise<number[]> => {
      const itemIds = (await m.tagItems.all().filter(inList("name", names)).list()).map((i) => i.id);
      const groups = await m.tags.all().filter(and(eq("tag_object_id", ticketObject), inList("tag_item_id", itemIds))).groupBy("o_id", (a) => ({ n: a.count() }));
      return groups.filter((g) => !all || g.n === names.length).map((g) => Number(g.key)).sort(byNum);
    };
    const ids = async (where: ReturnType<typeof eq>) => (await m.tickets.all().filter(where).sort("id").list()).map((t) => t.id);
    const open = await stateIdsByCategory(m, "open");
    return {
      all: await ids(inList("id", await taggedWith(["Störung", "VIP"], true))),
      one: await ids(inList("id", await taggedWith(["billing", "vpn"], false))),
      allNot: await ids(notInList("id", await taggedWith(["Störung", "VIP"], true))),
      oneNot: await ids(notInList("id", await taggedWith(["Störung"], false))),
      allAndOpen: await ids(and(inList("id", await taggedWith(["Störung", "VIP"], true)), inList("state_id", open)))
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// History — app/models/history.rb (add, list, remove, type/object/attribute_lookup)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/** History.type_lookup / object_lookup / attribute_lookup: find by name or create. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function lookupId(repo: any, name: string): Promise<number> {
  const [found] = await repo.all().filter(eq("name", name)).list();
  if (found) return found.id as number;
  const id = await nextId(repo);
  repo.save(repo.createInstance({ uuid: String(id), id, name }));
  await repo.persist();
  return id;
}

interface HistoryAdd {
  id?: number;
  history_type: string;
  history_object: string;
  history_attribute?: string;
  related_history_object?: string;
  o_id: number;
  related_o_id?: number;
  id_from?: number;
  id_to?: number;
  value_from?: string;
  value_to?: string;
  created_at: Date;
  created_by_id: number;
}

/** History.add — `data[:id]` given and found → update!, else create!. */
async function historyAdd(m: ZammadModels, data: HistoryAdd): Promise<void> {
  const history_type_id = await lookupId(m.historyTypes, data.history_type);
  const history_object_id = await lookupId(m.historyObjects, data.history_object);
  const related = data.related_history_object ? { related_history_object_id: await lookupId(m.historyObjects, data.related_history_object) } : {};
  const attribute = data.history_attribute ? { history_attribute_id: await lookupId(m.historyAttributes, data.history_attribute) } : {};
  const id = data.id ?? (await nextId(m.histories));
  const optional = Object.fromEntries(
    (["related_o_id", "id_from", "id_to", "value_from", "value_to"] as const).filter((k) => data[k] !== undefined).map((k) => [k, data[k]])
  );
  m.histories.save(
    m.histories.createInstance({ uuid: String(id), id, history_type_id, history_object_id, o_id: data.o_id, created_by_id: data.created_by_id, created_at: data.created_at, ...related, ...attribute, ...optional })
  );
  await m.histories.persist();
}

/** History.list(object, o_id, related_history_object) — the OR of the two polymorphic conditions. */
async function historyList(m: ZammadModels, object: string, oId: number, relatedObjects: string[]) {
  const objectId = await lookupId(m.historyObjects, object);
  let where = and(eq("history_object_id", objectId), eq("o_id", oId));
  if (relatedObjects.length) {
    const ids = await Promise.all(relatedObjects.map((o) => lookupId(m.historyObjects, o)));
    where = or(where, and(inList("history_object_id", ids), eq("related_o_id", oId)));
  }
  const rows = await m.histories.all().filter(where).sort("created_at").sort("id").list();
  const name = async (repo: typeof m.historyObjects, id: number | undefined) => (id === undefined ? undefined : (await repo.all().filter(eq("id", id)).list())[0]?.name);
  const out = [];
  for (const h of rows) {
    const entry: Record<string, unknown> = { id: h.id, o_id: h.o_id, object: await name(m.historyObjects, h.history_object_id), type: await name(m.historyTypes, h.history_type_id) };
    if (h.history_attribute_id !== undefined) entry.attribute = await name(m.historyAttributes, h.history_attribute_id);
    if (h.related_history_object_id !== undefined) entry.related_object = await name(m.historyObjects, h.related_history_object_id);
    if (h.related_o_id !== undefined) entry.related_o_id = h.related_o_id;
    if (h.id_from !== undefined || h.id_to !== undefined) Object.assign(entry, { id_from: h.id_from ?? null, id_to: h.id_to ?? null });
    if (h.value_from !== undefined || h.value_to !== undefined) Object.assign(entry, { value_from: h.value_from ?? null, value_to: h.value_to ?? null });
    out.push(entry);
  }
  return out;
}

const LONG_TITLE = "Prüfung der Rückmeldung – 检查 – ".repeat(16).slice(0, 500);

// SUPPORTED — the polymorphic audit log: lookups created on first use, the ticket's own rows OR its
// articles' rows (`related_o_id`), ordered (created_at, id) across ties, NULL id_from/id_to/value_* left
// out of the entry exactly as History.list does, a 500-character Unicode value, and History.add with an
// explicit id updating the existing row.
zmCase(
  "SUPPORTED History.add / History.list(Ticket, id, 'Ticket::Article') (polymorphic OR, nullable diff columns)",
  {
    list: [
      { id: 1, o_id: 1, object: "Ticket", type: "created" },
      { id: 2, o_id: 300, object: "Ticket::Article", type: "created", related_object: "Ticket", related_o_id: 1 },
      { id: 3, o_id: 1, object: "Ticket", type: "updated", attribute: "state", id_from: 1, id_to: 2, value_from: "new", value_to: "offen" },
      { id: 4, o_id: 1, object: "Ticket", type: "updated", attribute: "title", value_from: LONG_TITLE, value_to: "Drucker im 2. OG druckt nicht" },
      { id: 7, o_id: 300, object: "Ticket::Article", type: "updated", attribute: "internal", related_object: "Ticket", related_o_id: 1, value_from: "false", value_to: "true" },
      { id: 8, o_id: 1, object: "Ticket", type: "updated", attribute: "owner", id_from: 1, id_to: null }
    ],
    lookups: { types: ["created", "updated"], objects: ["Ticket", "Ticket::Article"], attributes: ["state", "title", "internal", "owner"] }
  },
  async (backend) => {
    const { m } = await system(backend);
    const by = USER.agent1;
    await historyAdd(m, { history_type: "created", history_object: "Ticket", o_id: 1, created_at: at(-5 * DAY), created_by_id: by });
    await historyAdd(m, { history_type: "created", history_object: "Ticket::Article", related_history_object: "Ticket", o_id: 300, related_o_id: 1, created_at: at(-5 * DAY), created_by_id: by });
    await historyAdd(m, { history_type: "updated", history_object: "Ticket", history_attribute: "state", o_id: 1, id_from: 1, id_to: 2, value_from: "new", value_to: "open", created_at: at(-4 * DAY), created_by_id: by });
    await historyAdd(m, { history_type: "updated", history_object: "Ticket", history_attribute: "title", o_id: 1, value_from: LONG_TITLE, value_to: "Drucker im 2. OG druckt nicht", created_at: at(-3 * DAY), created_by_id: by });
    await historyAdd(m, { history_type: "created", history_object: "Ticket", o_id: 2, created_at: at(-4 * DAY), created_by_id: by });
    await historyAdd(m, { history_type: "created", history_object: "Ticket::Article", related_history_object: "Ticket", o_id: 301, related_o_id: 2, created_at: at(-4 * DAY), created_by_id: by });
    await historyAdd(m, { history_type: "updated", history_object: "Ticket::Article", history_attribute: "internal", related_history_object: "Ticket", o_id: 300, related_o_id: 1, value_from: "false", value_to: "true", created_at: at(-3 * DAY), created_by_id: by });
    await historyAdd(m, { history_type: "updated", history_object: "Ticket", history_attribute: "owner", o_id: 1, id_from: 1, created_at: at(-1 * DAY), created_by_id: by });
    // import mode: History.add(id: 3, …) updates the existing row
    await historyAdd(m, { id: 3, history_type: "updated", history_object: "Ticket", history_attribute: "state", o_id: 1, id_from: 1, id_to: 2, value_from: "new", value_to: "offen", created_at: at(-4 * DAY), created_by_id: by });
    const names = async (repo: typeof m.historyTypes) => (await repo.all().sort("id").list()).map((r) => r.name);
    return {
      list: await historyList(m, "Ticket", 1, ["Ticket::Article"]),
      lookups: { types: await names(m.historyTypes), objects: await names(m.historyObjects), attributes: await names(m.historyAttributes) }
    };
  }
);

// GAP — delete by filter. History.remove('Ticket', id) (`destroy_all`), OnlineNotification.remove /
// remove_by_type and the cleanup job (`delete_all`) delete every row matching a condition. The library
// has `patchWhere` but no `removeWhere`: the port lists the rows and queues a `remove()` each — one read
// plus one delete per row instead of one `DELETE … WHERE`, and the rows travel to the app first.
zmCase(
  "GAP History.remove / OnlineNotification.remove_by_type: no delete-by-filter (list + remove each)",
  { removed: 3, remaining: [[4, 2]], notificationsLeft: [[3, 2, 1]] },
  async (backend) => {
    const { m } = await system(backend);
    for (const [id, o_id] of [[1, 1], [2, 1], [3, 1], [4, 2]]) {
      m.histories.save(m.histories.createInstance({ uuid: String(id), id, history_type_id: 1, history_object_id: 1, o_id, created_by_id: 1, created_at: at(0) }));
    }
    for (const [id, user_id, type] of [[1, USER.agent1, 1], [2, USER.agent2, 1], [3, USER.agent1, 2]]) {
      m.onlineNotifications.save(m.onlineNotifications.createInstance({ uuid: String(id), id, o_id: 1, object_lookup_id: OBJECT.Ticket, type_lookup_id: type, user_id, created_by_id: 1, updated_by_id: 1, created_at: at(0), updated_at: at(0) }));
    }
    await m.histories.persist();
    // History.where(history_object_id: Ticket, o_id: 1).destroy_all
    const doomed = await m.histories.all().filter(and(eq("history_object_id", 1), eq("o_id", 1))).list();
    for (const row of doomed) m.histories.remove(row);
    await m.histories.persist();
    // OnlineNotification.remove_by_type('Ticket', 1, 'update', agent?) — every user here: object, type, o_id
    for (const row of await m.onlineNotifications.all().filter(and(eq("object_lookup_id", OBJECT.Ticket), eq("type_lookup_id", 1), eq("o_id", 1))).list()) m.onlineNotifications.remove(row);
    await m.onlineNotifications.persist();
    const remaining = await m.histories.all().list();
    const left = await m.onlineNotifications.all().list();
    return { removed: doomed.length, remaining: remaining.map((h) => [h.id, h.o_id]), notificationsLeft: left.map((n) => [n.id, n.type_lookup_id, n.o_id]) };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Online notifications — app/models/online_notification.rb (list + related_object_accessible,
// own_standalone_ids, cleanup, mark_as_seen!)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

async function seedNotifications(m: ZammadModels, rows: Array<[number, number, number, number, number, Partial<{ seen: boolean; updated_by_id: number; updated_at: Date }>]>) {
  // id, user, object, o_id, created offset, extra
  for (const [id, user_id, object_lookup_id, o_id, offset, extra] of rows) {
    m.onlineNotifications.save(
      m.onlineNotifications.createInstance({ uuid: String(id), id, user_id, object_lookup_id, o_id, type_lookup_id: 1, created_by_id: USER.admin, updated_by_id: USER.admin, created_at: at(offset), updated_at: at(offset), meta: { from: OBJECT_NAMES[object_lookup_id] }, ...extra })
    );
  }
  await m.onlineNotifications.persist();
}

// SUPPORTED — OnlineNotification.list(user, limit: 200, access: 'read'): the user's notifications ORDER BY
// created_at DESC, id DESC LIMIT 200, restricted to those whose *polymorphic* related object the user
// may read — a ticket in a readable group, an article whose ticket is, or a standalone record no other
// user's notification points at. Zammad builds three correlated EXISTS; the port resolves each type's
// readable o_ids with a semi-join and ORs them into one final query (so the LIMIT still applies after
// the access filter, as in Zammad).
zmCase(
  "SUPPORTED OnlineNotification.list(user): polymorphic related-object access (ticket / article / standalone), ORDER BY + LIMIT",
  { readable: [11, 10, 5, 3, 1], limited: [11, 10] },
  async (backend) => {
    const { m } = await system(backend);
    for (const [id, ticket_id] of [[400, 3], [401, 8]]) {
      m.articles.save(m.articles.createInstance({ uuid: String(id), id, ticket_id, sender_id: SENDER.Customer, type_id: ARTICLE_TYPE.email, body: "…", created_at: at(0), updated_at: at(0) }));
    }
    await seedNotifications(m, [
      [1, USER.agent1, OBJECT.Ticket, 1, -60 * MIN, {}],
      [2, USER.agent1, OBJECT.Ticket, 8, -50 * MIN, {}], // Archive: inactive group
      [3, USER.agent1, OBJECT.TicketArticle, 400, -40 * MIN, {}],
      [4, USER.agent1, OBJECT.TicketArticle, 401, -40 * MIN, {}], // article of ticket 8
      [5, USER.agent1, OBJECT.OnlineNotificationStandalone, 1, -30 * MIN, {}],
      [6, USER.agent1, OBJECT.OnlineNotificationStandalone, 2, -30 * MIN, {}], // also agent2's → not own
      [7, USER.agent1, OBJECT.Ticket, 9999, -20 * MIN, {}], // ticket gone
      [8, USER.agent2, OBJECT.Ticket, 1, -20 * MIN, {}],
      [9, USER.agent2, OBJECT.OnlineNotificationStandalone, 2, -20 * MIN, {}],
      [10, USER.agent1, OBJECT.Ticket, 9, -10 * MIN, {}], // Support::2nd Level, via the Agent role
      [11, USER.agent1, OBJECT.Ticket, 2, -10 * MIN, {}] // Sales, read
    ]);
    async function list(userId: number, limit: number) {
      const readableGroups = await groupIdsAccess(m, userId, "read");
      const mine = await m.onlineNotifications.all().filter(eq("user_id", userId)).select({ object_lookup_id: true, o_id: true });
      const oIds = (object: number) => mine.filter((n) => n.object_lookup_id === object).map((n) => n.o_id);
      const tickets = await m.tickets.all().filter(and(inList("id", oIds(OBJECT.Ticket)), inList("group_id", readableGroups))).select({ id: true });
      const articles = await m.articles.all().filter(inList("id", oIds(OBJECT.TicketArticle))).select({ id: true, ticket_id: true });
      const articleTickets = await m.tickets.all().filter(and(inList("id", articles.map((a) => a.ticket_id)), inList("group_id", readableGroups))).select({ id: true });
      const readableArticles = articles.filter((a) => articleTickets.some((t) => t.id === a.ticket_id)).map((a) => a.id);
      // own_standalone_ids: standalone records not pointed at by another user's notification
      const foreign = await m.onlineNotifications.all().filter(and(eq("object_lookup_id", OBJECT.OnlineNotificationStandalone), neq("user_id", userId))).select({ o_id: true });
      const own = oIds(OBJECT.OnlineNotificationStandalone).filter((id) => !foreign.some((f) => f.o_id === id));
      const rows = await m.onlineNotifications
        .all()
        .filter(
          and(
            eq("user_id", userId),
            or(
              and(eq("object_lookup_id", OBJECT.Ticket), inList("o_id", tickets.map((t) => t.id))),
              and(eq("object_lookup_id", OBJECT.TicketArticle), inList("o_id", readableArticles)),
              and(eq("object_lookup_id", OBJECT.OnlineNotificationStandalone), inList("o_id", own))
            )
          )
        )
        .sort("created_at", true)
        .sort("id", true)
        .slice(0, limit)
        .list();
      return rows.map((n) => n.id);
    }
    return { readable: await list(USER.agent1, 200), limited: await list(USER.agent1, 2) };
  }
);

// SUPPORTED (+ the delete GAP above) — OnlineNotification.cleanup: rows older than 9 months, and seen rows
// where `(user_id = updated_by_id AND updated_at < 10.minutes.ago) OR (user_id != updated_by_id AND
// updated_at < 8.hours.ago)` — a column-to-column comparison, expressed as a value expression
// (`eq(field("user_id"), field("updated_by_id"))`) that pushes down. The affected users are collected with
// `distinct`, intersected with User.with_permissions('ticket.agent') for the client notification.
zmCase(
  "SUPPORTED OnlineNotification.cleanup: column-vs-column predicate, date thresholds, distinct affected users",
  { deleted: [1, 3, 5, 7], kept: [2, 4, 6], notify: [USER.agent1, USER.agent2] },
  async (backend) => {
    const { m } = await system(backend);
    await seedNotifications(m, [
      [1, USER.agent1, OBJECT.Ticket, 1, -1 * DAY, { seen: true, updated_by_id: USER.agent1, updated_at: at(-20 * MIN) }],
      [2, USER.agent1, OBJECT.Ticket, 1, -1 * DAY, { seen: true, updated_by_id: USER.agent1, updated_at: at(-5 * MIN) }],
      [3, USER.agent1, OBJECT.Ticket, 3, -1 * DAY, { seen: true, updated_by_id: USER.admin, updated_at: at(-9 * HOUR) }],
      [4, USER.agent1, OBJECT.Ticket, 3, -1 * DAY, { seen: true, updated_by_id: USER.admin, updated_at: at(-2 * HOUR) }],
      [5, USER.agent2, OBJECT.Ticket, 4, -300 * DAY, { updated_by_id: USER.agent2, updated_at: at(-300 * DAY) }],
      [6, USER.agent2, OBJECT.Ticket, 4, -1 * DAY, { updated_by_id: USER.admin, updated_at: at(-20 * HOUR) }],
      [7, USER.nicole, OBJECT.Ticket, 1, -1 * DAY, { seen: true, updated_by_id: USER.nicole, updated_at: at(-1 * HOUR) }]
    ]);
    const maxAge = Date.UTC(2026, 11 - 9, 1, 12); // 9.months.ago
    const old = m.onlineNotifications.all().filter(lt("created_at", maxAge));
    const seen = m.onlineNotifications.all().filter(
      and(
        eq("seen", true),
        or(
          and(eq(field("user_id"), field("updated_by_id")), lt("updated_at", NOW - 10 * MIN)),
          and(neq(field("user_id"), field("updated_by_id")), lt("updated_at", NOW - 8 * HOUR))
        )
      )
    );
    const affected = new Set<number>([...(await old.distinct("user_id")), ...(await seen.distinct("user_id"))]);
    const deleted = [...(await old.list()), ...(await seen.list())];
    for (const row of deleted) m.onlineNotifications.remove(row);
    await m.onlineNotifications.persist();
    const notify: number[] = [];
    for (const id of [...affected].sort(byNum)) if (await hasPermission(m, id, "ticket.agent")) notify.push(id);
    return {
      deleted: deleted.map((n) => n.id).sort(byNum),
      kept: (await m.onlineNotifications.all().sort("id").list()).map((n) => n.id),
      notify
    };
  }
);

// SUPPORTED — OnlineNotification.mark_as_seen!(object, user): list_by_object(…).where(seen: false, user:)
// then update!(seen: true) each (Zammad updates row by row too). The set-based `patchWhere(…, { seen:
// true })` is the natural port but throws on SQLite (zammad-7), so the port saves each loaded row.
zmCase(
  "SUPPORTED OnlineNotification.mark_as_seen! / list_by_object (boolean flip, ORDER BY created_at DESC)",
  { marked: [3, 1], state: [[1, true], [2, false], [3, true], [4, false]], byObject: [4, 3, 2, 1] },
  async (backend) => {
    const { m } = await system(backend);
    await seedNotifications(m, [
      [1, USER.agent1, OBJECT.Ticket, 1, -40 * MIN, {}],
      [2, USER.agent2, OBJECT.Ticket, 1, -30 * MIN, {}],
      [3, USER.agent1, OBJECT.Ticket, 1, -20 * MIN, {}],
      [4, USER.agent1, OBJECT.Ticket, 3, -10 * MIN, {}]
    ]);
    const listByObject = (o_id: number) => m.onlineNotifications.all().filter(and(eq("object_lookup_id", OBJECT.Ticket), eq("o_id", o_id))).sort("created_at", true).slice(0, 10_000);
    const unseen = await listByObject(1).filter(and(eq("seen", false), eq("user_id", USER.agent1))).list();
    for (const n of unseen) m.onlineNotifications.save({ ...n, seen: true, updated_by_id: USER.agent1, updated_at: new Date(NOW) });
    await m.onlineNotifications.persist();
    const all = await m.onlineNotifications.all().sort("id").list();
    const byObject = await m.onlineNotifications.all().filter(eq("object_lookup_id", OBJECT.Ticket)).sort("created_at", true).list();
    return { marked: unseen.map((n) => n.id), state: all.map((n) => [n.id, n.seen]), byObject: byObject.map((n) => n.id) };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Custom fields — app/models/object_manager/attribute.rb (add, migrations, migration_execute:
// add_column / remove_column at runtime, then AppVersion.trigger_restart); lib/selector/sql.rb
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/** ObjectManager::Attribute data_type → the stored type its column gets (migration_execute's case). */
const OM_TYPE = { select: "text", input: "text", multiselect: "array", integer: "integer", boolean: "boolean", date: "date" } as const;

// SUPPORTED — custom fields as real columns added at runtime. ObjectManager::Attribute.add stores the
// definition (`to_create: true`, unique per (object_lookup_id, name)); migration_execute picks up
// `to_create OR to_migrate OR to_delete OR to_config` and runs `add_column` / `remove_column`; Zammad then
// restarts so the models see the new columns. The port: `orm.migrate([addField …])` per pending
// attribute, a fresh manager that re-defines `zm_tickets` with the extra properties (the restart), writes
// and selector conditions on the new columns ('is' with '' → `IN (…) OR IS NULL`, multiselect 'contains
// one', integer 'is greater than', boolean 'is', date 'before (absolute)'), then a `to_delete` → dropField.
zmCase(
  "SUPPORTED ObjectManager::Attribute.add + migration_execute: runtime add_column/remove_column, restart, selectors on custom fields",
  {
    duplicate: "rejected",
    pending: ["contract_value", "customer_type", "due_date", "is_partner", "products"],
    applied: ["om_101_customer_type", "om_102_products", "om_103_contract_value", "om_104_is_partner", "om_105_due_date"],
    vipOrEmpty: [1, 3, 4, 5, 6, 7, 8, 9],
    hasProductB: [1, 2],
    bigContracts: [2],
    partners: [1],
    dueBefore: [1],
    afterDrop: { removed: ["om_106_drop_is_partner"], stillQueryable: [1, 2], hasPartnerField: false, pendingLeft: [] }
  },
  async (backend) => {
    const { orm, m } = await system(backend);
    const ticketObject = OBJECT.Ticket;
    const add = async (id: number, name: string, data_type: keyof typeof OM_TYPE, data_option: Record<string, unknown>) => {
      m.attributes.save(m.attributes.createInstance({ uuid: String(id), id, object_lookup_id: ticketObject, name, display: name, data_type, data_option, to_create: true, position: 1000 + id }));
      await m.attributes.persist();
    };
    await add(101, "customer_type", "select", { options: { vip: "VIP", std: "Standard" }, default: "", maxlength: 255, null: true });
    await add(102, "products", "multiselect", { options: { a: "Produkt A", b: "Produkt B" }, null: true });
    await add(103, "contract_value", "integer", { min: 0, max: 999_999_999, null: true });
    await add(104, "is_partner", "boolean", { options: { true: "yes", false: "no" }, default: false, null: true });
    await add(105, "due_date", "date", { diff: 24, null: true });
    let duplicate = "accepted";
    try {
      const again = (await open(backend)).m;
      again.attributes.save(again.attributes.createInstance({ uuid: "199", id: 199, object_lookup_id: ticketObject, name: "customer_type", display: "dup", data_type: "input", position: 1 }));
      await again.attributes.persist();
    } catch {
      duplicate = "rejected";
    }

    // ObjectManager::Attribute.migrations
    const pending = await m.attributes.all().filter(or(eq("to_create", true), eq("to_migrate", true), eq("to_delete", true), eq("to_config", true))).sort("position").list();
    const report = await orm.migrate(
      pending.map((a) => ({ name: `om_${a.id}_${a.name}`, up: (mb) => mb.addField("zm_tickets", a.name, OM_TYPE[a.data_type as keyof typeof OM_TYPE]) }))
    );
    for (const a of pending) m.attributes.save({ ...a, to_create: false, to_migrate: false });
    await m.attributes.persist();

    // AppVersion.trigger_restart → a new process defines tickets with the attribute columns
    const restart = new RepositoryManager({ backend });
    const tickets = defineTickets(restart, { customer_type: text(), products: array<string>(), contract_value: integer(), is_partner: boolean(), due_date: nullableDate() });
    await restart.ready();
    const write = async (id: number, values: Partial<{ customer_type: string; products: string[]; contract_value: number; is_partner: boolean; due_date: Date | null }>) => {
      const t = (await tickets.get(String(id)))!;
      tickets.save({ ...t, ...values });
      await tickets.persist();
    };
    await write(1, { customer_type: "vip", products: ["a", "b"], contract_value: 500, is_partner: true, due_date: at(-1 * DAY) });
    await write(2, { customer_type: "std", products: ["b"], contract_value: 25_000, is_partner: false, due_date: at(2 * DAY) });
    await write(3, { customer_type: "", products: [], due_date: null });
    const ids = async (where: ReturnType<typeof eq>) => (await tickets.all().filter(where).sort("id").list()).map((t) => t.id);
    const vipOrEmpty = await ids(or(inList("customer_type", ["vip", ""]), isNull("customer_type")));
    const hasProductB = await ids(contains("products", "b"));
    const bigContracts = await ids(gt("contract_value", 1000));
    const partners = await ids(eq("is_partner", true));
    const dueBefore = await ids(lte("due_date", NOW));

    // the admin deletes is_partner: to_delete → remove_column → attribute destroyed
    const [partner] = await m.attributes.all().filter(eq("name", "is_partner")).list();
    m.attributes.save({ ...partner!, to_delete: true });
    await m.attributes.persist();
    const toDelete = await m.attributes.all().filter(eq("to_delete", true)).list();
    const dropReport = await orm.migrate(toDelete.map((a) => ({ name: `om_${a.id + 2}_drop_${a.name}`, up: (mb) => mb.dropField("zm_tickets", a.name) })));
    for (const a of toDelete) m.attributes.remove(a);
    await m.attributes.persist();
    const restart2 = new RepositoryManager({ backend });
    const tickets2 = defineTickets(restart2, { customer_type: text(), products: array<string>(), contract_value: integer(), due_date: nullableDate() });
    await restart2.ready();
    const raw = (await tickets2.get("1")) as Record<string, unknown>;
    return {
      duplicate,
      pending: pending.map((a) => a.name).sort(byStr),
      applied: report.expanded,
      vipOrEmpty,
      hasProductB,
      bigContracts,
      partners,
      dueBefore,
      afterDrop: {
        removed: dropReport.expanded,
        stillQueryable: (await tickets2.all().filter(contains("products", "b")).sort("id").list()).map((t) => t.id),
        hasPartnerField: "is_partner" in raw,
        pendingLeft: (await m.attributes.all().filter(or(eq("to_create", true), eq("to_delete", true))).list()).map((a) => a.name)
      }
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Merge — app/models/ticket.rb (merge_to)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED — Ticket#merge_to in one transaction: guard (target already merged / self), every article
// re-pointed to the target (`update_all(ticket_id:)` — done row by row, since a set-based `patchWhere`
// can't join a transaction on a non-transactional backend), the target's article_count, history rows
// on both tickets (received_merge / merged_into with id_from/id_to), a 'merged' note on the source, the
// source set to the merged state with owner 1. A second merge into the now-merged ticket is refused.
zmCase(
  "SUPPORTED Ticket#merge_to: guards, articles moved, histories, merge note, state merged, owner reset — one transaction",
  {
    articles: [[1, [500, 501, 502]], [2, [503]]],
    tickets: [[1, STATE.open, USER.agent1, 3], [2, STATE.merged, USER.system, 0]],
    histories: [[1, "received_merge", 2, 1], [2, "merged_into", 2, 1]],
    note: { ticket_id: 2, body: "merged", type_id: ARTICLE_TYPE.note, sender_id: SENDER.Agent },
    intoMerged: "It is not possible to merge into an already merged ticket.",
    intoSelf: "A ticket cannot be merged into itself."
  },
  async (backend) => {
    const { orm, m } = await system(backend);
    for (const [id, ticket_id, offset] of [[500, 1, -3 * DAY], [501, 2, -2 * DAY], [502, 2, -2 * DAY]] as const) {
      m.articles.save(m.articles.createInstance({ uuid: String(id), id, ticket_id, sender_id: SENDER.Customer, type_id: ARTICLE_TYPE.email, body: `body ${id}`, created_at: at(offset), updated_at: at(offset) }));
    }
    await m.articles.persist();
    const mergedType = await stateIdsByCategory(m, "merged");
    m.historyTypes.save(m.historyTypes.createInstance({ uuid: "1", id: 1, name: "received_merge" }));
    m.historyTypes.save(m.historyTypes.createInstance({ uuid: "2", id: 2, name: "merged_into" }));
    await m.historyTypes.persist();

    async function mergeTo(sourceId: number, targetId: number, userId: number): Promise<string> {
      const [target] = await m.tickets.all().filter(eq("id", targetId)).list();
      if (!target) throw new Error("no target ticket given");
      if (mergedType.includes(target.state_id)) return "It is not possible to merge into an already merged ticket.";
      if (sourceId === targetId) return "A ticket cannot be merged into itself.";
      const [source] = await m.tickets.all().filter(eq("id", sourceId)).list();
      const moving = await m.articles.all().filter(eq("ticket_id", sourceId)).list();
      const targetCount = await m.articles.all().filter(and(eq("ticket_id", targetId), neq("sender_id", SENDER.System))).count();
      const historyId = await nextId(m.histories);
      const articleId = await nextId(m.articles);
      await orm.transaction(async (tx) => {
        const articles = tx.repository<typeof m.articles>("zm_ticket_articles");
        const tickets = tx.repository<typeof m.tickets>("zm_tickets");
        const histories = tx.repository<typeof m.histories>("zm_histories");
        for (const a of moving) articles.save({ ...a, ticket_id: targetId, updated_at: new Date(NOW) });
        tickets.save({ ...target!, article_count: targetCount + moving.length, updated_at: new Date(NOW) });
        histories.save(histories.createInstance({ uuid: String(historyId), id: historyId, history_type_id: 1, history_object_id: OBJECT.Ticket, o_id: targetId, id_to: targetId, id_from: sourceId, created_by_id: userId, created_at: new Date(NOW) }));
        histories.save(histories.createInstance({ uuid: String(historyId + 1), id: historyId + 1, history_type_id: 2, history_object_id: OBJECT.Ticket, o_id: sourceId, id_to: targetId, id_from: sourceId, created_by_id: userId, created_at: new Date(NOW) }));
        articles.save(articles.createInstance({ uuid: String(articleId), id: articleId, ticket_id: sourceId, type_id: ARTICLE_TYPE.note, sender_id: SENDER.Agent, body: "merged", internal: false, created_by_id: userId, updated_by_id: userId, created_at: new Date(NOW), updated_at: new Date(NOW) }));
        tickets.save({ ...source!, state_id: STATE.merged, owner_id: USER.system, article_count: 0, updated_at: new Date(NOW) });
      });
      return "ok";
    }
    await mergeTo(2, 1, USER.agent1);
    const intoMerged = await mergeTo(3, 2, USER.agent1);
    const intoSelf = await mergeTo(3, 3, USER.agent1);
    const articles = await m.articles.all().filter(inList("ticket_id", [1, 2])).sort("id").list();
    const byTicket = [1, 2].map((t) => [t, articles.filter((a) => a.ticket_id === t).map((a) => a.id)]);
    const tickets = await m.tickets.all().filter(inList("id", [1, 2])).sort("id").list();
    const histories = await m.histories.all().sort("id").list();
    const types = new Map((await m.historyTypes.all().list()).map((t) => [t.id, t.name]));
    const note = articles.find((a) => a.body === "merged")!;
    return {
      articles: byTicket,
      tickets: tickets.map((t) => [t.id, t.state_id, t.owner_id, t.article_count]),
      histories: histories.map((h) => [h.o_id, types.get(h.history_type_id), h.id_from, h.id_to]),
      note: { ticket_id: note.ticket_id, body: note.body, type_id: note.type_id, sender_id: note.sender_id },
      intoMerged,
      intoSelf
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Time accounting — app/models/ticket/time_accounting.rb (update_ticket, total = sum(:time_unit))
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/** decimal(6,2) input → hundredths, rounding half away from zero on the *decimal string* (as PG/BigDecimal do). */
function toCenti(decimal: string): number {
  const [int, frac = ""] = decimal.trim().replace(/^-/, "").split(".");
  const digits = (frac + "000").slice(0, 3);
  const centi = Number(int) * 100 + Number(digits.slice(0, 2)) + (Number(digits[2]) >= 5 ? 1 : 0);
  return decimal.trim().startsWith("-") ? -centi : centi;
}
const fromCenti = (centi: number): string => `${Math.trunc(centi / 100)}.${String(Math.abs(centi % 100)).padStart(2, "0")}`;

// GAP — no decimal type. `time_unit` is decimal(6,2) in Zammad and its total is SUM(time_unit), compared
// with `.to_d ==`. A `float()` column gives 0.1 + 0.2 + 0.3 = 0.6000000000000001 on the reference and
// Postgres/MySQL but 0.6 on SQLite and Mongo (compensated summation — zammad-4); a codec-backed decimal
// is summed on runtime values by the reference and on stored values elsewhere (zammad-3). Workaround
// pinned: integer hundredths in the column, conversion from the decimal *string* in the app (a
// `Math.round(1.005 * 100)` gives 100, not decimal(6,2)'s 101), exact integer SUM on every engine.
zmCase(
  "GAP Ticket::TimeAccounting.update_ticket: decimal(6,2) as integer hundredths (no decimal type; float sums diverge)",
  { totals: [[1, "0.60"], [3, "4.46"]], ticketTimeUnits: [[1, "0.60"], [3, "4.46"]], naive: 100, floatTotal: 0.6000000000000001 },
  async (backend) => {
    const { m } = await system(backend);
    const entries: Array<[number, number, string]> = [[1, 1, "0.1"], [2, 1, "0.2"], [3, 1, "0.3"], [4, 3, "1.15"], [5, 3, "1.005"], [6, 3, "2.3"]];
    for (const [id, ticket_id, unit] of entries) {
      m.timeAccountings.save(m.timeAccountings.createInstance({ uuid: String(id), id, ticket_id, time_unit_centi: toCenti(unit), created_by_id: USER.agent1, created_at: at(0) }));
    }
    await m.timeAccountings.persist();
    // update_ticket: total(ticket) → ticket.time_unit (only if changed)
    const totals = await m.timeAccountings.all().groupBy("ticket_id", (a) => ({ total: a.sum("time_unit_centi") }));
    for (const { key, total } of totals) {
      const ticket = (await m.tickets.get(String(Number(key))))!;
      if (ticket.time_unit_centi !== total) await m.tickets.patch(ticket.uuid, { time_unit_centi: total });
    }
    const tickets = await m.tickets.all().filter(isNotNull("time_unit_centi")).sort("id").list();
    return {
      totals: totals.map((t): [number, string] => [Number(t.key), fromCenti(t.total)]).sort((a, b) => a[0] - b[0]),
      ticketTimeUnits: tickets.map((t) => [t.id, fromCenti(t.time_unit_centi!)]),
      naive: Math.round(1.005 * 100),
      floatTotal: 0.1 + 0.2 + 0.3
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// SQL search fallback — app/models/ticket/search.rb (search_sql_query_extension), application_model/
// can_query_case_insensitive_where_or_sql.rb (where_or_cis → ILIKE on Postgres, LIKE + ci collation on
// MySQL), joined with ticket_articles (body, from, to, subject)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// GAP — Unicode case-insensitive search. Zammad's SQL search is `ILIKE '%q%'` over tickets.title/number
// and the articles' body/from/to/subject; Postgres ILIKE (and MySQL's ci collation) fold "MÜLLER" to
// "müller". The library's `includesText(…, { caseInsensitive: true })` folds ASCII only (documented), so a
// German query with an umlaut in the "wrong" case finds nothing on any engine (pinned: "müller" misses
// ticket 3 "MÜLLER: …", "ZURÜCK" misses "zurücksetzen"); ASCII-only queries work. The article join is a
// semi-join (article hits → ticket ids). Workaround for real use: lower-cased shadow columns (doubling
// a 20 MB body column) or an external search index — which is what Zammad uses in production
// (Elasticsearch); this SQL path is its fallback.
zmCase(
  "GAP Ticket search SQL fallback (where_or_cis ILIKE over ticket + article columns): ASCII folds, Unicode doesn't",
  { drucker: [1], invoice: [2], body: [1, 3], mueller: [], muellerExact: [3], zurueckUpper: [], zurueck: [7], fromAddress: [3] },
  async (backend) => {
    const { m } = await system(backend);
    const articles: Array<[number, number, string, string]> = [
      [600, 1, "Der Toner ist LEER, bitte Ersatz.", "nicole.braun@zammad.org"],
      [601, 3, "Konto von Herrn MÜLLER gesperrt, toner egal", "j.mueller@aerzte.example"]
    ];
    for (const [id, ticket_id, body, from] of articles) {
      m.articles.save(m.articles.createInstance({ uuid: String(id), id, ticket_id, from, subject: "Re", body, sender_id: SENDER.Customer, type_id: ARTICLE_TYPE.email, created_at: at(0), updated_at: at(0) }));
    }
    await m.articles.persist();
    const search = async (query: string) => {
      const q = query.replaceAll("*", "");
      const ci = { caseInsensitive: true };
      const hits = await m.articles
        .all()
        .filter(or(includesText("body", q, ci), includesText("from", q, ci), includesText("to", q, ci), includesText("subject", q, ci)))
        .select({ ticket_id: true });
      const ticketHits = await m.tickets
        .all()
        .filter(or(includesText("title", q, ci), includesText("number", q, ci), inList("id", hits.map((h) => h.ticket_id))))
        .sort("id")
        .list();
      return ticketHits.map((t) => t.id);
    };
    return {
      drucker: await search("drucker"),
      invoice: await search("INVOICE*"),
      body: await search("Toner"),
      mueller: await search("müller"),
      muellerExact: await search("MÜLLER"),
      zurueckUpper: await search("ZURÜCK"),
      zurueck: await search("zurück"),
      fromAddress: await search("J.MUELLER@")
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Long text, Unicode, message ids — ticket/article.rb (check_body: ≤ 1,500,000 chars in a 20 MB text
// column; check_message_id_md5; check_subject)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED (below 64 KB) — a long multilingual HTML body (≈ 60,000 UTF-8 bytes, emoji and CJK, round-
// tripped byte for byte), a 2,000-character Message-ID looked up through its MD5 (Zammad's
// message_id_md5 + (message_id_md5, type_id) index), and check_subject's whitespace folding. Zammad accepts
// bodies of up to 1,500,000 characters; anything over 65,535 *bytes* fails on MySQL (zammad-6).
zmCase(
  "SUPPORTED Ticket::Article long Unicode body, 2000-char Message-ID via message_id_md5, check_subject",
  { bodyChars: 40_600, bodyBytes: 60_200, roundTrip: true, byMd5: [700], subject: "Re: Grüße 👋 مرحبا 你好" },
  async (backend) => {
    const { m } = await system(backend);
    const chunk = "<p>Grüße aus Köln 👋 你好世界</p>\n"; // 29 code points, 43 UTF-8 bytes
    const body = chunk.repeat(1400); // 60,200 bytes: under MySQL TEXT's 65,535
    const messageId = `<${"x".repeat(1_990)}@mail.example>`;
    const md5 = createHash("md5").update(messageId).digest("hex");
    const subject = "Re:\tGrüße\r👋 مرحبا\n你好".replace(/\s|\t|\r/g, " "); // check_subject
    m.articles.save(m.articles.createInstance({ uuid: "700", id: 700, ticket_id: 1, sender_id: SENDER.Customer, type_id: ARTICLE_TYPE.email, content_type: "text/html", body, subject, message_id: messageId, message_id_md5: md5, created_at: at(0), updated_at: at(0) }));
    m.articles.save(m.articles.createInstance({ uuid: "701", id: 701, ticket_id: 1, sender_id: SENDER.Customer, type_id: ARTICLE_TYPE.note, body: "x", message_id: messageId, message_id_md5: md5, created_at: at(0), updated_at: at(0) }));
    await m.articles.persist();
    const fresh = (await open(backend)).m;
    const [stored] = await fresh.articles.all().filter(eq("id", 700)).list();
    const byMd5 = await fresh.articles.all().filter(and(eq("message_id_md5", md5), eq("type_id", ARTICLE_TYPE.email))).list();
    return {
      bodyChars: [...stored!.body].length,
      bodyBytes: Buffer.byteLength(stored!.body),
      roundTrip: stored!.body === body && stored!.message_id === messageId,
      byMd5: byMd5.map((a) => a.id),
      subject: stored!.subject
    };
  }
);
