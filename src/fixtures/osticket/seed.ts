/**
 * A small, deterministic osTicket helpdesk: SLAs, statuses, a department tree, a help-topic tree with
 * custom number formats, the standard ticket form (EAV), seven tickets with polymorphic threads, entries
 * (replies, notes, hidden revisions, a system entry), audit events, attachments (inline and not, a 5 GiB
 * file), form answers, agent locks (one live, one expired) and a queue tree. Times are hours relative to
 * NOW so date-range cases read naturally.
 */
import type { OsticketModels } from "./models.ts";
import { OBJ, ATTACH, TICKET_FLAG, ENTRY_FLAG, DEPT_FLAG, TOPIC_FLAG, SLA_FLAG, QUEUE_FLAG, EVENT, FIELD_FLAG } from "./models.ts";

/** Tuesday 10 March 2026, 12:00 UTC — "now" for every case. */
export const NOW = Date.UTC(2026, 2, 10, 12, 0, 0);
/** `NOW + h hours` as a Date. */
export const at = (h: number): Date => new Date(NOW + h * 3_600_000);

export const AGENT = 7; // Jane Agent: member of Support (1) with extended access to Tier 2 (4)
export const OTHER_AGENT = 8;

export const STATUS = { open: 1, resolved: 2, closed: 3, archived: 4, deleted: 5 } as const;

