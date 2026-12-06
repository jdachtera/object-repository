/**
 * Gitea's model functions (models/{issues,organization,user,repo,activities}/*.go) ported onto the ORM's public
 * API. Each function names the Go function it ports; where the Go code is a single SQL statement the ORM can't
 * express (a correlated subquery, ORDER BY an expression, an atomic increment-and-return), the comment says how
 * it is decomposed and app.test.ts labels the case GAP.
 *
 * Transactions: `db.WithTx` ports to `orm.transaction`. Only Postgres/MySQL run it as an interactive DB
 * transaction; the reference, SQLite, IndexedDB and Mongo *batch* the callback's `save()`/`remove()` calls and
 * flush them at the end — and refuse `patch`/`patchWhere`/`upsert`/`create` inside it. So every transactional
 * service here writes with queued `save()`s only, and recomputes counters from the store *adjusted for the row
 * the transaction is changing* (a read inside the callback never sees the callback's own queued writes, on any
 * engine, because nothing is flushed before commit). Gitea's own order is "INSERT, then `UPDATE … SET n =
 * (SELECT COUNT(*) …)`", which relies on reading its own writes.
 */
import type { RepositoryManager, TransactionScope } from "../../repository/RepositoryManager.ts";
import type { Repository } from "../../repository/Repository.ts";
import type { Expression } from "../../expressions/Expression.ts";
import { all, and, eq, neq, gt, gte, lte, inList, notInList, includesText, isNull, or } from "../../expressions/builders.ts";
import { field } from "../../expressions/values.ts";
import {
  ALLOWED_REACTIONS,
  Access,
  CONVERSATION_COMMENT_TYPES,
  CommentType,
  OWNER_TEAM_NAME,
  Unit,
  UserType,
  Visible,
  exclusiveScope,
  type CommentRow,
  type GiteaModels,
  type IssueRow,
  type LabelRow,
  type MilestoneRow,
  type ReactionRow,
  type TeamRow,
  type UserRow
} from "./models.ts";
import { completeness } from "./seed.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRepo = Repository<any>;

/** The same models, bound to a transaction scope (`db.WithTx(ctx, …)` → `orm.transaction(tx => …)`). */
export function scoped(tx: TransactionScope): GiteaModels {
  return {
    users: tx.repository<GiteaModels["users"]>("gt_user"),
    userSettings: tx.repository<GiteaModels["userSettings"]>("gt_user_setting"),
    orgUsers: tx.repository<GiteaModels["orgUsers"]>("gt_org_user"),
    teams: tx.repository<GiteaModels["teams"]>("gt_team"),
    teamUsers: tx.repository<GiteaModels["teamUsers"]>("gt_team_user"),
    teamUnits: tx.repository<GiteaModels["teamUnits"]>("gt_team_unit"),
    repos: tx.repository<GiteaModels["repos"]>("gt_repository"),
    issueIndexes: tx.repository<GiteaModels["issueIndexes"]>("gt_issue_index"),
    issues: tx.repository<GiteaModels["issues"]>("gt_issue"),
    pulls: tx.repository<GiteaModels["pulls"]>("gt_pull_request"),
    labels: tx.repository<GiteaModels["labels"]>("gt_label"),
    issueLabels: tx.repository<GiteaModels["issueLabels"]>("gt_issue_label"),
    milestones: tx.repository<GiteaModels["milestones"]>("gt_milestone"),
    comments: tx.repository<GiteaModels["comments"]>("gt_comment"),
    reactions: tx.repository<GiteaModels["reactions"]>("gt_reaction"),
    trackedTimes: tx.repository<GiteaModels["trackedTimes"]>("gt_tracked_time"),
    actions: tx.repository<GiteaModels["actions"]>("gt_action")
  };
}

/**
 * The next `id` for a table — the ORM has no AUTO_INCREMENT (GAP). Reads `MAX(id)` once and hands out ids
 * locally, so several rows queued in one transaction (which can't see each other in the store) don't collide.
 */
export async function idAllocator(repo: AnyRepo): Promise<() => number> {
  const { max } = await repo.all().aggregate((a) => ({ max: a.max(field("id")) }));
  let next = Number(max);
  return () => ++next;
}

export class GiteaError extends Error {}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// user / organization (models/user/user.go, models/organization/*.go)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/** user_model.getUserByNameWithTypes — `WHERE lower_name = ? [AND type IN (…)]`. */
export async function getUserByName(m: GiteaModels, name: string, ...types: number[]): Promise<UserRow | null> {
  const conds: Expression[] = [eq("lower_name", name.toLowerCase())];
  if (types.length) conds.push(inList("type", types));
  const [user] = await m.users.all().filter(and(...conds)).list();
  return user ?? null;
}

/** user_model.IsUserExist — `WHERE id != ? AND lower_name = ?`. */
export async function isUserExist(m: GiteaModels, uid: number, name: string): Promise<boolean> {
  if (!name) return false;
  return (await m.users.all().filter(and(neq("id", uid), eq("lower_name", name.toLowerCase()))).count()) > 0;
}

/** organization.CreateOrganization — the org row, owner membership, the Owners team, its units, in one tx. */
export async function createOrganization(orm: RepositoryManager, m: GiteaModels, org: { name: string; full_name?: string; visibility?: number }, owner: UserRow, now: number): Promise<number> {
  if (!owner.allow_create_organization && !owner.is_admin) throw new GiteaError("ErrUserNotAllowedCreateOrg");
  if (await isUserExist(m, 0, org.name)) throw new GiteaError(`ErrUserAlreadyExist: ${org.name}`);
  return orm.transaction(async (scope) => {
    const t = scoped(scope);
    const orgId = (await idAllocator(t.users))();
    t.users.save(
      t.users.createInstance({
        uuid: String(orgId), id: orgId, name: org.name, lower_name: org.name.toLowerCase(), full_name: org.full_name ?? "",
        type: UserType.Organization, visibility: org.visibility ?? Visible.Public, max_repo_creation: -1, num_teams: 1, num_members: 1,
        created_unix: now, updated_unix: now
      })
    );
    const orgUserId = (await idAllocator(t.orgUsers))();
    t.orgUsers.save(t.orgUsers.createInstance({ uuid: String(orgUserId), id: orgUserId, uid: owner.id, org_id: orgId, is_public: false }));
    const teamId = (await idAllocator(t.teams))();
    t.teams.save(
      t.teams.createInstance({
        uuid: String(teamId), id: teamId, org_id: orgId, lower_name: OWNER_TEAM_NAME.toLowerCase(), name: OWNER_TEAM_NAME,
        authorize: Access.Owner, num_members: 1, includes_all_repositories: true, can_create_org_repo: true, visibility: Visible.Limited
      })
    );
    const nextUnit = await idAllocator(t.teamUnits);
    for (const type of Object.values(Unit)) {
      const accessMode = type === Unit.ExternalTracker || type === Unit.ExternalWiki ? Access.Read : Access.Owner;
      const unitId = nextUnit();
      t.teamUnits.save(t.teamUnits.createInstance({ uuid: String(unitId), id: unitId, org_id: orgId, team_id: teamId, type, access_mode: accessMode }));
    }
    const teamUserId = (await idAllocator(t.teamUsers))();
    t.teamUsers.save(t.teamUsers.createInstance({ uuid: String(teamUserId), id: teamUserId, uid: owner.id, org_id: orgId, team_id: teamId }));
    return orgId;
  });
}

