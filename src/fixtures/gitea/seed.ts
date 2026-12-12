/**
 * A small, deterministic Gitea instance: three people, a bot and three organizations in one `user` table; teams
 * with unit permissions; a repository with a fork and a fork-of-a-fork; repo- and org-scoped labels (two
 * exclusive scopes, one archived label, one un-archived to 0); milestones (one closed, one without a deadline);
 * issues and pull requests with deliberate timestamp ties, Unicode titles and comments; every comment family the
 * timeline uses (plain, label, milestone, review, code, close, merge, cross-reference); reactions including a
 * migrated one and one of a type no longer allowed; tracked time with a soft-deleted entry; activity for the
 * heatmap; and per-user settings.
 *
 * Every denormalised counter Gitea keeps (`repository.num_*`, `label.num_*`, `milestone.num_*` + completeness,
 * `issue.num_comments`, `user.num_*`, `team.num_*`) is DERIVED from the rows here with Gitea's own rules, so the
 * recount operations in app.test.ts can be checked against it.
 */
import { CONVERSATION_COMMENT_TYPES, CommentType, UserType, Visible, Access, Unit, ActionType, OWNER_TEAM_NAME, type GiteaModels } from "./models.ts";

/** "now" for the whole fixture: 2026-01-01T00:00:00Z, in unix seconds (timeutil.TimeStamp). */
export const NOW = 1_767_225_600;
export const DAY = 86_400;
export const HOUR = 3_600;

type Row = Record<string, unknown> & { id: number };

export const USERS: Row[] = [
  { id: 1, name: "admin", full_name: "Site Admin", email: "admin@example.org", is_admin: true, is_active: true, created_unix: NOW - 400 * DAY },
  { id: 2, name: "Alice", full_name: "Alice Ünal", email: "alice@example.org", is_active: true, created_unix: NOW - 300 * DAY },
  { id: 3, name: "bob", full_name: "Bob 鲍勃", email: "bob@example.org", is_active: true, created_unix: NOW - 200 * DAY },
  { id: 4, name: "carol", full_name: "Carol", email: "carol@example.org", is_active: true, is_restricted: true, created_unix: NOW - 100 * DAY },
  { id: 5, name: "Go-Gitea", full_name: "Gitea", type: UserType.Organization, visibility: Visible.Public, created_unix: NOW - 390 * DAY },
  { id: 6, name: "acme", full_name: "ACME Corp", type: UserType.Organization, visibility: Visible.Private, created_unix: NOW - 50 * DAY },
  { id: 7, name: "renovate", full_name: "Renovate Bot", type: UserType.Bot, is_active: true, created_unix: NOW - 30 * DAY },
  { id: 8, name: "limited-org", type: UserType.Organization, visibility: Visible.Limited, created_unix: NOW - 20 * DAY }
];

export const ORG_USERS: Row[] = [
  { id: 1, uid: 2, org_id: 5, is_public: true },
  { id: 2, uid: 3, org_id: 5, is_public: false },
  { id: 3, uid: 4, org_id: 5, is_public: true },
  { id: 4, uid: 2, org_id: 6, is_public: false },
  { id: 5, uid: 3, org_id: 8, is_public: true }
];

export const TEAMS: Row[] = [
  { id: 1, org_id: 5, name: OWNER_TEAM_NAME, authorize: Access.Owner, includes_all_repositories: true, can_create_org_repo: true },
  { id: 2, org_id: 5, name: "Developers", authorize: Access.None },
  { id: 3, org_id: 5, name: "Triage", authorize: Access.None, can_create_org_repo: true },
  { id: 4, org_id: 6, name: OWNER_TEAM_NAME, authorize: Access.Owner, includes_all_repositories: true, can_create_org_repo: true },
  { id: 5, org_id: 8, name: OWNER_TEAM_NAME, authorize: Access.Owner, includes_all_repositories: true, can_create_org_repo: true }
];

export const TEAM_USERS: Row[] = [
  { id: 1, org_id: 5, team_id: 1, uid: 2 },
  { id: 2, org_id: 5, team_id: 2, uid: 3 },
  { id: 3, org_id: 5, team_id: 2, uid: 4 },
  { id: 4, org_id: 5, team_id: 3, uid: 4 },
  { id: 5, org_id: 6, team_id: 4, uid: 2 },
  { id: 6, org_id: 8, team_id: 5, uid: 3 }
];