/** Every scalar value the seed writes, keyed by model — reused by cases that need the raw rows. */
export const SEED = {
  sla: [
    { id: 1, name: "Default SLA", grace_period: 18, flags: SLA_FLAG.ACTIVE },
    { id: 2, name: "Priority SLA", grace_period: 4, flags: SLA_FLAG.ACTIVE | SLA_FLAG.ESCALATE },
    { id: 3, name: "Paused SLA", grace_period: 8, flags: 0 }
  ],
  status: [
    { id: 1, name: "Open", state: "open", sort: 1, properties: { description: "Open tickets" } },
    { id: 2, name: "Resolved", state: "closed", sort: 2, properties: { allowreopen: true, reopenstatus: 0 } },
    { id: 3, name: "Closed", state: "closed", sort: 3, properties: { allowreopen: true, reopenstatus: 0 } },
    { id: 4, name: "Archived", state: "archived", sort: 4, properties: {} },
    { id: 5, name: "Deleted", state: "deleted", sort: 5, properties: {} }
  ],
  department: [
    { id: 1, name: "Support", path: "/1/", sla_id: 1, flags: DEPT_FLAG.ACTIVE },
    { id: 2, name: "Sales", path: "/2/", flags: DEPT_FLAG.ACTIVE },
    { id: 3, pid: 1, name: "Billing", path: "/1/3/", flags: DEPT_FLAG.ACTIVE },
    { id: 4, pid: 1, name: "Tier 2", path: "/1/4/", sla_id: 2, flags: DEPT_FLAG.ACTIVE | DEPT_FLAG.ASSIGN_MEMBERS_ONLY },
    { id: 5, pid: 4, name: "Escalations", path: "/1/4/5/", flags: DEPT_FLAG.ACTIVE },
    { id: 6, pid: 2, name: "Legacy Desk", path: "/2/6/", flags: DEPT_FLAG.ARCHIVED, ispublic: false }
  ],
  topic: [
    { topic_id: 1, topic_pid: 0, topic: "General Inquiry", sort: 1, dept_id: 1 },
    { topic_id: 2, topic_pid: 0, topic: "Feedback", sort: 2, dept_id: 1 },
    { topic_id: 10, topic_pid: 0, topic: "Report a Problem", sort: 3, dept_id: 1, sla_id: 1 },
    {
      topic_id: 11,
      topic_pid: 10,
      topic: "Access Issue",
      sort: 4,
      dept_id: 4,
      flags: TOPIC_FLAG.ACTIVE | TOPIC_FLAG.CUSTOM_NUMBERS,
      sequence_id: 2,
      number_format: "ACC-####"
    },
    { topic_id: 12, topic_pid: 10, topic: "Café & Kitchen ☕", sort: 5, dept_id: 3 },
    { topic_id: 13, topic_pid: 11, topic: "Password Reset", sort: 6, dept_id: 4 },
    { topic_id: 14, topic_pid: 10, topic: "Old Hardware", sort: 7, flags: 0, ispublic: false },
    { topic_id: 15, topic_pid: 14, topic: "Printers", sort: 8, dept_id: 1 }
  ],
  sequence: [
    { id: 1, name: "General Tickets", next: 1000, increment: 1, padding: "0" },
    { id: 2, name: "Access Issues", next: 7, increment: 5, padding: "0" }
  ],
  form: [
    { id: 1, type: "U", title: "Contact Information" },
    { id: 2, type: "T", title: "Ticket Details" },
    { id: 3, type: "G", title: "Hardware Details" }
  ],
  field: [
    { id: 10, form_id: 1, name: "email", label: "Email Address", type: "text", sort: 1 },
    { id: 11, form_id: 1, name: "name", label: "Full Name", type: "text", sort: 2 },
    { id: 20, form_id: 2, name: "subject", label: "Issue Summary", type: "text", sort: 1 },
    { id: 21, form_id: 2, name: "message", label: "Issue Details", type: "thread", sort: 2 },
    { id: 22, form_id: 2, name: "priority", label: "Priority Level", type: "priority", sort: 3 },
    { id: 23, form_id: 2, name: "", label: "Internal note", type: "text", sort: 4 },
    { id: 30, form_id: 3, name: "model", label: "Model", type: "text", sort: 2 },
    { id: 31, form_id: 3, name: "serial", label: "Serial Number", type: "text", sort: 1 },
    { id: 32, form_id: 3, name: "warranty", label: "Under warranty?", type: "choices", sort: 3 }
  ],
  topicForm: [
    { id: 1, topic_id: 10, form_id: 2, sort: 1, extra: { disable: [] as number[] } },
    { id: 2, topic_id: 10, form_id: 3, sort: 2, extra: { disable: [32] } },
    { id: 3, topic_id: 11, form_id: 3, sort: 1, extra: { disable: [] as number[] } },
    { id: 4, topic_id: 11, form_id: 2, sort: 2, extra: { disable: [23] } }
  ],
  ticket: [
    {
      ticket_id: 1, number: "001000", user_id: 1, status_id: 1, dept_id: 1, topic_id: 1, sla_id: 1,
      created: at(-48), est_duedate: at(-30), lastupdate: at(-5), source: "Web"
    },
    {
      ticket_id: 2, number: "001001", user_id: 2, status_id: 1, dept_id: 3, topic_id: 12, sla_id: 1, staff_id: AGENT,
      created: at(-10), est_duedate: at(8), duedate: at(-1), lastupdate: at(-5), lock_id: 1, source: "Email"
    },
    {
      ticket_id: 3, number: "001002", user_id: 1, status_id: 2, dept_id: 4, topic_id: 11, sla_id: 2,
      created: at(-72), closed: at(-24), lastupdate: at(-24), isanswered: true, source: "Web"
    },
    {
      ticket_id: 4, number: "ACC-0007", user_id: 3, status_id: 1, dept_id: 5, topic_id: 11, sla_id: 2, staff_id: AGENT,
      created: at(-3), est_duedate: at(1), lastupdate: at(-2), isanswered: true, lock_id: 2, source: "Phone"
    },
    {
      ticket_id: 5, number: "001003", user_id: 2, status_id: 1, dept_id: 2, topic_id: 2, sla_id: 0,
      created: at(-20), lastupdate: at(-5), source: "API"
    },
    {
      ticket_id: 6, number: "001004", user_id: 4, status_id: 1, dept_id: 1, topic_id: 10, sla_id: 3,
      created: at(-100), est_duedate: at(-80), isoverdue: true, lastupdate: at(-50), source: "Web"
    },
    {
      ticket_id: 7, number: "001005", user_id: 4, status_id: 3, dept_id: 1, topic_id: 10, sla_id: 1,
      created: at(-60), est_duedate: at(-42), closed: at(-40), lastupdate: at(-40), source: "Email"
    }
  ],
  thread: [
    ...[1, 2, 3, 4, 5, 6, 7].map((t) => ({ id: 100 + t, object_id: t, object_type: OBJ.TICKET as string, created: at(-100) })),
    // Task #1's thread: same object_id as ticket #1, told apart only by object_type 'A'.
    { id: 200, object_id: 1, object_type: OBJ.TASK as string, created: at(-1) }
  ],
  entry: [
    {
      id: 1001, thread_id: 101, type: "M", user_id: 1, poster: "Ada Lovelace", title: "Printer on fire",
      body: "<p>The printer is 🔥 again</p>", flags: ENTRY_FLAG.ORIGINAL_MESSAGE | ENTRY_FLAG.BALANCED, created: at(-48)
    },
    { id: 1002, thread_id: 101, pid: 1001, type: "R", staff_id: AGENT, poster: "Jane Agent", body: "<p>Have you tried turning it off?</p>", flags: ENTRY_FLAG.BALANCED, created: at(-40) },
    { id: 1003, thread_id: 101, type: "N", staff_id: AGENT, poster: "Jane Agent", title: "Internal", body: "<p>Customer has called twice.</p>", flags: ENTRY_FLAG.BALANCED, created: at(-39) },
    { id: 1004, thread_id: 101, pid: 1002, type: "M", user_id: 1, poster: "Ada Lovelace", body: "Still burning — 还是着火了", format: "text", flags: 0, created: at(-30) },
    // An edited response's superseded revision: hidden from every thread view.
    { id: 1005, thread_id: 101, pid: 1004, type: "R", staff_id: AGENT, poster: "Jane Agent", body: "<p>(old revision)</p>", flags: ENTRY_FLAG.HIDDEN | ENTRY_FLAG.BALANCED, created: at(-30) },
    { id: 1006, thread_id: 101, type: "N", poster: "SYSTEM", title: "Ticket Marked Overdue", body: "<p>SLA breached</p>", flags: ENTRY_FLAG.SYSTEM | ENTRY_FLAG.BALANCED, created: at(-5) },
    { id: 1010, thread_id: 102, type: "M", user_id: 2, poster: "Bob", title: "Coffee machine", body: "The CAFÉ coffee machine is leaking", format: "text", flags: ENTRY_FLAG.ORIGINAL_MESSAGE, created: at(-10) },
    { id: 1011, thread_id: 102, pid: 1010, type: "R", staff_id: AGENT, poster: "Jane Agent", body: "<p>On my way</p>", flags: ENTRY_FLAG.BALANCED, created: at(-6) },
    { id: 1020, thread_id: 103, type: "M", user_id: 1, poster: "Ada Lovelace", title: "Résumé upload fails", body: "<p>Upload of résumé.pdf fails</p>", flags: ENTRY_FLAG.ORIGINAL_MESSAGE | ENTRY_FLAG.BALANCED, created: at(-72) },
    { id: 1021, thread_id: 103, pid: 1020, type: "R", staff_id: AGENT, poster: "Jane Agent", body: "<p>Fixed.</p>", flags: ENTRY_FLAG.BALANCED, created: at(-24) },
    { id: 1030, thread_id: 104, type: "M", user_id: 3, poster: "Chen", title: "Can't log in", body: "<p>登录失败</p>", flags: ENTRY_FLAG.ORIGINAL_MESSAGE | ENTRY_FLAG.BALANCED, created: at(-3) },
    { id: 1031, thread_id: 104, pid: 1030, type: "R", staff_id: AGENT, poster: "Jane Agent", body: "<p>Reset sent.</p>", flags: ENTRY_FLAG.BALANCED, created: at(-2) },
    { id: 1040, thread_id: 105, type: "M", user_id: 2, poster: "Bob", title: "Quote request", body: "<p>Need 40 seats</p>", flags: ENTRY_FLAG.ORIGINAL_MESSAGE | ENTRY_FLAG.BALANCED, created: at(-20) },
    { id: 1050, thread_id: 106, type: "M", user_id: 4, poster: "Dana", title: "Old ticket", body: "<p>Hello?</p>", flags: ENTRY_FLAG.ORIGINAL_MESSAGE | ENTRY_FLAG.BALANCED, created: at(-100) },
    { id: 1060, thread_id: 107, type: "M", user_id: 4, poster: "Dana", title: "Thanks", body: "<p>All good</p>", flags: ENTRY_FLAG.ORIGINAL_MESSAGE | ENTRY_FLAG.BALANCED, created: at(-60) },
    { id: 1061, thread_id: 107, type: "N", staff_id: AGENT, poster: "Jane Agent", body: "<p>Closing.</p>", flags: ENTRY_FLAG.BALANCED, created: at(-40) },
    { id: 2001, thread_id: 200, type: "N", staff_id: AGENT, poster: "Jane Agent", body: "<p>Task note on object 1</p>", flags: ENTRY_FLAG.BALANCED, created: at(-1) }
  ],
  event: [
    { id: 1, thread_id: 101, thread_type: "T", event_id: EVENT.created, dept_id: 1, topic_id: 1, username: "Ada Lovelace", uid: 1, uid_type: "U", timestamp: at(-48) },
    { id: 2, thread_id: 103, thread_type: "T", event_id: EVENT.created, dept_id: 4, topic_id: 11, uid: 1, uid_type: "U", timestamp: at(-72) },
    { id: 3, thread_id: 103, thread_type: "T", event_id: EVENT.closed, dept_id: 4, topic_id: 11, staff_id: AGENT, username: "jane", uid: AGENT, data: { status: [2, "Resolved"] }, timestamp: at(-24) },
    { id: 4, thread_id: 107, thread_type: "T", event_id: EVENT.created, dept_id: 1, topic_id: 10, timestamp: at(-60) },
    { id: 5, thread_id: 107, thread_type: "T", event_id: EVENT.closed, dept_id: 1, topic_id: 10, staff_id: AGENT, username: "jane", uid: AGENT, data: { status: [3, "Closed"] }, timestamp: at(-40) },
    { id: 6, thread_id: 106, thread_type: "T", event_id: EVENT.overdue, dept_id: 1, topic_id: 10, timestamp: at(-79) },
    { id: 7, thread_id: 104, thread_type: "T", event_id: EVENT.created, dept_id: 5, topic_id: 11, timestamp: at(-3) },
    { id: 8, thread_id: 104, thread_type: "T", event_id: EVENT.assigned, dept_id: 5, topic_id: 11, staff_id: AGENT, username: "jane", uid: AGENT, data: { staff: [AGENT, "Jane Agent"] }, timestamp: at(-2) },
    { id: 9, thread_id: 102, thread_type: "T", event_id: EVENT.created, dept_id: 3, topic_id: 12, timestamp: at(-10) },
    { id: 10, thread_id: 105, thread_type: "T", event_id: EVENT.created, dept_id: 2, topic_id: 2, timestamp: at(-20) },
    { id: 11, thread_id: 106, thread_type: "T", event_id: EVENT.created, dept_id: 1, topic_id: 10, timestamp: at(-100) },
    { id: 12, thread_id: 200, thread_type: "A", event_id: EVENT.created, dept_id: 1, timestamp: at(-1) }
  ],
  file: [
    { id: 1, name: "screenshot.png", type: "image/png", size: 48213, key: "kScreenshot", signature: "sig-a", ft: "T", created: at(-48) },
    { id: 2, name: "logo.png", type: "image/png", size: 1000, key: "kLogo", signature: "sig-b", ft: "L", created: at(-500) },
    { id: 3, name: "inline.gif", type: "image/gif", size: 512, key: "kInline", signature: "sig-c", ft: "T", created: at(-30) },
    { id: 4, name: "orphan.txt", type: "text/plain", size: 10, key: "kOrphan", signature: "sig-d", ft: "T", created: at(-72) },
    { id: 5, name: "fresh-orphan.txt", type: "text/plain", size: 11, key: "kFresh", signature: "sig-e", ft: "T", created: at(-2) },
    // bigint(20) unsigned: a 5 GiB upload is past 2^32 (int unsigned) but well inside 2^53.
    { id: 6, name: "disk-image.iso", type: "application/octet-stream", size: 5 * 1024 ** 3, key: "kIso", signature: "sig-f", ft: "T", created: at(-24) }
  ],
  attachment: [
    { id: 1, object_id: 1001, type: ATTACH.THREAD_ENTRY, file_id: 1, inline: false },
    { id: 2, object_id: 1004, type: ATTACH.THREAD_ENTRY, file_id: 3, inline: true },
    { id: 3, object_id: 1004, type: ATTACH.THREAD_ENTRY, file_id: 1, inline: false, name: "screenshot-again.png" },
    { id: 4, object_id: 1010, type: ATTACH.THREAD_ENTRY, file_id: 1, inline: false },
    // A form-entry (file upload field) attachment whose object_id collides with thread entry 1001's.
    { id: 5, object_id: 1001, type: ATTACH.FORM_ENTRY, file_id: 6, inline: false },
    { id: 6, object_id: 1030, type: ATTACH.THREAD_ENTRY, file_id: 3, inline: true }
  ],
  formEntry: [
    { id: 1, form_id: 2, object_type: OBJ.TICKET, object_id: 1 },
    { id: 2, form_id: 2, object_type: OBJ.TICKET, object_id: 2 },
    { id: 3, form_id: 3, object_type: OBJ.TICKET, object_id: 2, sort: 2 },
    { id: 4, form_id: 2, object_type: OBJ.TICKET, object_id: 4 },
    { id: 5, form_id: 1, object_type: OBJ.USER, object_id: 1 },
    { id: 6, form_id: 2, object_type: OBJ.TICKET, object_id: 3 }
  ],
  answer: [
    { entry_id: 1, field_id: 20, value: "Printer on fire" },
    { entry_id: 1, field_id: 22, value: '{"2":"Normal"}', value_id: 2 },
    { entry_id: 1, field_id: 23 }, // value NULL: an internal field nobody filled in
    { entry_id: 2, field_id: 20, value: "Coffee machine — Café ☕ leaking" },
    { entry_id: 2, field_id: 22, value: '{"3":"High"}', value_id: 3 },
    { entry_id: 3, field_id: 30, value: "XK-9" },
    { entry_id: 3, field_id: 31, value: "SN-0042" },
    { entry_id: 3, field_id: 32, value: '{"y":"Yes"}' },
    { entry_id: 4, field_id: 20, value: "Can't log in" },
    { entry_id: 4, field_id: 22, value: '{"4":"Emergency"}', value_id: 4 },
    { entry_id: 5, field_id: 10, value: "ada@example.com" },
    { entry_id: 5, field_id: 11, value: "Ada Lovelace" },
    { entry_id: 6, field_id: 20, value: "Résumé upload fails" },
    { entry_id: 6, field_id: 22, value: '{"2":"Normal"}', value_id: 2 }
  ],
  lock: [
    { lock_id: 1, staff_id: AGENT, expire: at(0.5), code: "LCK-ONE", created: at(-0.5) },
    { lock_id: 2, staff_id: OTHER_AGENT, expire: at(-1), code: "LCK-TWO", created: at(-2) }
  ],
  queue: [
    { id: 1, parent_id: 0, flags: QUEUE_FLAG.QUEUE | QUEUE_FLAG.PUBLIC, sort: 1, title: "Open", path: "/1/", config: { criteria: [["status__state", "includes", { open: "Open" }]], conditions: [] } },
    { id: 2, parent_id: 1, flags: QUEUE_FLAG.QUEUE | QUEUE_FLAG.PUBLIC | QUEUE_FLAG.INHERIT_CRITERIA, sort: 0, title: "Answered", path: "/1/2/", config: { criteria: [["isanswered", "set", null]], conditions: [] } },
    { id: 3, parent_id: 1, flags: QUEUE_FLAG.QUEUE | QUEUE_FLAG.PUBLIC | QUEUE_FLAG.INHERIT_CRITERIA, sort: 2, title: "Overdue", path: "/1/3/", config: { criteria: [["isoverdue", "set", null]], conditions: [] } },
    { id: 4, parent_id: 0, flags: QUEUE_FLAG.QUEUE | QUEUE_FLAG.PUBLIC, sort: 3, title: "Closed", path: "/4/", config: { criteria: [["status__state", "includes", { closed: "Closed" }]], conditions: [] } },
    { id: 5, parent_id: 0, flags: 0, staff_id: AGENT, sort: 0, title: "My Tier 2", path: "/5/", config: { criteria: [["dept_id", "includes", { "4": "Tier 2" }]], conditions: [] } },
    { id: 6, parent_id: 0, flags: 0, staff_id: OTHER_AGENT, sort: 0, title: "Someone else's search", path: "/6/", config: { criteria: [], conditions: [] } },
    { id: 7, parent_id: 0, flags: QUEUE_FLAG.QUEUE | QUEUE_FLAG.PUBLIC | QUEUE_FLAG.DISABLED, sort: 4, title: "Disabled queue", path: "/7/", config: { criteria: [], conditions: [] } },
    { id: 8, parent_id: 1, flags: QUEUE_FLAG.QUEUE | QUEUE_FLAG.PUBLIC | QUEUE_FLAG.INHERIT_CRITERIA, sort: 1, title: "Assigned", path: "/1/8/", config: { criteria: [["assignee", "assigned", null]], conditions: [] } },
    { id: 9, parent_id: 1, flags: QUEUE_FLAG.QUEUE | QUEUE_FLAG.PUBLIC | QUEUE_FLAG.INHERIT_CRITERIA, sort: 0, title: "Unanswered", path: "/1/9/", config: { criteria: [["isanswered", "nset", null]], conditions: [] } },
    { id: 10, parent_id: 0, flags: QUEUE_FLAG.PUBLIC, staff_id: 0, sort: 5, title: "Public saved search", path: "/10/", config: { criteria: [["source", "includes", { Email: "Email" }]], conditions: [] } }
  ],
  search: [
    { object_type: OBJ.THREAD_ENTRY, object_id: 1001, title: "Printer on fire", content: "The printer is 🔥 again" },
    { object_type: OBJ.THREAD_ENTRY, object_id: 1004, title: "", content: "Still burning — 还是着火了" },
    { object_type: OBJ.THREAD_ENTRY, object_id: 1010, title: "Coffee machine", content: "The CAFÉ coffee machine is leaking" },
    { object_type: OBJ.THREAD_ENTRY, object_id: 1030, title: "Can't log in", content: "登录失败" },
    { object_type: OBJ.TICKET, object_id: 1, title: "001000 Printer on fire", content: "" },
    { object_type: OBJ.TICKET, object_id: 2, title: "001001 Coffee machine — Café ☕ leaking", content: "" },
    { object_type: OBJ.USER, object_id: 1, title: "Ada Lovelace", content: "Ada Lovelace ada@example.com" }
  ]
} as const;