/**
 * organization.FindOrgOptions.ToConds + ToOrders — `type = org AND id IN (SELECT org_id FROM org_user WHERE uid = ?
 * [AND is_public]) AND visibility <= ? ORDER BY lower_name`. The IN-subquery becomes a first query (semi-join).
 */
export async function findOrgs(m: GiteaModels, opts: { userId?: number; includeVisibility: number }): Promise<UserRow[]> {
  const conds: Expression[] = [eq("type", UserType.Organization)];
  if (opts.userId) {
    const memberships = await m.orgUsers
      .all()
      .filter(opts.includeVisibility === Visible.Private ? eq("uid", opts.userId) : and(eq("uid", opts.userId), eq("is_public", true)))
      .list();
    conds.push(inList("id", memberships.map((o) => o.org_id)));
  }
  conds.push(lte("visibility", opts.includeVisibility));
  return m.users.all().filter(and(...conds)).sort("lower_name").list();
}

/**
 * organization.GetOrgsCanCreateRepoByUserID — orgs where the user is in a team with `authorize = owner OR
 * can_create_org_repo`, `ORDER BY user.name`. Two JOINs → two semi-join queries.
 */
export async function getOrgsCanCreateRepoByUserID(m: GiteaModels, userId: number): Promise<UserRow[]> {
  const teamIds = (await m.teamUsers.all().filter(eq("uid", userId)).list()).map((tu) => tu.team_id);
  const teams = await m.teams.all().filter(and(inList("id", teamIds), or(eq("authorize", Access.Owner), eq("can_create_org_repo", true)))).list();
  return m.users.all().filter(inList("id", teams.map((t) => t.org_id))).sort("name").list();
}

/** organization.Team.UnitAccessModeEx — max(unit grant, team authorize), capped by the unit's MaxPerm. */
export async function teamUnitAccessMode(m: GiteaModels, team: TeamRow, unitType: number): Promise<{ mode: number; exist: boolean }> {
  const units = await m.teamUnits.all().filter(eq("team_id", team.id)).list();
  const unit = units.find((u) => u.type === unitType);
  let mode = Math.max(unit?.access_mode ?? Access.None, team.authorize);
  mode = Math.min(mode, unitType === Unit.ExternalTracker || unitType === Unit.ExternalWiki ? Access.Read : Access.Admin);
  return { mode, exist: unit !== undefined || team.authorize > Access.None };
}