const OWNER_UNITS = [Unit.Code, Unit.Issues, Unit.PullRequests, Unit.Releases, Unit.Wiki];
export const TEAM_UNITS: Row[] = [
  ...[1, 4, 5].flatMap((teamId) =>
    OWNER_UNITS.map((type) => ({ team_id: teamId, org_id: TEAMS.find((t) => t.id === teamId)!.org_id, type, access_mode: Access.Owner }))
  ),
  { team_id: 2, org_id: 5, type: Unit.Code, access_mode: Access.Write },
  { team_id: 2, org_id: 5, type: Unit.Issues, access_mode: Access.Write },
  { team_id: 2, org_id: 5, type: Unit.PullRequests, access_mode: Access.Write },
  { team_id: 2, org_id: 5, type: Unit.Wiki, access_mode: Access.Read },
  { team_id: 3, org_id: 5, type: Unit.Code, access_mode: Access.Read },
  { team_id: 3, org_id: 5, type: Unit.Issues, access_mode: Access.Write },
  { team_id: 3, org_id: 5, type: Unit.PullRequests, access_mode: Access.Read },
  // Unit.ExternalWiki's max permission is Read (unit.go `MaxAccessMode`): a Write grant is capped.
  { team_id: 3, org_id: 5, type: Unit.ExternalWiki, access_mode: Access.Write }
].map((row, i) => ({ id: i + 1, ...row }));

export const REPOS: Row[] = [
  { id: 1, owner_id: 2, owner_name: "Alice", name: "Hello-World", topics: ["demo"], created_unix: NOW - 290 * DAY, updated_unix: NOW - 10 * DAY },
  { id: 2, owner_id: 5, owner_name: "Go-Gitea", name: "gitea", description: "Git with a cup of tea", topics: ["git", "go", "forge"], size: 1_250_000_000, created_unix: NOW - 380 * DAY, updated_unix: NOW - HOUR },
  { id: 3, owner_id: 3, owner_name: "bob", name: "gitea", is_fork: true, fork_id: 2, created_unix: NOW - 150 * DAY, updated_unix: NOW - 8 * DAY },
  { id: 4, owner_id: 2, owner_name: "Alice", name: "gitea", is_fork: true, fork_id: 3, created_unix: NOW - 90 * DAY, updated_unix: NOW - 6 * DAY },
  { id: 5, owner_id: 6, owner_name: "acme", name: "secret", is_private: true, created_unix: NOW - 40 * DAY, updated_unix: NOW - 40 * DAY },
  { id: 6, owner_id: 5, owner_name: "Go-Gitea", name: "tea", topics: ["cli", "go"], is_archived: true, archived_unix: NOW - 5 * DAY, created_unix: NOW - 370 * DAY, updated_unix: NOW - 5 * DAY }
];

export const LABELS: Row[] = [
  { id: 1, repo_id: 2, name: "bug", color: "#ee0701", description: "Something is not working" },
  { id: 2, repo_id: 2, name: "enhancement", color: "#84b6eb" },
  { id: 3, repo_id: 2, name: "priority/high", color: "#b60205", exclusive: true, exclusive_order: 1 },
  { id: 4, repo_id: 2, name: "priority/low", color: "#0e8a16", exclusive: true, exclusive_order: 2 },
  { id: 5, repo_id: 2, name: "kind/docs", color: "#5319e7", exclusive: true },
  { id: 6, org_id: 5, name: "good first issue", color: "#7057ff" },
  { id: 7, org_id: 5, name: "help wanted", color: "#008672", archived_unix: NOW - 10 * DAY },
  { id: 8, repo_id: 1, name: "bug", color: "#ee0701" },
  // Archived, then un-archived: Label.SetArchived(false) writes 0, not NULL.
  { id: 9, org_id: 5, name: "needs triage", color: "#fbca04", archived_unix: 0 }
].map((row) => ({ created_unix: NOW - 100 * DAY, updated_unix: NOW - 100 * DAY, ...row }));

