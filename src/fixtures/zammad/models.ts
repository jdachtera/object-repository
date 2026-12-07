/**
 * Zammad's data layer — the hardest slice of its schema — rebuilt on object-repository's public API.
 *
 * Source: https://github.com/zammad/zammad @ dbc79b82a02c2b9000096b57fb1321af11228218
 * (db/migrate/20120101000001_create_base.rb, 20120101000010_create_ticket.rb, app/models/**).
 *
 * Every model is prefixed `zm_` (the engine harness drops `zm_*` tables between cases). Table names
 * follow Zammad's (`groups_users` → `zm_user_groups` is the one rename, for readability).
 *
 * Modeling decisions — each one is a data point of the benchmark, not a silent gloss:
 *
 * - **Integer ids.** Every Zammad table has an `int4` serial `id`, and every foreign key, polymorphic
 *   `o_id` and lookup reference is an integer. The port keeps an `id: integer({ unique: true })` column
 *   and sets the record `uuid` to a deterministic natural key (`String(id)`, or the composite key of a
 *   join table, e.g. `"3:5:full"` for `groups_users`), so a repeated write of the same key is
 *   idempotent. There is no AUTO_INCREMENT: the app allocates ids (`nextId()` in app.test.ts, MAX+1).
 *   Zammad never uses `bigint` columns (checked: no migration declares one), so ids beyond 2^53 do not
 *   arise; see bugs.test.ts zammad-9 for what the documented BigInt-as-text route would do.
 * - **Foreign keys stay integer columns** (`group_id`, `state_id`, `owner_id`, …) because Zammad's own
 *   queries are semi-joins on them (`Ticket.where(state_id: Ticket::State.where(...))`) and because
 *   polymorphic references (`tags.o_id`, `histories.o_id`, `online_notifications.o_id`) can't be a
 *   `relationToOne` (which names a single target model). Relations are used where Zammad has a join
 *   table without its own row identity — `roles_users` → `users.roles`, `permissions_roles` →
 *   `roles.permissions` (both `relationToMany`) — and for `ticket_states.state_type` (`belongs_to`,
 *   traversed in Ruby: `ticket.state.state_type.name`).
 * - **Lookup tables** (`object_lookups`, `type_lookups`, `history_types/objects/attributes`,
 *   `tag_objects`, `ticket_state_types`, `ticket_article_senders/types`) are `(id, name UNIQUE)` models
 *   built by one helper; Zammad resolves them by name with `lookup_by_name_and_create`.
 * - **`LOWER(name)` unique indexes** (users.login, groups.name, roles.name, organizations.name,
 *   ticket_states.name): the library has no case-insensitive unique index or expression index, so each
 *   carries a lower-cased shadow column with the unique constraint (`login_lower`, `name_lower`) —
 *   exactly what Zammad itself does for `tag_items.name_downcase`. GAP, see app.test.ts.
 * - **Nullable timestamps** (`escalation_at`, `pending_time`, `close_at`, `last_owner_update_at`, …):
 *   `date()` rejects `null` and its codec throws on it, and no factory takes a `nullable` option. They
 *   are declared with the exported `ScalarProperty` class, a nullable epoch codec and the `"date"`
 *   stored-type tag (so SQL builds a real bigint column and `lte`/`isNull` push down) — the same thing
 *   the library does internally for its soft-delete marker. GAP, see app.test.ts.
 * - **Nullable integers / strings** (`organization_id`, `parent_id`, `id_from`, `value_to`, …) are
 *   modeled as *absent*: the field is omitted, `isNull()` matches it on every engine.
 * - **`decimal(6,2)`** (`tickets.time_unit`, `ticket_time_accountings.time_unit`): no decimal type. A
 *   codec-backed decimal would be the natural workaround but aggregates disagree over it (bugs.test.ts
 *   zammad-3), and `float()` sums disagree across engines (zammad-4), so the port stores integer
 *   hundredths (`time_unit_centi`) and formats in the app. GAP.
 * - **Serialized `preferences`** (`store :preferences`, YAML/JSON in a text column) → `json()` (opaque,
 *   still substring-searchable — `preferences NOT LIKE '%delivery_message%'`). Zammad's `jsonb` columns
 *   (`online_notifications.meta`, `object_manager_attributes.data_option/screens`) → `embedded()`.
 * - **Runtime custom fields** (ObjectManager::Attribute → `ALTER TABLE tickets ADD COLUMN`) are not in
 *   this file: they are added with `orm.migrate()` and a re-`define` (app.test.ts). `defineTickets`
 *   accepts the extra properties for that "restart".
 * - **Timestamps** are explicit `date()` fields (not `timestamps: true`) so a scenario can pin them;
 *   Zammad sets `created_at` explicitly in imports and history too.
 */