/** organization.TeamList.AnyRepoUnitMaxAccess (via Organization.GetUserTeams). */
export async function anyRepoUnitMaxAccess(m: GiteaModels, orgId: number, userId: number, unitType: number): Promise<number> {
  const teamIds = (await m.teamUsers.all().filter(and(eq("org_id", orgId), eq("uid", userId))).list()).map((tu) => tu.team_id);
  const teams = await m.teams.all().filter(inList("id", teamIds)).list();
  let max = Access.None as number;
  for (const team of teams) {
    if (team.name === OWNER_TEAM_NAME) return Access.Owner;
    max = Math.max(max, (await teamUnitAccessMode(m, team, unitType)).mode);
  }
  return max;
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// user_setting (models/user/setting.go)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * user_model.upsertUserSettingValue — "UPDATE … WHERE setting_key = ? AND user_id = ?; if no row changed and none
 * exists, INSERT". Ported as `upsert` on the (user_id, setting_key) key; setOnInsert names both key columns
 * (an equality match does not seed the insert on most engines: osticket-5 / zammad-11).
 */
export async function setUserSetting(m: GiteaModels, userId: number, key: string, value: string): Promise<void> {
  if (key !== key.toLowerCase()) throw new GiteaError(`setting key must be lowercase: ${key}`);
  // The id an INSERT would get from AUTO_INCREMENT (GAP); unused when the row exists. The uuid of an inserted
  // row is left to the ORM: a caller-supplied uuid in setOnInsert is ignored on SQLite/Mongo (wordpress-5).
  const id = (await idAllocator(m.userSettings))();
  await m.userSettings.upsert(and(eq("user_id", userId), eq("setting_key", key)), {
    set: { setting_value: value },
    setOnInsert: { user_id: userId, setting_key: key, id }
  });
}

/** user_model.GetSettings — `WHERE user_id = ? AND setting_key IN (…)`, keyed by setting_key. */
export async function getSettings(m: GiteaModels, userId: number, keys: string[]): Promise<Record<string, string>> {
  const rows = await m.userSettings.all().filter(and(eq("user_id", userId), inList("setting_key", keys))).list();
  return Object.fromEntries(rows.map((s) => [s.setting_key, s.setting_value]));
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// repository (models/repo/repo.go)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/** repo_model.GetRepositoryByOwnerAndName — `repository INNER JOIN user ON owner_id WHERE both lower_names`. */
export async function getRepositoryByOwnerAndName(m: GiteaModels, ownerName: string, repoName: string) {
  const owner = await getUserByName(m, ownerName);
  if (!owner) return null;
  const [repo] = await m.repos.all().filter(and(eq("owner_id", owner.id), eq("lower_name", repoName.toLowerCase()))).list();
  return repo ?? null;
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// issues: creation (models/issues/issue_update.go NewIssue / NewIssueWithIndex, models/db/index.go)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

export interface NewIssueInput {
  repo_id: number;
  poster_id: number;
  name: string;
  content?: string;
  milestone_id?: number;
  is_pull?: boolean;
  priority?: number;
  deadline_unix?: number;
}

/** util.EllipsisDisplayString(title, 255) on a trimmed title. */
const issueTitle = (title: string): string => {
  const trimmed = title.trim();
  const chars = [...trimmed];
  return chars.length > 255 ? chars.slice(0, 254).join("") + "…" : trimmed;
};

/** Counts behind updateLabelCols, as they will be once the transaction's change to `issueId` lands. */
async function recountLabel(t: GiteaModels, label: LabelRow, change: { issueId: number; linked: boolean; closed: boolean }): Promise<void> {
  const others = (await t.issueLabels.all().filter(eq("label_id", label.id)).list()).map((r) => r.issue_id).filter((id) => id !== change.issueId);
  const closedOthers = others.length ? await t.issues.all().filter(and(inList("id", others), eq("is_closed", true))).count() : 0;
  label.num_issues = others.length + (change.linked ? 1 : 0);
  label.num_closed_issues = closedOthers + (change.linked && change.closed ? 1 : 0);
  t.labels.save(label);
}

/** UpdateMilestoneCounters (num_issues, num_closed_issues, completeness), adjusted for `issueId`'s new state. */
async function recountMilestone(t: GiteaModels, milestone: MilestoneRow, change: { issueId: number; member: boolean; closed: boolean }): Promise<void> {
  const others = and(eq("milestone_id", milestone.id), neq("id", change.issueId));
  milestone.num_issues = (await t.issues.all().filter(others).count()) + (change.member ? 1 : 0);
  milestone.num_closed_issues = (await t.issues.all().filter(and(others, eq("is_closed", true))).count()) + (change.member && change.closed ? 1 : 0);
  milestone.completeness = completeness(milestone.num_issues, milestone.num_closed_issues, milestone.is_closed);
  t.milestones.save(milestone);
}

/** issues_model.CreateComment's row (+ updateCommentInfos: num_comments for conversation types, issue.updated_unix). */
async function addComment(t: GiteaModels, nextId: () => number, issue: IssueRow, fields: Partial<CommentRow> & { type: number; poster_id: number }, now: number): Promise<CommentRow> {
  const id = nextId();
  const comment = t.comments.createInstance({ ...fields, uuid: String(id), id, issue_id: issue.id, created_unix: now, updated_unix: now });
  t.comments.save(comment);
  if ((CONVERSATION_COMMENT_TYPES as number[]).includes(fields.type)) issue.num_comments += 1;
  issue.updated_unix = now;
  t.issues.save(issue);
  return comment;
}

/**
 * issues_model.NewIssue: `GetNextResourceIndex("issue_index", repo)` + NewIssueWithIndex (insert, milestone
 * counters + milestone comment, `IncrRepoIssueNumbers`, labels → issue_label + label comment + updateLabelCols),
 * all in `db.WithTx`. The index allocation is Gitea's "UPDATE issue_index SET max_index = max_index + 1 …
 * RETURNING" — here a read + queued save inside the transaction: atomic on commit, but not isolated from a
 * concurrent allocator (the UNIQUE (repo_id, index) catches the collision; see the GAP case).
 */
export async function newIssue(orm: RepositoryManager, m: GiteaModels, input: NewIssueInput, labelIds: number[], now: number): Promise<{ id: number; index: number }> {
  return orm.transaction(async (scope) => {
    const t = scoped(scope);
    const repo = await t.repos.get(String(input.repo_id));
    if (!repo) throw new GiteaError("ErrRepoNotExist");

    const counter = await t.issueIndexes.get(String(repo.id));
    const index = (counter?.max_index ?? 0) + 1;
    if (counter) {
      counter.max_index = index;
      t.issueIndexes.save(counter);
    } else {
      t.issueIndexes.save(t.issueIndexes.createInstance({ uuid: String(repo.id), group_id: repo.id, max_index: index }));
    }

    let milestone: MilestoneRow | null = null;
    if (input.milestone_id) {
      const found = await t.milestones.get(String(input.milestone_id));
      milestone = found && found.repo_id === repo.id ? found : null; // "Assume milestone is invalid and drop silently."
    }

    const id = (await idAllocator(t.issues))();
    const issue = t.issues.createInstance({
      uuid: String(id), id, repo_id: repo.id, index, poster_id: input.poster_id, name: issueTitle(input.name), content: (input.content ?? "").replaceAll("\u0000", " "),
      milestone_id: milestone?.id ?? 0, is_pull: input.is_pull ?? false, priority: input.priority ?? 0, deadline_unix: input.deadline_unix ?? 0,
      created_unix: now, updated_unix: now
    });
    t.issues.save(issue);
    const nextComment = await idAllocator(t.comments);

    if (milestone) {
      await recountMilestone(t, milestone, { issueId: id, member: true, closed: false });
      await addComment(t, nextComment, issue, { type: CommentType.Milestone, poster_id: input.poster_id, old_milestone_id: 0, milestone_id: milestone.id }, now);
    }

    if (issue.is_pull) repo.num_pulls += 1;
    else repo.num_issues += 1;
    t.repos.save(repo);

    if (labelIds.length) {
      const labels = await t.labels.all().filter(inList("id", labelIds)).sort("id").list();
      const nextIssueLabel = await idAllocator(t.issueLabels);
      for (const label of labels) {
        if (label.repo_id !== repo.id && label.org_id !== repo.owner_id) continue; // "Silently drop invalid labels."
        const linkId = nextIssueLabel();
        t.issueLabels.save(t.issueLabels.createInstance({ uuid: String(linkId), id: linkId, issue_id: id, label_id: label.id }));
        await addComment(t, nextComment, issue, { type: CommentType.Label, poster_id: input.poster_id, label_id: label.id, content: "1" }, now);
        await recountLabel(t, label, { issueId: id, linked: true, closed: false });
      }
    }
    return { id, index };
  });
}

/** issues_model.GetIssueByIndex — `WHERE repo_id = ? AND index = ?` (the UNIQUE(repo_index) key). */
export async function getIssueByIndex(m: GiteaModels, repoId: number, index: number): Promise<IssueRow | null> {
  if (index < 1) return null;
  const [issue] = await m.issues.all().filter(and(eq("repo_id", repoId), eq("index", index))).list();
  return issue ?? null;
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// issues: status changes (issue_update.go SetIssueAsClosed / setIssueAsReopen / updateIssueNumbers)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * CloseIssue / ReopenIssue (and the merge path, `isMergePull`). Gitea's guarded `UPDATE issue SET is_closed = ?,
 * closed_unix = ? WHERE id = ? AND is_closed = ?` (cnt != 1 → ErrIssueAlreadyChanged) is a guarded `patch` —
 * refused inside a batching transaction, and on SQLite a boolean patch throws (discourse-4 / mastodon-5 /
 * gitea-6). Ported as a read-check + queued save inside the transaction, then updateIssueNumbers: every label's
 * counters, the milestone's counters, the repo's closed counter, and the Close/Reopen/MergePull comment.
 */
export async function changeIssueStatus(orm: RepositoryManager, m: GiteaModels, issueId: number, doerId: number, close: boolean, now: number): Promise<number> {
  return orm.transaction(async (scope) => changeIssueStatusIn(scoped(scope), issueId, doerId, close, now, false));
}

/** The body of SetIssueAsClosed / setIssueAsReopen + updateIssueNumbers, on a transaction's models. */
async function changeIssueStatusIn(t: GiteaModels, issueId: number, doerId: number, close: boolean, now: number, isMergePull: boolean): Promise<number> {
  const issue = await t.issues.get(String(issueId));
  if (!issue) throw new GiteaError("ErrIssueNotExist");
  if (close && issue.is_closed) throw new GiteaError("ErrIssueIsClosed");
  if (!close && !issue.is_closed) throw new GiteaError("ErrIssueIsOpen");
  issue.is_closed = close;
  issue.closed_unix = close ? now : 0;
  t.issues.save(issue);

  const labelIds = (await t.issueLabels.all().filter(eq("issue_id", issueId)).list()).map((r) => r.label_id);
  for (const label of await t.labels.all().filter(inList("id", labelIds)).list()) {
    await recountLabel(t, label, { issueId, linked: true, closed: close });
  }
  if (issue.milestone_id > 0) {
    const milestone = await t.milestones.get(String(issue.milestone_id));
    if (milestone) await recountMilestone(t, milestone, { issueId, member: true, closed: close });
  }
  const repo = (await t.repos.get(String(issue.repo_id)))!;
  const delta = close ? 1 : -1;
  if (issue.is_pull) repo.num_closed_pulls += delta;
  else repo.num_closed_issues += delta;
  t.repos.save(repo);

  const type = close ? (isMergePull ? CommentType.MergePull : CommentType.Close) : CommentType.Reopen;
  const comment = await addComment(t, await idAllocator(t.comments), issue, { type, poster_id: doerId }, now);
  return comment.id;
}

/**
 * PullRequest.SetMerged (models/issues/pull.go): in one transaction, refuse an already-merged PR, write
 * `has_merged, merged_commit_id, merger_id, merged_unix`, then SetIssueAsClosed(…, isMergePull = true).
 */
export async function setMerged(orm: RepositoryManager, m: GiteaModels, pullId: number, mergerId: number, commitId: string, now: number): Promise<number> {
  return orm.transaction(async (scope) => {
    const t = scoped(scope);
    const pull = (await t.pulls.get(String(pullId)))!;
    if (pull.has_merged) throw new GiteaError("ErrPullRequestHasMerged");
    pull.has_merged = true;
    pull.merged_commit_id = commitId;
    pull.merger_id = mergerId;
    pull.merged_unix = now;
    t.pulls.save(pull);
    return changeIssueStatusIn(t, pull.issue_id, mergerId, true, now, true);
  });
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// issues: listing (issue_search.go Issues / applyConditions / applySorts / applyLimit, issue_stats.go)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

export interface IssuesOptions {
  repoIds?: number[];
  issueIds?: number[];
  isClosed?: boolean;
  isPull?: boolean;
  posterId?: number;
  /** `[-1]` (db.NoConditionID) = "no milestone". */
  milestoneIds?: number[];
  /** > 0 include (ALL of them), < 0 exclude, `[0]` = issues with no label at all. */
  labelIds?: number[];
  updatedAfterUnix?: number;
  updatedBeforeUnix?: number;
  sortType?: string;
  page?: number;
  pageSize?: number;
}

/**
 * applyLabelsCondition. Gitea's "has ALL of labels L" is a correlated subquery — `(SELECT count(*) FROM
 * issue_label WHERE issue_id = issue.id AND label_id IN (L)) = len(L)`; excluded labels are `… = 0`; "no
 * label" is `issue.id NOT IN (SELECT issue_id FROM issue_label)`. Each becomes a query on issue_label whose
 * ids feed an IN / NOT IN on issue (the count-per-issue via `groupBy`, the `= len` check in JS: no HAVING).
 */
async function labelConditions(m: GiteaModels, labelIds: number[]): Promise<Expression[]> {
  if (labelIds[0] === 0) {
    const labelled = await m.issueLabels.all().distinct("issue_id");
    return [notInList("id", labelled)];
  }
  const conds: Expression[] = [];
  const included = [...new Set(labelIds.filter((id) => id > 0))];
  const excluded = [...new Set(labelIds.filter((id) => id < 0).map((id) => -id))];
  if (included.length) {
    const perIssue = await m.issueLabels.all().filter(inList("label_id", included)).groupBy("issue_id", (a) => ({ n: a.count() }));
    conds.push(inList("id", perIssue.filter((g) => g.n === included.length).map((g) => Number(g.key))));
  }
  if (excluded.length) {
    const hit = await m.issueLabels.all().filter(inList("label_id", excluded)).distinct("issue_id");
    conds.push(notInList("id", hit));
  }
  return conds;
}

/** applyConditions (the parts in this slice). `withClosed: false` drops the is_closed filter (GetIssueStats). */
export async function issueConditions(m: GiteaModels, opts: IssuesOptions, withClosed = true): Promise<Expression> {
  const conds: Expression[] = [];
  if (opts.issueIds?.length) conds.push(inList("id", opts.issueIds));
  if (opts.repoIds?.length === 1) conds.push(eq("repo_id", opts.repoIds[0]!));
  else if (opts.repoIds?.length) conds.push(inList("repo_id", opts.repoIds));
  if (withClosed && opts.isClosed !== undefined) conds.push(eq("is_closed", opts.isClosed));
  if (opts.posterId) conds.push(eq("poster_id", opts.posterId));
  if (opts.milestoneIds?.length === 1 && opts.milestoneIds[0] === -1) conds.push(eq("milestone_id", 0));
  else if (opts.milestoneIds?.length) conds.push(inList("milestone_id", opts.milestoneIds));
  if (opts.updatedAfterUnix) conds.push(gte("updated_unix", opts.updatedAfterUnix));
  if (opts.updatedBeforeUnix) conds.push(lte("updated_unix", opts.updatedBeforeUnix));
  if (opts.isPull !== undefined) conds.push(eq("is_pull", opts.isPull));
  if (opts.labelIds?.length) conds.push(...(await labelConditions(m, opts.labelIds)));
  return conds.length ? and(...conds) : all();
}

type IssueSortKey = { property: "created_unix" | "updated_unix" | "closed_unix" | "num_comments" | "priority" | "id"; descending: boolean };

/** applySorts for the sort types that are plain column lists (the CASE-based ones are GAP cases). */
export function issueSortKeys(sortType = ""): IssueSortKey[] {
  const k = (property: IssueSortKey["property"], descending: boolean): IssueSortKey => ({ property, descending });
  switch (sortType) {
    case "oldest":
      return [k("created_unix", false), k("id", false)];
    case "recentupdate":
      return [k("updated_unix", true), k("created_unix", true), k("id", true)];
    case "recentclose":
      return [k("closed_unix", true), k("created_unix", true), k("id", true)];
    case "leastupdate":
      return [k("updated_unix", false), k("created_unix", false), k("id", false)];
    case "mostcomment":
      return [k("num_comments", true), k("created_unix", true), k("id", true)];
    case "leastcomment":
      return [k("num_comments", false), k("created_unix", true), k("id", true)];
    case "priority":
      return [k("priority", true), k("created_unix", true), k("id", true)];
    case "nearduedate":
    case "farduedate":
    case "priorityrepo":
      throw new GiteaError(`sort "${sortType}" is ORDER BY CASE … (see the GAP cases)`);
    default:
      if (sortType.startsWith("scope-")) throw new GiteaError(`sort "${sortType}" is ORDER BY a correlated subquery (see the GAP cases)`);
      return [k("created_unix", true), k("id", true)];
  }
}

/** issues_model.Issues — conditions, sorts, LIMIT/OFFSET (applyLimit: page is 1-based). */
export async function findIssues(m: GiteaModels, opts: IssuesOptions): Promise<IssueRow[]> {
  let query = m.issues.all().filter(await issueConditions(m, opts));
  for (const key of issueSortKeys(opts.sortType)) query = query.sort(key.property, key.descending);
  if (opts.pageSize) {
    const start = Math.max(0, ((opts.page ?? 1) - 1) * opts.pageSize);
    query = query.slice(start, start + opts.pageSize);
  }
  return query.list();
}

/** issues_model.GetIssueStats — open/closed counts under the same conditions. */
export async function getIssueStats(m: GiteaModels, opts: IssuesOptions): Promise<{ open: number; closed: number }> {
  const base = await issueConditions(m, opts, false);
  return {
    open: await m.issues.all().filter(and(base, eq("is_closed", false))).count(),
    closed: await m.issues.all().filter(and(base, eq("is_closed", true))).count()
  };
}

/** issues_model.CountIssuesByRepo — `GROUP BY issue.repo_id`. Keys through Number() (wordpress-6: "2" on Postgres). */
export async function countIssuesByRepo(m: GiteaModels, opts: IssuesOptions): Promise<Record<number, number>> {
  const groups = await m.issues.all().filter(await issueConditions(m, opts)).groupBy("repo_id", (a) => ({ n: a.count() }));
  return Object.fromEntries(groups.map((g) => [Number(g.key), g.n]));
}

/** issues_model.FindIssuesSuggestionByKeyword — `LOWER(name) LIKE %kw%`, `ORDER BY updated_unix DESC, index DESC`. */
export async function findIssuesSuggestionByKeyword(m: GiteaModels, repoId: number, keyword: string, isPull: boolean | undefined, excludedId: number, pageSize: number): Promise<IssueRow[]> {
  const conds: Expression[] = [eq("repo_id", repoId), includesText("name", keyword, { caseInsensitive: true })];
  if (isPull !== undefined) conds.push(eq("is_pull", isPull));
  if (excludedId > 0) conds.push(neq("id", excludedId));
  return m.issues.all().filter(and(...conds)).sort("updated_unix", true).sort("index", true).slice(0, pageSize).list();
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// pull requests (models/issues/pull.go, pull_list.go) — a pull_request row per is_pull issue
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * issues_model.PullRequests — listPullRequestStatement (`pull_request.base_repo_id = ? [AND base_branch = ?]
 * INNER JOIN issue … [AND issue.is_closed = ?] [INNER JOIN issue_label … IN (labels)] [milestone] [poster]`),
 * Count, then applySorts (on ISSUE columns) + pagination. ORDER BY a joined table's column is not expressible,
 * but the join is 1:1 and the PR's issue always lives in the base repo, so the list is driven from the issue
 * side (`repo_id = base, is_pull = true`, sorted and paged there) and the pull rows are loaded by `issue_id`.
 * The base-branch filter and the label join become semi-joins (Gitea's label join is "any of", not "all of").
 */
export async function listPullRequests(m: GiteaModels, baseRepoId: number, opts: { isClosed?: boolean; labels?: number[]; milestoneId?: number; posterId?: number; baseBranch?: string; sortType?: string; page?: number; pageSize?: number }) {
  const conds: Expression[] = [eq("repo_id", baseRepoId), eq("is_pull", true)];
  if (opts.isClosed !== undefined) conds.push(eq("is_closed", opts.isClosed));
  if (opts.milestoneId) conds.push(eq("milestone_id", opts.milestoneId));
  if (opts.posterId) conds.push(eq("poster_id", opts.posterId));
  if (opts.labels?.length) conds.push(inList("id", await m.issueLabels.all().filter(inList("label_id", opts.labels)).distinct("issue_id")));
  if (opts.baseBranch) {
    conds.push(inList("id", await m.pulls.all().filter(and(eq("base_repo_id", baseRepoId), eq("base_branch", opts.baseBranch))).distinct("issue_id")));
  }
  let query = m.issues.all().filter(and(...conds));
  const total = await query.count();
  for (const key of issueSortKeys(opts.sortType)) query = query.sort(key.property, key.descending);
  const page = Math.max(1, opts.page ?? 1);
  if (opts.pageSize) query = query.slice((page - 1) * opts.pageSize, page * opts.pageSize);
  const issues = await query.list();
  const pulls = await m.pulls.all().filter(inList("issue_id", issues.map((i) => i.id))).list();
  const byIssue = new Map(pulls.map((p) => [p.issue_id, p]));
  return { pulls: issues.map((i) => byIssue.get(i.id)!), total };
}

/**
 * issues_model.GetUnmergedPullRequest — `head_repo_id = ? AND head_branch = ? AND base_repo_id = ? AND base_branch
 * = ? AND has_merged = false AND flow = ? AND issue.is_closed = false` (INNER JOIN issue): the pull-side filter,
 * then the open-issue check through `issue_id`.
 */
export async function getUnmergedPullRequest(m: GiteaModels, headRepoId: number, baseRepoId: number, headBranch: string, baseBranch: string, flow = 0) {
  const candidates = await m.pulls
    .all()
    .filter(and(eq("head_repo_id", headRepoId), eq("head_branch", headBranch), eq("base_repo_id", baseRepoId), eq("base_branch", baseBranch), eq("has_merged", false), eq("flow", flow)))
    .list();
  const open = await m.issues.all().filter(and(inList("id", candidates.map((p) => p.issue_id)), eq("is_closed", false))).distinct("id");
  return candidates.find((p) => open.includes(p.issue_id)) ?? null;
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// labels (models/issues/label.go, issue_label.go)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/** issues_model.GetLabelsByRepoID / GetLabelsByOrgID with the column sorts (the `num_issues - num_closed_issues` ones are a GAP case). */
export async function getLabels(m: GiteaModels, owner: { repoId?: number; orgId?: number }, sortType = ""): Promise<LabelRow[]> {
  let query = m.labels.all().filter(owner.repoId ? eq("repo_id", owner.repoId) : eq("org_id", owner.orgId!));
  if (sortType === "leastissues" || sortType === "mostissues") throw new GiteaError("ORDER BY num_issues - num_closed_issues (see the GAP case)");
  query = sortType === "reversealphabetically" ? query.sort("name", true) : query.sort("name");
  return query.sort("id").list();
}

/** issues_model.GetLabelsByIssueID — `label LEFT JOIN issue_label … WHERE issue_id = ? ORDER BY label.name`. */
export async function getLabelsByIssueID(m: GiteaModels, issueId: number): Promise<LabelRow[]> {
  const labelIds = (await m.issueLabels.all().filter(eq("issue_id", issueId)).list()).map((r) => r.label_id);
  return m.labels.all().filter(inList("id", labelIds)).sort("name").sort("id").list();
}

/** issues_model.IssueList.LoadLabels — one query over issue_label for the page, one over label, stitched by issue. */
export async function loadLabelsForIssues(m: GiteaModels, issueIds: number[]): Promise<Record<number, string[]>> {
  const links = await m.issueLabels.all().filter(inList("issue_id", issueIds)).list();
  const labels = await m.labels.all().filter(inList("id", [...new Set(links.map((l) => l.label_id))])).sort("name").sort("id").list();
  const out: Record<number, string[]> = Object.fromEntries(issueIds.map((id) => [id, []]));
  for (const label of labels) for (const link of links) if (link.label_id === label.id) out[link.issue_id]!.push(label.name);
  return out;
}

/**
 * issues_model.NewIssueLabel: skip if already linked (HasIssueLabel); refuse labels of another repo/org; drop the
 * other labels of the same exclusive scope (RemoveDuplicateExclusiveIssueLabels → deleteIssueLabel: delete the
 * link, a Label comment without content, updateLabelCols); then insert the link, a Label comment "1", and
 * updateLabelCols — in one transaction.
 */
export async function newIssueLabel(orm: RepositoryManager, m: GiteaModels, issueId: number, labelId: number, doerId: number, now: number): Promise<"added" | "exists" | "invalid"> {
  return orm.transaction(async (scope) => {
    const t = scoped(scope);
    const issue = (await t.issues.get(String(issueId)))!;
    const label = (await t.labels.get(String(labelId)))!;
    const links = await t.issueLabels.all().filter(eq("issue_id", issueId)).list();
    if (links.some((l) => l.label_id === labelId)) return "exists";
    const repo = (await t.repos.get(String(issue.repo_id)))!;
    if (issue.repo_id !== label.repo_id && repo.owner_id !== label.org_id) return "invalid";

    const nextComment = await idAllocator(t.comments);
    const scope_ = exclusiveScope(label);
    if (scope_) {
      const current = await t.labels.all().filter(inList("id", links.map((l) => l.label_id))).list();
      for (const other of current.filter((l) => l.id !== label.id && exclusiveScope(l) === scope_)) {
        for (const link of links.filter((l) => l.label_id === other.id)) t.issueLabels.remove(link);
        await addComment(t, nextComment, issue, { type: CommentType.Label, poster_id: doerId, label_id: other.id, content: "" }, now);
        await recountLabel(t, other, { issueId, linked: false, closed: issue.is_closed });
      }
    }
    const linkId = (await idAllocator(t.issueLabels))();
    t.issueLabels.save(t.issueLabels.createInstance({ uuid: String(linkId), id: linkId, issue_id: issueId, label_id: labelId }));
    await addComment(t, nextComment, issue, { type: CommentType.Label, poster_id: doerId, label_id: labelId, content: "1" }, now);
    await recountLabel(t, label, { issueId, linked: true, closed: issue.is_closed });
    return "added";
  });
}

/**
 * issues_model.deleteLabel — `DELETE FROM label WHERE id = ? AND <owner>`, `DELETE FROM issue_label WHERE label_id = ?`,
 * and `DELETE FROM comment WHERE label_id = ?`, in one transaction. No delete-by-filter: each matching row is
 * loaded and `remove()`d (queued in the transaction).
 */
export async function deleteLabel(orm: RepositoryManager, m: GiteaModels, owner: { repoId?: number; orgId?: number }, labelId: number): Promise<number> {
  return orm.transaction(async (scope) => {
    const t = scoped(scope);
    const [label] = await t.labels.all().filter(and(eq("id", labelId), owner.repoId ? eq("repo_id", owner.repoId) : eq("org_id", owner.orgId!))).list();
    if (!label) return 0;
    t.labels.remove(label);
    const links = await t.issueLabels.all().filter(eq("label_id", labelId)).list();
    for (const link of links) t.issueLabels.remove(link);
    const comments = await t.comments.all().filter(eq("label_id", labelId)).list();
    for (const comment of comments) t.comments.remove(comment);
    return 1 + links.length + comments.length;
  });
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// milestones (models/issues/milestone.go, milestone_list.go)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * issues_model.UpdateMilestoneCounters, outside a transaction: `num_issues = (SELECT count(*) …)`,
 * `num_closed_issues = (SELECT count(*) … AND is_closed)`, then `completeness = CASE WHEN is_closed AND
 * num_issues = 0 THEN 100 ELSE 100*num_closed_issues/(CASE WHEN num_issues > 0 THEN num_issues ELSE 1 END) END`
 * — INTEGER division. The counts are two count() queries; completeness is computed in JS and written as a
 * literal (the value-expression form stores 66.67 / rounds to 67 / throws, depending on the engine: gitea-2).
 */
export async function updateMilestoneCounters(m: GiteaModels, milestoneId: number): Promise<MilestoneRow> {
  const numIssues = await m.issues.all().filter(eq("milestone_id", milestoneId)).count();
  const numClosed = await m.issues.all().filter(and(eq("milestone_id", milestoneId), eq("is_closed", true))).count();
  const milestone = (await m.milestones.get(String(milestoneId)))!;
  return (await m.milestones.patch(String(milestoneId), {
    num_issues: numIssues,
    num_closed_issues: numClosed,
    completeness: completeness(numIssues, numClosed, milestone.is_closed)
  }))!;
}

export interface FindMilestoneOptions {
  repoId?: number;
  repoIds?: number[];
  isClosed?: boolean;
  name?: string;
  sortType?: string;
  page?: number;
  pageSize?: number;
}

function milestoneConditions(opts: FindMilestoneOptions): Expression {
  const conds: Expression[] = [];
  if (opts.repoId) conds.push(eq("repo_id", opts.repoId));
  if (opts.isClosed !== undefined) conds.push(eq("is_closed", opts.isClosed));
  if (opts.repoIds?.length) conds.push(inList("repo_id", opts.repoIds));
  if (opts.name) conds.push(includesText("name", opts.name, { caseInsensitive: true })); // db.BuildCaseInsensitiveLike
  return conds.length ? and(...conds) : all();
}

/** db.Find[Milestone] with FindMilestoneOptions.ToOrders (+ `id` as a final tie-break the Go code leaves to the DB). */
export async function findMilestones(m: GiteaModels, opts: FindMilestoneOptions): Promise<MilestoneRow[]> {
  let query = m.milestones.all().filter(milestoneConditions(opts));
  switch (opts.sortType) {
    case "furthestduedate":
      query = query.sort("deadline_unix", true);
      break;
    case "leastcomplete":
      query = query.sort("completeness");
      break;
    case "mostcomplete":
      query = query.sort("completeness", true);
      break;
    case "leastissues":
      query = query.sort("num_issues");
      break;
    case "mostissues":
      query = query.sort("num_issues", true);
      break;
    case "id":
      query = query.sort("id");
      break;
    case "name":
      query = query.sort("name", true);
      break;
    default:
      query = query.sort("deadline_unix").sort("name");
  }
  query = query.sort("id");
  if (opts.pageSize) query = query.slice(((opts.page ?? 1) - 1) * opts.pageSize, (opts.page ?? 1) * opts.pageSize);
  return query.list();
}

/** issues_model.GetMilestonesStatsByRepoCondAndKw — `is_closed = ? AND UPPER(name) LIKE ?` counted twice. */
export async function milestoneStats(m: GiteaModels, repoIds: number[], keyword: string): Promise<{ open: number; closed: number }> {
  const base = milestoneConditions({ repoIds, name: keyword });
  return {
    open: await m.milestones.all().filter(and(base, eq("is_closed", false))).count(),
    closed: await m.milestones.all().filter(and(base, eq("is_closed", true))).count()
  };
}

/**
 * issues_model.ChangeMilestoneStatusByRepoIDAndID → changeMilestoneStatus: the guarded `UPDATE milestone SET
 * is_closed, closed_date_unix WHERE id AND repo_id AND is_closed = !isClosed` (count < 1 → no-op), then
 * UpdateMilestoneCounters and updateRepoMilestoneNum (`num_milestones = (SELECT count(*) …)`,
 * `num_closed_milestones = (SELECT count(*) … AND is_closed)`), in one transaction.
 */
export async function changeMilestoneStatus(orm: RepositoryManager, m: GiteaModels, repoId: number, milestoneId: number, isClosed: boolean, now: number): Promise<boolean> {
  return orm.transaction(async (scope) => {
    const t = scoped(scope);
    const [milestone] = await t.milestones.all().filter(and(eq("id", milestoneId), eq("repo_id", repoId), eq("is_closed", !isClosed))).list();
    if (!milestone) return false;
    milestone.is_closed = isClosed;
    if (isClosed) milestone.closed_date_unix = now;
    milestone.completeness = completeness(milestone.num_issues, milestone.num_closed_issues, isClosed);
    t.milestones.save(milestone);
    const repo = (await t.repos.get(String(repoId)))!;
    const others = and(eq("repo_id", repoId), neq("id", milestoneId));
    repo.num_milestones = (await t.milestones.all().filter(others).count()) + 1;
    repo.num_closed_milestones = (await t.milestones.all().filter(and(others, eq("is_closed", true))).count()) + (isClosed ? 1 : 0);
    t.repos.save(repo);
    return true;
  });
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// comments (models/issues/comment.go)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

export interface FindCommentsOptions {
  issueId?: number;
  issueIds?: number[];
  since?: number;
  before?: number;
  type?: number;
  excludeTypes?: number[];
  invalidated?: boolean;
  page?: number;
  pageSize?: number;
}

/** issues_model.FindComments — FindCommentsOptions.ToConds, `ORDER BY created_unix, id`, paginated. */
export async function findComments(m: GiteaModels, opts: FindCommentsOptions): Promise<CommentRow[]> {
  const conds: Expression[] = [];
  if (opts.issueId) conds.push(eq("issue_id", opts.issueId));
  else if (opts.issueIds?.length) conds.push(inList("issue_id", opts.issueIds));
  if (opts.since) conds.push(gte("updated_unix", opts.since));
  if (opts.before) conds.push(lte("updated_unix", opts.before));
  if (opts.type !== undefined) conds.push(eq("type", opts.type));
  if (opts.excludeTypes?.length) conds.push(notInList("type", opts.excludeTypes));
  if (opts.invalidated !== undefined) conds.push(eq("invalidated", opts.invalidated));
  let query = m.comments.all().filter(conds.length ? and(...conds) : all()).sort("created_unix").sort("id");
  if (opts.pageSize) query = query.slice(((opts.page ?? 1) - 1) * opts.pageSize, (opts.page ?? 1) * opts.pageSize);
  return query.list();
}

/** issues_model.UpdateIssueNumComments — `UPDATE issue SET num_comments = (SELECT COUNT(*) … type IN (0, 22))`. */
export async function updateIssueNumComments(m: GiteaModels, issueId: number): Promise<number> {
  const n = await m.comments.all().filter(and(eq("issue_id", issueId), inList("type", CONVERSATION_COMMENT_TYPES))).count();
  await m.issues.patch(String(issueId), { num_comments: n });
  return n;
}

/** issues_model.UpdateComment — `UPDATE … WHERE id = ? AND content_version = ?`; 0 rows → ErrCommentAlreadyChanged. */
export async function updateComment(m: GiteaModels, commentId: number, content: string, contentVersion: number, now: number): Promise<CommentRow> {
  const updated = await m.comments.patch(String(commentId), { content, content_version: contentVersion + 1, updated_unix: now }, { where: eq("content_version", contentVersion) });
  if (!updated) throw new GiteaError("ErrCommentAlreadyChanged");
  return updated;
}

/** issues_model.GetParticipantsIDsByIssueID — `DISTINCT poster_id … type IN (Comment, Code, Review)`. */
export async function getParticipantsIDsByIssueID(m: GiteaModels, issueId: number): Promise<number[]> {
  const ids = await m.comments.all().filter(and(eq("issue_id", issueId), inList("type", [CommentType.Comment, CommentType.Code, CommentType.Review]))).distinct("poster_id");
  return [...ids].sort((a, b) => a - b);
}

/** issues_model.DeleteComment — delete it, recount num_comments if it counted, delete its reactions (one tx). */
export async function deleteComment(orm: RepositoryManager, m: GiteaModels, commentId: number): Promise<void> {
  await orm.transaction(async (scope) => {
    const t = scoped(scope);
    const comment = (await t.comments.get(String(commentId)))!;
    t.comments.remove(comment);
    if ((CONVERSATION_COMMENT_TYPES as number[]).includes(comment.type)) {
      const issue = (await t.issues.get(String(comment.issue_id)))!;
      issue.num_comments = await t.comments.all().filter(and(eq("issue_id", comment.issue_id), inList("type", CONVERSATION_COMMENT_TYPES), neq("id", commentId))).count();
      t.issues.save(issue);
    }
    for (const reaction of await t.reactions.all().filter(eq("comment_id", commentId)).list()) t.reactions.remove(reaction);
  });
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// reactions (models/issues/reaction.go)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * issues_model.CreateReaction — `db.Insert`; when the UNIQUE(user, issue, comment, release, original_author_id,
 * original_author, type) key refuses it, `Get` the existing row by those columns → ErrReactionAlreadyExist.
 */
export async function createReaction(m: GiteaModels, opts: { type: string; doerId: number; issueId: number; commentId?: number }, now: number): Promise<{ reaction: ReactionRow; existed: boolean }> {
  if (!ALLOWED_REACTIONS.includes(opts.type)) throw new GiteaError(`ErrForbiddenIssueReaction: ${opts.type}`);
  const key = { user_id: opts.doerId, issue_id: opts.issueId, comment_id: opts.commentId ?? 0, release_id: 0, original_author_id: 0, original_author: "", type: opts.type };
  const id = (await idAllocator(m.reactions))();
  // `create()` (insert-only) would be the literal port, but it exists only on the in-memory and SQLite backends
  // (README "Insert-only writes"); a fresh uuid + `save()` is an insert everywhere, and the UNIQUE key refuses
  // the duplicate (the error class differs per engine, so any refusal is followed by the lookup).
  try {
    const instance = m.reactions.createInstance({ ...key, uuid: String(id), id, created_unix: now });
    m.reactions.save(instance);
    await m.reactions.persist();
    return { reaction: instance, existed: false };
  } catch (error) {
    const [existing] = await m.reactions.all().filter(and(...Object.entries(key).map(([k, v]) => eq(k, v)))).list();
    if (!existing) throw error;
    return { reaction: existing, existed: true };
  }
}

/** issues_model.FindReactions — conditions, `type IN (allowed)`, `ORDER BY issue_id, comment_id, created_unix, id`, FindAndCount. */
export async function findReactions(m: GiteaModels, opts: { issueIdOnly?: number; issueIdWithComments?: number; commentId?: number; userId?: number; page?: number; pageSize?: number }): Promise<{ rows: ReactionRow[]; total: number }> {
  const conds: Expression[] = [];
  if (opts.issueIdOnly) conds.push(eq("issue_id", opts.issueIdOnly), eq("comment_id", 0));
  if (opts.issueIdWithComments) conds.push(eq("issue_id", opts.issueIdWithComments));
  if (opts.commentId) conds.push(eq("comment_id", opts.commentId));
  if (opts.userId) conds.push(eq("user_id", opts.userId), eq("original_author_id", 0));
  if (!conds.length) throw new GiteaError("FindReactionsOptions.toConds: no conditions specified");
  const base = m.reactions.all().filter(and(...conds, inList("type", ALLOWED_REACTIONS)));
  let query = base.sort("issue_id").sort("comment_id").sort("created_unix").sort("id");
  if (opts.pageSize) query = query.slice(((opts.page ?? 1) - 1) * opts.pageSize, (opts.page ?? 1) * opts.pageSize);
  return { rows: await query.list(), total: await base.count() };
}

/** issues_model.DeleteIssueReaction — `DELETE … WHERE issue_id = ? AND comment_id = 0 AND user_id = ? AND original_author_id = 0 AND type = ?`. */
export async function deleteIssueReaction(m: GiteaModels, doerId: number, issueId: number, type: string): Promise<number> {
  const rows = await m.reactions.all().filter(and(eq("issue_id", issueId), eq("comment_id", 0), eq("user_id", doerId), eq("original_author_id", 0), eq("type", type))).list();
  for (const row of rows) m.reactions.remove(row);
  await m.reactions.persist();
  return rows.length;
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// tracked time (models/issues/tracked_time.go)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

export interface FindTrackedTimesOptions {
  issueId?: number;
  userId?: number;
  repositoryId?: number;
  milestoneId?: number;
  createdAfterUnix?: number;
  createdBeforeUnix?: number;
}

/** FindTrackedTimesOptions.ToConds (+ToJoins: `INNER JOIN issue` for repo/milestone → a semi-join on issue ids). */
export async function trackedTimeConditions(m: GiteaModels, opts: FindTrackedTimesOptions): Promise<Expression> {
  const conds: Expression[] = [eq("deleted", false)];
  if (opts.issueId) conds.push(eq("issue_id", opts.issueId));
  if (opts.userId) conds.push(eq("user_id", opts.userId));
  if (opts.repositoryId || opts.milestoneId) {
    const issueConds: Expression[] = [];
    if (opts.repositoryId) issueConds.push(eq("repo_id", opts.repositoryId));
    if (opts.milestoneId) issueConds.push(eq("milestone_id", opts.milestoneId));
    conds.push(inList("issue_id", await m.issues.all().filter(and(...issueConds)).distinct("id")));
  }
  if (opts.createdAfterUnix) conds.push(gte("created_unix", opts.createdAfterUnix));
  if (opts.createdBeforeUnix) conds.push(lte("created_unix", opts.createdBeforeUnix));
  return and(...conds);
}

/** issues_model.GetTrackedSeconds — `SUM(time)` over the conditions. */
export async function getTrackedSeconds(m: GiteaModels, opts: FindTrackedTimesOptions): Promise<number> {
  const { seconds } = await m.trackedTimes.all().filter(await trackedTimeConditions(m, opts)).aggregate((a) => ({ seconds: a.sum("time") }));
  return seconds;
}

/**
 * issues_model.deleteTimes — `UPDATE tracked_time SET deleted = true WHERE <conds>`. The natural port is
 * `patchWhere(conds, { deleted: true })`, which throws on SQLite (a boolean patch value: gitea-6). Ported as a
 * load + save per row.
 */
export async function deleteTimes(m: GiteaModels, opts: FindTrackedTimesOptions): Promise<number> {
  const removed = await getTrackedSeconds(m, opts);
  if (removed === 0) return 0;
  for (const row of await m.trackedTimes.all().filter(await trackedTimeConditions(m, opts)).list()) m.trackedTimes.save({ ...row, deleted: true });
  await m.trackedTimes.persist();
  return removed;
}

/**
 * issues_model.MilestoneList.LoadTotalTrackedTimes — `issue JOIN milestone LEFT JOIN tracked_time … GROUP BY
 * milestone_id`: the issues of those milestones, then `GROUP BY issue_id` over live tracked time, folded per
 * milestone in JS (the grouping key lives on the other table).
 */
export async function milestoneTotalTrackedTimes(m: GiteaModels, milestoneIds: number[]): Promise<Record<number, number>> {
  const issues = await m.issues.all().filter(inList("milestone_id", milestoneIds)).list();
  const milestoneOf = new Map(issues.map((i) => [i.id, i.milestone_id]));
  const perIssue = await m.trackedTimes.all().filter(and(eq("deleted", false), inList("issue_id", issues.map((i) => i.id)))).groupBy("issue_id", (a) => ({ time: a.sum("time") }));
  const out: Record<number, number> = Object.fromEntries(milestoneIds.map((id) => [id, 0]));
  for (const g of perIssue) out[milestoneOf.get(Number(g.key))!]! += g.time;
  return out;
}

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// activity heatmap (models/activities/user_heatmap.go)
// ═════════════════════════════════════════════════════════════════════════════════════════════════

/**
 * activities.getUserHeatmapData — `SELECT created_unix / 900 * 900 AS timestamp, count(user_id) … WHERE <cond>
 * AND created_unix > now - 373 days GROUP BY timestamp ORDER BY timestamp` (MySQL: `DIV`). Integer division has
 * no portable value expression that runs everywhere (the `sub(x, mod(x, 900))` form fails on pg-mem and comes
 * back as strings on Postgres/MySQL — GAP case), so this groups by the exact second (pushed down) and folds the
 * groups into 15-minute buckets in JS.
 */
export async function getUserHeatmapData(m: GiteaModels, userId: number, now: number): Promise<Array<{ timestamp: number; contributions: number }>> {
  const groups = await m.actions
    .all()
    .filter(and(eq("user_id", userId), eq("act_user_id", userId), gt("created_unix", now - (366 + 7) * 86_400)))
    .groupBy("created_unix", (a) => ({ n: a.count() }));
  const buckets = new Map<number, number>();
  for (const g of groups) {
    const ts = Number(g.key);
    const bucket = ts - (ts % 900);
    buckets.set(bucket, (buckets.get(bucket) ?? 0) + g.n);
  }
  return [...buckets].map(([timestamp, contributions]) => ({ timestamp, contributions })).sort((a, b) => a.timestamp - b.timestamp);
}

/** Label "not archived": `archived_unix IS NULL OR archived_unix = 0` (Label.IsArchived is `!ArchivedUnix.IsZero()`). */
export const labelNotArchived = (): Expression => or(isNull("archived_unix"), eq("archived_unix", 0));