export const MILESTONES: Row[] = [
  { id: 1, repo_id: 2, name: "v1.25.0", deadline_unix: NOW + 30 * DAY, created_unix: NOW - 60 * DAY },
  { id: 2, repo_id: 2, name: "v1.26.0", deadline_unix: 0, created_unix: NOW - 40 * DAY },
  { id: 3, repo_id: 2, name: "v1.24.0", is_closed: true, deadline_unix: NOW - 30 * DAY, closed_date_unix: NOW - 20 * DAY, created_unix: NOW - 90 * DAY },
  { id: 4, repo_id: 1, name: "first release", deadline_unix: NOW + 10 * DAY, created_unix: NOW - 30 * DAY }
];

/** Issues and pull requests. `labels` is the issue_label set (not a column). */
export const ISSUES: Array<Row & { labels: number[] }> = [
  { id: 1, repo_id: 2, index: 1, poster_id: 2, name: "Crash on startup", content: "Stack trace:\n```\npanic: runtime error\n```", milestone_id: 1, priority: 2, deadline_unix: NOW + 5 * DAY, created_unix: NOW - 9 * DAY, updated_unix: NOW - DAY, labels: [1, 3] },
  { id: 2, repo_id: 2, index: 2, poster_id: 3, name: "Add dark theme", content: "Please 🙏", milestone_id: 1, created_unix: NOW - 8 * DAY, updated_unix: NOW - 2 * DAY, labels: [2, 6] },
  { id: 3, repo_id: 2, index: 3, poster_id: 3, name: "Fix crash on startup", is_pull: true, milestone_id: 2, created_unix: NOW - 8 * DAY, updated_unix: NOW - DAY, labels: [1] },
  { id: 4, repo_id: 2, index: 4, poster_id: 4, name: "Docs: install guide", is_closed: true, closed_unix: NOW - 3 * DAY, milestone_id: 3, created_unix: NOW - 7 * DAY, updated_unix: NOW - 3 * DAY, labels: [5] },
  { id: 5, repo_id: 2, index: 5, poster_id: 2, name: "Über-long titles get cut off", priority: 1, deadline_unix: NOW + 2 * DAY, created_unix: NOW - 6 * DAY, updated_unix: NOW - 6 * DAY, labels: [1, 4] },
  { id: 6, repo_id: 2, index: 6, poster_id: 2, name: "Docs: fix typo", is_pull: true, is_closed: true, closed_unix: NOW - 4 * DAY, milestone_id: 3, created_unix: NOW - 6 * DAY, updated_unix: NOW - 4 * DAY, labels: [5] },
  { id: 7, repo_id: 2, index: 7, poster_id: 7, name: "Update module xorm.io/xorm to v1.3.10", milestone_id: 2, created_unix: NOW - 5 * DAY, updated_unix: NOW - 5 * DAY, labels: [] },
  { id: 8, repo_id: 2, index: 8, poster_id: 3, name: "Search is slow", is_closed: true, closed_unix: NOW - DAY, milestone_id: 1, priority: 3, created_unix: NOW - 4 * DAY, updated_unix: NOW - DAY, labels: [1] },
  { id: 9, repo_id: 2, index: 9, poster_id: 4, name: "Avatar upload fails at 100% progress", created_unix: NOW - 3 * DAY, updated_unix: NOW - 3 * DAY, labels: [] },
  { id: 10, repo_id: 2, index: 10, poster_id: 4, name: "Implement dark theme", is_pull: true, milestone_id: 2, created_unix: NOW - 2 * DAY, updated_unix: NOW - 2 * DAY, labels: [2] },
  { id: 11, repo_id: 1, index: 1, poster_id: 2, name: "Hello", milestone_id: 4, created_unix: NOW - 20 * DAY, updated_unix: NOW - 20 * DAY, labels: [8] },
  { id: 12, repo_id: 1, index: 2, poster_id: 2, name: "World", is_closed: true, closed_unix: NOW - 15 * DAY, created_unix: NOW - 19 * DAY, updated_unix: NOW - 15 * DAY, labels: [] },
  { id: 13, repo_id: 3, index: 1, poster_id: 3, name: "Fork-only issue", created_unix: NOW - 7 * DAY, updated_unix: NOW - 7 * DAY, labels: [] }
];

