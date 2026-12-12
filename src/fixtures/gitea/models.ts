/**
 * Gitea's data layer (github.com/go-gitea/gitea, the xorm structs in `models/{user,organization,repo,issues,
 * activities}/*.go`) ported to this ORM — a realism fixture. The slice is the seventeen tables behind Gitea's
 * hardest code paths: users and organizations sharing one table, teams with per-unit permissions, the per-user
 * settings store, repositories with forks and denormalised counters, the per-repo issue index allocator,
 * issues and pull requests (one table, `is_pull`), repo- and org-scoped labels with exclusive scopes, the
 * issue↔label join, milestones with counters and completeness, the wide polymorphic `comment` table, reactions
 * with their seven-column natural key, tracked time with a soft-delete flag, and the activity feed behind the
 * heatmap. `app.test.ts` replays Gitea's own queries against these models on every engine; README.md has the
 * pattern → modeling → status table.
 *
 * Modeling decisions (each one a data point):
 * - **Ids.** Every Gitea table is keyed by `ID int64 pk autoincr`. A record's uuid is its decimal id (`"42"`)
 *   and the id is ALSO kept as an `integer()` column `id`, because Gitea orders by it (`issue.id DESC`, `ORDER
 *   BY id`) and a string uuid sorts "10" < "9". Ids are assigned by the caller (`nextId` in services.ts reads
 *   `MAX(id)`): the ORM has no AUTO_INCREMENT (GAP, see app.test.ts). `issue_index` is keyed by `group_id`
 *   (its real primary key), so its uuid is the repo id.
 * - **`NOT NULL DEFAULT 0` everywhere.** Gitea's int64 FKs and counters are never NULL: "no milestone" is
 *   `milestone_id = 0`, "issue reaction" is `comment_id = 0`. Every such column is `integer({ default: 0 })`
 *   so a filter like `eq("comment_id", 0)` matches rows the caller never set (an absent field would not).
 *   The one nullable column is `label.archived_unix` (`DEFAULT NULL`), which Gitea later writes as 0 on
 *   un-archive — so "not archived" is NULL **or** 0 (see app.test.ts).
 * - **Timestamps are unix seconds** (`timeutil.TimeStamp`, an int64), written by xorm's `created`/`updated`
 *   tags. They stay `integer()` columns set by the application (`date()` would store epoch ms and change every
 *   comparison Gitea makes); date bucketing multiplies by 1000 first.
 * - **Users and organizations are one table** (`user.type`: 0 individual, 1 organization, 4 bot). Single-table
 *   inheritance as an `integer()` discriminator filtered explicitly, exactly as Gitea's `builder.Eq{"type": …}`.
 * - **Case-insensitive identity is Gitea's own `lower_name` column**: `user.lower_name UNIQUE`,
 *   `repository UNIQUE(owner_id, lower_name)`, `team UNIQUE(org_id, lower_name)`. Gitea maintains it in Go
 *   (`strings.ToLower`) and looks up by it, so it ports one-to-one (no collation needed).
 * - **Many-to-many** (`issue_label`) is a real join model with Gitea's `UNIQUE(issue_id, label_id)`; FKs stay
 *   plain integers (Gitea declares no FK constraints). One relation is kept — `pull_request.issue` beside
 *   `issue_id` — for `PullRequestList.LoadIssues`, which is eager loading by id batch.
 * - **Polymorphic references** stay Gitea's id columns: a reaction belongs to an issue (`comment_id = 0`) or a
 *   comment, a comment's `ref_*` columns point at the issue/comment/repo that referenced it, an action carries
 *   `op_type` + `repo_id`/`comment_id`.
 * - **Booleans are not indexed on their own.** Gitea indexes `user.is_active`, `repository.is_private`,
 *   `pull_request.has_merged`, `org_user.is_public`; a single-column boolean index makes every equality on it
 *   threw on IndexedDB (zammad-8, now fixed: such a filter scans there), so those are left out; they could be
 *   declared again, though IndexedDB can't serve a boolean from an index. The compound
 *   `issue (repo_id, is_closed, is_pull)` index is kept and works everywhere.
 * - **JSON columns**: `repository.topics` / `pull_request.conflicted_files` (`[]string TEXT JSON`) are `array()`;
 *   `comment.comment_meta_data` (`*CommentMetaData JSON TEXT`, nullable) is an opaque `json()`.
 * - **Soft delete.** `tracked_time.deleted` is Gitea's boolean flag, kept as such and filtered explicitly
 *   (`deleted = false` is in every tracked-time condition). The ORM's own `softDelete` (a nullable `deletedAt`
 *   date) is the alternative; Gitea's semantics (sum of live rows, flag set by an UPDATE) need the flag.
 * - **Exclusive label scope** (`Label.ExclusiveScope()`: the name up to the last "/" when `exclusive`) is a
 *   `computed()` field — derived on read, never stored.
 */