import type { RepositoryManager } from "../../repository/RepositoryManager.ts";
import type { Model } from "../../repository/Repository.ts";
import type { PropertyMap } from "../../properties/infer.ts";
import { ScalarProperty } from "../../properties/ScalarProperty.ts";
import { text, integer, boolean, date, json, embedded, relationToOne, relationToMany } from "../../properties/factories.ts";

// --- shared property helpers -------------------------------------------------------------------

/**
 * A nullable timestamp column (`t.timestamp ..., null: true`). `date()` cannot hold null, so this is a
 * `ScalarProperty` with a null-tolerant epoch codec and the `"date"` stored-type tag.
 */
export function nullableDate(): ScalarProperty<Date | null, number | null> {
  return new ScalarProperty<Date | null, number | null>({
    schema: {
      "~standard": {
        version: 1,
        vendor: "zammad-fixture",
        validate: (value) =>
          value === null || (value instanceof Date && !Number.isNaN(value.getTime()))
            ? { value: value as Date | null }
            : { issues: [{ message: "Expected a Date or null" }] }
      }
    },
    codec: {
      encode: (value) => (value == null ? null : value.getTime()),
      decode: (stored) => (stored == null ? null : new Date(stored))
    },
    type: "date"
  });
}

/** Zammad's group access levels (`groups_users.access`, `roles_groups.access`). */
export const ACCESS = ["full", "read", "create", "change", "overview"] as const;
export type Access = (typeof ACCESS)[number];

/** A name ↔ id lookup table (`object_lookups`, `history_types`, `tag_objects`, …). */
function defineLookup(orm: RepositoryManager, name: string) {
  return orm.define({
    name,
    properties: {
      id: integer({ unique: true }),
      name: text({ unique: true })
    }
  });
}

// --- relation target shapes (relations take a hand-written target type) --------------------------

export interface PermissionRow {
  uuid: string;
  id: number;
  name: string;
  active: boolean;
}
export interface RoleRow {
  uuid: string;
  id: number;
  name: string;
  active: boolean;
  permissions: PermissionRow[];
}
export interface StateTypeRow {
  uuid: string;
  id: number;
  name: string;
}

// --- users, organizations, roles, permissions, groups ------------------------------------------

