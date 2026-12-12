/**
 * A slice of osTicket's MySQL schema (setup/inc/streams/core/install-mysql.sql at osTicket/osTicket
 * c0cb19a46003b4891ee56e54bb01b0ae83a2938d, v1.18.5) rebuilt on object-repository's public API — the data
 * layer an application author would write to port osTicket's hardest structures. Every model is prefixed
 * `ost_` (the engine harness drops the tables with that prefix between cases), which is also osTicket's
 * own default TABLE_PREFIX.
 *
 * Modeling decisions (each one is a data point for the README's pattern table):
 * - osTicket's `int(11) unsigned auto_increment` keys stay real `integer()` columns (`ticket_id`, `id`,
 *   `topic_id`, …): the application filters, joins, orders and pages by them. The ORM's own `uuid` is a
 *   deterministic natural key (`"t:12"`, `"12:3"` for a form answer), so writes are idempotent and a
 *   composite primary key (`form_entry_values (entry_id, field_id)`, `_search (object_type, object_id)`)
 *   needs no extra column. There is no AUTO_INCREMENT: ids are allocated by the application (see the
 *   sequence cases in app.test.ts).
 * - Nullable columns (`ticket.duedate`, `ticket.closed`, `ticket.ticket_pid`, `department.pid`,
 *   `thread.lastmessage`, `form_entry_values.value_id`, …) are modeled as *absent*: the scalar factories
 *   have no nullable variant (`integer()` rejects `null`, `date()`'s codec throws on it), so "SET x = NULL"
 *   is `op.unset()` / deleting the key. See the nullable GAP in app.test.ts.
 * - Polymorphic references (`thread.object_type` 'T'/'A'/'C' + `object_id`, `attachment.type` 'H'/'E' +
 *   `object_id`, `form_entry.object_type` 'T'/'U'/'O' + `object_id`, `_search.object_type`) are two plain
 *   columns with a compound index, exactly as in the schema: a relation names a single target model.
 * - Bit-flag columns (`flags` everywhere: FLAG_HIDDEN, FLAG_ACTIVE, FLAG_QUEUE, FLAG_PARENT, …) stay
 *   `integer()`; the ORM has no bitwise operator, so `flags__hasbit` is an IN-list over the column's value
 *   domain (or `mod` arithmetic) — see hasBit / hasBitValue below.
 * - `text` columns holding JSON (`queue.config`, `help_topic_form.extra`, `form_field.configuration`,
 *   `thread.extra`, `thread_event.data`, `ticket_status.properties`) are `json()` — opaque blobs, exactly
 *   as osTicket treats them (it decodes them in PHP; `extra__contains` is a LIKE over the text).
 * - `ticket__cdata` is not in install-mysql.sql: osTicket builds it at runtime as a materialized crosstab
 *   of the ticket form's EAV answers (`DynamicForm::buildDynamicDataView`). It is a plain model here,
 *   maintained by the application the way `updateDynamicDataView` maintains it.
 * - `_search` is likewise created at runtime (`MysqlSearchBackend::createSearchTable`) with a FULLTEXT
 *   key; here it carries a `text: true` index declaration (built only on Mongo) and is queried with
 *   substring matches.
 * - MySQL's `utf8_general_ci` makes osTicket's unique names case-insensitive (`UNIQUE KEY topic (topic,
 *   topic_pid)`). The ORM compares binary, so `help_topic` carries a lower-cased shadow `topic_key` that
 *   holds the unique key (see the case-insensitive GAP).
 * - The `event` table (event names → ids) is folded into the EVENT constant: osTicket itself caches it in
 *   PHP (`ThreadEventType::getIdByName`).
 * - DynamicForm::delete() is a soft delete (FLAG_DELETED). It is ported to the ORM's own `softDelete`
 *   (a `deleted_at` marker) so the library's mechanism is exercised; `flags` is kept for the other bits.
 */