export const PULLS: Row[] = [
  { id: 1, issue_id: 3, index: 3, head_repo_id: 3, head_branch: "fix-crash", base_repo_id: 2, base_branch: "main", merge_base: "a1b2c3" },
  { id: 2, issue_id: 6, index: 6, head_repo_id: 4, head_branch: "docs-typo", base_repo_id: 2, base_branch: "main", has_merged: true, merger_id: 2, merged_unix: NOW - 4 * DAY, merged_commit_id: "d4e5f6" },
  { id: 3, issue_id: 10, index: 10, head_repo_id: 2, head_branch: "dark-theme", base_repo_id: 2, base_branch: "main", allow_maintainer_edit: true, conflicted_files: ["web_src/css/themes/theme-gitea-dark.css"] }
];

export const COMMENTS: Row[] = [
  { id: 1, type: CommentType.Comment, issue_id: 1, poster_id: 3, content: "I can reproduce this 🐛", created_unix: NOW - 8 * DAY },
  { id: 2, type: CommentType.Label, issue_id: 1, poster_id: 2, label_id: 1, content: "1", created_unix: NOW - 9 * DAY },
  { id: 3, type: CommentType.Comment, issue_id: 1, poster_id: 2, content: "Should be fixed by #3", created_unix: NOW - 2 * DAY },
  { id: 4, type: CommentType.Review, issue_id: 3, poster_id: 4, content: "LGTM", review_id: 1, created_unix: NOW - DAY },
  { id: 5, type: CommentType.Code, issue_id: 3, poster_id: 4, review_id: 1, tree_path: "models/issues/issue.go", line: 42, content: "nit: wrap this error", patch: "@@ -40,3 +40,3 @@\n-\treturn err\n+\treturn fmt.Errorf(\"load: %w\", err)", commit_sha: "a1b2c3", created_unix: NOW - DAY },
  { id: 6, type: CommentType.Close, issue_id: 4, poster_id: 4, created_unix: NOW - 3 * DAY },
  { id: 7, type: CommentType.PullRef, issue_id: 1, poster_id: 3, ref_repo_id: 2, ref_issue_id: 3, ref_comment_id: 0, ref_action: 1, ref_is_pull: true, created_unix: NOW - 8 * DAY },
  { id: 8, type: CommentType.MergePull, issue_id: 6, poster_id: 2, created_unix: NOW - 4 * DAY },
  { id: 9, type: CommentType.Comment, issue_id: 2, poster_id: 4, content: "我也想要暗色主题 — نعم من فضلك", created_unix: NOW - 7 * DAY },
  { id: 10, type: CommentType.Milestone, issue_id: 2, poster_id: 2, old_milestone_id: 0, milestone_id: 1, created_unix: NOW - 8 * DAY, comment_meta_data: { ProjectTitle: "Roadmap", ProjectColumnTitle: "Todo", ProjectColumnID: 3 } },
  { id: 11, type: CommentType.Close, issue_id: 8, poster_id: 3, created_unix: NOW - DAY },
  { id: 12, type: CommentType.Comment, issue_id: 5, poster_id: 3, content: "+1, also on mobile", created_unix: NOW - 5 * DAY }
].map((row) => ({ updated_unix: row.created_unix, ...row }));

export const REACTIONS: Row[] = [
  { id: 1, user_id: 3, issue_id: 1, type: "+1", created_unix: NOW - 8 * DAY },
  { id: 2, user_id: 4, issue_id: 1, type: "+1", created_unix: NOW - 7 * DAY },
  { id: 3, user_id: 4, issue_id: 1, type: "heart", created_unix: NOW - 7 * DAY },
  { id: 4, user_id: 2, issue_id: 1, comment_id: 1, type: "laugh", created_unix: NOW - 6 * DAY },
  // migrated from another forge: no local user, the original author is kept by name + external id
  { id: 5, user_id: 0, issue_id: 1, original_author_id: 9001, original_author: "Jürgen", type: "+1", created_unix: NOW - 6 * DAY },
  { id: 6, user_id: 3, issue_id: 2, type: "rocket", created_unix: NOW - 5 * DAY },
  // a reaction type that is no longer in setting.UI.Reactions: FindReactions filters it out
  { id: 7, user_id: 2, issue_id: 1, type: "unicorn", created_unix: NOW - 5 * DAY }
];