import type { RepositoryManager } from "../../repository/RepositoryManager.ts";
import type { Model } from "../../repository/Repository.ts";
import { text, integer, boolean, array, json, computed, relationToOne } from "../../properties/factories.ts";

// ── constants (the Go enums) ─────────────────────────────────────────────────────────────────────
/** models/user/user.go `UserType`. */
export const UserType = { Individual: 0, Organization: 1, UserReserved: 2, OrganizationReserved: 3, Bot: 4, RemoteUser: 5 } as const;
/** modules/structs/visible_type.go `VisibleType`. */
export const Visible = { Public: 0, Limited: 1, Private: 2 } as const;
/** models/perm/access_mode.go `AccessMode`. */
export const Access = { None: 0, Read: 1, Write: 2, Admin: 3, Owner: 4 } as const;
/** models/unit/unit.go `Type` (the ones this slice uses). */
export const Unit = { Code: 1, Issues: 2, PullRequests: 3, Releases: 4, Wiki: 5, ExternalWiki: 6, ExternalTracker: 7, Projects: 8, Packages: 9, Actions: 10 } as const;
/** models/issues/comment.go `CommentType` (the ones this slice writes or filters on). */
export const CommentType = {
  Comment: 0,
  Reopen: 1,
  Close: 2,
  IssueRef: 3,
  CommitRef: 4,
  CommentRef: 5,
  PullRef: 6,
  Label: 7,
  Milestone: 8,
  Assignees: 9,
  ChangeTitle: 10,
  AddTimeManual: 14,
  Code: 21,
  Review: 22,
  Lock: 23,
  MergePull: 28,
  PullRequestPush: 29,
  DeleteTimeManual: 26
} as const;
/** `ConversationCountedCommentType()` — what `issue.num_comments` counts. */
export const CONVERSATION_COMMENT_TYPES = [CommentType.Comment, CommentType.Review];
/** models/activities/action.go `ActionType` (a few). */
export const ActionType = { CreateRepo: 1, CommitRepo: 5, CreateIssue: 6, CreatePullRequest: 7, CommentIssue: 10, CloseIssue: 12, MergePullRequest: 11 } as const;
/** setting.UI.Reactions default. */
export const ALLOWED_REACTIONS = ["+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes"];
/** models/organization/team.go `OwnerTeamName`. */
export const OWNER_TEAM_NAME = "Owners";

/** `Label.ExclusiveScope()`: the part before the last "/" of an exclusive label's name, else "". */
export function exclusiveScope(label: { exclusive: boolean; name: string }): string {
  if (!label.exclusive) return "";
  const cut = label.name.lastIndexOf("/");
  if (cut <= 0 || cut === label.name.length - 1) return "";
  return label.name.slice(0, cut);
}

/** The issue columns `PullRequest.LoadIssue` callers read (the relation target type, written by hand). */
export interface PullIssue {
  uuid: string;
  id: number;
  repo_id: number;
  index: number;
  name: string;
  poster_id: number;
  is_closed: boolean;
  is_pull: boolean;
}

const id = () => integer({ required: true });
const zero = () => integer({ default: 0 });
const no = () => boolean({ default: false });
const empty = () => text({ default: "" });

