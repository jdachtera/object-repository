/**
 * Redmine's data layer (github.com/redmine/redmine, `db/migrate/*` + `app/models/*`) ported to this ORM — a
 * realism fixture. The slice is the seventeen tables Redmine's hardest code paths run over: the issue and
 * project nested sets, the polymorphic custom-value / watcher stores, journals with their property-level
 * details, the workflow/enumeration STI tables, versions with their sharing scopes, time tracking, issue
 * relations, memberships with inherited roles, users and settings. `app.test.ts` replays the application's
 * own queries against these models on every engine; see README.md for the pattern → modeling → status table.
 *
 * Modeling decisions (each one a data point, not silently glossed):
 * - **Ids.** Redmine keys every row by an `integer AUTO_INCREMENT id` and orders by it (`ORDER BY id`,
 *   `journals.id DESC`, `lft`, …). The ORM keys a record by a string `uuid`: every row's uuid is its decimal
 *   id (`"42"`) and the id is ALSO kept as an `integer()` column (`id`), because a string uuid sorts "10" <
 *   "9". Ids are assigned by the caller (as a Redmine importer keeps them); there is no auto-increment.
 * - **Foreign keys** are plain `integer()` columns, exactly as in Redmine (whose migrations declare no FK
 *   constraints). The one relation kept is `versions.project` (a `relationToOne`, beside `project_id`) for
 *   Redmine's `preload(:project)` — eager loading, never filtered on.
 * - **Nested sets.** `issues` carries `(root_id, lft, rgt, parent_id)` and `projects` `(lft, rgt, parent_id)`
 *   — Redmine's own representation, maintained by the set-based `update_all(CASE …)` statements of
 *   `lib/redmine/nested_set/*.rb`, which port to `patchWhere` with `cond`/`switchExpr` value expressions.
 * - **Polymorphic references** (`custom_values.customized_type/_id`, `watchers.watchable_type/_id`,
 *   `journals.journalized_type/_id`) stay a `(text, integer)` pair: an ORM relation names one target model,
 *   so the caller dispatches on the type column, as Rails does.
 * - **STI** (`enumerations.type`, `workflows.type`, `custom_fields.type`, `users.type`) is a `text()`
 *   discriminator column filtered explicitly (Rails adds `WHERE type IN (…)` itself).
 * - **Composite natural keys.** `watchers` has no primary key Redmine ever uses; its identity is
 *   `(watchable_type, watchable_id, user_id)` (`validates_uniqueness_of :user_id, scope: [...]`). The uuid
 *   is that natural key (`"Issue:12:3"`), so re-adding a watcher is the same record, and a compound unique
 *   index carries the constraint. `members (user_id, project_id)` and `issue_relations (issue_from_id,
 *   issue_to_id)` get Redmine's real unique indexes.
 * - **Dates.** Redmine's `date` columns (`start_date`, `due_date`, `effective_date`, `spent_on`) are
 *   `date()` at UTC midnight; `datetime` columns (`created_on`, `closed_on`) are `date()` instants. An absent
 *   field is SQL NULL (a cleared due date).
 * - **Floats.** `issues.estimated_hours` and `time_entries.hours` are `float` in Redmine too → `float()`.
 * - **Custom values are text.** `custom_values.value` is `text` whatever the field's `field_format`
 *   (`int`, `float`, `date`, `bool`, `list`…); Redmine casts at query time. The port keeps it text (GAP: no
 *   CAST, see app.test.ts).
 * - **Case-insensitive identity.** `users.login` is unique case-insensitively (`validates_uniqueness_of
 *   :login, case_sensitive: false`, plus a `lower(login)` expression index on Postgres/SQLite). The ORM has
 *   no ci collation or expression index, so `users` carries a lower-cased shadow `login_key` with the unique
 *   index (GAP).
 * - **Time report buckets.** `time_entries.tyear/tmonth/tweek` are real Redmine columns, written from
 *   `spent_on` by `TimeEntry#spent_on=` (ISO `cweek`) so reports can `GROUP BY` them — ported as-is.
 */
import type { RepositoryManager } from "../../repository/RepositoryManager.ts";
import type { Model } from "../../repository/Repository.ts";
import { text, integer, float, boolean, date, relationToOne } from "../../properties/factories.ts";

/** Project status constants (app/models/project.rb). */
export const STATUS_ACTIVE = 1;
export const STATUS_CLOSED = 5;
export const STATUS_ARCHIVED = 9;
export const STATUS_SCHEDULED_FOR_DELETION = 10;

