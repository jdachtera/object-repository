/**
 * osTicket on object-repository — the application's own data-layer operations, replayed on every engine
 * (in-memory reference, SQLite, IndexedDB, pg-mem, live Postgres, live MySQL 8, live Mongo).
 *
 * Each case ports one code path from osTicket (osTicket/osTicket @ c0cb19a46003b4891ee56e54bb01b0ae83a2938d,
 * v1.18.5; the PHP file and method are named above the case) against the models in models.ts and the
 * helpdesk in seed.ts, and is labelled the way docs/QUERY_SURFACE.md does:
 *
 *   SUPPORTED — expressible with the public API; `onEveryEngine` holds every engine to the reference, and
 *               most cases also hold the reference to what osTicket itself returns for the seed.
 *   GAP       — not expressible (or only with an unreasonable workaround). The test pins the workaround that
 *               does work (on every engine) and the comment says what is missing and what it costs.
 *
 * Bugs (expressible, but an engine or the reference is wrong) are reproduced in bugs.test.ts as `it.fails`.
 * Where a case had to step around one, the comment points at it.
 */
import { expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import {
  and,
  or,
  eq,
  neq,
  gt,
  gte,
  lt,
  between,
  inList,
  notInList,
  isNull,
  isNotNull,
  startsWith,
  includesText
} from "../../expressions/builders.ts";
import { field, add, sub, cond, cmp, allOf, anyOf, lit, type ValueExpr } from "../../expressions/values.ts";
import { inc, unset } from "../../repository/patch.ts";
import type { Expression } from "../../expressions/Expression.ts";
import { text } from "../../properties/factories.ts";
import { useEngines, onEveryEngine } from "../../testing/engines.testutil.ts";
import {
  defineOsticketModels,
  hasBit,
  lacksBit,
  has,
  FLAG_WIDTH,
  OBJ,
  ATTACH,
  TICKET_FLAG,
  ENTRY_FLAG,
  DEPT_FLAG,
  TOPIC_FLAG,
  SLA_FLAG,
  QUEUE_FLAG,
  EVENT,
  type OsticketModels,
  type Ticket,
  type QueueConfig
} from "./models.ts";
import { seedHelpdesk, NOW, at, AGENT, OTHER_AGENT, STATUS } from "./seed.ts";

const engines = useEngines("ost_");

/** One osTicket case on every engine; when `expected` is given the reference is also held to it. */
function ostCase(title: string, expected: unknown, scenario: (backend: Backend) => Promise<unknown>, skip?: Record<string, string>): void {
  onEveryEngine(
    engines,
    title,
    async (backend) => {
      const result = await scenario(backend);
      if (expected !== undefined) expect(result).toEqual(expected);
      return result;
    },
    undefined,
    skip
  );
}

/** A fresh manager on `backend` with every model defined (one PHP request, in osTicket terms). */
async function open(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const m = defineOsticketModels(orm);
  await orm.ready();
  return { orm, m };
}

async function helpdesk(backend: Backend) {
  const opened = await open(backend);
  await seedHelpdesk(opened.m);
  return opened;
}

const byNumber = (a: number, b: number) => a - b;
const ids = <R extends Record<K, number>, K extends string>(rows: R[], key: K): number[] => rows.map((row) => row[key]);
const sortedIds = <R extends Record<K, number>, K extends string>(rows: R[], key: K): number[] => ids(rows, key).sort(byNumber);
const ms = (date: Date | undefined | null): number | null => (date ? date.getTime() : null);
/** groupBy keys: Postgres returns an integer key as a string (bugs.test.ts osticket-8). */
const num = (key: unknown): number => Number(key);

/** The open-state status ids (`status__state = 'open'` is a join; the port does it as a semi-join). */
async function statusIds(m: OsticketModels, state: string): Promise<number[]> {
  return sortedIds(await m.ticketStatus.all().filter(eq("state", state)).list(), "id");
}

/** AUTO_INCREMENT stand-in: `MAX(id) + 1` (the ORM has no auto-increment — see the sequence GAP). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function nextId(repo: { all(): { aggregate(build: (a: any) => any): Promise<any> } }, key: string): Promise<number> {
  const { top } = await repo.all().aggregate((a) => ({ top: a.max(key) }));
  return Number(top) + 1;
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Ticket numbers — class.sequence.php, class.topic.php (getNewTicketNumber), class.ticket.php
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/** Sequence::format(): '#' groups take the zero-padded digits; surplus digits follow the last group. */
function sequenceFormat(format: string, number: number | bigint, padding: string): string {
  const groups = [...format.matchAll(/(?<!\\)#+/g)];
  const total = groups.reduce((n, g) => n + g[0].length, 0);
  const digits = String(number).padStart(total, padding);
  let output = "";
  let start = 0;
  let noff = 0;
  for (const g of groups) {
    const size = g[0].length;
    output += format.slice(start, g.index).replaceAll("\\#", "#");
    output += digits.substr(noff, size);
    start = g.index! + size;
    noff += size;
  }
  if (digits.length > noff) output += digits.slice(noff);
  return output + format.slice(start).replaceAll("\\#", "#");
}

/** Sequence::next($format, ['Ticket', 'isTicketNumberUnique']) — advance until the formatted number is free. */
async function sequenceNext(m: OsticketModels, sequenceId: number, format: string): Promise<string> {
  for (let guard = 0; guard < 50; guard++) {
    const [seq] = await m.sequence.all().filter(eq("id", sequenceId)).list();
    const next = seq!.next;
    // __next(): "$this->next += $this->increment" (under SELECT … FOR UPDATE in osTicket — see the GAP below)
    await m.sequence.patch(seq!.uuid, { next: inc(seq!.increment), updated: new Date(NOW) });
    const formatted = sequenceFormat(format, next, seq!.padding);
    // Ticket::isTicketNumberUnique(): COUNT(*) WHERE number = ?
    if ((await m.ticket.all().filter(eq("number", formatted)).count()) === 0) return formatted;
  }
  throw new Error("sequence exhausted");
}

/** Topic::getNewTicketNumber() → the topic's own sequence/format when FLAG_CUSTOM_NUMBERS, else the default. */
async function getNewTicketNumber(m: OsticketModels, topicId: number): Promise<string> {
  const [topic] = await m.helpTopic.all().filter(eq("topic_id", topicId)).list();
  if (!topic || !has(topic.flags, TOPIC_FLAG.CUSTOM_NUMBERS)) return sequenceNext(m, 1, "######");
  return sequenceNext(m, topic.sequence_id, topic.number_format ?? "######");
}

// SUPPORTED · Ticket::create() → Topic::getNewTicketNumber() → Sequence::next(format, isTicketNumberUnique).
// The default sequence (next=1000, format ######, padding '0') skips the six numbers already issued; topic
// 11 has FLAG_CUSTOM_NUMBERS with its own sequence (next=7, increment 5) and format ACC-####, whose first
// candidate ACC-0007 is taken. Counter = `patch(inc(increment))`, uniqueness = `count()`.
ostCase(
  "SUPPORTED ticket numbers: Sequence::next + format + isTicketNumberUnique, per-topic custom formats",
  {
    numbers: ["001006", "001007", "ACC-0012", "001008"],
    sequences: [
      [1, 1009],
      [2, 17]
    ],
    formats: ["TX-12345-US", "#-0042", "AB-000-042"]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const numbers = [
      await getNewTicketNumber(m, 1),
      await getNewTicketNumber(m, 10),
      await getNewTicketNumber(m, 11),
      await getNewTicketNumber(m, 13) // a child of the custom topic, but without the flag itself
    ];
    const sequences = (await m.sequence.all().sort("id").list()).map((s) => [s.id, s.next]);
    // Sequence::format edge cases: fewer '#' than digits, an escaped \#, two groups.
    const formats = [sequenceFormat("TX-##-US", 12345, "0"), sequenceFormat("\\#-####", 42, "0"), sequenceFormat("AB-###-###", 42, "0")];
    return { numbers, sequences, formats };
  }
);

// GAP · Sequence::__next() runs `db_autocommit(false); SELECT … FOR UPDATE; next += increment; save` so
// concurrent requests can never hand out the same number. The ORM has no row lock (`FOR UPDATE`) and no
// atomic increment-and-return; a straight port (read next, write next+1) issues the same number to two
// interleaved requests. Pinned below with a deterministic interleaving of two "requests" (two managers on
// one store): the naive port duplicates; the workaround — compare-and-set with a conditional patch
// `patch(uuid, { next }, { where: eq("next", seen) })` and retry — hands out distinct numbers on every
// engine. Cost: a retry loop, and the guard itself is only atomic where the backend has `patchMany`
// (SQLite, Mongo); on Postgres/MySQL/in-memory/IndexedDB a conditional patch is read-then-write (documented),
// so truly concurrent writers can still both pass it. (A failed guard also leaves a second process's query
// cache stale — bugs.test.ts osticket-1/osticket-2.)
// The two managers share one backend object, and so its change feed: when A commits, B's loaded (and not yet
// edited) sequence takes A's `next` before B increments it, so the counter ends at 1002 rather than losing A's
// increment. Both requests were still issued 1000. Between two real processes, which share no feed, B writes
// 1001 over A's 1001 and A's increment is lost as well.
ostCase(
  "GAP Sequence::__next without SELECT … FOR UPDATE: naive port duplicates, compare-and-set recovers",
  { naive: { a: 1000, b: 1000, stored: 1002 }, cas: { a: 1002, b: 1003, bAttempts: 2, stored: 1004 } },
  async (backend) => {
    const a = await helpdesk(backend);
    const b = await open(backend); // a second PHP request on the same database
    const read = async (m: OsticketModels) => (await m.sequence.all().filter(eq("id", 1)).list())[0]!;
    // select() reads the store every time; a list() re-read can be served from this request's result cache,
    // which a patch made through another manager does not invalidate on SQLite/Mongo (bugs.test.ts osticket-2)
    const fresh = async (m: OsticketModels) => (await m.sequence.all().filter(eq("id", 1)).select({ uuid: true, next: true, increment: true }))[0]!;

    // naive: both requests read before either writes
    const sa = await read(a.m);
    const sb = await read(b.m);
    const naive = { a: sa.next, b: sb.next, stored: 0 };
    sa.next += sa.increment;
    a.m.sequence.save(sa);
    await a.m.sequence.persist();
    sb.next += sb.increment;
    b.m.sequence.save(sb);
    await b.m.sequence.persist();
    naive.stored = (await read(a.m)).next;

    // compare-and-set: request B's first attempt fails its guard and retries
    const cas = async (m: OsticketModels, before?: () => Promise<void>) => {
      for (let attempt = 1; attempt <= 5; attempt++) {
        const seq = await fresh(m);
        if (attempt === 1 && before) await before();
        const won = await m.sequence.patch(seq.uuid, { next: seq.next + seq.increment }, { where: eq("next", seq.next) });
        if (won) return { issued: seq.next, attempts: attempt };
      }
      return { issued: -1, attempts: 5 };
    };
    let issuedA = 0;
    const bResult = await cas(b.m, async () => {
      issuedA = (await cas(a.m)).issued; // A completes a whole next() between B's read and B's write
    });
    return { naive, cas: { a: issuedA, b: bResult.issued, bAttempts: bResult.attempts, stored: (await fresh(b.m)).next } };
  }
);

// GAP · bigint(20) unsigned `sequence.next` (and `file.size`): the ORM's `integer()` is a JS number, so a
// counter stops at 2^53 − 1 — `integer()` holds safe integers only, so Sequence::next() past it is refused
// (a ValidationError on every engine; it used to return the same rounded number twice). (Unlikely for a
// helpdesk's ticket counter; listed because the schema declares bigint.) Workaround pinned: a decimal string
// in a `text()` column, incremented with BigInt in the application, left-padded to a fixed width so that
// text order is numeric order.
ostCase(
  "GAP bigint sequence past 2^53: integer() stops advancing; decimal-string + BigInt workaround",
  { asNumber: ["ValidationError", "ValidationError"], stuckAt: 9007199254740991, asText: ["9007199254740993", "9007199254740994"], ordered: ["9", "9007199254740994"] },
  async (backend) => {
    const orm = new RepositoryManager({ backend });
    const m = defineOsticketModels(orm);
    const wide = orm.define({ name: "ost_sequence_wide", properties: { name: text(), next: text() } });
    await orm.ready();
    m.sequence.save(m.sequence.createInstance({ uuid: "seq:9", id: 9, name: "huge", next: 2 ** 53 - 1, increment: 1, padding: "0" }));
    await m.sequence.persist();
    const asNumber: string[] = [];
    for (let i = 0; i < 2; i++) {
      try {
        await m.sequence.patch("seq:9", { next: inc(1) });
        asNumber.push(String((await m.sequence.all().filter(eq("id", 9)).list())[0]!.next));
      } catch (error) {
        asNumber.push((error as Error).name);
      }
    }
    const stuckAt = (await m.sequence.all().filter(eq("id", 9)).list())[0]!.next;
    const pad = (n: bigint) => n.toString().padStart(20, "0"); // bigint(20): 20 digits, so text order = numeric order
    wide.save(wide.createInstance({ uuid: "w", name: "huge", next: pad(2n ** 53n) }));
    wide.save(wide.createInstance({ uuid: "w2", name: "small", next: pad(9n) }));
    await wide.persist();
    const asText: string[] = [];
    for (let i = 0; i < 2; i++) {
      const [row] = await wide.all().filter(eq("name", "huge")).list();
      const next = BigInt(row!.next) + 1n;
      await wide.patch(row!.uuid, { next: pad(next) }, { where: eq("next", row!.next) });
      asText.push(next.toString());
    }
    const ordered = (await wide.all().sort("next").list()).map((r) => BigInt(r.next).toString());
    return { asNumber, stuckAt, asText, ordered };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Threads — class.thread.php (Thread, ThreadEntry, ThreadEvent), class.model.php (ObjectModel)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED · Polymorphic threads. Ticket::$meta 'thread' joins TicketThread on (object_type='T', object_id);
// Thread::$meta 'ticket'/'task' constrain object_type 'T'/'A'; ObjectModel::lookup($id, $type) dispatches on the
// one-char code. Ticket #1 and Task #1 share object_id 1 and are told apart only by object_type; a merged
// child ticket's thread is 'C'. Thread events carry the same code in thread_type.
ostCase(
  "SUPPORTED polymorphic thread owner: (object_type, object_id) for tickets 'T', tasks 'A', children 'C'",
  {
    ticket1: [101],
    task1: [200],
    child1: [],
    owners: [
      [101, "ticket", "001000"],
      [102, "ticket", "001001"],
      [200, "task", "task#1"]
    ],
    taskEvents: [12],
    ticketThreadsWithEntries: 7
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const threadOf = async (type: string, id: number) =>
      sortedIds(await m.thread.all().filter(and(eq("object_type", type), eq("object_id", id))).list(), "id");
    // ObjectModel::lookup(object_id, object_type) — one query per type actually present (no polymorphic join)
    const threads = await m.thread.all().filter(inList("id", [101, 102, 200])).sort("id").list();
    const ticketIds = threads.filter((t) => t.object_type === OBJ.TICKET).map((t) => t.object_id);
    const tickets = new Map((await m.ticket.all().filter(inList("ticket_id", ticketIds)).list()).map((t) => [t.ticket_id, t]));
    const owners = threads.map((t) =>
      t.object_type === OBJ.TICKET ? [t.id, "ticket", tickets.get(t.object_id)!.number] : [t.id, "task", `task#${t.object_id}`]
    );
    const taskEvents = sortedIds(await m.threadEvent.all().filter(eq("thread_type", OBJ.TASK)).list(), "id");
    // counts() constrains 'thread__object_type' => 'T': entries' threads restricted to ticket threads
    const ticketThreads = await m.thread.all().filter(eq("object_type", OBJ.TICKET)).select({ id: true });
    const withEntries = await m.threadEntry
      .all()
      .filter(inList("thread_id", ticketThreads.map((t) => t.id)))
      .aggregate((a) => ({ threads: a.countDistinct("thread_id") }));
    return {
      ticket1: await threadOf(OBJ.TICKET, 1),
      task1: await threadOf(OBJ.TASK, 1),
      child1: await threadOf(OBJ.CHILD_TICKET, 1),
      owners,
      taskEvents,
      ticketThreadsWithEntries: withEntries.threads
    };
  }
);

// SUPPORTED · Thread::getEntries(): `$this->entries->annotate(['has_attachments' => COUNT(CASE WHEN
// attachments__inline = 0 THEN 1 END)])->exclude(['flags__hasbit' => FLAG_HIDDEN])`, ThreadEntry ordering
// ('created', 'id'); Thread::render() with $type = ['M','R'] + user_id (client view) and sort DESC;
// Thread::getNumAttachments() = Attachment where thread_entry__thread = this (the join is
// object_type 'H' + object_id). The hidden-bit test uses the IN-list workaround (see the bit-flag GAP); the
// annotation and the attachment count are a second query (no join): a grouped count over the entry ids.
ostCase(
  "SUPPORTED Thread::getEntries — hide FLAG_HIDDEN, ORDER BY created, id; client view; has_attachments; getNumAttachments",
  {
    staff: [1001, 1002, 1003, 1004, 1006],
    client: [1001, 1002, 1004],
    desc: [1006, 1004, 1003, 1002, 1001],
    hasAttachments: [
      [1001, 1],
      [1004, 1]
    ],
    numAttachments: 3,
    entriesPerType: [
      ["M", 2],
      ["N", 2],
      ["R", 1]
    ]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const visible = m.threadEntry.all().filter(and(eq("thread_id", 101), lacksBit("flags", ENTRY_FLAG.HIDDEN, FLAG_WIDTH.entry)));
    const staff = await visible.sort("created").sort("id").list();
    // render(['M', 'R', 'user_id' => $thisclient->getId()]): type IN (M, R) OR user_id = the client
    const client = await visible.filter(or(inList("type", ["M", "R"]), eq("user_id", 1))).sort("created").sort("id").list();
    const desc = await visible.sort("id", true).list();
    const counts = await m.attachment
      .all()
      .filter(and(eq("type", ATTACH.THREAD_ENTRY), eq("inline", false), inList("object_id", ids(staff, "id"))))
      .groupBy("object_id", (a) => ({ n: a.count() }));
    const allEntryIds = ids(await m.threadEntry.all().filter(eq("thread_id", 101)).select({ id: true }), "id");
    const numAttachments = await m.attachment.all().filter(and(eq("type", ATTACH.THREAD_ENTRY), inList("object_id", allEntryIds))).count();
    const perType = await visible.groupBy("type", (a) => ({ n: a.count() }));
    return {
      staff: ids(staff, "id"),
      client: ids(client, "id"),
      desc: ids(desc, "id"),
      hasAttachments: counts.map((c) => [num(c.key), c.n]).sort((x, y) => x[0]! - y[0]!),
      numAttachments,
      entriesPerType: perType.map((p) => [p.key, p.n]).sort()
    };
  }
);

// GAP · Bit flags. osTicket stores every boolean option as a bit in `flags` and queries them with the
// ORM's `flags__hasbit` lookup (`flags & B != 0`): ThreadEntry::FLAG_HIDDEN/SYSTEM/CHILD, Dept::FLAG_ACTIVE,
// Topic::FLAG_ACTIVE, CustomQueue::FLAG_QUEUE/PUBLIC/DISABLED, SLA::FLAG_ACTIVE… It sets and clears them
// with `|=` / `&= ~` (ThreadEntry::setFlag, Ticket::setMergeType, ThreadEntry::setExtra on merge). The
// ORM has no bitwise operator in filters or value expressions. Workaround pinned: "has bit B" is an IN-list
// over the column's value domain (models.ts hasBit: 2^(width-1) literals — 1,024 for thread entries); set =
// `patchWhere(lacksBit, flags + B)`, clear = `patchWhere(hasBit, flags - B)` (the filter makes `|=`/`&= ~`
// idempotent). The shorter arithmetic test `flags % 2B >= B` agrees on six engines but crashes pg-mem
// (bugs.test.ts osticket-9), and a mask of k bits needs k terms either way.
ostCase(
  "GAP flags__hasbit / setFlag without a bitwise operator: IN-list over the flag domain, filtered set and clear",
  {
    system: [1006],
    original: [1001, 1010, 1020, 1030, 1040, 1050, 1060],
    activeDepts: [1, 2, 3, 4, 5],
    changed: [2, 0],
    setTwice: [
      [1010, ENTRY_FLAG.ORIGINAL_MESSAGE | ENTRY_FLAG.CHILD],
      [1011, ENTRY_FLAG.BALANCED | ENTRY_FLAG.CHILD]
    ],
    cleared: [[1005, ENTRY_FLAG.BALANCED]]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const system = sortedIds(await m.threadEntry.all().filter(hasBit("flags", ENTRY_FLAG.SYSTEM, FLAG_WIDTH.entry)).list(), "id");
    const original = sortedIds(await m.threadEntry.all().filter(hasBit("flags", ENTRY_FLAG.ORIGINAL_MESSAGE, FLAG_WIDTH.entry)).list(), "id");
    const activeDepts = sortedIds(await m.department.all().filter(hasBit("flags", DEPT_FLAG.ACTIVE, FLAG_WIDTH.dept)).list(), "id");
    // ThreadEntry::setExtra() → saveExtra(): setFlag(FLAG_CHILD) on every entry of a thread, set-based. Twice:
    // the second application must be a no-op (|= is idempotent).
    const setChild = () =>
      m.threadEntry.patchWhere(and(eq("thread_id", 102), lacksBit("flags", ENTRY_FLAG.CHILD, FLAG_WIDTH.entry)), { flags: add(field("flags"), ENTRY_FLAG.CHILD) });
    const changed = [await setChild(), await setChild()];
    const setTwice = (await m.threadEntry.all().filter(eq("thread_id", 102)).sort("id").list()).map((e) => [e.id, e.flags]);
    // clearFlag(FLAG_HIDDEN): `flags &= ~B`
    await m.threadEntry.patchWhere(and(eq("id", 1005), hasBit("flags", ENTRY_FLAG.HIDDEN, FLAG_WIDTH.entry)), { flags: sub(field("flags"), ENTRY_FLAG.HIDDEN) });
    const cleared = (await m.threadEntry.all().filter(eq("id", 1005)).list()).map((e) => [e.id, e.flags]);
    return { system, original, activeDepts, changed, setTwice, cleared };
  }
);

// SUPPORTED · ThreadEntry::create(): flags computed in PHP (|= FLAG_BALANCED for html, FLAG_REPLY_USER for
// one recipient), `pid` from $vars['reply_to'], recipients JSON, a long body. ThreadEntry::$meta joins
// 'parent' (pid → ThreadEntry.id) and 'children' (reverse): the reply tree is walked one level per query,
// as getParent() does. osTicket stores bodies below 65,000 characters inline (`mb_strlen($body) >= 65000`
// spills to an attachment); this body is ~60,000 characters of mostly ASCII with emoji and CJK so it stays
// under MySQL TEXT's 65,535 *bytes* (a multibyte body of the same length fails there — bugs.test.ts osticket-7).
ostCase(
  "SUPPORTED ThreadEntry::create — reply tree via pid, children/ancestors, recipients JSON, ~60k-char unicode body",
  {
    childrenOf1002: [1004],
    childrenOf1004: [1005, 2002],
    ancestors: [2002, 1004, 1002, 1001],
    flags: ENTRY_FLAG.BALANCED | ENTRY_FLAG.REPLY_USER,
    bodyIntact: true,
    bodyLength: 60010,
    recipients: { to: [{ name: "Ada Lovelace", email: "ada@example.com" }] },
    lastresponse: NOW,
    longBodies: [2002]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const body = `<p>${"Turn it off and on again. ".repeat(2307)}🔥🧯 还是着火了 — ça brûle</p>`.slice(0, 60034);
    const recipients = { to: [{ name: "Ada Lovelace", email: "ada@example.com" }] };
    const [replyTo] = await m.threadEntry.all().filter(eq("id", 1004)).list();
    let flags = 0;
    flags |= ENTRY_FLAG.BALANCED; // html
    flags |= recipients.to.length > 1 ? ENTRY_FLAG.REPLY_ALL : ENTRY_FLAG.REPLY_USER;
    const id = await nextId(m.threadEntry, "id");
    m.threadEntry.save(
      m.threadEntry.createInstance({
        uuid: `te:${id}`, id, thread_id: 101, pid: replyTo!.id, type: "R", staff_id: AGENT, poster: "Jane Agent",
        body, format: "html", flags, recipients, created: new Date(NOW), updated: new Date(NOW)
      })
    );
    // Ticket::onResponse(): thread.lastresponse / ticket.lastupdate
    const [thread] = await m.thread.all().filter(eq("id", 101)).list();
    thread!.lastresponse = new Date(NOW);
    m.thread.save(thread!);
    await m.threadEntry.persist();

    const children = async (pid: number) => sortedIds(await m.threadEntry.all().filter(eq("pid", pid)).list(), "id");
    const ancestors: number[] = [];
    let cursor: number | undefined = id;
    while (cursor) {
      const [entry] = await m.threadEntry.all().filter(eq("id", cursor)).list();
      ancestors.push(entry!.id);
      cursor = entry!.pid || undefined;
    }
    const [stored] = await m.threadEntry.all().filter(eq("id", id)).list();
    const [storedThread] = await m.thread.all().filter(eq("id", 101)).list();
    // the 65,000-character threshold, as a filter: none of the stored bodies needs to spill
    const longBodies = sortedIds(await m.threadEntry.all().filter(includesText("body", "Turn it off and on again. Turn")).list(), "id");
    return {
      childrenOf1002: await children(1002),
      childrenOf1004: await children(1004),
      ancestors,
      flags: stored!.flags,
      bodyIntact: stored!.body === body,
      bodyLength: stored!.body.length,
      recipients: stored!.recipients,
      lastresponse: ms(storedThread!.lastresponse),
      longBodies
    };
  }
);

// SUPPORTED · ThreadEvents::log($object, $state, $data, $user, $annul) + annul(): reopening a ticket logs
// 'reopened' and annuls its earlier 'closed' events (`->filter(['event_id' => …])->update(['annulled' => 1])`
// → patchWhere). Thread::getEvents() in timestamp order. The dashboard's ticket_stats (KEY (timestamp,
// event_id)): events in a date range, not annulled, per event type, ticket threads only.
ostCase(
  "SUPPORTED ThreadEvents::log + annul, getEvents, per-event stats over a date range (annulled excluded)",
  {
    annulled: 1,
    events103: [
      [2, EVENT.created, false],
      [3, EVENT.closed, true],
      [13, EVENT.reopened, false]
    ],
    data3: { status: [2, "Resolved"] },
    stats: [
      [EVENT.created, 6],
      [EVENT.closed, 1],
      [EVENT.reopened, 1],
      [EVENT.assigned, 1],
      [EVENT.overdue, 1]
    ],
    perDeptClosed: [[1, 1]]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    // Ticket::reopen() → logEvent('reopened', false, null, 'closed'). annul() is "->update(['annulled' => 1])";
    // patchWhere({ annulled: true }) is the direct port but crashes SQLite (boolean patch — bugs.test.ts osticket-6), so
    // the rows are loaded and saved instead.
    const toAnnul = await m.threadEvent.all().filter(and(eq("thread_id", 103), eq("event_id", EVENT.closed))).list();
    for (const e of toAnnul) {
      e.annulled = true;
      m.threadEvent.save(e);
    }
    const annulled = toAnnul.length;
    const id = await nextId(m.threadEvent, "id");
    m.threadEvent.save(
      m.threadEvent.createInstance({
        uuid: `ev:${id}`, id, thread_id: 103, thread_type: OBJ.TICKET, event_id: EVENT.reopened, staff_id: AGENT, dept_id: 4,
        topic_id: 11, username: "jane", uid: AGENT, uid_type: "S", timestamp: new Date(NOW)
      })
    );
    await m.threadEvent.persist();
    const events103 = (await m.threadEvent.all().filter(eq("thread_id", 103)).sort("timestamp").sort("id").list()).map((e) => [e.id, e.event_id, e.annulled]);
    const [three] = await m.threadEvent.all().filter(eq("id", 3)).list();
    const window = and(between("timestamp", at(-80).getTime(), NOW), eq("annulled", false), eq("thread_type", OBJ.TICKET));
    const stats = await m.threadEvent.all().filter(window).groupBy("event_id", (a) => ({ n: a.count() }));
    const order: number[] = [EVENT.created, EVENT.closed, EVENT.reopened, EVENT.assigned, EVENT.overdue];
    const perDept = await m.threadEvent.all().filter(and(window, eq("event_id", EVENT.closed))).groupBy("dept_id", (a) => ({ n: a.count() }));
    return {
      annulled,
      events103,
      data3: three!.data,
      stats: stats.map((s) => [num(s.key), s.n]).sort((x, y) => order.indexOf(x[0]!) - order.indexOf(y[0]!)),
      perDeptClosed: perDept.map((s) => [num(s.key), s.n])
    };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Attachments and files — class.attachment.php, class.file.php
// ═════════════════════════════════════════════════════════════════════════════════════════════════

// SUPPORTED · AttachmentFile::create(): dedupe on (signature, size) — an identical upload returns the
// existing file; ThreadEntry::createAttachment(): one ost_attachment row per (object, file), the UNIQUE KEYs
// `file-type` (object_id, file_id, type) and `file_object` (file_id, object_id) refuse a second link;
// Attachment::lookupByFileHash() (file__key join → semi-join); GenericAttachments' inline filter;
// Thread::render()'s precache "AttachmentFile where attachments__thread_entry__thread__id = X" (two hops,
// and the polymorphic pitfall: an 'E' attachment shares object_id 1001 with thread entry 1001);
// Attachment::staffCanDownloadFromParents()'s keyset scan "ORDER BY object_id, id … object_id > ? OR
// (object_id = ? AND id > ?) LIMIT n" (hand-written seek and `page()`), and the 5 GiB bigint size.
ostCase(
  "SUPPORTED attachments: dedupe by (signature,size), unique links, lookupByFileHash, inline split, thread files, keyset scan, 5 GiB size",
  {
    dedupe: { reused: 1, created: 7, files: 7 },
    relink: "rejected",
    otherEntry: "ok",
    byHash: [2],
    inline: [2],
    attached: [3],
    threadFiles: [1, 3],
    scanManual: [
      [1001, 1],
      [1002, 7],
      [1004, 3],
      [1010, 4]
    ],
    scanPaged: [
      [
        [1001, 1],
        [1002, 7]
      ],
      [
        [1004, 3],
        [1010, 4]
      ]
    ],
    big: [[6, 5368709120]]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const upload = async (signature: string, size: number, name: string) => {
      const [existing] = await m.file.all().filter(and(eq("signature", signature), eq("size", size))).list();
      if (existing) return existing.id;
      const id = await nextId(m.file, "id");
      m.file.save(m.file.createInstance({ uuid: `file:${id}`, id, signature, size, key: `k${id}`, name, type: "image/png", created: new Date(NOW) }));
      await m.file.persist();
      return id;
    };
    const reused = await upload("sig-a", 48213, "screenshot (1).png");
    const created = await upload("sig-a", 48214, "screenshot-edited.png");
    const files = await m.file.all().count();

    const link = async (uuid: string, objectId: number, fileId: number) => {
      const orm2 = await open(backend); // a fresh request, so a refused insert leaves nothing cached behind
      const id = Number(uuid.split(":")[1]);
      orm2.m.attachment.save(orm2.m.attachment.createInstance({ uuid, id, object_id: objectId, type: ATTACH.THREAD_ENTRY, file_id: fileId }));
      try {
        await orm2.m.attachment.persist();
        return "ok";
      } catch {
        return "rejected";
      }
    };
    const relink = await link("att:90", 1001, 1);
    const otherEntry = await link("att:7", 1002, 1);

    const keyFiles = ids(await m.file.all().filter(eq("key", "kInline")).select({ id: true }), "id");
    const byHash = sortedIds(await m.attachment.all().filter(and(inList("file_id", keyFiles), eq("object_id", 1004))).list(), "id");
    const of1004 = m.attachment.all().filter(and(eq("type", ATTACH.THREAD_ENTRY), eq("object_id", 1004)));
    const inline = sortedIds(await of1004.filter(eq("inline", true)).list(), "id");
    const attached = sortedIds(await of1004.filter(eq("inline", false)).list(), "id");

    const entryIds = ids(await m.threadEntry.all().filter(eq("thread_id", 101)).select({ id: true }), "id");
    const fileIds = [...new Set(ids(await m.attachment.all().filter(and(eq("type", ATTACH.THREAD_ENTRY), inList("object_id", entryIds))).select({ file_id: true }), "file_id"))];
    const threadFiles = sortedIds(await m.file.all().filter(inList("id", fileIds)).list(), "id");

    const refs = m.attachment.all().filter(and(eq("file_id", 1), inList("type", [ATTACH.THREAD_ENTRY, ATTACH.FORM_ENTRY])));
    const scanManual: number[][] = [];
    let after: [number, number] | null = null;
    for (;;) {
      const seek: Expression | null = after ? or(gt("object_id", after[0]), and(eq("object_id", after[0]), gt("id", after[1]))) : null;
      const page: Array<{ object_id: number; id: number }> = await (seek ? refs.filter(seek) : refs).sort("object_id").sort("id").slice(0, 3).list();
      for (const row of page) scanManual.push([row.object_id, row.id]);
      if (page.length < 3) break;
      after = [page[2]!.object_id, page[2]!.id];
    }
    const scanPaged: number[][][] = [];
    let cursor: string | null = null;
    do {
      const page = await refs.sort("object_id").sort("id").page({ limit: 2, after: cursor });
      scanPaged.push(page.items.map((row) => [row.object_id, row.id]));
      cursor = page.nextCursor;
    } while (cursor);
    const big = (await m.file.all().filter(gt("size", 2 ** 32)).list()).map((f) => [f.id, f.size]);
    return { dedupe: { reused, created, files }, relink, otherEntry, byHash, inline, attached, threadFiles, scanManual, scanPaged, big };
  }
);

// GAP · AttachmentFile::deleteOrphans(): "files where attachments__object_id__isnull AND ft = 'T' AND
// created < NOW() - INTERVAL 1 DAY", then delete each. Two things are missing: an anti-join (LEFT JOIN …
// IS NULL / NOT EXISTS) and a delete-by-filter. Workaround pinned: read every referenced file id from
// ost_attachment, then `notInList` — the list grows with the attachment table — and remove the orphans one
// by one. The logo (ft 'L') and the fresh upload (< 1 day) survive.
ostCase(
  "GAP AttachmentFile::deleteOrphans — anti-join via notInList(all referenced ids) + remove each",
  { orphans: [4], remaining: [1, 2, 3, 5, 6] },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const referenced = [...new Set(ids(await m.attachment.all().select({ file_id: true }), "file_id"))];
    const orphans = await m.file.all().filter(and(notInList("id", referenced), eq("ft", "T"), lt("created", NOW - 86_400_000))).list();
    for (const f of orphans) m.file.remove(f);
    await m.file.persist();
    return { orphans: sortedIds(orphans, "id"), remaining: sortedIds(await m.file.all().list(), "id") };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Dynamic forms (EAV) — class.dynamic_forms.php, class.ticket.php (loadDynamicData), class.topic.php
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * Ticket::loadDynamicData(): DynamicFormEntryAnswer where entry__object_type = 'T' AND entry__object_id =
 * ticket, keyed by `mb_strtolower(field.name) ?: 'field.'.field.id`, in DynamicFormEntryAnswer's ordering
 * ('field__sort') within the entries' own ordering ('sort'). The join to form_entry is a semi-join; the
 * field comes along through the eager `field` relation (select_related('field')); ORDER BY a joined column
 * isn't expressible, so the (entry.sort, field.sort) order is applied in memory.
 */
async function loadDynamicData(m: OsticketModels, ticketId: number) {
  const entries = await m.formEntry.all().filter(and(eq("object_type", OBJ.TICKET), eq("object_id", ticketId))).sort("sort").sort("id").list();
  const position = new Map(entries.map((e, i) => [e.id, i]));
  const answers = await m.formEntryValues.all().filter(inList("entry_id", entries.map((e) => e.id))).list();
  answers.sort((a, b) => position.get(a.entry_id)! - position.get(b.entry_id)! || a.field!.sort - b.field!.sort);
  return answers.map((a) => [a.field!.name.toLowerCase() || `field.${a.field!.id}`, a.value ?? null, a.value_id ?? null]);
}

// SUPPORTED · Ticket::loadDynamicData() / getAnswer(): the EAV read with `value` (text, nullable) and
// `value_id` (the id of a selection), across two form entries of different forms for one ticket.
ostCase(
  "SUPPORTED Ticket::loadDynamicData — EAV answers via entry (object_type,object_id), keyed by field name, value + value_id",
  {
    ticket2: [
      ["subject", "Coffee machine — Café ☕ leaking", null],
      ["priority", '{"3":"High"}', 3],
      ["serial", "SN-0042", null],
      ["model", "XK-9", null],
      ["warranty", '{"y":"Yes"}', null]
    ],
    ticket1: [
      ["subject", "Printer on fire", null],
      ["priority", '{"2":"Normal"}', 2],
      ["field.23", null, null]
    ],
    userForm: [
      ["email", "ada@example.com", null],
      ["name", "Ada Lovelace", null]
    ]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const userEntries = await m.formEntry.all().filter(and(eq("object_type", OBJ.USER), eq("object_id", 1))).list();
    const userAnswers = await m.formEntryValues.all().filter(inList("entry_id", ids(userEntries, "id"))).list();
    userAnswers.sort((a, b) => a.field!.sort - b.field!.sort);
    return {
      ticket2: await loadDynamicData(m, 2),
      ticket1: await loadDynamicData(m, 1),
      userForm: userAnswers.map((a) => [a.field!.name, a.value ?? null, a.value_id ?? null])
    };
  }
);

// SUPPORTED · DynamicFormEntry::saveAnswers(): for each answer "$a->set('value', $val[0]); $a->set('value_id',
// $val[1]); … $a->save()" — an INSERT or UPDATE by PRIMARY KEY (entry_id, field_id), counting the answers
// that were dirty; addMissingFields() inserts answers for fields added to the form later. Written two ways:
// by the natural-key uuid "<entry>:<field>" (whole row) and by `upsert` on the (entry_id, field_id) key.
// The composite primary key refuses a second row for the same pair under another uuid.
ostCase(
  "SUPPORTED DynamicFormEntry::saveAnswers — composite-PK writes (natural uuid and upsert), value/value_id, PK uniqueness",
  {
    dirty: 2,
    entry2: [
      [20, "Coffee machine leaking again", null],
      [22, '{"4":"Emergency"}', 4],
      [23, null, null]
    ],
    entry4: [
      [20, "Can't log in (SSO)", null],
      [22, '{"4":"Emergency"}', 4],
      [23, "VIP", null]
    ],
    duplicate: "rejected",
    count: 16
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const fields = new Map((await m.formField.all().list()).map((f) => [f.id, f]));
    const current = new Map((await m.formEntryValues.all().filter(eq("entry_id", 2)).list()).map((a) => [a.field_id, a]));
    const incoming: Array<[number, string | undefined, number | undefined]> = [
      [20, "Coffee machine leaking again", undefined],
      [22, '{"4":"Emergency"}', 4],
      [23, undefined, undefined] // addMissingFields(): a field with no answer yet
    ];
    let dirty = 0;
    for (const [fieldId, value, valueId] of incoming) {
      const before = current.get(fieldId);
      if (before && before.value === value && (before.value_id ?? undefined) === valueId) continue; // FieldUnchanged
      if (before && (before.value !== value || before.value_id !== valueId)) dirty++;
      m.formEntryValues.save(
        m.formEntryValues.createInstance({
          uuid: `2:${fieldId}`, entry_id: 2, field_id: fieldId, field: fields.get(fieldId)!,
          ...(value !== undefined ? { value } : {}), ...(valueId !== undefined ? { value_id: valueId } : {})
        })
      );
    }
    await m.formEntryValues.persist();
    await m.formEntryValues.upsert(and(eq("entry_id", 4), eq("field_id", 20)), { set: { value: "Can't log in (SSO)" }, setOnInsert: { entry_id: 4, field_id: 20 } });
    await m.formEntryValues.upsert(and(eq("entry_id", 4), eq("field_id", 23)), { set: { value: "VIP" }, setOnInsert: { entry_id: 4, field_id: 23 } });

    const again = await open(backend);
    again.m.formEntryValues.save(again.m.formEntryValues.createInstance({ uuid: "dup", entry_id: 2, field_id: 20, value: "dup" }));
    const duplicate = await again.m.formEntryValues.persist().then(() => "ok", () => "rejected");

    const read = async (entryId: number) =>
      (await m.formEntryValues.all().filter(eq("entry_id", entryId)).sort("field_id").list()).map((a) => [a.field_id, a.value ?? null, a.value_id ?? null]);
    return { dirty, entry2: await read(2), entry4: await read(4), duplicate, count: await m.formEntryValues.all().count() };
  }
);

// GAP · The ticket__cdata crosstab. DynamicForm::getCrossTabQuery() builds the materialized view as
// "SELECT entry.object_id, MAX(IF(field.id='20', coalesce(ans.value_id, ans.value), NULL)) AS subject, …
//  FROM form_entry JOIN form_entry_values JOIN form_field WHERE object_type='T' GROUP BY entry.object_id",
// and updateDynamicDataView() keeps it current with "INSERT … SET `subject` = ? ON DUPLICATE KEY UPDATE".
// The numeric columns pivot natively (`groupBy` + `max(cond(field_id = 22, value_id, null))`, pushed down
// as MAX(CASE …)). A *text* column cannot: aggregates are numeric-only (the reference ignores strings), so
// the subject is pivoted in the application, and the queue's "Subject" sort (cdata__subject) is a sort on
// the cdata side + an in-memory reorder of the tickets (no ORDER BY a joined column).
ostCase(
  "GAP ticket__cdata crosstab — numeric pivot via groupBy+max(cond), text pivot in the app, upsert per answer, sort by cdata",
  {
    numericPivot: [
      [1, 2],
      [2, 3],
      [3, 2],
      [4, 4]
    ],
    cdata: [
      [1, "Printer on fire", 2],
      [2, "Coffee machine — Café ☕ leaking!", 3],
      [3, "Résumé upload fails", 2],
      [4, "Can't log in", 4]
    ],
    openBySubject: [4, 2, 1]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const entries = await m.formEntry.all().filter(and(eq("object_type", OBJ.TICKET), eq("form_id", 2))).list();
    const ticketOf = new Map(entries.map((e) => [e.id, e.object_id]));
    const numeric = await m.formEntryValues
      .all()
      .filter(inList("entry_id", ids(entries, "id")))
      .groupBy("entry_id", (a) => ({ priority: a.max(cond(cmp(field("field_id"), "=", 22), field("value_id"), null)) }));
    const numericPivot = numeric.map((row) => [ticketOf.get(num(row.key))!, row.priority]).sort((x, y) => x[0]! - y[0]!);

    // text pivot: MAX(IF(field.id = 20, coalesce(value_id, value), NULL)) in the application
    const answers = await m.formEntryValues.all().filter(inList("entry_id", ids(entries, "id"))).list();
    const rows = new Map<number, { subject?: string; priority?: number }>();
    for (const a of answers) {
      const row = rows.get(ticketOf.get(a.entry_id)!) ?? {};
      if (a.field_id === 20) row.subject = a.value_id !== undefined ? String(a.value_id) : a.value;
      if (a.field_id === 22) row.priority = a.value_id;
      rows.set(ticketOf.get(a.entry_id)!, row);
    }
    for (const [ticketId, row] of rows) await m.ticketCdata.upsert(eq("ticket_id", ticketId), { set: row, setOnInsert: { ticket_id: ticketId } });
    // updateDynamicDataView() for one changed answer: only that column
    await m.ticketCdata.upsert(eq("ticket_id", 2), { set: { subject: "Coffee machine — Café ☕ leaking!" }, setOnInsert: { ticket_id: 2 } });
    const cdata = (await m.ticketCdata.all().sort("ticket_id").list()).map((c) => [c.ticket_id, c.subject, c.priority ?? null]);

    // open-tickets queue sorted by the Subject column (cdata__subject)
    const open = ids(await m.ticket.all().filter(eq("status_id", STATUS.open)).select({ ticket_id: true }), "ticket_id");
    const bySubject = await m.ticketCdata.all().filter(inList("ticket_id", open)).sort("subject").list();
    return { numericPivot, cdata, openBySubject: ids(bySubject, "ticket_id") };
  }
);

/** Topic::getForms(): help_topic_form for the topic in `sort` order, select_related('form'), `extra.disable` applied. */
async function topicForms(m: OsticketModels, topicId: number) {
  const links = await m.helpTopicForm.all().filter(eq("topic_id", topicId)).sort("sort").list();
  const out: Array<[number, number[]]> = [];
  for (const link of links) {
    if (!link.form) continue; // the form is (soft-)deleted
    const fields = await m.formField.all().filter(eq("form_id", link.form.id)).sort("sort").list();
    out.push([link.form.id, ids(fields, "id").filter((id) => !link.extra.disable.includes(id))]);
  }
  return out;
}

// SUPPORTED · Many-to-many with ordering and payload: help_topic_form (topic ⇄ form, `sort`, JSON `extra`
// with the disabled field ids). Topic::getForms() reads it in sort order with the form eager-loaded;
// Topic::updateForms() re-sorts the kept links, deletes the dropped non-ticket ones and inserts new ones.
ostCase(
  "SUPPORTED help_topic_form — ordered many-to-many with JSON payload: getForms, updateForms (reorder/add/drop)",
  {
    before: [
      [2, [20, 21, 22, 23]],
      [3, [31, 30]]
    ],
    topic11: [
      [3, [31, 30, 32]],
      [2, [20, 21, 22]]
    ],
    after: [
      [3, [31, 30]],
      [1, [10, 11]],
      [2, [20, 21, 22, 23]]
    ],
    links: [
      [1, 3],
      [2, 1],
      [5, 2]
    ]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const before = await topicForms(m, 10);
    const topic11 = await topicForms(m, 11);
    // updateForms($vars['forms'] = [3, 1, 2]): kept links get sort = index+1, new ones are inserted
    const wanted = [3, 1, 2];
    const links = await m.helpTopicForm.all().filter(eq("topic_id", 10)).list();
    for (const link of links) {
      const idx = wanted.indexOf(link.form_id);
      if (idx >= 0) {
        link.sort = idx + 1;
        m.helpTopicForm.save(link);
      } else if (link.form?.type !== "T") m.helpTopicForm.remove(link);
    }
    const id = await nextId(m.helpTopicForm, "id");
    const [form1] = await m.form.all().filter(eq("id", 1)).list();
    m.helpTopicForm.save(m.helpTopicForm.createInstance({ uuid: `htf:${id}`, id, topic_id: 10, form_id: 1, sort: 2, extra: { disable: [] }, form: form1! }));
    await m.helpTopicForm.persist();
    const after = await topicForms(m, 10);
    const rows = (await m.helpTopicForm.all().filter(eq("topic_id", 10)).sort("id").list()).map((l) => [l.id, l.sort]);
    return { before, topic11, after, links: rows };
  }
);

// SUPPORTED · DynamicForm::delete() is a soft delete ("Soft Delete: Mark the form as deleted"); the admin
// list (staff/dynamic-forms.inc.php) excludes deleted forms and the topic editor (helptopic.inc.php) does
// too. Ported to `softDelete`: `remove()` stamps the marker, default reads hide it, `includeDeleted()`
// lists it, `restore()` brings it back, and the topic's relation to it reads as null while deleted.
ostCase(
  "SUPPORTED DynamicForm::delete as soft delete — hidden from listings and topic forms, includeDeleted, restore",
  { live: [1, 2], all: [1, 2, 3], deletedMarked: true, topic10: [[2, [20, 21, 22, 23]]], restored: [1, 2, 3], topic10After: [[2, [20, 21, 22, 23]], [3, [31, 30]]] },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const [hardware] = await m.form.all().filter(eq("id", 3)).list();
    m.form.remove(hardware!);
    await m.form.persist();
    const fresh = await open(backend); // the next request
    const live = sortedIds(await fresh.m.form.all().list(), "id");
    const everything = await fresh.m.form.all().includeDeleted().sort("id").list();
    // typed as `deletedAt` although the marker is `deleted_at` (bugs.test.ts osticket-10) — read it untyped
    const deletedMarked = (everything.find((f) => f.id === 3) as unknown as { deleted_at?: unknown }).deleted_at instanceof Date;
    const topic10 = await topicForms(fresh.m, 10);
    await fresh.m.form.restore("f:3");
    const again = await open(backend);
    return {
      live,
      all: ids(everything, "id"),
      deletedMarked,
      topic10,
      restored: sortedIds(await again.m.form.all().list(), "id"),
      topic10After: await topicForms(again.m, 10)
    };
  }
);

// GAP · A soft-deleted form must still render the answers already stored against it: DynamicFormEntry's
// 'form' join loads the deleted form (osTicket only excludes deleted forms from *listings*), so an old
// ticket keeps showing its "Hardware Details". The ORM hides soft-deleted rows from `get()`, `getMany()`
// and relation loading with no per-call opt-out (`includeDeleted()` exists only on a query collection),
// so the entry's `form` relation comes back null. Workaround pinned: re-read the form with
// `all().includeDeleted().filter(eq("id", …))` for every entry whose relation is null.
ostCase(
  "GAP soft-deleted form behind an existing entry: get()/relation return null, includeDeleted() query works",
  { relation: null, get: null, viaQuery: [3, "Hardware Details"] },
  async (backend) => {
    const { m } = await helpdesk(backend);
    m.form.remove((await m.form.all().filter(eq("id", 3)).list())[0]!);
    await m.form.persist();
    const fresh = await open(backend);
    const [entry] = await fresh.m.formEntry.all().filter(eq("id", 3)).list();
    const [viaQuery] = await fresh.m.form.all().includeDeleted().filter(eq("id", entry!.form_id)).list();
    return { relation: entry!.form, get: await fresh.m.form.get("f:3"), viaQuery: [viaQuery!.id, viaQuery!.title] };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Trees — class.topic.php, class.dept.php, class.queue.php, class.search.php (SavedQueue)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/** Topic::getHelpTopics($publicOnly, $disabled): one sorted read, parent names resolved in PHP. */
async function getHelpTopics(m: OsticketModels, publicOnly: boolean, disabled: boolean): Promise<Array<[number, string]>> {
  const rows = await m.helpTopic.all().sort("sort").list();
  const topics = new Map(rows.map((t) => [t.topic_id, { pid: t.topic_pid, public: t.ispublic, disabled: !has(t.flags, TOPIC_FLAG.ACTIVE), topic: t.topic }]));
  const names = new Map<number, string>();
  for (const [id, start] of topics) {
    let info = start;
    let name = info.topic;
    const loop = new Set([id]);
    let parent: typeof info | false = false;
    while (info.pid && topics.has(info.pid)) {
      const pid = info.pid;
      info = topics.get(pid)!;
      name = `${info.topic} / ${name}`;
      if (parent && parent.disabled) topics.get(id)!.disabled = true; // cascade disabled flag
      if (loop.has(info.pid)) break;
      loop.add(info.pid);
      parent = info;
    }
    names.set(id, name);
  }
  const out: Array<[number, string]> = [];
  for (const [id, name] of names) {
    const info = topics.get(id)!;
    if (publicOnly && !info.public) continue;
    if (info.disabled && !disabled) continue;
    out.push([id, name]);
  }
  return out;
}

// SUPPORTED · Topic::getHelpTopics(): `values_flat(topic_id, topic_pid, ispublic, flags, topic)->order_by
// ('sort')` then the parent chain is resolved in PHP into "Parent / Child" names, with a loop guard and a
// disabled flag that cascades from a disabled ancestor; getPublicHelpTopics() / getAllHelpTopics();
// Topic::getIdByName($name, $pid) by (topic, topic_pid) with 0 as the root.
ostCase(
  "SUPPORTED Topic::getHelpTopics — topic_pid hierarchy, full names, cascading disabled, public/all, getIdByName",
  {
    all: [
      [1, "General Inquiry"],
      [2, "Feedback"],
      [10, "Report a Problem"],
      [11, "Report a Problem / Access Issue"],
      [12, "Report a Problem / Café & Kitchen ☕"],
      [13, "Report a Problem / Access Issue / Password Reset"],
      [14, "Report a Problem / Old Hardware"],
      [15, "Report a Problem / Old Hardware / Printers"]
    ],
    enabled: [1, 2, 10, 11, 12, 13],
    public: [1, 2, 10, 11, 12, 13],
    idByName: [11, 0, 1]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const idByName = async (name: string, pid: number) =>
      (await m.helpTopic.all().filter(and(eq("topic", name), eq("topic_pid", pid))).list())[0]?.topic_id ?? 0;
    return {
      all: await getHelpTopics(m, false, true),
      enabled: (await getHelpTopics(m, false, false)).map(([id]) => id),
      public: (await getHelpTopics(m, true, false)).map(([id]) => id),
      idByName: [await idByName("Access Issue", 10), await idByName("Access Issue", 0), await idByName("General Inquiry", 0)]
    };
  }
);

// SUPPORTED · Topic::delete(): "self::objects()->filter(['topic_pid' => id])->update(['topic_pid' => 0])" and
// "UPDATE ticket SET topic_id=0 WHERE topic_id=?" (patchWhere), then Topic::updateSortOrder(): names sorted
// and written back in one "INSERT … (topic_id, sort) VALUES … ON DUPLICATE KEY UPDATE sort=VALUES(sort)"
// (one persist of many saves).
ostCase(
  "SUPPORTED Topic::delete — re-parent children, detach tickets (patchWhere), updateSortOrder bulk write",
  {
    reparented: 3,
    detached: 2,
    topics: [
      [11, 0, 1],
      [13, 11, 2],
      [12, 0, 3],
      [2, 0, 4],
      [1, 0, 5],
      [14, 0, 6],
      [15, 14, 7]
    ],
    ticketTopics: [
      [1, 1],
      [6, 0],
      [7, 0]
    ]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const [topic] = await m.helpTopic.all().filter(eq("topic_id", 10)).list();
    m.helpTopic.remove(topic!);
    await m.helpTopic.persist();
    const reparented = await m.helpTopic.patchWhere(eq("topic_pid", 10), { topic_pid: 0 });
    const detached = await m.ticket.patchWhere(eq("topic_id", 10), { topic_id: 0 });
    // updateSortOrder(): sort by full name (code-point order here), write positions back in one flush
    const names = await getHelpTopics(m, false, true);
    names.sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    const position = new Map(names.map(([id], i) => [id, i + 1]));
    for (const t of await m.helpTopic.all().list()) {
      t.sort = position.get(t.topic_id)!;
      m.helpTopic.save(t);
    }
    await m.helpTopic.persist();
    const topics = (await m.helpTopic.all().sort("sort").list()).map((t) => [t.topic_id, t.topic_pid, t.sort]);
    const ticketTopics = (await m.ticket.all().filter(inList("ticket_id", [1, 6, 7])).sort("ticket_id").list()).map((t) => [t.ticket_id, t.topic_id]);
    return { reparented, detached, topics, ticketTopics };
  }
);

// SUPPORTED · Department tree. Dept::getDepartments() reads (id, pid, flags, name) ordered by name and
// resolves "Parent / Child" in PHP (activeonly = flags__hasbit FLAG_ACTIVE); Staff::getDepts() grants access
// to a department *and its descendants* with `path__contains '/<dept_id>/'` (includesText on the
// materialized path); a subtree is a prefix match; ancestors come from splitting the path; Dept::update()
// refuses a parent whose getFullPath() contains the department; Dept::getIdByName($name, $pid ?: null).
ostCase(
  "SUPPORTED department tree — full names, activeonly bit, path__contains access, subtree/ancestors, cycle check, getIdByName(pid NULL)",
  {
    byName: [3, 5, 6, 2, 1, 4],
    names: [
      [2, "Sales"],
      [6, "Sales / Legacy Desk"],
      [1, "Support"],
      [3, "Support / Billing"],
      [4, "Support / Tier 2"],
      [5, "Support / Tier 2 / Escalations"]
    ],
    active: [1, 2, 3, 4, 5],
    access4: [4, 5],
    subtree1: [1, 3, 4, 5],
    ancestors5: ["Support", "Tier 2", "Escalations"],
    cycle: "Parent Department cannot contain the current Department",
    idByName: [3, 2, 0],
    visibleTickets: [1, 2, 3, 4, 6, 7]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const rows = await m.department.all().sort("name").list();
    const byId = new Map(rows.map((d) => [d.id, d]));
    const names = rows.map((d) => {
      let name = d.name;
      let info = d;
      const loop = new Set([d.id]);
      while (info.pid && byId.has(info.pid)) {
        info = byId.get(info.pid)!;
        name = `${info.name} / ${name}`;
        if (loop.has(info.id)) break;
        loop.add(info.id);
      }
      return [d.id, name] as [number, string];
    });
    const active = sortedIds(await m.department.all().filter(hasBit("flags", DEPT_FLAG.ACTIVE, FLAG_WIDTH.dept)).list(), "id");
    const access4 = sortedIds(await m.department.all().filter(includesText("path", "/4/")).list(), "id");
    const subtree1 = sortedIds(await m.department.all().filter(startsWith("path", "/1/")).list(), "id");
    const [five] = await m.department.all().filter(eq("id", 5)).list();
    const chain = five!.path.split("/").filter(Boolean).map(Number);
    const ancestors = await m.department.all().filter(inList("id", chain)).list();
    const ancestors5 = chain.map((id) => ancestors.find((d) => d.id === id)!.name);
    // Dept::update(): pid = 5 for department 1
    const parent = five!;
    const cycle = parent.path.includes(`/${1}/`) ? "Parent Department cannot contain the current Department" : "ok";
    const idByName = async (name: string, pid: number | null) =>
      (await m.department.all().filter(and(eq("name", name), pid === null ? isNull("pid") : eq("pid", pid))).list())[0]?.id ?? 0;
    // the agent's ticket visibility: tickets in departments under /1/
    const deptIds = ids(await m.department.all().filter(includesText("path", "/1/")).select({ id: true }), "id");
    const visibleTickets = sortedIds(await m.ticket.all().filter(inList("dept_id", deptIds)).list(), "ticket_id");
    return {
      byName: ids(rows, "id"),
      // asort($requested_names): the resolved names in (code-point) order
      names: names.sort((a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)),
      active,
      access4,
      subtree1,
      ancestors5,
      cycle,
      idByName: [await idByName("Billing", 1), await idByName("Sales", null), await idByName("Billing", null)],
      visibleTickets
    };
  }
);

// SUPPORTED · UNIQUE KEY name (name, pid) on ost_department with a NULL pid for roots: as in MySQL, NULLs
// are distinct, so a second root "Support" is stored (osTicket's own duplicate check is getIdByName in PHP),
// while a second "Billing" under Support is refused. UNIQUE KEY name on ost_sla and ost_ticket_status.
ostCase(
  "SUPPORTED composite unique with a NULL member: department (name, pid), and UNIQUE name on sla/status",
  { rootTwin: "ok", childTwin: "rejected", slaTwin: "rejected", statusTwin: "rejected", roots: [1, 7] },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const attempt = async (write: (m: OsticketModels) => Promise<unknown>) => {
      const req = await open(backend);
      try {
        await write(req.m);
        return "ok";
      } catch {
        return "rejected";
      }
    };
    const rootTwin = await attempt(async (r) => {
      r.department.save(r.department.createInstance({ uuid: "d:7", id: 7, name: "Support", path: "/7/" }));
      await r.department.persist();
    });
    const childTwin = await attempt(async (r) => {
      r.department.save(r.department.createInstance({ uuid: "d:8", id: 8, pid: 1, name: "Billing", path: "/1/8/" }));
      await r.department.persist();
    });
    const slaTwin = await attempt(async (r) => {
      r.sla.save(r.sla.createInstance({ uuid: "sla:9", id: 9, name: "Default SLA", grace_period: 1 }));
      await r.sla.persist();
    });
    const statusTwin = await attempt(async (r) => {
      r.ticketStatus.save(r.ticketStatus.createInstance({ uuid: "st:9", id: 9, name: "Open", state: "open" }));
      await r.ticketStatus.persist();
    });
    const roots = sortedIds(await m.department.all().filter(and(eq("name", "Support"), isNull("pid"))).list(), "id");
    return { rootTwin, childTwin, slaTwin, statusTwin, roots };
  }
);

// GAP · Case-insensitive uniqueness and lookup. osTicket's tables are utf8 with utf8_general_ci, so
// `UNIQUE KEY topic (topic, topic_pid)` refuses "report a problem" next to "Report a Problem", and
// Topic::getIdByName() / Dept::getIdByName() / SLA and status names match case-insensitively. The ORM
// compares binary and has no ci collation, ci index or lower() expression. Workaround pinned: a lower-cased
// shadow column (`topic_key`, folded in JS so Unicode folds too) carries the unique key and the lookups.
// Without it, a binary unique accepts the twin and an exact lookup misses.
ostCase(
  "GAP utf8_general_ci uniqueness/lookup: binary compare misses, lower-cased shadow key enforces and finds",
  { shadowTwin: "rejected", binaryLookup: 0, shadowLookup: 10, unicodeLookup: 12, binaryTwin: "ok" },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const req = await open(backend);
    req.m.helpTopic.save(req.m.helpTopic.createInstance({ uuid: "ht:99", topic_id: 99, topic_pid: 0, topic: "report a problem", topic_key: "report a problem" }));
    const shadowTwin = await req.m.helpTopic.persist().then(() => "ok", () => "rejected");
    const binaryLookup = (await m.helpTopic.all().filter(eq("topic", "REPORT A PROBLEM")).list())[0]?.topic_id ?? 0;
    const shadowLookup = (await m.helpTopic.all().filter(eq("topic_key", "REPORT A PROBLEM".toLowerCase())).list())[0]?.topic_id ?? 0;
    const unicodeLookup = (await m.helpTopic.all().filter(eq("topic_key", "CAFÉ & KITCHEN ☕".toLowerCase())).list())[0]?.topic_id ?? 0;
    // a model keyed on the raw name (what a straight port of the schema declares) takes the twin
    const orm = new RepositoryManager({ backend });
    const raw = orm.define({ name: "ost_topic_binary", properties: { topic: text() }, indexes: [{ fields: ["topic"], unique: true }] });
    await orm.ready();
    raw.save(raw.createInstance({ topic: "Report a Problem" }));
    raw.save(raw.createInstance({ topic: "report a problem" }));
    const binaryTwin = await raw.persist().then(() => "ok", () => "rejected");
    return { shadowTwin, binaryLookup, shadowLookup, unicodeLookup, binaryTwin };
  }
);

/** The agent's queue visibility (getHierarchicalQueues / SavedQueue::counts filters). */
const visibleQueues = (staffId: number) =>
  and(
    or(and(eq("staff_id", 0), hasBit("flags", QUEUE_FLAG.PUBLIC, FLAG_WIDTH.queue)), hasBit("flags", QUEUE_FLAG.QUEUE, FLAG_WIDTH.queue), eq("staff_id", staffId)),
    lacksBit("flags", QUEUE_FLAG.DISABLED, FLAG_WIDTH.queue)
  );

// GAP · CustomQueue::getHierarchicalQueues(): visible queues ordered by "parent_id, CASE WHEN sort = 0 THEN
// 999 ELSE sort END, title", then nested in PHP (primary = real queues at the root, secondary = saved
// searches). The filter (with three bit tests) pushes down; ORDER BY an expression does not exist in the
// ORM. Workaround pinned: sort by parent_id in the store and finish the CASE/title ordering in memory —
// fine for a handful of queues, but it means `slice()`/`page()` cannot be used with that order.
ostCase(
  "GAP getHierarchicalQueues — bit-flag visibility pushes down; ORDER BY CASE sort=0 THEN 999 is done in memory",
  {
    primary: [
      [1, [8, 3, 2, 9]],
      [4, []]
    ],
    secondary: [
      [10, []],
      [5, []]
    ],
    fullNames: ["Open / Assigned", "Open / Overdue", "Open / Answered", "Open / Unanswered"]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const rows = await m.queue.all().filter(visibleQueues(AGENT)).sort("parent_id").list();
    const effective = (q: { sort: number }) => (q.sort === 0 ? 999 : q.sort);
    rows.sort((a, b) => a.parent_id - b.parent_id || effective(a) - effective(b) || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
    const forParent = (pid: number, primary: boolean): Array<[number, number[]]> =>
      rows
        .filter((q) => q.parent_id === pid && (pid !== 0 || has(q.flags, QUEUE_FLAG.QUEUE) === primary))
        .map((q) => [q.id, forParent(q.id, primary).map(([id]) => id)]);
    const byId = new Map(rows.map((q) => [q.id, q]));
    const fullName = (q: (typeof rows)[number]): string => (q.parent_id && byId.get(q.parent_id) ? `${fullName(byId.get(q.parent_id)!)} / ${q.title}` : q.title);
    return {
      primary: forParent(0, true),
      secondary: forParent(0, false),
      fullNames: rows.filter((q) => q.parent_id === 1).map(fullName)
    };
  }
);

// SUPPORTED · CustomQueue::save(): when parent_id changes, `$this->path = $this->buildPath()` and
// move_children() recursively rebuilds every descendant's path (one save per queue — osTicket itself does
// it row by row). Done level by level inside `orm.transaction` with saves only (patch is refused inside a
// transaction on the write-batching engines). The new subtree is then a prefix query on `path`.
ostCase(
  "SUPPORTED CustomQueue::save move — rebuild materialized paths of the moved subtree in a transaction",
  {
    paths: [
      [3, 4, "/4/3/"],
      [11, 3, "/4/3/11/"],
      [12, 11, "/4/3/11/12/"]
    ],
    subtree4: [3, 4, 11, 12],
    under1: [1, 2, 8, 9]
  },
  async (backend) => {
    const { orm, m } = await helpdesk(backend);
    m.queue.save(m.queue.createInstance({ uuid: "q:11", id: 11, parent_id: 3, flags: QUEUE_FLAG.QUEUE, title: "Overdue: VIP", path: "/1/3/11/", config: { criteria: [], conditions: [] } }));
    m.queue.save(m.queue.createInstance({ uuid: "q:12", id: 12, parent_id: 11, flags: QUEUE_FLAG.QUEUE, title: "Overdue: VIP: EU", path: "/1/3/11/12/", config: { criteria: [], conditions: [] } }));
    await m.queue.persist();
    await orm.transaction(async (tx) => {
      const queues = tx.repository<typeof m.queue>("ost_queue");
      const [moved] = await queues.all().filter(eq("id", 3)).list();
      const [parent] = await queues.all().filter(eq("id", 4)).list();
      moved!.parent_id = 4;
      moved!.path = `${parent!.path.replace(/\/$/, "")}/${moved!.id}/`;
      queues.save(moved!);
      let level = [moved!];
      while (level.length) {
        const children = await queues.all().filter(inList("parent_id", ids(level, "id"))).list();
        for (const child of children) {
          child.path = `${level.find((p) => p.id === child.parent_id)!.path.replace(/\/$/, "")}/${child.id}/`;
          queues.save(child);
        }
        level = children;
      }
    });
    const after = await open(backend);
    const rows = await after.m.queue.all().filter(inList("id", [3, 11, 12])).sort("id").list();
    return {
      paths: rows.map((q) => [q.id, q.parent_id, q.path]),
      subtree4: sortedIds(await after.m.queue.all().filter(startsWith("path", "/4/")).list(), "id"),
      under1: sortedIds(await after.m.queue.all().filter(startsWith("path", "/1/")).list(), "id")
    };
  }
);

/** CustomQueue::getCriteria() → a value-level predicate over ost_ticket (for SavedQueue::counts). */
function criteriaValue(config: QueueConfig, open: number[], closed: number[]): ValueExpr {
  const terms: ValueExpr[] = config.criteria.map(([name, method, value]) => {
    if (name === "status__state") {
      const states = Object.keys(value as Record<string, string>);
      const statuses = states.flatMap((s) => (s === "open" ? open : s === "closed" ? closed : []));
      return anyOf(...statuses.map((id) => cmp(field("status_id"), "=", id)));
    }
    if (name === "isanswered" || name === "isoverdue") return cmp(field(name), "=", method === "set");
    if (name === "assignee") return anyOf(cmp(field("staff_id"), ">", 0), cmp(field("team_id"), ">", 0));
    if (name === "dept_id") return anyOf(...Object.keys(value as Record<string, string>).map((id) => cmp(field("dept_id"), "=", Number(id))));
    if (name === "source") return anyOf(...Object.keys(value as Record<string, string>).map((s) => cmp(field("source"), "=", s)));
    throw new Error(`criteria ${name} not ported`);
  });
  return terms.length ? allOf(...terms) : lit(true);
}

// SUPPORTED · SavedQueue::counts(): the badge counts of every queue the agent sees, in ONE aggregate row —
// "COUNT(DISTINCT CASE WHEN <queue criteria> THEN ticket_id END) AS q<id>" per queue, over the tickets the
// agent may see (Staff::getTicketsVisibility: departments under the agent's path, or assigned to them).
// Criteria come from each queue's JSON `config` (parent criteria AND-ed in for FLAG_INHERIT_CRITERIA) and
// become `countDistinct(cond(<criteria>, ticket_id, null))`. Cross-checked against one count() per queue.
ostCase(
  "SUPPORTED SavedQueue::counts — one aggregate of countDistinct(cond(criteria, ticket_id, null)) per visible queue",
  { counts: { q1: 4, q2: 1, q3: 1, q4: 2, q5: 1, q8: 2, q9: 3 }, agrees: true },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const open = await statusIds(m, "open");
    const closed = await statusIds(m, "closed");
    const queues = await m.queue.all().filter(and(or(hasBit("flags", QUEUE_FLAG.QUEUE, FLAG_WIDTH.queue), eq("staff_id", AGENT)), lacksBit("flags", QUEUE_FLAG.DISABLED, FLAG_WIDTH.queue))).sort("id").list();
    const byId = new Map(queues.map((q) => [q.id, q]));
    const criteria = (q: (typeof queues)[number]): ValueExpr => {
      const own = criteriaValue(q.config, open, closed);
      const parent = q.parent_id ? byId.get(q.parent_id) : undefined;
      return has(q.flags, QUEUE_FLAG.INHERIT_CRITERIA) && parent ? allOf(criteria(parent), own) : own;
    };
    const depts = ids(await m.department.all().filter(includesText("path", "/1/")).select({ id: true }), "id");
    const visible = m.ticket.all().filter(or(inList("dept_id", depts), eq("staff_id", AGENT)));
    const spec = Object.fromEntries(queues.map((q) => [`q${q.id}`, cond(criteria(q), field("ticket_id"), null)]));
    const counts = await visible.aggregate((a) => Object.fromEntries(Object.entries(spec).map(([k, v]) => [k, a.countDistinct(v)])));
    // getTotal(): one COUNT per queue, with the same criteria used as a filter (value expression = true)
    let agrees = true;
    for (const q of queues) if ((await visible.filter(eq(criteria(q), true)).count()) !== counts[`q${q.id}`]) agrees = false;
    return { counts, agrees };
  }
);

// SUPPORTED · A queue listing (tickets.php?queue=1 with the "-lastupdate" sort): open tickets, ORDER BY
// lastupdate DESC with ticket_id DESC as the tie-break (three tickets share lastupdate), LIMIT/OFFSET pages
// (Pagenate) and the equivalent keyset traversal; the page count from COUNT(*).
ostCase(
  "SUPPORTED queue listing — ORDER BY lastupdate DESC, ticket_id DESC with ties, LIMIT/OFFSET and keyset pages",
  {
    total: 5,
    offset: [
      [4, 5],
      [2, 1],
      [6]
    ],
    keyset: [
      [4, 5],
      [2, 1],
      [6]
    ]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const query = m.ticket.all().filter(inList("status_id", await statusIds(m, "open"))).sort("lastupdate", true).sort("ticket_id", true);
    const total = await query.count();
    const offset: number[][] = [];
    for (let start = 0; start < total; start += 2) offset.push(ids(await query.slice(start, start + 2).list(), "ticket_id"));
    const keyset: number[][] = [];
    let cursor: string | null = null;
    do {
      const page = await query.page({ limit: 2, after: cursor });
      keyset.push(ids(page.items, "ticket_id"));
      cursor = page.nextCursor;
    } while (cursor);
    return { total, offset, keyset };
  }
);

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Ticket lifecycle — class.lock.php, class.ticket.php (locks, SLA, overdue, status, merge), class.sla.php
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/** Ticket::acquireLock($staffId, $lockTime) + Lock::acquire()/renew() with the ticket's lock_id. */
async function acquireLock(m: OsticketModels, ticketId: number, staffId: number, minutes: number, now: number) {
  const [ticket] = await m.ticket.all().filter(eq("ticket_id", ticketId)).list();
  const [lock] = ticket!.lock_id ? await m.lock.all().filter(eq("lock_id", ticket!.lock_id)).list() : [];
  if (lock && !(now > lock.expire.getTime())) {
    if (lock.staff_id !== staffId) return null; // someone else locked the ticket
    lock.expire = new Date(now + minutes * 60_000); // renew(): expire = NOW() + INTERVAL n MINUTE
    m.lock.save(lock);
    await m.lock.persist();
    return lock.lock_id;
  }
  const lockId = await nextId(m.lock, "lock_id");
  m.lock.save(m.lock.createInstance({ uuid: `lock:${lockId}`, lock_id: lockId, staff_id: staffId, expire: new Date(now + minutes * 60_000), code: `C${lockId}`, created: new Date(now) }));
  ticket!.lock_id = lockId;
  m.ticket.save(ticket!);
  await m.ticket.persist();
  return lockId;
}

// SUPPORTED · Ticket locks: acquireLock() returns null when another agent holds an unexpired lock, renews
// its own (expire = NOW() + INTERVAL n MINUTE), replaces an expired one with a new lock; releaseLock()
// deletes it and zeroes ticket.lock_id; the queue's LockDecoration marks tickets whose lock__expire > NOW()
// held by someone else (a semi-join through lock_id).
ostCase(
  "SUPPORTED Ticket::acquireLock/releaseLock — expiry compare, renew, replace expired lock, locked-by-others listing",
  {
    contested: null,
    renewed: 1,
    renewedExpire: NOW + 5 * 60_000,
    replaced: 3,
    fresh: 4,
    released: true,
    lockIds: [
      [1, 4],
      [2, 0],
      [4, 3]
    ],
    lockedByOthers: [1]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const contested = await acquireLock(m, 2, OTHER_AGENT, 5, NOW);
    const renewed = await acquireLock(m, 2, AGENT, 5, NOW);
    const [lock1] = await m.lock.all().filter(eq("lock_id", 1)).list();
    const replaced = await acquireLock(m, 4, AGENT, 5, NOW); // lock 2 (other agent) expired an hour ago
    const fresh = await acquireLock(m, 1, OTHER_AGENT, 5, NOW);
    // releaseLock(AGENT) on ticket 2
    const [t2] = await m.ticket.all().filter(eq("ticket_id", 2)).list();
    const [held] = await m.lock.all().filter(eq("lock_id", t2!.lock_id)).list();
    let released = false;
    if (held && held.staff_id === AGENT) {
      m.lock.remove(held);
      t2!.lock_id = 0;
      m.ticket.save(t2!);
      await m.ticket.persist();
      released = true;
    }
    const lockIds = (await m.ticket.all().filter(inList("ticket_id", [1, 2, 4])).sort("ticket_id").list()).map((t) => [t.ticket_id, t.lock_id]);
    const live = await m.lock.all().filter(and(gt("expire", NOW), neq("staff_id", AGENT))).select({ lock_id: true });
    const lockedByOthers = sortedIds(await m.ticket.all().filter(inList("lock_id", ids(live, "lock_id"))).list(), "ticket_id");
    return { contested, renewed, renewedExpire: ms(lock1!.expire), replaced, fresh, released, lockIds, lockedByOthers };
  }
);

// GAP · Lock::cleanup() is "Lock::objects()->filter(['expire__lt' => NOW()])->delete()" and
// Lock::removeStaffLocks() "->filter(['staff_id' => …])->delete()": set-based deletes. The ORM has
// patchWhere but no delete-by-filter (removeWhere). Workaround pinned: list, then remove() each row —
// N deletes instead of one statement, and not atomic with the read.
ostCase(
  "GAP Lock::cleanup / removeStaffLocks — no delete-by-filter; list + remove() each",
  { expired: [2], afterCleanup: [1], afterStaff: [] },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const expired = await m.lock.all().filter(lt("expire", NOW)).list();
    for (const l of expired) m.lock.remove(l);
    await m.lock.persist();
    const afterCleanup = sortedIds(await m.lock.all().list(), "lock_id");
    for (const l of await m.lock.all().filter(eq("staff_id", AGENT)).list()) m.lock.remove(l);
    await m.lock.persist();
    return { expired: sortedIds(expired, "lock_id"), afterCleanup, afterStaff: sortedIds(await m.lock.all().list(), "lock_id") };
  }
);

/** Ticket::getSLADueDate(): (reopened ?: created) + grace period hours, if the ticket's SLA is active. */
function slaDueDate(ticket: Ticket, slas: Map<number, { grace_period: number; flags: number }>): number | null {
  const sla = slas.get(ticket.sla_id);
  if (!sla || !has(sla.flags, SLA_FLAG.ACTIVE)) return null;
  const start = (ticket.reopened ?? ticket.created).getTime();
  return start + sla.grace_period * 3_600_000;
}

// SUPPORTED · SLA and overdue. getSLADueDate() (computed in PHP — business-hours schedules aside) agrees
// with the stored est_duedate; Ticket::checkOverdue() (cron): "isoverdue = 0 AND status__state = 'open' AND
// ((duedate IS NULL AND est_duedate IS NOT NULL AND est_duedate < NOW()) OR (duedate IS NOT NULL AND
// duedate < NOW())) LIMIT 100", then markOverdue() sets isoverdue and logs an 'overdue' event. Null
// handling + date ranges; the second cron run finds nothing.
ostCase(
  "SUPPORTED SLA due dates + Ticket::checkOverdue — NULL-aware due-date predicate, markOverdue, idempotent rerun",
  {
    sla: [
      [1, at(-30).getTime()],
      [2, at(8).getTime()],
      [4, at(1).getTime()],
      [5, null],
      [6, null]
    ],
    overdue: [1, 2],
    rerun: [],
    flagged: [1, 2, 6],
    events: [1, 2]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const slas = new Map((await m.sla.all().list()).map((s) => [s.id, s]));
    const open = await statusIds(m, "open");
    const openTickets = await m.ticket.all().filter(inList("status_id", open)).sort("ticket_id").list();
    const sla = openTickets.map((t) => [t.ticket_id, slaDueDate(t, slas)]);
    const checkOverdue = () =>
      m.ticket
        .all()
        .filter(
          and(
            eq("isoverdue", false),
            inList("status_id", open),
            or(and(isNull("duedate"), isNotNull("est_duedate"), lt("est_duedate", NOW)), and(isNotNull("duedate"), lt("duedate", NOW)))
          )
        )
        .sort("ticket_id")
        .slice(0, 100)
        .list();
    const found = await checkOverdue();
    for (const t of found) {
      t.isoverdue = true;
      m.ticket.save(t);
      const id = await nextId(m.threadEvent, "id");
      m.threadEvent.save(m.threadEvent.createInstance({ uuid: `ev:${id}`, id, thread_id: 100 + t.ticket_id, thread_type: OBJ.TICKET, event_id: EVENT.overdue, dept_id: t.dept_id, timestamp: new Date(NOW) }));
      await m.ticket.persist();
    }
    const rerun = await checkOverdue();
    const flagged = sortedIds(await m.ticket.all().filter(eq("isoverdue", true)).list(), "ticket_id");
    const events = (await m.threadEvent.all().filter(and(eq("event_id", EVENT.overdue), gte("timestamp", NOW))).list()).map((e) => e.thread_id - 100).sort(byNumber);
    return { sla, overdue: ids(found, "ticket_id"), rerun: ids(rerun, "ticket_id"), flagged, events };
  },
  // pg-mem returns no row for `col IS NOT NULL AND col < x` over an indexed column (src/backends/pgMemQuirks.test.ts);
  // live Postgres answers correctly. The query reaches it since a filter is pushed down in part.
  { "Postgres (pg-mem)": "pg-mem bug: IS NOT NULL AND < over an indexed column returns nothing" }
);

// GAP · Nullable columns. osTicket clears dates to NULL all the time: setStatus('closed') → clearOverdue()
// sets a past `duedate = null`; reopen sets `closed = null`; unlinking sets `ticket_pid = NULL`. The scalar
// factories have no nullable variant: the model type says `closed: Date` (never null/undefined),
// `date()`'s codec throws on null at save, `integer()` rejects null at createInstance. Workaround pinned:
// treat NULL as *absent* — clear with `patch(…, { closed: unset() })` (or delete the key) and test with
// isNull/isNotNull, which match null-or-absent on every engine. Cost: the TypeScript model lies (reads
// return `undefined` where the type promises a Date) and `x = null` crashes instead of storing NULL.
ostCase(
  "GAP nullable columns (closed/duedate/ticket_pid := NULL): date() throws on null, unset() + isNull work",
  {
    nullDate: "throws",
    nullInt: "throws",
    closedState: { closed: NOW, duedate: null, est: at(8).getTime(), status: STATUS.closed },
    reopenedState: { closed: null, reopened: NOW + 3_600_000, est: NOW + 19 * 3_600_000, status: STATUS.open },
    openWithoutClose: [1, 2, 4, 5, 6],
    withDuedate: []
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const [t2] = await m.ticket.all().filter(eq("ticket_id", 2)).list();
    let nullDate = "stored";
    try {
      (t2 as unknown as { closed: Date | null }).closed = null;
      m.ticket.save(t2!);
      await m.ticket.persist();
    } catch {
      nullDate = "throws";
    }
    let nullInt = "stored";
    try {
      m.ticket.createInstance({ ticket_id: 99, ticket_pid: null as unknown as number });
    } catch {
      nullInt = "throws";
    }
    const req = await open(backend); // the failed request's instance is discarded
    // setStatus(closed): closed = lastupdate = NOW(); clearOverdue(): past duedate → NULL
    await req.m.ticket.patch("t:2", { status_id: STATUS.closed, closed: new Date(NOW), lastupdate: new Date(NOW), duedate: unset() });
    const [closed] = await req.m.ticket.all().filter(eq("ticket_id", 2)).list();
    const closedState = { closed: ms(closed!.closed), duedate: ms(closed!.duedate), est: ms(closed!.est_duedate), status: closed!.status_id };
    // reopen(): closed = NULL, reopened = NOW(), updateEstDueDate() from the reopen time
    const reopenAt = NOW + 3_600_000;
    await req.m.ticket.patch("t:2", { status_id: STATUS.open, closed: unset(), reopened: new Date(reopenAt), est_duedate: new Date(reopenAt + 18 * 3_600_000) });
    const [reopened] = await req.m.ticket.all().filter(eq("ticket_id", 2)).list();
    const reopenedState = { closed: ms(reopened!.closed), reopened: ms(reopened!.reopened), est: ms(reopened!.est_duedate), status: reopened!.status_id };
    const openWithoutClose = sortedIds(await req.m.ticket.all().filter(and(isNull("closed"), inList("status_id", [STATUS.open]))).list(), "ticket_id");
    const withDuedate = sortedIds(await req.m.ticket.all().filter(and(eq("ticket_id", 2), isNotNull("duedate"))).list(), "ticket_id");
    return { nullDate, nullInt, closedState, reopenedState, openWithoutClose, withDuedate };
  }
);

// SUPPORTED · Ticket::merge() with combine threads: manageMerge() sets the child's ticket_pid and sort,
// setMergeType(1, parent=true) sets FLAG_COMBINE_THREADS|FLAG_PARENT on the parent (bits); Thread::setExtra()
// moves every child entry to the parent thread and flags it FLAG_CHILD (set-based patchWhere with the bit
// workaround), turns the child thread into object_type 'C' with a JSON `extra` {ticket_id, number}; a later
// merge finds that thread with "extra__contains '"ticket_id":N'" (a LIKE over JSON text); getChildTickets()
// lists children ordered by sort with their entry counts.
ostCase(
  "SUPPORTED Ticket::merge (combine) — merge flags, ticket_pid, entries moved with FLAG_CHILD, thread 'C' + JSON extra, getChildTickets",
  {
    parent: { flags: TICKET_FLAG.COMBINE_THREADS | TICKET_FLAG.PARENT, mergeType: "combine" },
    child: { pid: 1, sort: 1, flags: TICKET_FLAG.COMBINE_THREADS, status: STATUS.closed },
    moved: 1,
    parentEntries: [
      [1001, false],
      [1002, false],
      [1003, false],
      [1004, false],
      [1040, true],
      [1006, false]
    ],
    childThread: ["C", { ticket_id: 1, number: "001003" }],
    byExtra: [105],
    children: [[5, "001003", 0]]
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    const [parent] = await m.ticket.all().filter(eq("ticket_id", 1)).list();
    const [child] = await m.ticket.all().filter(eq("ticket_id", 5)).list();
    const setMergeType = (t: Ticket, combine: 0 | 1 | 2 | 3, isParent: boolean) => {
      const bits = [TICKET_FLAG.SEPARATE_THREADS, TICKET_FLAG.COMBINE_THREADS, TICKET_FLAG.LINKED];
      bits.forEach((bit, key) => (t.flags = combine === key ? t.flags | bit : t.flags & ~bit));
      t.flags = isParent ? t.flags | TICKET_FLAG.PARENT : t.flags & ~TICKET_FLAG.PARENT;
    };
    child!.ticket_pid = parent!.ticket_id;
    child!.sort = 1;
    child!.status_id = STATUS.closed;
    setMergeType(parent!, 1, true);
    setMergeType(child!, 1, false);
    m.ticket.save(parent!);
    m.ticket.save(child!);
    await m.ticket.persist();
    // Thread::setExtra($parentThread): entries move and get FLAG_CHILD, the thread becomes a 'C' thread
    const moved = await m.threadEntry.patchWhere(and(eq("thread_id", 105), lacksBit("flags", ENTRY_FLAG.CHILD, FLAG_WIDTH.entry)), {
      thread_id: 101,
      flags: add(field("flags"), ENTRY_FLAG.CHILD)
    });
    const [childThread] = await m.thread.all().filter(and(eq("object_type", OBJ.TICKET), eq("object_id", 5))).list();
    childThread!.object_type = OBJ.CHILD_TICKET;
    childThread!.extra = { ticket_id: parent!.ticket_id, number: child!.number };
    m.thread.save(childThread!);
    await m.thread.persist();

    const fresh = await open(backend);
    const [p] = await fresh.m.ticket.all().filter(eq("ticket_id", 1)).list();
    const [c] = await fresh.m.ticket.all().filter(eq("ticket_id", 5)).list();
    const mergeType = has(p!.flags, TICKET_FLAG.COMBINE_THREADS) ? "combine" : has(p!.flags, TICKET_FLAG.SEPARATE_THREADS) ? "separate" : "visual";
    const entries = await fresh.m.threadEntry.all().filter(and(eq("thread_id", 101), lacksBit("flags", ENTRY_FLAG.HIDDEN, FLAG_WIDTH.entry))).sort("created").sort("id").list();
    const [t105] = await fresh.m.thread.all().filter(eq("id", 105)).list();
    const byExtra = sortedIds(await fresh.m.thread.all().filter(includesText("extra", `"ticket_id":${1}`)).list(), "id");
    // getChildTickets($pid): children by sort, annotated with COUNT(thread__entries__id)
    const kids = await fresh.m.ticket.all().filter(eq("ticket_pid", 1)).sort("sort").list();
    const kidThreads = await fresh.m.thread.all().filter(and(inList("object_type", [OBJ.TICKET, OBJ.CHILD_TICKET]), inList("object_id", ids(kids, "ticket_id")))).list();
    const counts = await fresh.m.threadEntry.all().filter(inList("thread_id", ids(kidThreads, "id"))).groupBy("thread_id", (a) => ({ n: a.count() }));
    const children = kids.map((k) => {
      const th = kidThreads.find((t) => t.object_id === k.ticket_id)!;
      return [k.ticket_id, k.number, counts.find((x) => num(x.key) === th.id)?.n ?? 0];
    });
    return {
      parent: { flags: p!.flags, mergeType },
      child: { pid: c!.ticket_pid, sort: c!.sort, flags: c!.flags, status: c!.status_id },
      moved,
      parentEntries: entries.map((e) => [e.id, has(e.flags, ENTRY_FLAG.CHILD)]),
      childThread: [t105!.object_type, t105!.extra],
      byExtra,
      children
    };
  }
);

// GAP · Full-text search. MysqlSearchBackend keeps `_search` (PRIMARY KEY (object_type, object_id),
// FULLTEXT (title, content)) with "REPLACE INTO … SET object_type, object_id, content, title", and find()
// is "MATCH (title, content) AGAINST (? IN NATURAL LANGUAGE MODE) AS relevance … ORDER BY relevance DESC",
// mapping hits back to tickets polymorphically: 'H' → thread_entry → thread (object_type 'T'/'C') →
// ticket, 'T' → ticket, 'U' → the user's tickets. The ORM declares text indexes (built on Mongo only) but has
// no runtime full-text predicate or relevance. Workaround pinned: REPLACE INTO = save by the natural uuid;
// MATCH = OR of case-insensitive substring matches; hits re-ranked in the app. What it loses: stemming,
// word boundaries, relevance order, and Unicode case/accent folding — "café" finds "Café" (the C folds as
// ASCII) but not "CAFÉ" (É/é don't fold), where utf8_general_ci MATCH finds both.
ostCase(
  "GAP MysqlSearchBackend::find — REPLACE INTO by natural key, OR of ci substrings, polymorphic hit mapping, no Unicode fold",
  {
    printer: [1],
    ada: [1, 3],
    cafe: [2],
    cafeHits: ["T:2"],
    replaced: "Printer on fire (resolved)",
    rows: 7
  },
  async (backend) => {
    const { m } = await helpdesk(backend);
    // REPLACE INTO _search … for an edited ticket title
    m.search.save(m.search.createInstance({ uuid: `${OBJ.TICKET}:1`, object_type: OBJ.TICKET, object_id: 1, title: "Printer on fire (resolved)", content: "" }));
    await m.search.persist();
    const find = async (query: string) => {
      const hits = await m.search
        .all()
        .filter(or(includesText("title", query, { caseInsensitive: true }), includesText("content", query, { caseInsensitive: true })))
        .list();
      const tickets = new Set<number>();
      const entryIds = hits.filter((h) => h.object_type === OBJ.THREAD_ENTRY).map((h) => h.object_id);
      if (entryIds.length) {
        const entries = await m.threadEntry.all().filter(inList("id", entryIds)).select({ thread_id: true });
        const threads = await m.thread.all().filter(and(inList("id", ids(entries, "thread_id")), inList("object_type", [OBJ.TICKET, OBJ.CHILD_TICKET]))).list();
        for (const t of threads) tickets.add(t.object_id);
      }
      for (const h of hits) if (h.object_type === OBJ.TICKET) tickets.add(h.object_id);
      const users = hits.filter((h) => h.object_type === OBJ.USER).map((h) => h.object_id);
      if (users.length) for (const t of await m.ticket.all().filter(inList("user_id", users)).list()) tickets.add(t.ticket_id);
      return [...tickets].sort(byNumber);
    };
    const [replaced] = await m.search.all().filter(and(eq("object_type", OBJ.TICKET), eq("object_id", 1))).list();
    return {
      printer: await find("printer"),
      ada: await find("ada"),
      cafe: await find("café"),
      // entry 1010 says "CAFÉ": utf8_general_ci matches it, the ASCII-only case folding does not
      cafeHits: (await m.search.all().filter(or(includesText("title", "café", { caseInsensitive: true }), includesText("content", "café", { caseInsensitive: true }))).list())
        .map((h) => `${h.object_type}:${h.object_id}`)
        .sort(),
      replaced: replaced!.title,
      rows: await m.search.all().count()
    };
  }
);

// SUPPORTED · Ticket::create() as one unit of work: number from the sequence, the ticket, its thread, the
// first message (FLAG_ORIGINAL_MESSAGE), the ticket form entry + answers, the cdata row, the 'created'
// event and the search rows — inside `orm.transaction` with tx-scoped reads and saves only (no patch: it is
// refused in a transaction on the write-batching engines). A failure in the middle (here: the attachment
// step throws) leaves nothing behind on any engine, including the sequence advance. (osTicket itself
// commits each insert separately; an application author porting it would want this.)
ostCase(
  "SUPPORTED Ticket::create in orm.transaction — sequence, ticket, thread, entry, EAV, cdata, event, index; rollback leaves nothing",
  {
    created: { number: "001006", thread: 108, entries: [1080], answers: [[20, "Monitor flickers"], [22, '{"2":"Normal"}']], cdata: "Monitor flickers", events: 1, indexed: 2 },
    afterRollback: { tickets: 8, sequenceNext: 1007, ticket9: 0 }
  },
  async (backend) => {
    const { orm, m } = await helpdesk(backend);
    const create = async (ticketId: number, subject: string, fail: boolean) =>
      orm.transaction(async (tx) => {
        const r = {
          sequence: tx.repository<typeof m.sequence>("ost_sequence"),
          ticket: tx.repository<typeof m.ticket>("ost_ticket"),
          thread: tx.repository<typeof m.thread>("ost_thread"),
          entry: tx.repository<typeof m.threadEntry>("ost_thread_entry"),
          formEntry: tx.repository<typeof m.formEntry>("ost_form_entry"),
          answers: tx.repository<typeof m.formEntryValues>("ost_form_entry_values"),
          cdata: tx.repository<typeof m.ticketCdata>("ost_ticket__cdata"),
          event: tx.repository<typeof m.threadEvent>("ost_thread_event"),
          search: tx.repository<typeof m.search>("ost__search")
        };
        const [seq] = await r.sequence.all().filter(eq("id", 1)).list();
        let next = seq!.next;
        let number = sequenceFormat("######", next, seq!.padding);
        while ((await r.ticket.all().filter(eq("number", number)).count()) > 0) number = sequenceFormat("######", ++next, seq!.padding);
        seq!.next = next + seq!.increment;
        r.sequence.save(seq!);
        const created = new Date(NOW);
        r.ticket.save(r.ticket.createInstance({ uuid: `t:${ticketId}`, ticket_id: ticketId, number, user_id: 1, status_id: STATUS.open, dept_id: 1, topic_id: 1, sla_id: 1, created, lastupdate: created, updated: created, source: "Web" }));
        const threadId = 100 + ticketId;
        r.thread.save(r.thread.createInstance({ uuid: `th:${threadId}`, id: threadId, object_id: ticketId, object_type: OBJ.TICKET, created }));
        const entryId = 1000 + ticketId * 10;
        r.entry.save(r.entry.createInstance({ uuid: `te:${entryId}`, id: entryId, thread_id: threadId, type: "M", user_id: 1, poster: "Ada Lovelace", title: subject, body: `<p>${subject}</p>`, flags: ENTRY_FLAG.ORIGINAL_MESSAGE | ENTRY_FLAG.BALANCED, created, updated: created }));
        const formEntryId = ticketId;
        r.formEntry.save(r.formEntry.createInstance({ uuid: `fe:${formEntryId}`, id: formEntryId, form_id: 2, object_type: OBJ.TICKET, object_id: ticketId, created, updated: created }));
        r.answers.save(r.answers.createInstance({ uuid: `${formEntryId}:20`, entry_id: formEntryId, field_id: 20, value: subject }));
        r.answers.save(r.answers.createInstance({ uuid: `${formEntryId}:22`, entry_id: formEntryId, field_id: 22, value: '{"2":"Normal"}', value_id: 2 }));
        r.cdata.save(r.cdata.createInstance({ uuid: `cd:${ticketId}`, ticket_id: ticketId, subject, priority: 2 }));
        r.event.save(r.event.createInstance({ uuid: `ev:${100 + ticketId}`, id: 100 + ticketId, thread_id: threadId, thread_type: OBJ.TICKET, event_id: EVENT.created, dept_id: 1, topic_id: 1, timestamp: created }));
        r.search.save(r.search.createInstance({ uuid: `T:${ticketId}`, object_type: OBJ.TICKET, object_id: ticketId, title: `${number} ${subject}`, content: "" }));
        r.search.save(r.search.createInstance({ uuid: `H:${entryId}`, object_type: OBJ.THREAD_ENTRY, object_id: entryId, title: subject, content: subject }));
        if (fail) throw new Error("attachment rejected");
        return number;
      });
    const number = await create(8, "Monitor flickers", false);
    let failed = false;
    try {
      await create(9, "Keyboard missing keys", true);
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
    const after = await open(backend);
    const thread = (await after.m.thread.all().filter(and(eq("object_type", OBJ.TICKET), eq("object_id", 8))).list())[0]!;
    return {
      created: {
        number,
        thread: thread.id,
        entries: sortedIds(await after.m.threadEntry.all().filter(eq("thread_id", thread.id)).list(), "id"),
        answers: (await after.m.formEntryValues.all().filter(eq("entry_id", 8)).sort("field_id").list()).map((a) => [a.field_id, a.value]),
        cdata: (await after.m.ticketCdata.all().filter(eq("ticket_id", 8)).list())[0]!.subject,
        events: await after.m.threadEvent.all().filter(eq("thread_id", thread.id)).count(),
        indexed: await after.m.search.all().filter(or(and(eq("object_type", "T"), eq("object_id", 8)), and(eq("object_type", "H"), eq("object_id", 1080)))).count()
      },
      afterRollback: {
        tickets: await after.m.ticket.all().count(),
        sequenceNext: (await after.m.sequence.all().filter(eq("id", 1)).list())[0]!.next,
        ticket9: (await after.m.ticket.all().filter(eq("ticket_id", 9)).count()) + (await after.m.thread.all().filter(eq("object_id", 9)).count())
      }
    };
  }
);

it("the fixture's own helpers agree with osTicket's PHP (Sequence::format)", () => {
  expect(sequenceFormat("######", 42, "0")).toBe("000042");
  expect(sequenceFormat("TX-######-US", 42, "0")).toBe("TX-000042-US");
  expect(sequenceFormat("ACC-####", 7, "0")).toBe("ACC-0007");
  expect(sequenceFormat("##", 12345, "X")).toBe("12345");
});
