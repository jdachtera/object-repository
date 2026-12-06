/**
 * A small, deterministic Redmine instance for app.test.ts: a project tree (with an archived root), an issue
 * tree (parent → child → grandchild) plus stand-alone issues, the six default statuses, priorities and
 * activities (with a project-level activity override), versions in every sharing mode, float time entries
 * (one across an ISO-year boundary), relations of every kind, journals with property-level details and a
 * private note, polymorphic custom values (same `customized_id` under two types), polymorphic watchers
 * (a group among them), memberships with inherited roles, workflows (both STI types) and settings.
 *
 * Every id is the real Redmine-style integer id; the record uuid is its decimal string.
 */
import type { RedmineModels } from "./models.ts";
import { STATUS_ARCHIVED } from "./models.ts";

/** A UTC instant (Redmine `date` columns are UTC midnight here). */
export const utc = (y: number, m: number, d: number, h = 0, mi = 0): Date => new Date(Date.UTC(y, m - 1, d, h, mi));

/** ISO-8601 week number — Ruby's `Date#cweek`, which `TimeEntry#spent_on=` writes into `tweek`. */
export function cweek(date: Date): number {
  const t = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return Math.ceil(((t.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
}

/** ISO week-numbering year — Ruby's `Date#cwyear` (the time report labels weeks "cwyear-tweek"). */
export function cwyear(date: Date): number {
  const t = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  return t.getUTCFullYear();
}

// Trackers and roles are referenced by id only (their tables are outside the slice).
export const BUG = 1;
export const FEATURE = 2;
export const SUPPORT = 3;
export const MANAGER = 1;
export const DEVELOPER = 2;

// Status ids.
export const NEW = 1;
export const ASSIGNED = 2;
export const RESOLVED = 3;
export const FEEDBACK = 4;
export const CLOSED = 5;
export const REJECTED = 6;

export async function seedRedmine(m: RedmineModels): Promise<void> {
  // ── users + groups ────────────────────────────────────────────────────────────────────────────
  const users: Array<[number, string, string, string, string, boolean, number]> = [
    [1, "User", "admin", "Redmine", "Admin", true, 1],
    [2, "User", "jsmith", "John", "Smith", false, 1],
    [3, "User", "dlopper", "Dave", "Lopper", false, 1],
    [4, "User", "rhill", "Robert", "Hill", false, 1],
    [5, "User", "dlopper2", "Dave2", "Lopper2", false, 3], // locked
    [10, "Group", "", "", "Developers", false, 1]
  ];
  for (const [id, type, login, firstname, lastname, admin, status] of users) {
    m.users.save(
      m.users.createInstance({
        uuid: String(id),
        id,
        type,
        login,
        // A group has no login: leave the shadow absent so NULLs-distinct keeps it out of the unique key.
        ...(login ? { login_key: login.toLowerCase() } : {}),
        firstname,
        lastname,
        admin,
        status
      })
    );
  }
  for (const [group_id, user_id] of [[10, 3], [10, 4]] as const) {
    m.groupsUsers.save(m.groupsUsers.createInstance({ uuid: `${group_id}:${user_id}`, group_id, user_id }));
  }

  // ── statuses ─────────────────────────────────────────────────────────────────────────────────
  const statuses: Array<[number, string, boolean, number]> = [
    [NEW, "New", false, 1],
    [ASSIGNED, "Assigned", false, 2],
    [RESOLVED, "Resolved", false, 3],
    [FEEDBACK, "Feedback", false, 4],
    [CLOSED, "Closed", true, 5],
    [REJECTED, "Rejected", true, 6]
  ];
  for (const [id, name, is_closed, position] of statuses) {
    m.issueStatuses.save(m.issueStatuses.createInstance({ uuid: String(id), id, name, is_closed, position }));
  }

  // ── enumerations (STI) ───────────────────────────────────────────────────────────────────────
  const enums: Array<[number, string, string, number, boolean, boolean, number | null, number | null]> = [
    [4, "IssuePriority", "Low", 1, false, true, null, null],
    [5, "IssuePriority", "Normal", 2, true, true, null, null],
    [6, "IssuePriority", "High", 3, false, true, null, null],
    [7, "IssuePriority", "Urgent", 4, false, true, null, null],
    [8, "IssuePriority", "Immediate", 5, false, true, null, null],
    [9, "TimeEntryActivity", "Design", 1, false, true, null, null],
    [10, "TimeEntryActivity", "Development", 2, true, true, null, null],
    [11, "TimeEntryActivity", "QA", 3, false, true, null, null],
    // Project-level override of "Development" for project 1 (inactive there): its own position list.
    [12, "TimeEntryActivity", "Development", 1, false, false, 1, 10],
    [13, "DocumentCategory", "User documentation", 1, false, true, null, null],
    [14, "DocumentCategory", "Technical documentation", 2, false, true, null, null]
  ];
  for (const [id, type, name, position, is_default, active, project_id, parent_id] of enums) {
    m.enumerations.save(
      m.enumerations.createInstance({
        uuid: String(id),
        id,
        type,
        name,
        position,
        is_default,
        active,
        ...(project_id === null ? {} : { project_id }),
        ...(parent_id === null ? {} : { parent_id })
      })
    );
  }

  // ── projects (nested set; siblings by name) ──────────────────────────────────────────────────
  //   1 Cookbook [1,8]   ├─ 3 Mobile [2,5] (inherit_members) ─ 5 Mobile iOS [3,4]   └─ 4 Website [6,7]
  //   2 OnlineStore [9,10] (private)     6 Zarchive [11,12] (archived)
  const projects: Array<[number, string, string, number | null, number, number, number, boolean, boolean]> = [
    [1, "Cookbook", "ecookbook", null, 1, 8, 1, true, false],
    [2, "OnlineStore", "onlinestore", null, 9, 10, 1, false, false],
    [3, "Mobile", "mobile", 1, 2, 5, 1, true, true],
    [4, "Website", "website", 1, 6, 7, 1, true, false],
    [5, "Mobile iOS", "ios", 3, 3, 4, 1, true, false],
    [6, "Zarchive", "legacy", null, 11, 12, STATUS_ARCHIVED, true, false]
  ];
  for (const [id, name, identifier, parent_id, lft, rgt, status, is_public, inherit_members] of projects) {
    m.projects.save(
      m.projects.createInstance({
        uuid: String(id),
        id,
        name,
        identifier,
        ...(parent_id === null ? {} : { parent_id }),
        lft,
        rgt,
        status,
        is_public,
        inherit_members,
        created_on: utc(2025, 6, id)
      })
    );
  }

  // ── versions (every sharing mode) ────────────────────────────────────────────────────────────
  const versions: Array<[number, number, string, string, string, Date | null]> = [
    [1, 1, "0.1", "closed", "none", utc(2025, 12, 1)],
    [2, 1, "1.0", "open", "descendants", utc(2026, 3, 1)],
    [3, 1, "2.0", "open", "none", null],
    [4, 3, "Mobile 1.0", "locked", "hierarchy", utc(2026, 2, 15)],
    [5, 2, "Store 1.0", "open", "system", null],
    [6, 6, "Legacy", "closed", "system", utc(2024, 1, 1)],
    [7, 4, "Web 1.0", "open", "tree", utc(2026, 2, 15)],
    [8, 5, "Tablet beta", "open", "hierarchy", null]
  ];
  for (const [id, project_id, name, status, sharing, effective_date] of versions) {
    m.versions.save(
      m.versions.createInstance({
        uuid: String(id),
        id,
        project_id,
        name,
        status,
        sharing,
        ...(effective_date ? { effective_date } : {}),
        project: { uuid: String(project_id) } as never
      })
    );
  }

  // ── issues (tree 1 → {2, 3 → 4}; the rest roots) ─────────────────────────────────────────────
  type Row = {
    id: number; project_id: number; tracker_id: number; status_id: number; priority_id: number; author_id: number;
    assigned_to_id?: number; fixed_version_id?: number; subject: string; start_date?: Date; due_date?: Date;
    estimated_hours?: number; done_ratio?: number; parent_id?: number; root_id: number; lft: number; rgt: number;
    created_on: Date; updated_on: Date; closed_on?: Date; description?: string; is_private?: boolean;
  };
  const issues: Row[] = [
    { id: 1, project_id: 1, tracker_id: BUG, status_id: NEW, priority_id: 5, author_id: 2, assigned_to_id: 3, fixed_version_id: 2,
      subject: "Cannot print recipes", start_date: utc(2026, 1, 5), due_date: utc(2026, 1, 20), root_id: 1, lft: 1, rgt: 8,
      created_on: utc(2026, 1, 5, 9), updated_on: utc(2026, 1, 8, 12), description: "Printing a recipe gives a blank page." },
    { id: 2, project_id: 1, tracker_id: FEATURE, status_id: ASSIGNED, priority_id: 6, author_id: 2, assigned_to_id: 3, fixed_version_id: 2,
      subject: "Add ingredients categories", start_date: utc(2026, 1, 6), due_date: utc(2026, 1, 10), estimated_hours: 4,
      done_ratio: 50, parent_id: 1, root_id: 1, lft: 2, rgt: 3, created_on: utc(2026, 1, 6, 9), updated_on: utc(2026, 1, 9, 12) },
    { id: 3, project_id: 1, tracker_id: FEATURE, status_id: CLOSED, priority_id: 5, author_id: 3, fixed_version_id: 2,
      subject: "Recipe import", start_date: utc(2026, 1, 8), due_date: utc(2026, 1, 15), estimated_hours: 6, done_ratio: 100,
      parent_id: 1, root_id: 1, lft: 4, rgt: 7, created_on: utc(2026, 1, 7, 9), updated_on: utc(2026, 1, 9, 12), closed_on: utc(2026, 1, 15, 17) },
    { id: 4, project_id: 1, tracker_id: BUG, status_id: RESOLVED, priority_id: 7, author_id: 3, assigned_to_id: 4, fixed_version_id: 2,
      subject: "Import fails on UTF-8 BOM", start_date: utc(2026, 1, 9), due_date: utc(2026, 1, 12), estimated_hours: 2.5, done_ratio: 90,
      parent_id: 3, root_id: 1, lft: 5, rgt: 6, created_on: utc(2026, 1, 8, 9), updated_on: utc(2026, 1, 12, 8) },
    { id: 5, project_id: 1, tracker_id: SUPPORT, status_id: FEEDBACK, priority_id: 4, author_id: 4, fixed_version_id: 3,
      subject: "Error 500 when saving — Ошибка сохранения", due_date: utc(2026, 1, 3), root_id: 5, lft: 1, rgt: 2,
      created_on: utc(2026, 1, 2, 9), updated_on: utc(2026, 1, 9, 12), description: "Стек: NoMethodError in RecipesController#update 😱" },
    { id: 6, project_id: 3, tracker_id: BUG, status_id: NEW, priority_id: 8, author_id: 2, assigned_to_id: 10, fixed_version_id: 4,
      subject: "Crash on startup (iOS)", start_date: utc(2026, 2, 1), estimated_hours: 1, root_id: 6, lft: 1, rgt: 2,
      created_on: utc(2026, 2, 1, 9), updated_on: utc(2026, 2, 2, 12) },
    { id: 7, project_id: 4, tracker_id: FEATURE, status_id: ASSIGNED, priority_id: 5, author_id: 3, assigned_to_id: 3, fixed_version_id: 7,
      subject: "Responsive layout", start_date: utc(2026, 2, 2), due_date: utc(2026, 2, 13), estimated_hours: 8, done_ratio: 20,
      root_id: 7, lft: 1, rgt: 2, created_on: utc(2026, 2, 2, 9), updated_on: utc(2026, 2, 3, 12), is_private: true },
    { id: 8, project_id: 2, tracker_id: BUG, status_id: REJECTED, priority_id: 5, author_id: 1, fixed_version_id: 5,
      subject: "Checkout totals wrong", root_id: 8, lft: 1, rgt: 2, created_on: utc(2026, 1, 3, 9), updated_on: utc(2026, 1, 4, 12),
      closed_on: utc(2026, 1, 4, 12) },
    { id: 9, project_id: 1, tracker_id: BUG, status_id: NEW, priority_id: 5, author_id: 2, assigned_to_id: 3,
      subject: "Typo in footer", start_date: utc(2026, 1, 21), due_date: utc(2026, 1, 22), estimated_hours: 0.5, root_id: 9, lft: 1, rgt: 2,
      created_on: utc(2026, 1, 20, 9), updated_on: utc(2026, 1, 9, 12) },
    { id: 10, project_id: 1, tracker_id: BUG, status_id: NEW, priority_id: 5, author_id: 2,
      subject: "Footer links", start_date: utc(2026, 1, 23), due_date: utc(2026, 1, 27), root_id: 10, lft: 1, rgt: 2,
      created_on: utc(2026, 1, 20, 10), updated_on: utc(2026, 1, 9, 12) }
  ];
  for (const row of issues) m.issues.save(m.issues.createInstance({ uuid: String(row.id), ...row }));

  // ── time entries (float hours; one on 2025-12-31 = ISO week 1 of 2026) ───────────────────────
  const entries: Array<[number, number, number | null, number, number, number, Date]> = [
    // id, project, issue, user, activity, hours, spent_on
    [1, 1, 2, 3, 10, 1.5, utc(2026, 1, 6)],
    [2, 1, 2, 3, 9, 2.25, utc(2026, 1, 7)],
    [3, 1, 4, 4, 10, 0.75, utc(2026, 1, 9)],
    [4, 1, 4, 3, 10, 3, utc(2026, 1, 12)],
    [5, 1, 1, 2, 11, 0.5, utc(2026, 1, 6)],
    [6, 1, null, 2, 9, 4, utc(2025, 12, 31)],
    [7, 4, 7, 3, 10, 2, utc(2026, 2, 3)],
    [8, 3, 6, 4, 10, 1.25, utc(2026, 2, 3)]
  ];
  for (const [id, project_id, issue_id, user_id, activity_id, hours, spent_on] of entries) {
    m.timeEntries.save(
      m.timeEntries.createInstance({
        uuid: String(id),
        id,
        project_id,
        ...(issue_id === null ? {} : { issue_id }),
        user_id,
        author_id: user_id,
        activity_id,
        hours,
        spent_on,
        tyear: spent_on.getUTCFullYear(),
        tmonth: spent_on.getUTCMonth() + 1,
        tweek: cweek(spent_on),
        created_on: spent_on
      })
    );
  }

  // ── issue relations (stored normalized, as IssueRelation#reverse_if_needed leaves them) ──────
  const relations: Array<[number, number, number, string, number | null]> = [
    [1, 9, 10, "precedes", 0],
    [2, 4, 7, "blocks", null],
    [3, 1, 5, "relates", null],
    [4, 8, 6, "duplicates", null],
    [5, 2, 9, "relates", null]
  ];
  for (const [id, issue_from_id, issue_to_id, relation_type, delay] of relations) {
    m.issueRelations.save(
      m.issueRelations.createInstance({ uuid: String(id), id, issue_from_id, issue_to_id, relation_type, ...(delay === null ? {} : { delay }) })
    );
  }

  // ── journals + details ───────────────────────────────────────────────────────────────────────
  const journals: Array<[number, number, number, string, boolean, Date]> = [
    // id, issue, user, notes, private, created_on
    [1, 1, 2, "Investigating the print stylesheet", false, utc(2026, 1, 6, 10)],
    [2, 1, 3, "Internal: customer still on IE11", true, utc(2026, 1, 7, 10)],
    [3, 1, 4, "", false, utc(2026, 1, 8, 10)],
    [4, 2, 3, "Started", false, utc(2026, 1, 7, 11)],
    [5, 4, 4, "Fixed in r42", false, utc(2026, 1, 12, 8)],
    [6, 2, 2, "", false, utc(2026, 1, 9, 12)]
  ];
  for (const [id, journalized_id, user_id, notes, private_notes, created_on] of journals) {
    m.journals.save(
      m.journals.createInstance({ uuid: String(id), id, journalized_id, journalized_type: "Issue", user_id, notes, private_notes, created_on, updated_on: created_on })
    );
  }
  const details: Array<[number, number, string, string, string | null, string | null]> = [
    [1, 1, "attr", "status_id", "1", "2"],
    [2, 1, "attr", "assigned_to_id", null, "2"],
    [3, 2, "attr", "assigned_to_id", "2", "4"],
    [4, 3, "attr", "assigned_to_id", "4", "3"],
    [5, 3, "attr", "status_id", "2", "1"],
    [6, 3, "cf", "1", "8", "13"],
    [7, 4, "attr", "status_id", "1", "2"],
    [8, 5, "attr", "status_id", "2", "3"],
    [9, 5, "attr", "done_ratio", "0", "90"],
    [10, 6, "relation", "relates", null, "9"]
  ];
  for (const [id, journal_id, property, prop_key, old_value, value] of details) {
    m.journalDetails.save(
      m.journalDetails.createInstance({
        uuid: String(id),
        id,
        journal_id,
        property,
        prop_key,
        ...(old_value === null ? {} : { old_value }),
        ...(value === null ? {} : { value })
      })
    );
  }

  // ── custom fields + polymorphic values ───────────────────────────────────────────────────────
  const fields: Array<[number, string, string, string, boolean, boolean, boolean]> = [
    [1, "IssueCustomField", "Story points", "int", true, false, false],
    [2, "IssueCustomField", "Database", "list", true, true, true],
    [3, "ProjectCustomField", "Development status", "list", false, false, false],
    [4, "UserCustomField", "Phone", "string", false, false, false],
    [5, "IssueCustomField", "Review date", "date", true, false, false]
  ];
  for (const [id, type, name, field_format, is_for_all, searchable, multiple] of fields) {
    m.customFields.save(
      m.customFields.createInstance({ uuid: String(id), id, type, name, field_format, is_for_all, is_filter: true, searchable, multiple, position: id })
    );
  }
  const values: Array<[number, string, number, number, string]> = [
    [1, "Issue", 1, 1, "13"],
    [2, "Issue", 2, 1, "5"],
    [3, "Issue", 3, 1, ""],
    [4, "Issue", 4, 1, "120"],
    [5, "Issue", 1, 2, "PostgreSQL"],
    [6, "Issue", 1, 2, "MySQL"],
    [7, "Issue", 2, 2, "MySQL"],
    [8, "Project", 1, 3, "Stable"], // same customized_id (1) as issue 1's values, other type
    [9, "User", 2, 4, "+1 555 0100"],
    [10, "Issue", 5, 5, "2026-01-31"],
    [11, "Issue", 7, 1, "8"],
    [12, "Issue", 7, 5, "2026-02-10"]
  ];
  for (const [id, customized_type, customized_id, custom_field_id, value] of values) {
    m.customValues.save(m.customValues.createInstance({ uuid: String(id), id, customized_type, customized_id, custom_field_id, value }));
  }

  // ── watchers (polymorphic; natural-key uuid) ─────────────────────────────────────────────────
  const watchers: Array<[string, number, number]> = [
    ["Issue", 1, 2],
    ["Issue", 1, 3],
    ["Issue", 2, 3],
    ["Issue", 6, 10], // a group watches
    ["News", 1, 3], // another watchable type with the same id as issue 1
    ["Issue", 7, 4]
  ];
  for (const [watchable_type, watchable_id, user_id] of watchers) {
    m.watchers.save(m.watchers.createInstance({ uuid: `${watchable_type}:${watchable_id}:${user_id}`, watchable_type, watchable_id, user_id }));
  }

  // ── members + member roles (group membership and project inheritance) ──────────────────────
  const members: Array<[number, number, number]> = [
    [1, 2, 1],
    [2, 3, 1],
    [3, 10, 2],
    [4, 4, 2],
    [5, 3, 2],
    [6, 3, 3],
    [7, 2, 3]
  ];
  for (const [id, user_id, project_id] of members) {
    m.members.save(m.members.createInstance({ uuid: String(id), id, user_id, project_id, created_on: utc(2025, 7, id) }));
  }
  const memberRoles: Array<[number, number, number, number | null]> = [
    [1, 1, MANAGER, null],
    [2, 2, DEVELOPER, null],
    [3, 3, DEVELOPER, null],
    [4, 4, DEVELOPER, 3], // from group 10's role on project 2
    [5, 5, DEVELOPER, 3],
    [6, 6, DEVELOPER, 2], // project 3 inherits project 1's members
    [7, 7, MANAGER, 1]
  ];
  for (const [id, member_id, role_id, inherited_from] of memberRoles) {
    m.memberRoles.save(m.memberRoles.createInstance({ uuid: String(id), id, member_id, role_id, ...(inherited_from === null ? {} : { inherited_from }) }));
  }

  // ── workflows (WorkflowTransition + WorkflowPermission rows in one table) ────────────────────
  const workflows: Array<[number, string, number, number, number, number, boolean, boolean, string | null, string | null]> = [
    [1, "WorkflowTransition", BUG, 0, NEW, DEVELOPER, false, false, null, null],
    [2, "WorkflowTransition", BUG, NEW, ASSIGNED, DEVELOPER, false, false, null, null],
    [3, "WorkflowTransition", BUG, ASSIGNED, RESOLVED, DEVELOPER, false, false, null, null],
    [4, "WorkflowTransition", BUG, RESOLVED, CLOSED, DEVELOPER, false, false, null, null],
    [5, "WorkflowTransition", BUG, NEW, REJECTED, DEVELOPER, false, true, null, null],
    [6, "WorkflowTransition", BUG, ASSIGNED, FEEDBACK, DEVELOPER, true, false, null, null],
    [7, "WorkflowTransition", FEATURE, ASSIGNED, CLOSED, DEVELOPER, false, false, null, null],
    [8, "WorkflowPermission", BUG, NEW, 0, DEVELOPER, false, false, "due_date", "readonly"],
    [9, "WorkflowTransition", BUG, NEW, RESOLVED, MANAGER, false, false, null, null],
    [10, "WorkflowTransition", BUG, NEW, FEEDBACK, DEVELOPER, true, true, null, null]
  ];
  for (const [id, type, tracker_id, old_status_id, new_status_id, role_id, assignee, author, field_name, rule] of workflows) {
    m.workflows.save(
      m.workflows.createInstance({
        uuid: String(id),
        id,
        type,
        tracker_id,
        old_status_id,
        new_status_id,
        role_id,
        assignee,
        author,
        ...(field_name === null ? {} : { field_name }),
        ...(rule === null ? {} : { rule })
      })
    );
  }

  // ── settings ─────────────────────────────────────────────────────────────────────────────────
  const settings: Array<[number, string, string]> = [
    [1, "app_title", "Redmine"],
    [2, "text_formatting", "common_mark"],
    [3, "parent_issue_dates", "derived"],
    [4, "cross_project_subtasks", "tree"]
  ];
  for (const [id, name, value] of settings) m.settings.save(m.settings.createInstance({ uuid: String(id), name, value, updated_on: utc(2025, 1, id) }));

  await m.settings.persist(); // one backend: flushes every queued write
}