import type { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { text, integer, boolean, date, json, relationToOne } from "../../properties/factories.ts";
import { field, mod, cmp, type ValueExpr } from "../../expressions/values.ts";
import { compare, inList, notInList } from "../../expressions/builders.ts";
import type { Expression } from "../../expressions/Expression.ts";

// ─────────────────────────────────────────────────────────────────────────────────────────────
// osTicket constants (class.model.php, class.ticket.php, class.thread.php, class.dept.php, …)
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** ObjectModel::OBJECT_TYPE_* (class.model.php). */
export const OBJ = {
  TICKET: "T",
  THREAD_ENTRY: "H",
  USER: "U",
  ORG: "O",
  TASK: "A",
  TEAM: "E",
  DEPT: "D",
  STAFF: "S",
  CHILD_TICKET: "C"
} as const;

/** Attachment::$meta joins: `type` 'H' = thread entry, 'E' = form entry (file upload field). */
export const ATTACH = { THREAD_ENTRY: "H", FORM_ENTRY: "E" } as const;

export const TICKET_FLAG = { COMBINE_THREADS: 0x0001, SEPARATE_THREADS: 0x0002, LINKED: 0x0008, PARENT: 0x0010 } as const;

export const ENTRY_FLAG = {
  ORIGINAL_MESSAGE: 0x0001,
  EDITED: 0x0002,
  HIDDEN: 0x0004,
  GUARDED: 0x0008,
  RESENT: 0x0010,
  COLLABORATOR: 0x0020,
  BALANCED: 0x0040,
  SYSTEM: 0x0080,
  REPLY_ALL: 0x0100,
  REPLY_USER: 0x0200,
  CHILD: 0x0400
} as const;

export const DEPT_FLAG = { ASSIGN_MEMBERS_ONLY: 0x0001, DISABLE_AUTO_CLAIM: 0x0002, ACTIVE: 0x0004, ARCHIVED: 0x0008 } as const;
export const TOPIC_FLAG = { CUSTOM_NUMBERS: 0x0001, ACTIVE: 0x0002, ARCHIVED: 0x0004 } as const;
export const SLA_FLAG = { ACTIVE: 0x0001, ESCALATE: 0x0002, NOALERTS: 0x0004, TRANSIENT: 0x0008 } as const;
export const QUEUE_FLAG = {
  PUBLIC: 0x0001,
  QUEUE: 0x0002,
  DISABLED: 0x0004,
  INHERIT_CRITERIA: 0x0008,
  INHERIT_COLUMNS: 0x0010
} as const;
export const FIELD_FLAG = { ENABLED: 0x00001, CLIENT_VIEW: 0x00100, AGENT_VIEW: 0x01000 } as const;

/** ost_event rows (ThreadEventType); ids as a fresh install would number them. */
export const EVENT = {
  created: 1,
  closed: 2,
  reopened: 3,
  assigned: 4,
  released: 5,
  transferred: 6,
  referred: 7,
  overdue: 8,
  edited: 9,
  viewed: 10,
  error: 11,
  collab: 12,
  resent: 13,
  merged: 14,
  linked: 15
} as const;

/** Topic::FORM_USE_PARENT — the largest `int(10) unsigned`. */
export const FORM_USE_PARENT = 4294967295;

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Bit flags: `flags__hasbit` without a bitwise operator
// ─────────────────────────────────────────────────────────────────────────────────────────────

/** How many low bits each `flags` column uses (the highest FLAG_* constant osTicket defines for it). */
export const FLAG_WIDTH = { entry: 11, ticket: 5, dept: 6, topic: 3, queue: 8, sla: 4 } as const;

/** Every value of a `width`-bit flags column that has `bit` set — the domain of `flags & bit != 0`. */
export function bitValues(bit: number, width: number): number[] {
  const out: number[] = [];
  for (let v = 0; v < 2 ** width; v++) if (v & bit) out.push(v);
  return out;
}

/**
 * osTicket's `flags__hasbit => B` compiles to `flags & B != 0`. The ORM has no bitwise operator, so the
 * portable form used throughout the fixture enumerates the column's value domain: `flags IN (every value
 * < 2^width with bit B)` — 2^(width-1) literals (1,024 for a thread entry's 11 flag bits). It works on
 * every engine and can use an index, but the list doubles with every flag osTicket adds.
 */
export const hasBit = (path: string, bit: number, width: number): Expression => inList(path, bitValues(bit, width));
export const lacksBit = (path: string, bit: number, width: number): Expression => notInList(path, bitValues(bit, width));

/**
 * The arithmetic form: bit B = 2^k is set iff `flags % 2B >= B` (exact for non-negative integers). Shorter
 * and usable inside value expressions (`cond`, `setExpr`, aggregates), and it agrees on six engines — but
 * `%` compiles to `trunc()` on the Postgres dialect, which pg-mem does not implement (bugs.test.ts), so the
 * engine-wide cases use the enumeration above.
 */
export const hasBitValue = (path: string, bit: number): ValueExpr => cmp(mod(field(path), bit * 2), ">=", bit);
export const hasBitMod = (path: string, bit: number): Expression => compare(mod(field(path), bit * 2), ">=", bit);

/** `($flags & $flag) != 0` in PHP, for app-side checks on loaded rows. */
export const has = (flags: number | undefined, bit: number): boolean => ((flags ?? 0) & bit) !== 0;

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Reference data: SLA, ticket status, departments, help topics, sequences
// ─────────────────────────────────────────────────────────────────────────────────────────────

export function defineReference(orm: RepositoryManager) {
  /** ost_sla — `UNIQUE KEY name`, grace period in hours. */
  const sla = orm.define({
    name: "ost_sla",
    properties: {
      id: integer({ unique: true }),
      schedule_id: integer({ default: 0 }),
      flags: integer({ default: SLA_FLAG.ACTIVE }),
      grace_period: integer({ default: 0 }),
      name: text({ unique: true }),
      created: date(),
      updated: date()
    }
  });

  /** ost_ticket_status — `state` drives open/closed; `properties` is a JSON text column. */
  const ticketStatus = orm.define({
    name: "ost_ticket_status",
    properties: {
      id: integer({ unique: true }),
      name: text({ unique: true }),
      state: text({ index: true }),
      mode: integer({ default: 0 }),
      flags: integer({ default: 0 }),
      sort: integer({ default: 0 }),
      properties: json<{ description?: string; allowreopen?: boolean; reopenstatus?: number }>()
    }
  });

  /**
   * ost_department — a tree twice over: `pid` (NULL for a root) and the materialized `path`
   * ("/1/4/9/", Dept::getFullPath). `UNIQUE KEY name (name, pid)`: with a NULL pid MySQL treats the key as
   * distinct, so two root departments may share a name (osTicket guards that in PHP via getIdByName).
   */
  const department = orm.define({
    name: "ost_department",
    properties: {
      id: integer({ unique: true }),
      pid: integer(), // NULL = root (absent)
      sla_id: integer({ default: 0 }),
      manager_id: integer({ default: 0 }),
      flags: integer({ default: DEPT_FLAG.ACTIVE }),
      name: text(),
      ispublic: boolean({ default: true }),
      path: text({ default: "/" }),
      created: date(),
      updated: date()
    },
    indexes: [
      { name: "name", fields: ["name", "pid"], unique: true },
      { name: "path", fields: ["path"] }
    ]
  });

  /**
   * ost_help_topic — hierarchy by `topic_pid` (0 = root, NOT NULL), manual `sort`, per-topic ticket number
   * format + sequence (FLAG_CUSTOM_NUMBERS). `topic_key` = lower(topic) carries MySQL's ci unique key.
   */
  const helpTopic = orm.define({
    name: "ost_help_topic",
    properties: {
      topic_id: integer({ unique: true }),
      topic_pid: integer({ default: 0 }),
      ispublic: boolean({ default: true }),
      noautoresp: boolean({ default: false }),
      flags: integer({ default: TOPIC_FLAG.ACTIVE }),
      status_id: integer({ default: 0 }),
      priority_id: integer({ default: 0 }),
      dept_id: integer({ default: 0 }),
      staff_id: integer({ default: 0 }),
      team_id: integer({ default: 0 }),
      sla_id: integer({ default: 0 }),
      sequence_id: integer({ default: 0 }),
      sort: integer({ default: 0 }),
      topic: text(),
      topic_key: text(),
      number_format: text(),
      created: date(),
      updated: date()
    },
    indexes: [
      { name: "topic", fields: ["topic_key", "topic_pid"], unique: true },
      { name: "topic_pid", fields: ["topic_pid"] },
      { name: "dept_id", fields: ["dept_id"] }
    ]
  });

  /** ost_sequence — `next` is bigint(20) unsigned; advanced under a row lock in Sequence::__next. */
  const sequence = orm.define({
    name: "ost_sequence",
    properties: {
      id: integer({ unique: true }),
      name: text(),
      flags: integer({ default: 0 }),
      next: integer({ default: 1 }),
      increment: integer({ default: 1 }),
      padding: text({ default: "0" }),
      updated: date()
    }
  });

  return { sla, ticketStatus, department, helpTopic, sequence };
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Dynamic forms: form / form_field / form_entry / form_entry_values (EAV), help_topic_form, ticket__cdata
// ─────────────────────────────────────────────────────────────────────────────────────────────

export function defineForms(orm: RepositoryManager) {
  /** ost_form — `type` 'T' ticket / 'U' user / 'O' org / 'G' generic; DynamicForm::delete() soft-deletes. */
  const form = orm.define({
    name: "ost_form",
    softDelete: { field: "deleted_at" },
    properties: {
      id: integer({ unique: true }),
      pid: integer(),
      type: text({ default: "G", index: true }),
      flags: integer({ default: 1 }),
      title: text(),
      instructions: text(),
      name: text({ default: "" }),
      created: date(),
      updated: date()
    }
  });

  /** ost_form_field — `name` is the variable name the cdata pivot uses; `sort` orders the form. */
  const formField = orm.define({
    name: "ost_form_field",
    properties: {
      id: integer({ unique: true }),
      form_id: integer({ index: true }),
      flags: integer({ default: FIELD_FLAG.ENABLED }),
      type: text({ default: "text" }),
      label: text(),
      name: text(),
      configuration: json<Record<string, unknown>>(),
      sort: integer(),
      hint: text(),
      created: date(),
      updated: date()
    }
  });

  /** ost_form_entry — polymorphic owner (`object_type`, `object_id`), KEY entry_lookup. */
  const formEntry = orm.define({
    name: "ost_form_entry",
    properties: {
      id: integer({ unique: true }),
      form_id: integer(),
      object_id: integer(),
      object_type: text({ default: OBJ.TICKET }),
      sort: integer({ default: 1 }),
      extra: json<Record<string, unknown>>(),
      created: date(),
      updated: date(),
      /** select_related('form') — kept beside the integer form_id. */
      form: relationToOne<FormModel>({ model: "ost_form" })
    },
    indexes: [{ name: "entry_lookup", fields: ["object_type", "object_id"] }]
  });

  /**
   * ost_form_entry_values — PRIMARY KEY (entry_id, field_id) as uuid `"<entry>:<field>"` plus a unique
   * index; `value` text (NULL allowed) + `value_id` int (the id half of a selection answer).
   */
  const formEntryValues = orm.define({
    name: "ost_form_entry_values",
    properties: {
      entry_id: integer(),
      field_id: integer(),
      value: text(),
      value_id: integer(),
      /** select_related('field') — the answer's field definition (label, name, sort). */
      field: relationToOne<FormFieldModel>({ model: "ost_form_field" })
    },
    indexes: [{ name: "primary", fields: ["entry_id", "field_id"], unique: true }]
  });

  /** ost_help_topic_form — topic ⇄ form, many-to-many with `sort` and a JSON `extra` (disabled fields). */
  const helpTopicForm = orm.define({
    name: "ost_help_topic_form",
    properties: {
      id: integer({ unique: true }),
      topic_id: integer(),
      form_id: integer(),
      sort: integer({ default: 1 }),
      extra: json<{ disable: number[] }>(),
      form: relationToOne<FormModel>({ model: "ost_form" })
    },
    indexes: [{ name: "topic-form", fields: ["topic_id", "form_id"] }]
  });

  /** ost_ticket__cdata — the materialized crosstab of the ticket form (one column per named field). */
  const ticketCdata = orm.define({
    name: "ost_ticket__cdata",
    properties: {
      ticket_id: integer({ unique: true }),
      subject: text(),
      priority: integer()
    }
  });

  return { form, formField, formEntry, formEntryValues, helpTopicForm, ticketCdata };
}

export interface FormModel {
  uuid: string;
  id: number;
  type: string;
  title: string;
  name: string;
  flags: number;
}
export interface FormFieldModel {
  uuid: string;
  id: number;
  form_id: number;
  name: string;
  label: string;
  type: string;
  sort: number;
  flags: number;
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Tickets, threads, entries, events, attachments, files, locks, queues, search
// ─────────────────────────────────────────────────────────────────────────────────────────────

export function defineTickets(orm: RepositoryManager) {
  /** ost_ticket — the hub. `number` is formatted from a sequence; `flags` carry the merge state. */
  const ticket = orm.define({
    name: "ost_ticket",
    properties: {
      ticket_id: integer({ unique: true }),
      ticket_pid: integer(), // NULL unless merged/linked under a parent
      number: text({ index: true }),
      user_id: integer({ default: 0 }),
      user_email_id: integer({ default: 0 }),
      status_id: integer({ default: 0 }),
      dept_id: integer({ default: 0 }),
      sla_id: integer({ default: 0 }),
      topic_id: integer({ default: 0 }),
      staff_id: integer({ default: 0 }),
      team_id: integer({ default: 0 }),
      email_id: integer({ default: 0 }),
      lock_id: integer({ default: 0 }),
      flags: integer({ default: 0 }),
      sort: integer({ default: 0 }),
      ip_address: text({ default: "" }),
      source: text({ default: "Other" }),
      isoverdue: boolean({ default: false }),
      isanswered: boolean({ default: false }),
      duedate: date(),
      est_duedate: date(),
      reopened: date(),
      closed: date(),
      lastupdate: date(),
      created: date(),
      updated: date()
    },
    indexes: [
      { name: "user_id", fields: ["user_id"] },
      { name: "dept_id", fields: ["dept_id"] },
      { name: "staff_id", fields: ["staff_id"] },
      { name: "status_id", fields: ["status_id"] },
      { name: "created", fields: ["created"] },
      { name: "closed", fields: ["closed"] },
      { name: "duedate", fields: ["duedate"] },
      { name: "topic_id", fields: ["topic_id"] },
      { name: "ticket_pid", fields: ["ticket_pid"] }
    ]
  });

  /** ost_thread — polymorphic owner: 'T' ticket, 'A' task, 'C' child (merged) ticket. */
  const thread = orm.define({
    name: "ost_thread",
    properties: {
      id: integer({ unique: true }),
      object_id: integer(),
      object_type: text(),
      extra: json<{ ticket_id?: number; number?: string }>(),
      lastresponse: date(),
      lastmessage: date(),
      created: date()
    },
    indexes: [{ name: "object", fields: ["object_type", "object_id"] }]
  });

  /** ost_thread_entry — M(essage) / R(esponse) / N(ote); `pid` = the entry replied to (0 = none). */
  const threadEntry = orm.define({
    name: "ost_thread_entry",
    properties: {
      id: integer({ unique: true }),
      pid: integer({ default: 0 }),
      thread_id: integer({ default: 0 }),
      staff_id: integer({ default: 0 }),
      user_id: integer({ default: 0 }),
      type: text({ default: "" }),
      flags: integer({ default: 0 }),
      poster: text({ default: "" }),
      editor: integer(),
      editor_type: text(),
      source: text({ default: "" }),
      title: text(),
      body: text(),
      format: text({ default: "html" }),
      ip_address: text({ default: "" }),
      recipients: json<Record<string, Array<{ name?: string; email: string }>>>(),
      created: date(),
      updated: date()
    },
    indexes: [
      { name: "pid", fields: ["pid"] },
      { name: "thread_id", fields: ["thread_id"] },
      { name: "staff_id", fields: ["staff_id"] },
      { name: "type", fields: ["type"] }
    ]
  });

  /** ost_thread_event — the audit log. `data` is a JSON-encoded diff; `annulled` hides a reverted state. */
  const threadEvent = orm.define({
    name: "ost_thread_event",
    properties: {
      id: integer({ unique: true }),
      thread_id: integer({ default: 0 }),
      thread_type: text({ default: "" }),
      event_id: integer(),
      staff_id: integer({ default: 0 }),
      team_id: integer({ default: 0 }),
      dept_id: integer({ default: 0 }),
      topic_id: integer({ default: 0 }),
      data: json<Record<string, unknown>>(),
      username: text({ default: "SYSTEM" }),
      uid: integer(),
      uid_type: text({ default: "S" }),
      annulled: boolean({ default: false }),
      timestamp: date()
    },
    indexes: [
      { name: "ticket_state", fields: ["thread_id", "event_id", "timestamp"] },
      { name: "ticket_stats", fields: ["timestamp", "event_id"] }
    ]
  });

  /**
   * ost_attachment — polymorphic (`type`, `object_id`) → thread entry / form entry, with an `inline` flag.
   * UNIQUE KEY `file-type` (object_id, file_id, type) and UNIQUE KEY `file_object` (file_id, object_id).
   */
  const attachment = orm.define({
    name: "ost_attachment",
    properties: {
      id: integer({ unique: true }),
      object_id: integer(),
      type: text(),
      file_id: integer(),
      name: text(),
      inline: boolean({ default: false }),
      lang: text()
    },
    indexes: [
      { name: "file-type", fields: ["object_id", "file_id", "type"], unique: true },
      { name: "file_object", fields: ["file_id", "object_id"], unique: true }
    ]
  });

  /** ost_file — content-addressed (`key`, `signature`), `size` bigint(20) unsigned, `ft` file type. */
  const file = orm.define({
    name: "ost_file",
    properties: {
      id: integer({ unique: true }),
      ft: text({ default: "T" }),
      bk: text({ default: "D" }),
      type: text({ default: "" }),
      size: integer({ default: 0 }),
      key: text(),
      signature: text(),
      name: text({ default: "" }),
      created: date()
    },
    indexes: [
      { name: "ft", fields: ["ft"] },
      { name: "key", fields: ["key"] },
      { name: "signature", fields: ["signature"] },
      { name: "created", fields: ["created"] }
    ]
  });

  /** ost_lock — an expiring agent lock; the ticket points at it through `ticket.lock_id`. */
  const lock = orm.define({
    name: "ost_lock",
    properties: {
      lock_id: integer({ unique: true }),
      staff_id: integer({ default: 0, index: true }),
      expire: date(),
      code: text(),
      created: date()
    }
  });

  /** ost_queue — saved searches/queues: a tree (`parent_id`, `path`), bit flags, JSON criteria. */
  const queue = orm.define({
    name: "ost_queue",
    properties: {
      id: integer({ unique: true }),
      parent_id: integer({ default: 0 }),
      columns_id: integer(),
      sort_id: integer(),
      flags: integer({ default: 0 }),
      staff_id: integer({ default: 0 }),
      sort: integer({ default: 0 }),
      title: text(),
      config: json<QueueConfig>(),
      filter: text(),
      root: text({ default: "T" }),
      path: text({ default: "/" }),
      created: date(),
      updated: date()
    },
    indexes: [
      { name: "staff_id", fields: ["staff_id"] },
      { name: "parent_id", fields: ["parent_id"] }
    ]
  });

  /** ost__search — MysqlSearchBackend's index: PRIMARY KEY (object_type, object_id), FULLTEXT (title, content). */
  const search = orm.define({
    name: "ost__search",
    properties: {
      object_type: text(),
      object_id: integer(),
      title: text(),
      content: text()
    },
    indexes: [
      { name: "object", fields: ["object_type", "object_id"], unique: true },
      { name: "search", fields: ["title", "content"], text: true }
    ]
  });

  return { ticket, thread, threadEntry, threadEvent, attachment, file, lock, queue, search };
}

/** The JSON a queue stores in `config` (CustomQueue::getCriteria): `[field, method, value]` triples. */
export interface QueueConfig {
  criteria: Array<[string, string, unknown]>;
  conditions: unknown[];
}

export function defineOsticketModels(orm: RepositoryManager) {
  return { ...defineReference(orm), ...defineForms(orm), ...defineTickets(orm) };
}

export type OsticketModels = ReturnType<typeof defineOsticketModels>;
type Row<R extends { get(uuid: string): Promise<unknown> }> = NonNullable<Awaited<ReturnType<R["get"]>>>;
export type Ticket = Row<OsticketModels["ticket"]>;
export type ThreadEntry = Row<OsticketModels["threadEntry"]>;
export type Department = Row<OsticketModels["department"]>;
export type HelpTopic = Row<OsticketModels["helpTopic"]>;
export type Queue = Row<OsticketModels["queue"]>;
export type Lock = Row<OsticketModels["lock"]>;
export type FormEntryValue = Row<OsticketModels["formEntryValues"]>;