export function defineAccounts(orm: RepositoryManager) {
  const organizations = orm.define({
    name: "zm_organizations",
    properties: {
      id: integer({ unique: true }),
      name: text(),
      name_lower: text({ unique: true }), // LOWER(name) UNIQUE
      shared: boolean({ default: true }),
      domain: text({ default: "" }),
      domain_assignment: boolean({ default: false }),
      active: boolean({ default: true }),
      vip: boolean({ default: false }),
      note: text({ default: "" }),
      created_at: date(),
      updated_at: date()
    },
    indexes: [{ name: "domain", fields: ["domain"] }]
  });

  const permissions = orm.define({
    name: "zm_permissions",
    properties: {
      id: integer({ unique: true }),
      name: text({ unique: true }), // dotted hierarchy: "ticket", "ticket.agent", "admin.group"
      label: text(),
      active: boolean({ default: true }),
      allow_signup: boolean({ default: false }),
      preferences: json<Record<string, unknown>>({ default: () => ({}) })
    }
  });

  const roles = orm.define({
    name: "zm_roles",
    properties: {
      id: integer({ unique: true }),
      name: text(),
      name_lower: text({ unique: true }),
      active: boolean({ default: true }),
      default_at_signup: boolean({ default: false }),
      preferences: json<Record<string, unknown>>({ default: () => ({}) }),
      // permissions_roles (id: false join table) → the library's native many-to-many
      permissions: relationToMany<PermissionRow>({ model: "zm_permissions" })
    }
  });

  const users = orm.define({
    name: "zm_users",
    properties: {
      id: integer({ unique: true }),
      organization_id: integer({ index: true }), // NULL-able: absent when the user has no organization
      login: text(),
      login_lower: text({ unique: true }), // add_index :users, 'LOWER(login)', unique: true
      firstname: text({ default: "" }),
      lastname: text({ default: "" }),
      email: text({ default: "", index: true }),
      vip: boolean({ default: false }),
      verified: boolean({ default: false }),
      active: boolean({ default: true }),
      out_of_office: boolean({ default: false }),
      out_of_office_start_at: nullableDate(),
      out_of_office_end_at: nullableDate(),
      last_login: nullableDate(),
      login_failed: integer({ default: 0 }),
      preferences: json<Record<string, unknown>>({ default: () => ({}) }),
      // roles_users (id: false join table) → many-to-many on the user
      roles: relationToMany<RoleRow>({ model: "zm_roles" }),
      created_at: date(),
      updated_at: date()
    }
  });

  const groups = orm.define({
    name: "zm_groups",
    properties: {
      id: integer({ unique: true }),
      parent_id: integer({ index: true }), // NULL for a root group
      name: text(), // the full path, "Sales::EMEA::DACH" (Group#update_path)
      name_lower: text({ unique: true }), // add_index :groups, 'LOWER(name)', unique: true
      name_last: text(),
      assignment_timeout: integer(), // NULL-able, minutes
      follow_up_possible: text({ default: "yes" }),
      active: boolean({ default: true }),
      note: text(),
      created_at: date()
    }
  });

  // groups_users: (user_id, group_id, access) — a join table with a payload column and no id
  const userGroups = orm.define({
    name: "zm_user_groups",
    properties: {
      user_id: integer({ index: true }),
      group_id: integer({ index: true }),
      access: text({ index: true })
    },
    indexes: [{ name: "user_group_access", fields: ["user_id", "group_id", "access"], unique: true }]
  });

  // roles_groups: (role_id, group_id, access)
  const roleGroups = orm.define({
    name: "zm_role_groups",
    properties: {
      role_id: integer({ index: true }),
      group_id: integer({ index: true }),
      access: text({ index: true })
    },
    indexes: [{ name: "role_group_access", fields: ["role_id", "group_id", "access"], unique: true }]
  });

  return { organizations, permissions, roles, users, groups, userGroups, roleGroups };
}

// --- tickets, states, articles, counters, time accounting ----------------------------------------

/** What `Ticket#preferences` holds in practice (a serialized hash). */
export interface TicketPreferences {
  channel_id?: number;
  escalation_calculation?: { first_response_at?: string | null; last_update_at?: string | null; sla_id?: number | null };
  [key: string]: unknown;
}

const ticketProperties = {
  id: integer({ unique: true }),
  group_id: integer({ index: true }),
  priority_id: integer({ index: true }),
  state_id: integer({ index: true }),
  organization_id: integer({ index: true }), // NULL-able
  number: text({ unique: true }), // add_index :tickets, [:number], unique: true
  title: text({ index: true }),
  owner_id: integer({ index: true }),
  customer_id: integer({ index: true }),
  note: text(),
  first_response_at: nullableDate(),
  first_response_escalation_at: nullableDate(),
  close_at: nullableDate(),
  close_escalation_at: nullableDate(),
  update_escalation_at: nullableDate(),
  last_contact_at: nullableDate(),
  last_contact_agent_at: nullableDate(),
  last_contact_customer_at: nullableDate(),
  last_owner_update_at: nullableDate(),
  escalation_at: nullableDate(),
  pending_time: nullableDate(),
  create_article_type_id: integer(),
  create_article_sender_id: integer(),
  article_count: integer(),
  type: text(),
  // decimal(6,2) → integer hundredths (see the header and the GAP in app.test.ts)
  time_unit_centi: integer(),
  preferences: json<TicketPreferences>({ default: () => ({}) }),
  created_by_id: integer(),
  updated_by_id: integer(),
  created_at: date(),
  updated_at: date()
};

/**
 * `tickets`. `custom` carries the ObjectManager attributes the running system has added as real
 * columns (the model is re-defined after `migration_execute`, as Zammad restarts its processes).
 */
export function defineTickets<C extends PropertyMap = Record<never, never>>(orm: RepositoryManager, custom?: C) {
  return orm.define({
    name: "zm_tickets",
    properties: { ...ticketProperties, ...(custom ?? ({} as C)) },
    indexes: [
      { name: "group_state", fields: ["group_id", "state_id"] },
      { name: "group_state_owner_updated", fields: ["group_id", "state_id", "owner_id", "updated_at"] },
      { name: "customer_state_created", fields: ["customer_id", "state_id", "created_at"] },
      { name: "escalation_at", fields: ["escalation_at"] },
      { name: "pending_time", fields: ["pending_time"] }
    ]
  });
}