export const TRACKED_TIMES: Row[] = [
  { id: 1, issue_id: 1, user_id: 3, created_unix: NOW - 8 * DAY, time: 3600 },
  { id: 2, issue_id: 1, user_id: 3, created_unix: NOW - 7 * DAY, time: 1800, deleted: true },
  { id: 3, issue_id: 1, user_id: 4, created_unix: NOW - 6 * DAY, time: 600 },
  { id: 4, issue_id: 8, user_id: 3, created_unix: NOW - 2 * DAY, time: 7200 },
  { id: 5, issue_id: 4, user_id: 4, created_unix: NOW - 4 * DAY, time: 900 },
  { id: 6, issue_id: 2, user_id: 2, created_unix: NOW - 3 * DAY, time: 1200 }
];

/** bob's activity: four actions in the 15-minute bucket starting at T, one in the next, one a year+ ago. */
const T = NOW - 8 * DAY;
export const ACTIONS: Row[] = [
  { id: 1, user_id: 3, act_user_id: 3, op_type: ActionType.CreateIssue, repo_id: 2, created_unix: T },
  { id: 2, user_id: 3, act_user_id: 3, op_type: ActionType.CommentIssue, repo_id: 2, created_unix: T + 100 },
  { id: 3, user_id: 3, act_user_id: 3, op_type: ActionType.CommentIssue, repo_id: 2, created_unix: T + 899, is_deleted: true },
  { id: 4, user_id: 3, act_user_id: 3, op_type: ActionType.CreatePullRequest, repo_id: 2, created_unix: T + 900 },
  { id: 5, user_id: 3, act_user_id: 3, op_type: ActionType.CommitRepo, repo_id: 3, created_unix: NOW - 2 * DAY + 5 },
  { id: 6, user_id: 3, act_user_id: 3, op_type: ActionType.CreateRepo, repo_id: 3, created_unix: NOW - 400 * DAY },
  // alice's feed copy of bob's action (user_id = receiver) — not bob's own activity
  { id: 7, user_id: 2, act_user_id: 3, op_type: ActionType.CreateIssue, repo_id: 2, created_unix: T }
];

export const USER_SETTINGS: Row[] = [
  { id: 1, user_id: 2, setting_key: "issue.hidden_comment_types", setting_value: "1,2" },
  { id: 2, user_id: 2, setting_key: "ui.theme", setting_value: "gitea-dark" },
  { id: 3, user_id: 3, setting_key: "ui.theme", setting_value: "gitea-light" }
];

/** `Milestone.BeforeUpdate` / UpdateMilestoneCounters: integer percentage, truncated. */
export function completeness(numIssues: number, numClosed: number, isClosed: boolean): number {
  if (numIssues > 0) return Math.trunc((numClosed * 100) / numIssues);
  return isClosed ? 100 : 0;
}

const isConversation = (type: unknown): boolean => (CONVERSATION_COMMENT_TYPES as number[]).includes(type as number);