/** Define every ported Gitea table on `orm`. Model names carry the fixture prefix `gt_`. */
export function defineGiteaModels(orm: RepositoryManager) {
  // ── user (users AND organizations — single-table inheritance on `type`) ───────────────────────
  const users = orm.define({
    name: "gt_user",
    properties: {
      id: id(),
      lower_name: text({ required: true }),
      name: text({ required: true }),
      full_name: empty(),
      email: empty(),
      keep_email_private: no(),
      type: zero(),
      location: empty(),
      website: empty(),
      description: empty(),
      language: empty(),
      created_unix: zero(),
      updated_unix: zero(),
      last_login_unix: zero(),
      max_repo_creation: integer({ default: -1 }),
      is_active: no(),
      is_admin: no(),
      is_restricted: no(),
      prohibit_login: no(),
      allow_create_organization: boolean({ default: true }),
      num_followers: zero(),
      num_following: zero(),
      num_stars: zero(),
      num_repos: zero(),
      num_teams: zero(),
      num_members: zero(),
      visibility: zero(),
      repo_admin_change_team_access: no()
    },
    indexes: [
      { name: "UQE_user_lower_name", fields: ["lower_name"], unique: true },
      { name: "UQE_user_name", fields: ["name"], unique: true },
      { name: "IDX_user_created_unix", fields: ["created_unix"] },
      { name: "IDX_user_updated_unix", fields: ["updated_unix"] },
      { name: "IDX_user_last_login_unix", fields: ["last_login_unix"] }
    ]
  });

  // ── user_setting (a per-user key → value store) ────────────────────────────────────────────────
  const userSettings = orm.define({
    name: "gt_user_setting",
    properties: { id: id(), user_id: zero(), setting_key: text({ required: true }), setting_value: empty() },
    indexes: [
      { name: "UQE_user_setting_key_userid", fields: ["user_id", "setting_key"], unique: true },
      { name: "IDX_user_setting_user_id", fields: ["user_id"] },
      { name: "IDX_user_setting_setting_key", fields: ["setting_key"] }
    ]
  });

  // ── org_user / team / team_user / team_unit ────────────────────────────────────────────────────
  const orgUsers = orm.define({
    name: "gt_org_user",
    properties: { id: id(), uid: zero(), org_id: zero(), is_public: no() },
    indexes: [
      { name: "UQE_org_user_s", fields: ["uid", "org_id"], unique: true },
      { name: "IDX_org_user_org_id", fields: ["org_id"] }
    ]
  });

  const teams = orm.define({
    name: "gt_team",
    properties: {
      id: id(),
      org_id: zero(),
      lower_name: text({ required: true }),
      name: text({ required: true }),
      description: empty(),
      authorize: zero(), // AccessMode, column `authorize`
      num_repos: zero(),
      num_members: zero(),
      includes_all_repositories: no(),
      can_create_org_repo: no(),
      visibility: integer({ default: Visible.Private })
    },
    indexes: [
      { name: "UQE_team_s", fields: ["org_id", "lower_name"], unique: true },
      { name: "IDX_team_org_id", fields: ["org_id"] }
    ]
  });

  const teamUsers = orm.define({
    name: "gt_team_user",
    properties: { id: id(), org_id: zero(), team_id: zero(), uid: zero() },
    indexes: [
      { name: "UQE_team_user_s", fields: ["team_id", "uid"], unique: true },
      { name: "IDX_team_user_uid", fields: ["uid"] },
      { name: "IDX_team_user_org_id", fields: ["org_id"] }
    ]
  });

  const teamUnits = orm.define({
    name: "gt_team_unit",
    properties: { id: id(), org_id: zero(), team_id: zero(), type: zero(), access_mode: zero() },
    indexes: [
      { name: "UQE_team_unit_s", fields: ["team_id", "type"], unique: true },
      { name: "IDX_team_unit_org_id", fields: ["org_id"] }
    ]
  });

  // ── repository ─────────────────────────────────────────────────────────────────────────────────
  const repos = orm.define({
    name: "gt_repository",
    properties: {
      id: id(),
      owner_id: zero(),
      owner_name: empty(),
      lower_name: text({ required: true }),
      name: text({ required: true }),
      description: empty(),
      default_branch: text({ default: "main" }),
      num_watches: zero(),
      num_stars: zero(),
      num_forks: zero(),
      num_issues: zero(),
      num_closed_issues: zero(),
      num_pulls: zero(),
      num_closed_pulls: zero(),
      num_milestones: zero(),
      num_closed_milestones: zero(),
      is_private: no(),
      is_empty: no(),
      is_archived: no(),
      is_mirror: no(),
      status: zero(),
      is_fork: no(),
      fork_id: zero(),
      is_template: no(),
      template_id: zero(),
      size: zero(),
      topics: array<string>({ default: () => [] }),
      created_unix: zero(),
      updated_unix: zero(),
      archived_unix: zero()
    },
    indexes: [
      { name: "UQE_repository_s", fields: ["owner_id", "lower_name"], unique: true },
      { name: "IDX_repository_lower_name", fields: ["lower_name"] },
      { name: "IDX_repository_name", fields: ["name"] },
      { name: "IDX_repository_fork_id", fields: ["fork_id"] },
      { name: "IDX_repository_created_unix", fields: ["created_unix"] },
      { name: "IDX_repository_updated_unix", fields: ["updated_unix"] }
    ]
  });

  // ── issue_index (db.ResourceIndex: group_id pk → max_index) ────────────────────────────────────
  const issueIndexes = orm.define({
    name: "gt_issue_index",
    properties: { group_id: integer({ required: true }), max_index: zero() },
    indexes: [{ name: "IDX_issue_index_max_index", fields: ["max_index"] }]
  });

  // ── issue (issues AND pull requests: `is_pull`) ────────────────────────────────────────────────
  const issues = orm.define({
    name: "gt_issue",
    properties: {
      id: id(),
      repo_id: zero(),
      index: zero(), // "Index in one repository" — a reserved word in every SQL dialect
      poster_id: zero(),
      original_author: empty(),
      original_author_id: zero(),
      name: empty(), // the title (`Title string xorm:"name"`)
      content: empty(), // LONGTEXT
      content_version: zero(),
      milestone_id: zero(),
      priority: zero(),
      is_closed: no(),
      is_pull: no(),
      num_comments: zero(),
      ref: empty(),
      deadline_unix: zero(),
      created_unix: zero(),
      updated_unix: zero(),
      closed_unix: zero(),
      is_locked: no(),
      time_estimate: zero()
    },
    indexes: [
      { name: "UQE_issue_repo_index", fields: ["repo_id", "index"], unique: true },
      { name: "IDX_issue_repo_closed_pull", fields: ["repo_id", "is_closed", "is_pull"] },
      { name: "IDX_issue_poster_id", fields: ["poster_id"] },
      { name: "IDX_issue_original_author_id", fields: ["original_author_id"] },
      { name: "IDX_issue_milestone_id", fields: ["milestone_id"] },
      { name: "IDX_issue_deadline_unix", fields: ["deadline_unix"] },
      { name: "IDX_issue_created_unix", fields: ["created_unix"] },
      { name: "IDX_issue_updated_unix", fields: ["updated_unix"] },
      { name: "IDX_issue_closed_unix", fields: ["closed_unix"] }
    ]
  });

  // ── pull_request (1:1 with an is_pull issue) ───────────────────────────────────────────────────
  const pulls = orm.define({
    name: "gt_pull_request",
    properties: {
      id: id(),
      type: zero(),
      status: zero(),
      conflicted_files: array<string>({ default: () => [] }),
      commits_ahead: zero(),
      commits_behind: zero(),
      issue_id: zero(),
      issue: relationToOne<PullIssue>({ model: "gt_issue" }),
      index: zero(),
      head_repo_id: zero(),
      base_repo_id: zero(),
      head_branch: empty(),
      base_branch: empty(),
      merge_base: empty(),
      allow_maintainer_edit: no(),
      has_merged: no(),
      merged_commit_id: empty(),
      merger_id: zero(),
      merged_unix: zero(),
      flow: zero()
    },
    indexes: [
      { name: "IDX_pull_request_issue_id", fields: ["issue_id"] },
      { name: "IDX_pull_request_head_repo_id", fields: ["head_repo_id"] },
      { name: "IDX_pull_request_base_repo_id", fields: ["base_repo_id"] },
      { name: "IDX_pull_request_merger_id", fields: ["merger_id"] },
      { name: "IDX_pull_request_merged_unix", fields: ["merged_unix"] }
    ]
  });

  // ── label (repo-scoped when repo_id > 0, org-scoped when org_id > 0) / issue_label ───────────────
  const labels = orm.define({
    name: "gt_label",
    properties: {
      id: id(),
      repo_id: zero(),
      org_id: zero(),
      name: empty(),
      exclusive: no(),
      exclusive_order: zero(),
      description: empty(),
      color: text({ default: "", length: 7 }),
      num_issues: zero(),
      num_closed_issues: zero(),
      created_unix: zero(),
      updated_unix: zero(),
      archived_unix: integer(), // DEFAULT NULL — the only nullable column in the slice
      exclusive_scope: computed<string>((row) => exclusiveScope(row))
    },
    indexes: [
      { name: "IDX_label_repo_id", fields: ["repo_id"] },
      { name: "IDX_label_org_id", fields: ["org_id"] },
      { name: "IDX_label_created_unix", fields: ["created_unix"] },
      { name: "IDX_label_updated_unix", fields: ["updated_unix"] }
    ]
  });

  const issueLabels = orm.define({
    name: "gt_issue_label",
    properties: { id: id(), issue_id: zero(), label_id: zero() },
    indexes: [{ name: "UQE_issue_label_s", fields: ["issue_id", "label_id"], unique: true }]
  });

  // ── milestone ──────────────────────────────────────────────────────────────────────────────────
  const milestones = orm.define({
    name: "gt_milestone",
    properties: {
      id: id(),
      repo_id: zero(),
      name: empty(),
      content: empty(),
      is_closed: no(),
      num_issues: zero(),
      num_closed_issues: zero(),
      completeness: zero(), // Percentage(1-100), an INT
      created_unix: zero(),
      updated_unix: zero(),
      deadline_unix: zero(),
      closed_date_unix: zero()
    },
    indexes: [
      { name: "IDX_milestone_repo_id", fields: ["repo_id"] },
      { name: "IDX_milestone_created_unix", fields: ["created_unix"] },
      { name: "IDX_milestone_updated_unix", fields: ["updated_unix"] }
    ]
  });

  // ── comment (one wide table for every timeline event: `type` + many optional columns) ───────────
  const comments = orm.define({
    name: "gt_comment",
    properties: {
      id: id(),
      type: zero(),
      poster_id: zero(),
      original_author: empty(),
      original_author_id: zero(),
      issue_id: zero(),
      label_id: zero(),
      old_project_id: zero(),
      project_id: zero(),
      old_milestone_id: zero(),
      milestone_id: zero(),
      time_id: zero(),
      assignee_id: zero(),
      removed_assignee: no(),
      assignee_team_id: zero(),
      resolve_doer_id: zero(),
      old_title: empty(),
      new_title: empty(),
      old_ref: empty(),
      new_ref: empty(),
      dependent_issue_id: zero(),
      line: zero(),
      tree_path: empty(),
      content: empty(), // LONGTEXT
      content_version: zero(),
      patch: empty(), // LONGTEXT (PatchQuoted)
      created_unix: zero(),
      updated_unix: zero(),
      commit_sha: empty(),
      review_id: zero(),
      invalidated: no(),
      ref_repo_id: zero(),
      ref_issue_id: zero(),
      ref_comment_id: zero(),
      ref_action: zero(),
      ref_is_pull: no(),
      comment_meta_data: json<{ ProjectColumnID?: number; ProjectColumnTitle?: string; ProjectTitle?: string; SpecialDoerName?: string } | null>()
    },
    indexes: [
      { name: "IDX_comment_poster_id", fields: ["poster_id"] },
      { name: "IDX_comment_issue_id", fields: ["issue_id"] },
      { name: "IDX_comment_created_unix", fields: ["created_unix"] },
      { name: "IDX_comment_updated_unix", fields: ["updated_unix"] },
      { name: "IDX_comment_dependent_issue_id", fields: ["dependent_issue_id"] },
      { name: "IDX_comment_review_id", fields: ["review_id"] },
      { name: "IDX_comment_ref_repo_id", fields: ["ref_repo_id"] },
      { name: "IDX_comment_ref_issue_id", fields: ["ref_issue_id"] },
      { name: "IDX_comment_ref_comment_id", fields: ["ref_comment_id"] }
    ]
  });

  // ── reaction (UNIQUE over seven columns) ───────────────────────────────────────────────────────
  const reactions = orm.define({
    name: "gt_reaction",
    properties: {
      id: id(),
      user_id: zero(),
      issue_id: zero(),
      comment_id: zero(),
      release_id: zero(),
      original_author_id: zero(),
      original_author: empty(),
      type: text({ required: true }),
      created_unix: zero()
    },
    indexes: [
      {
        name: "UQE_reaction_s",
        fields: ["user_id", "issue_id", "comment_id", "release_id", "original_author_id", "original_author", "type"],
        unique: true
      },
      { name: "IDX_reaction_issue_comment", fields: ["issue_id", "comment_id"] },
      { name: "IDX_reaction_comment_id", fields: ["comment_id"] },
      { name: "IDX_reaction_release_id", fields: ["release_id"] },
      { name: "IDX_reaction_created_unix", fields: ["created_unix"] }
    ]
  });

  // ── tracked_time (soft-deleted by a boolean flag) ──────────────────────────────────────────────
  const trackedTimes = orm.define({
    name: "gt_tracked_time",
    properties: { id: id(), issue_id: zero(), user_id: zero(), created_unix: zero(), time: zero(), deleted: no() },
    indexes: [
      { name: "IDX_tracked_time_issue_id", fields: ["issue_id"] },
      { name: "IDX_tracked_time_user_id", fields: ["user_id"] }
    ]
  });

  // ── action (the activity feed; the heatmap groups it into 15-minute buckets) ─────────────────────
  const actions = orm.define({
    name: "gt_action",
    properties: {
      id: id(),
      user_id: zero(),
      op_type: zero(),
      act_user_id: zero(),
      repo_id: zero(),
      comment_id: zero(),
      is_deleted: no(),
      ref_name: empty(),
      is_private: no(),
      content: empty(),
      created_unix: zero()
    },
    indexes: [
      { name: "IDX_action_user_id", fields: ["user_id"] },
      { name: "IDX_action_comment_id", fields: ["comment_id"] },
      { name: "IDX_action_c_u", fields: ["user_id", "created_unix"] }
    ]
  });

  return {
    users,
    userSettings,
    orgUsers,
    teams,
    teamUsers,
    teamUnits,
    repos,
    issueIndexes,
    issues,
    pulls,
    labels,
    issueLabels,
    milestones,
    comments,
    reactions,
    trackedTimes,
    actions
  };
}

export type GiteaModels = ReturnType<typeof defineGiteaModels>;
export type UserRow = Model<GiteaModels["users"]>;
export type RepoRow = Model<GiteaModels["repos"]>;
export type IssueRow = Model<GiteaModels["issues"]>;
export type LabelRow = Model<GiteaModels["labels"]>;
export type MilestoneRow = Model<GiteaModels["milestones"]>;
export type CommentRow = Model<GiteaModels["comments"]>;
export type ReactionRow = Model<GiteaModels["reactions"]>;
export type TeamRow = Model<GiteaModels["teams"]>;