export function defineTicketing(orm: RepositoryManager) {
  const stateTypes = defineLookup(orm, "zm_ticket_state_types");

  const states = orm.define({
    name: "zm_ticket_states",
    properties: {
      id: integer({ unique: true }),
      name: text(),
      name_lower: text({ unique: true }), // LOWER(name) UNIQUE
      state_type: relationToOne<StateTypeRow>({ model: "zm_ticket_state_types" }), // belongs_to :state_type
      next_state_id: integer(), // NULL-able
      ignore_escalation: boolean({ default: false }),
      default_create: boolean({ default: false }),
      default_follow_up: boolean({ default: false }),
      active: boolean({ default: true })
    }
  });

  const tickets = defineTickets(orm);

  const articleSenders = defineLookup(orm, "zm_ticket_article_senders");
  const articleTypes = orm.define({
    name: "zm_ticket_article_types",
    properties: {
      id: integer({ unique: true }),
      name: text({ unique: true }),
      communication: boolean({ default: false }),
      active: boolean({ default: true })
    }
  });

  const articles = orm.define({
    name: "zm_ticket_articles",
    properties: {
      id: integer({ unique: true }),
      ticket_id: integer({ index: true }),
      type_id: integer({ index: true }),
      sender_id: integer({ index: true }),
      from: text(),
      to: text(),
      cc: text(),
      subject: text(),
      reply_to: text(),
      message_id: text(),
      message_id_md5: text({ index: true }), // lookups by md5: message ids can be 3000 chars
      in_reply_to: text(),
      content_type: text({ default: "text/plain" }),
      body: text({ required: true }), // text limit 20.megabytes; Zammad accepts 1,500,000 chars
      // add_index :ticket_articles, [:internal] — not declared: an index on a boolean made every
      // equality filter on it throw DataError on IndexedDB (zammad-8, now fixed: IndexedDB scans for a
      // comparand that isn't a key, so it could be declared again; it can't speed up a query there)
      internal: boolean({ default: false }),
      preferences: json<Record<string, unknown>>(), // NULL-able serialized hash
      created_by_id: integer({ index: true }),
      updated_by_id: integer(),
      origin_by_id: integer(),
      created_at: date({ index: true }),
      updated_at: date()
    },
    indexes: [{ name: "message_id_md5_type_id", fields: ["message_id_md5", "type_id"] }]
  });

  // ticket_counters: content is a *string* holding the counter, advanced under `with_lock`
  const counters = orm.define({
    name: "zm_ticket_counters",
    properties: {
      content: text({ required: true }),
      generator: text({ unique: true, required: true })
    }
  });

  const timeAccountings = orm.define({
    name: "zm_ticket_time_accountings",
    properties: {
      id: integer({ unique: true }),
      ticket_id: integer({ index: true }),
      ticket_article_id: integer(), // NULL-able; `validates uniqueness, allow_nil: true` (app-level)
      time_unit_centi: integer({ required: true }), // decimal(6,2) as hundredths
      type_id: integer(),
      created_by_id: integer(),
      created_at: date()
    }
  });

  return { stateTypes, states, tickets, articleSenders, articleTypes, articles, counters, timeAccountings };
}

// --- tags (polymorphic: tag_objects + o_id) ----------------------------------------------------

export function defineTags(orm: RepositoryManager) {
  const tagObjects = defineLookup(orm, "zm_tag_objects");
  const tagItems = orm.define({
    name: "zm_tag_items",
    properties: {
      id: integer({ unique: true }),
      name: text({ unique: true }), // uniqueness: { case_sensitive: true }
      name_downcase: text({ index: true }) // before_save :fill_namedowncase
    }
  });
  const tags = orm.define({
    name: "zm_tags",
    properties: {
      id: integer({ unique: true }),
      tag_item_id: integer({ index: true }),
      tag_object_id: integer({ index: true }),
      o_id: integer({ index: true }), // polymorphic: a Ticket id, a KnowledgeBase::Answer id, …
      created_by_id: integer(),
      created_at: date()
    },
    indexes: [{ name: "item_object_o", fields: ["tag_item_id", "tag_object_id", "o_id"], unique: true }]
  });
  return { tagObjects, tagItems, tags };
}