/** Write the instance through `m` (one flush per table), with every counter derived from the rows. */
export async function seedGitea(m: GiteaModels): Promise<void> {
  const issueLabelPairs = ISSUES.flatMap((issue) => issue.labels.map((labelId) => ({ issue_id: issue.id, label_id: labelId })));
  const issueById = new Map(ISSUES.map((issue) => [issue.id, issue]));

  for (const u of USERS) {
    const isOrg = u.type === UserType.Organization;
    m.users.save(
      m.users.createInstance({
        ...u,
        uuid: String(u.id),
        lower_name: String(u.name).toLowerCase(),
        updated_unix: u.created_unix as number,
        num_repos: REPOS.filter((r) => r.owner_id === u.id).length,
        num_teams: isOrg ? TEAMS.filter((t) => t.org_id === u.id).length : 0,
        num_members: isOrg ? ORG_USERS.filter((o) => o.org_id === u.id).length : 0
      })
    );
  }
  await m.users.persist();

  for (const s of USER_SETTINGS) m.userSettings.save(m.userSettings.createInstance({ ...s, uuid: String(s.id) }));
  for (const o of ORG_USERS) m.orgUsers.save(m.orgUsers.createInstance({ ...o, uuid: String(o.id) }));
  await m.orgUsers.persist();

  for (const t of TEAMS) {
    m.teams.save(
      m.teams.createInstance({
        ...t,
        uuid: String(t.id),
        lower_name: String(t.name).toLowerCase(),
        num_members: TEAM_USERS.filter((tu) => tu.team_id === t.id).length
      })
    );
  }
  for (const tu of TEAM_USERS) m.teamUsers.save(m.teamUsers.createInstance({ ...tu, uuid: String(tu.id) }));
  for (const tu of TEAM_UNITS) m.teamUnits.save(m.teamUnits.createInstance({ ...tu, uuid: String(tu.id) }));
  await m.teams.persist();

  for (const r of REPOS) {
    const own = ISSUES.filter((i) => i.repo_id === r.id);
    const ms = MILESTONES.filter((x) => x.repo_id === r.id);
    m.repos.save(
      m.repos.createInstance({
        ...r,
        uuid: String(r.id),
        lower_name: String(r.name).toLowerCase(),
        num_forks: REPOS.filter((f) => f.fork_id === r.id).length,
        num_issues: own.filter((i) => !i.is_pull).length,
        num_closed_issues: own.filter((i) => !i.is_pull && i.is_closed).length,
        num_pulls: own.filter((i) => i.is_pull).length,
        num_closed_pulls: own.filter((i) => i.is_pull && i.is_closed).length,
        num_milestones: ms.length,
        num_closed_milestones: ms.filter((x) => x.is_closed).length
      })
    );
    if (own.length) {
      m.issueIndexes.save(m.issueIndexes.createInstance({ uuid: String(r.id), group_id: r.id, max_index: Math.max(...own.map((i) => i.index as number)) }));
    }
  }
  await m.repos.persist();

  for (const l of LABELS) {
    const linked = issueLabelPairs.filter((p) => p.label_id === l.id).map((p) => issueById.get(p.issue_id)!);
    m.labels.save(
      m.labels.createInstance({ ...l, uuid: String(l.id), num_issues: linked.length, num_closed_issues: linked.filter((i) => i.is_closed).length })
    );
  }
  issueLabelPairs.forEach((pair, i) => m.issueLabels.save(m.issueLabels.createInstance({ uuid: String(i + 1), id: i + 1, ...pair })));
  await m.labels.persist();

  for (const x of MILESTONES) {
    const its = ISSUES.filter((i) => i.milestone_id === x.id);
    const closed = its.filter((i) => i.is_closed).length;
    m.milestones.save(
      m.milestones.createInstance({
        ...x,
        uuid: String(x.id),
        updated_unix: x.created_unix as number,
        num_issues: its.length,
        num_closed_issues: closed,
        completeness: completeness(its.length, closed, Boolean(x.is_closed))
      })
    );
  }
  await m.milestones.persist();

  for (const { labels: _labels, ...i } of ISSUES) {
    const numComments = COMMENTS.filter((c) => c.issue_id === i.id && isConversation(c.type)).length;
    m.issues.save(m.issues.createInstance({ ...i, uuid: String(i.id), num_comments: numComments }));
  }
  await m.issues.persist();

  for (const p of PULLS) {
    m.pulls.save(m.pulls.createInstance({ ...p, uuid: String(p.id), issue: (await m.issues.get(String(p.issue_id)))! }));
  }
  for (const c of COMMENTS) m.comments.save(m.comments.createInstance({ ...c, uuid: String(c.id) }));
  for (const r of REACTIONS) m.reactions.save(m.reactions.createInstance({ ...r, uuid: String(r.id) }));
  for (const t of TRACKED_TIMES) m.trackedTimes.save(m.trackedTimes.createInstance({ ...t, uuid: String(t.id) }));
  for (const a of ACTIONS) m.actions.save(m.actions.createInstance({ ...a, uuid: String(a.id) }));
  await m.comments.persist();
}