/** Define every ported Redmine table on `orm`. Returns the repositories keyed like Redmine's models. */
export function defineRedmineModels(orm: RepositoryManager) {
  // ── projects (nested set: lft/rgt, siblings ordered by name) ──────────────────────────────────
  const projects = orm.define({
    name: "rm_projects",
    properties: {
      id: integer({ required: true }),
      name: text({ required: true }),
      identifier: text({ required: true }),
      description: text(),
      is_public: boolean({ default: true }),
      parent_id: integer(),
      lft: integer(),
      rgt: integer(),
      status: integer({ default: STATUS_ACTIVE }),
      inherit_members: boolean({ default: false }),
      created_on: date()
    },
    indexes: [
      // 20241213003659_add_unique_index_to_projects_identifier.rb
      { name: "index_projects_on_identifier", fields: ["identifier"], unique: true },
      { name: "index_projects_on_lft", fields: ["lft"] },
      { name: "index_projects_on_rgt", fields: ["rgt"] }
    ]
  });

  // ── issues (nested set scoped by root_id) ─────────────────────────────────────────────────────
  const issues = orm.define({
    name: "rm_issues",
    properties: {
      id: integer({ required: true }),
      tracker_id: integer({ required: true }),
      project_id: integer({ required: true }),
      subject: text({ required: true }),
      description: text(),
      due_date: date(),
      category_id: integer(),
      status_id: integer({ required: true }),
      assigned_to_id: integer(),
      priority_id: integer({ required: true }),
      fixed_version_id: integer(),
      author_id: integer({ required: true }),
      lock_version: integer({ default: 0 }),
      created_on: date(),
      updated_on: date(),
      start_date: date(),
      done_ratio: integer({ default: 0 }),
      estimated_hours: float(),
      parent_id: integer(),
      root_id: integer(),
      lft: integer(),
      rgt: integer(),
      is_private: boolean({ default: false }),
      closed_on: date()
    },
    indexes: [
      { name: "issues_project_id", fields: ["project_id"] },
      { name: "index_issues_on_status_id", fields: ["status_id"] },
      { name: "index_issues_on_assigned_to_id", fields: ["assigned_to_id"] },
      { name: "index_issues_on_fixed_version_id", fields: ["fixed_version_id"] },
      { name: "index_issues_on_tracker_id", fields: ["tracker_id"] },
      { name: "index_issues_on_priority_id", fields: ["priority_id"] },
      { name: "index_issues_on_author_id", fields: ["author_id"] },
      { name: "index_issues_on_parent_id", fields: ["parent_id"] },
      // 20100313171051_add_index_on_issues_nested_set.rb
      { name: "index_issues_on_root_id_and_lft_and_rgt", fields: ["root_id", "lft", "rgt"] }
    ]
  });

  const issueStatuses = orm.define({
    name: "rm_issue_statuses",
    properties: {
      id: integer({ required: true }),
      name: text({ required: true }),
      is_closed: boolean({ default: false }),
      position: integer(),
      default_done_ratio: integer()
    },
    indexes: [
      { name: "index_issue_statuses_on_position", fields: ["position"] },
      { name: "index_issue_statuses_on_is_closed", fields: ["is_closed"] }
    ]
  });

  // ── enumerations (STI: IssuePriority / TimeEntryActivity / DocumentCategory; positioned) ─────
  const enumerations = orm.define({
    name: "rm_enumerations",
    properties: {
      id: integer({ required: true }),
      type: text({ required: true }),
      name: text({ required: true }),
      position: integer(),
      is_default: boolean({ default: false }),
      active: boolean({ default: true }),
      project_id: integer(),
      parent_id: integer(),
      position_name: text()
    },
    indexes: [
      { name: "index_enumerations_on_id_and_type", fields: ["id", "type"] },
      { name: "index_enumerations_on_project_id", fields: ["project_id"] }
    ]
  });

  // ── workflows (STI: WorkflowTransition / WorkflowPermission) ─────────────────────────────────
  const workflows = orm.define({
    name: "rm_workflows",
    properties: {
      id: integer({ required: true }),
      type: text({ required: true }),
      tracker_id: integer({ default: 0 }),
      old_status_id: integer({ default: 0 }),
      new_status_id: integer({ default: 0 }),
      role_id: integer({ default: 0 }),
      assignee: boolean({ default: false }),
      author: boolean({ default: false }),
      field_name: text(),
      rule: text()
    },
    indexes: [
      { name: "wkfs_role_tracker_old_status", fields: ["role_id", "tracker_id", "old_status_id"] },
      { name: "index_workflows_on_new_status_id", fields: ["new_status_id"] }
    ]
  });

  // ── versions (sharing scope; preload(:project)) ──────────────────────────────────────────────
  const versions = orm.define({
    name: "rm_versions",
    properties: {
      id: integer({ required: true }),
      project_id: integer({ required: true }),
      name: text({ required: true }),
      description: text(),
      effective_date: date(),
      status: text({ default: "open" }), // open | locked | closed
      sharing: text({ default: "none" }), // none | descendants | hierarchy | tree | system
      project: relationToOne<Model<typeof projects>>({ model: "rm_projects" })
    },
    indexes: [
      { name: "versions_project_id", fields: ["project_id"] },
      { name: "index_versions_on_sharing", fields: ["sharing"] }
    ]
  });

  // ── time_entries (float hours, report bucket columns) ────────────────────────────────────────
  const timeEntries = orm.define({
    name: "rm_time_entries",
    properties: {
      id: integer({ required: true }),
      project_id: integer({ required: true }),
      author_id: integer(),
      user_id: integer({ required: true }),
      issue_id: integer(),
      hours: float({ required: true }),
      comments: text(),
      activity_id: integer({ required: true }),
      spent_on: date({ required: true }),
      tyear: integer({ required: true }),
      tmonth: integer({ required: true }),
      tweek: integer({ required: true }),
      created_on: date()
    },
    indexes: [
      { name: "time_entries_project_id", fields: ["project_id"] },
      { name: "time_entries_issue_id", fields: ["issue_id"] },
      { name: "index_time_entries_on_activity_id", fields: ["activity_id"] },
      { name: "index_time_entries_on_user_id", fields: ["user_id"] }
    ]
  });

  // ── issue_relations (UNIQUE (issue_from_id, issue_to_id)) ────────────────────────────────────
  const issueRelations = orm.define({
    name: "rm_issue_relations",
    properties: {
      id: integer({ required: true }),
      issue_from_id: integer({ required: true }),
      issue_to_id: integer({ required: true }),
      relation_type: text({ required: true }),
      delay: integer()
    },
    indexes: [
      // 20111201201315_add_unique_index_to_issue_relations.rb. Rails names it
      // "index_issue_relations_on_issue_from_id_and_issue_to_id"; under that name the MySQL index is never
      // built (its physical name exceeds 64 characters and the CREATE INDEX error is swallowed — BUG
      // redmine-3), so the port uses a shorter one.
      { name: "issue_relations_from_to", fields: ["issue_from_id", "issue_to_id"], unique: true },
      { name: "index_issue_relations_on_issue_to_id", fields: ["issue_to_id"] }
    ]
  });

  // ── journals + journal_details (polymorphic journalized; property-level history) ─────────────
  const journals = orm.define({
    name: "rm_journals",
    properties: {
      id: integer({ required: true }),
      journalized_id: integer({ required: true }),
      journalized_type: text({ required: true }),
      user_id: integer({ required: true }),
      notes: text(),
      created_on: date({ required: true }),
      private_notes: boolean({ default: false }),
      updated_on: date(),
      updated_by_id: integer()
    },
    indexes: [
      { name: "journals_journalized_id", fields: ["journalized_id", "journalized_type"] },
      { name: "index_journals_on_user_id", fields: ["user_id"] },
      { name: "index_journals_on_created_on", fields: ["created_on"] }
    ]
  });

  const journalDetails = orm.define({
    name: "rm_journal_details",
    properties: {
      id: integer({ required: true }),
      journal_id: integer({ required: true }),
      property: text({ required: true }), // attr | cf | attachment | relation
      prop_key: text({ required: true }),
      old_value: text(),
      value: text()
    },
    indexes: [{ name: "journal_details_journal_id", fields: ["journal_id"] }]
  });

  // ── custom_fields + custom_values (polymorphic, value stored as text) ────────────────────────
  const customFields = orm.define({
    name: "rm_custom_fields",
    properties: {
      id: integer({ required: true }),
      type: text({ required: true }), // IssueCustomField | ProjectCustomField | UserCustomField | …
      name: text({ required: true }),
      field_format: text({ required: true }), // string | int | float | date | bool | list | user | version
      is_for_all: boolean({ default: false }),
      is_filter: boolean({ default: false }),
      searchable: boolean({ default: false }),
      multiple: boolean({ default: false }),
      position: integer()
    },
    indexes: [{ name: "index_custom_fields_on_id_and_type", fields: ["id", "type"] }]
  });

  const customValues = orm.define({
    name: "rm_custom_values",
    properties: {
      id: integer({ required: true }),
      customized_type: text({ required: true }),
      customized_id: integer({ required: true }),
      custom_field_id: integer({ required: true }),
      value: text()
    },
    indexes: [
      // 20221012135202_add_index_to_custom_values.rb
      { name: "custom_values_customized_custom_field", fields: ["customized_type", "customized_id", "custom_field_id"] },
      { name: "index_custom_values_on_custom_field_id", fields: ["custom_field_id"] }
    ]
  });

  // ── watchers (polymorphic; natural-key uuid "<type>:<id>:<user_id>") ────────────────────────
  const watchers = orm.define({
    name: "rm_watchers",
    properties: {
      watchable_type: text({ required: true }),
      watchable_id: integer({ required: true }),
      user_id: integer({ required: true })
    },
    indexes: [
      { name: "watchers_user_id_type", fields: ["user_id", "watchable_type"] },
      { name: "index_watchers_on_watchable", fields: ["watchable_id", "watchable_type"] },
      // Redmine enforces this with validates_uniqueness_of; the port makes it a real index.
      { name: "watchers_unique", fields: ["watchable_type", "watchable_id", "user_id"], unique: true }
    ]
  });

  // ── members + member_roles (UNIQUE (user_id, project_id); inherited roles) ──────────────────
  const members = orm.define({
    name: "rm_members",
    properties: {
      id: integer({ required: true }),
      user_id: integer({ required: true }),
      project_id: integer({ required: true }),
      created_on: date(),
      mail_notification: boolean({ default: false })
    },
    indexes: [
      // 20101104182107_add_unique_index_on_members.rb
      { name: "index_members_on_user_id_and_project_id", fields: ["user_id", "project_id"], unique: true },
      { name: "index_members_on_project_id", fields: ["project_id"] }
    ]
  });

  const memberRoles = orm.define({
    name: "rm_member_roles",
    properties: {
      id: integer({ required: true }),
      member_id: integer({ required: true }),
      role_id: integer({ required: true }),
      inherited_from: integer()
    },
    indexes: [
      { name: "index_member_roles_on_member_id", fields: ["member_id"] },
      { name: "index_member_roles_on_role_id", fields: ["role_id"] },
      { name: "index_member_roles_on_inherited_from", fields: ["inherited_from"] }
    ]
  });

  // ── users (STI User/Group; case-insensitive login via a lower-cased shadow) ──────────────────
  const users = orm.define({
    name: "rm_users",
    properties: {
      id: integer({ required: true }),
      type: text({ default: "User" }), // User | Group | AnonymousUser | GroupAnonymous | GroupNonMember
      login: text({ default: "" }),
      // App-maintained LOWER(login) — stands in for the ci uniqueness + `lower(login)` expression index.
      login_key: text(),
      firstname: text({ default: "" }),
      lastname: text({ default: "" }),
      admin: boolean({ default: false }),
      status: integer({ default: 1 }), // 1 active, 2 registered, 3 locked
      language: text({ default: "" })
    },
    indexes: [
      { name: "index_users_on_login", fields: ["login"] },
      { name: "index_users_on_lower_login", fields: ["login_key"], unique: true },
      { name: "index_users_on_type", fields: ["type"] }
    ]
  });

  // groups_users (has_and_belongs_to_many join table, composite key) — needed by watched_by/visible.
  const groupsUsers = orm.define({
    name: "rm_groups_users",
    properties: { group_id: integer({ required: true }), user_id: integer({ required: true }) },
    indexes: [{ name: "groups_users_ids", fields: ["group_id", "user_id"], unique: true }]
  });

  // ── settings (name → value; Setting[name] = value) ──────────────────────────────────────────
  const settings = orm.define({
    name: "rm_settings",
    properties: {
      name: text({ required: true }),
      value: text(),
      updated_on: date()
    },
    indexes: [{ name: "index_settings_on_name", fields: ["name"], unique: true }]
  });

  return {
    projects,
    issues,
    issueStatuses,
    enumerations,
    workflows,
    versions,
    timeEntries,
    issueRelations,
    journals,
    journalDetails,
    customFields,
    customValues,
    watchers,
    members,
    memberRoles,
    users,
    groupsUsers,
    settings
  };
}

export type RedmineModels = ReturnType<typeof defineRedmineModels>;
export type Issue = Model<RedmineModels["issues"]>;
export type Project = Model<RedmineModels["projects"]>;
export type Version = Model<RedmineModels["versions"]>;
export type TimeEntry = Model<RedmineModels["timeEntries"]>;