/** Write the whole seed through the repositories and persist once. */
export async function seedHelpdesk(m: OsticketModels): Promise<void> {
  const created = at(-500);
  for (const s of SEED.sla) m.sla.save(m.sla.createInstance({ uuid: `sla:${s.id}`, ...s, created, updated: created }));
  for (const s of SEED.status) m.ticketStatus.save(m.ticketStatus.createInstance({ uuid: `st:${s.id}`, ...s }));
  for (const d of SEED.department) m.department.save(m.department.createInstance({ uuid: `d:${d.id}`, ...d, created, updated: created }));
  for (const t of SEED.topic)
    m.helpTopic.save(m.helpTopic.createInstance({ uuid: `ht:${t.topic_id}`, ...t, topic_key: t.topic.toLowerCase(), created, updated: created }));
  for (const s of SEED.sequence) m.sequence.save(m.sequence.createInstance({ uuid: `seq:${s.id}`, ...s, updated: created }));
  const forms = new Map<number, ReturnType<OsticketModels["form"]["createInstance"]>>();
  for (const f of SEED.form) {
    const form = m.form.createInstance({ uuid: `f:${f.id}`, ...f, created, updated: created });
    forms.set(f.id, form);
    m.form.save(form);
  }
  const fields = new Map<number, ReturnType<OsticketModels["formField"]["createInstance"]>>();
  for (const f of SEED.field) {
    const formField = m.formField.createInstance({ uuid: `ff:${f.id}`, ...f, flags: FIELD_FLAG.ENABLED | FIELD_FLAG.AGENT_VIEW, created, updated: created });
    fields.set(f.id, formField);
    m.formField.save(formField);
  }
  for (const tf of SEED.topicForm)
    m.helpTopicForm.save(m.helpTopicForm.createInstance({ uuid: `htf:${tf.id}`, ...tf, extra: { disable: [...tf.extra.disable] }, form: forms.get(tf.form_id)! }));
  for (const t of SEED.ticket) m.ticket.save(m.ticket.createInstance({ uuid: `t:${t.ticket_id}`, ...t, updated: t.lastupdate }));
  for (const t of SEED.thread) m.thread.save(m.thread.createInstance({ uuid: `th:${t.id}`, ...t }));
  for (const e of SEED.entry) m.threadEntry.save(m.threadEntry.createInstance({ uuid: `te:${e.id}`, ...e, updated: e.created }));
  for (const e of SEED.event)
    m.threadEvent.save(m.threadEvent.createInstance({ uuid: `ev:${e.id}`, ...e, data: "data" in e ? JSON.parse(JSON.stringify(e.data)) : undefined }));
  for (const f of SEED.file) m.file.save(m.file.createInstance({ uuid: `file:${f.id}`, ...f }));
  for (const a of SEED.attachment) m.attachment.save(m.attachment.createInstance({ uuid: `att:${a.id}`, ...a }));
  for (const e of SEED.formEntry)
    m.formEntry.save(m.formEntry.createInstance({ uuid: `fe:${e.id}`, ...e, form: forms.get(e.form_id)!, created: at(-48), updated: at(-48) }));
  for (const a of SEED.answer)
    m.formEntryValues.save(m.formEntryValues.createInstance({ uuid: `${a.entry_id}:${a.field_id}`, ...a, field: fields.get(a.field_id)! }));
  for (const l of SEED.lock) m.lock.save(m.lock.createInstance({ uuid: `lock:${l.lock_id}`, ...l }));
  for (const q of SEED.queue)
    m.queue.save(m.queue.createInstance({ uuid: `q:${q.id}`, ...q, config: JSON.parse(JSON.stringify(q.config)), created, updated: created }));
  for (const s of SEED.search) m.search.save(m.search.createInstance({ uuid: `${s.object_type}:${s.object_id}`, ...s }));
  await m.ticket.persist();
}

export { OBJ, ATTACH, TICKET_FLAG, ENTRY_FLAG, DEPT_FLAG, TOPIC_FLAG, SLA_FLAG, QUEUE_FLAG, EVENT };