// --- histories (polymorphic, id_from/id_to, value_from/value_to) -------------------------------

export function defineHistory(orm: RepositoryManager) {
  const historyTypes = defineLookup(orm, "zm_history_types");
  const historyObjects = defineLookup(orm, "zm_history_objects");
  const historyAttributes = defineLookup(orm, "zm_history_attributes");
  const histories = orm.define({
    name: "zm_histories",
    properties: {
      id: integer({ unique: true }),
      history_type_id: integer({ index: true }),
      history_object_id: integer({ index: true }),
      history_attribute_id: integer(), // NULL-able
      sourceable_type: text(), // polymorphic `sourceable`, NULL-able
      sourceable_id: integer(),
      sourceable_name: text(),
      o_id: integer({ index: true }),
      related_o_id: integer(), // NULL-able
      related_history_object_id: integer(), // NULL-able
      id_to: integer(),
      id_from: integer(),
      value_from: text(), // string limit 500, NULL-able
      value_to: text(),
      created_by_id: integer(),
      created_at: date({ index: true })
    },
    indexes: [{ name: "o_object_related", fields: ["o_id", "history_object_id", "related_o_id"] }]
  });
  return { historyTypes, historyObjects, historyAttributes, histories };
}

// --- object manager attributes, online notifications ------------------------------------------

export interface DataOption {
  type?: string;
  maxlength?: number;
  default?: unknown;
  null?: boolean;
  options?: Record<string, string> | Array<{ name: string; value: string }>;
  [key: string]: unknown;
}

export function defineObjectManager(orm: RepositoryManager) {
  const objectLookups = defineLookup(orm, "zm_object_lookups");
  const typeLookups = defineLookup(orm, "zm_type_lookups");

  const attributes = orm.define({
    name: "zm_object_manager_attributes",
    properties: {
      id: integer({ unique: true }),
      object_lookup_id: integer({ index: true }),
      name: text(),
      display: text(),
      data_type: text(), // input | select | multiselect | integer | boolean | datetime | date | …
      data_option: embedded<DataOption>({ default: () => ({}) }), // jsonb
      data_option_new: embedded<DataOption>({ default: () => ({}) }),
      editable: boolean({ default: true }),
      internal: boolean({ default: false }),
      active: boolean({ default: true }),
      screens: embedded<Record<string, unknown>>({ default: () => ({}) }),
      to_create: boolean({ default: false }),
      to_migrate: boolean({ default: false }),
      to_delete: boolean({ default: false }),
      to_config: boolean({ default: false }),
      position: integer()
    },
    indexes: [{ name: "lookup_name", fields: ["object_lookup_id", "name"], unique: true }]
  });

  const onlineNotifications = orm.define({
    name: "zm_online_notifications",
    properties: {
      id: integer({ unique: true }),
      o_id: integer(), // polymorphic, with object_lookup_id
      object_lookup_id: integer(),
      type_lookup_id: integer(),
      user_id: integer({ index: true }),
      seen: boolean({ default: false }), // add_index [:seen] left out: see `internal` above (zammad-8, fixed)
      meta: embedded<Record<string, unknown>>({ default: () => ({}) }), // jsonb
      created_by_id: integer(),
      updated_by_id: integer(),
      created_at: date({ index: true }),
      updated_at: date({ index: true })
    },
    indexes: [{ name: "user_created", fields: ["user_id", "created_at"] }]
  });

  return { objectLookups, typeLookups, attributes, onlineNotifications };
}

/** Every model of the slice on one manager (one Zammad process). */
export function defineZammadModels(orm: RepositoryManager) {
  return {
    ...defineAccounts(orm),
    ...defineTicketing(orm),
    ...defineTags(orm),
    ...defineHistory(orm),
    ...defineObjectManager(orm)
  };
}

export type ZammadModels = ReturnType<typeof defineZammadModels>;
export type Ticket = Model<ZammadModels["tickets"]>;
export type Article = Model<ZammadModels["articles"]>;
export type Group = Model<ZammadModels["groups"]>;
export type User = Model<ZammadModels["users"]>;
export type History = Model<ZammadModels["histories"]>;
export type OnlineNotification = Model<ZammadModels["onlineNotifications"]>;
