/**
 * Gitea's queries, replayed on every engine (reference, SQLite, IndexedDB, pg-mem, Postgres, MySQL 8, Mongo).
 * Each case ports a real code path from go-gitea/gitea (the Go function is named in its title and comment)
 * against the models in models.ts, the instance in seed.ts and the ported functions in services.ts, and is
 * labelled like docs/QUERY_SURFACE.md:
 *
 * - SUPPORTED — expressible with the public API; `onEveryEngine` holds every engine to the reference, and the
 *   scenario also asserts the answer Gitea itself gives for the seed.
 * - GAP — not expressible (or only with a workaround). The test pins the workaround that DOES work, so the
 *   fixture still exercises the library, and the comment says what is missing and what it costs.
 *
 * Bugs found while porting live in bugs.test.ts as `it.fails` (gitea-N); where the natural port hit one, the
 * comment here names it and the case uses the formulation that works.
 */
import { describe, expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { and, or, not, eq, neq, gt, inList, isNull, isNotNull, size, contains } from "../../expressions/builders.ts";
import { inc } from "../../repository/patch.ts";
import { useEngines, onEveryEngine } from "../../testing/engines.testutil.ts";
import { defineGiteaModels, exclusiveScope, Access, CommentType, Unit, UserType, Visible, type GiteaModels, type IssueRow, type MilestoneRow } from "./models.ts";
import { seedGitea, NOW, DAY, HOUR, completeness } from "./seed.ts";
import {
  GiteaError,
  anyRepoUnitMaxAccess,
  changeIssueStatus,
  changeMilestoneStatus,
  countIssuesByRepo,
  createOrganization,
  createReaction,
  deleteComment,
  deleteIssueReaction,
  deleteLabel,
  deleteTimes,
  findComments,
  findIssues,
  findIssuesSuggestionByKeyword,
  findMilestones,
  findOrgs,
  findReactions,
  getIssueByIndex,
  getIssueStats,
  getLabels,
  getLabelsByIssueID,
  getOrgsCanCreateRepoByUserID,
  getParticipantsIDsByIssueID,
  getRepositoryByOwnerAndName,
  getSettings,
  getTrackedSeconds,
  getUnmergedPullRequest,
  getUserByName,
  getUserHeatmapData,
  idAllocator,
  isUserExist,
  issueConditions,
  issueSortKeys,
  labelNotArchived,
  listPullRequests,
  loadLabelsForIssues,
  milestoneStats,
  milestoneTotalTrackedTimes,
  newIssue,
  newIssueLabel,
  scoped,
  setMerged,
  setUserSetting,
  teamUnitAccessMode,
  updateComment,
  updateIssueNumComments,
  updateMilestoneCounters
} from "./services.ts";

const engines = useEngines("gt_");

/** A seeded Gitea on `backend`. */
async function site(backend: Backend): Promise<{ orm: RepositoryManager; m: GiteaModels }> {
  const orm = new RepositoryManager({ backend });
  const m = defineGiteaModels(orm);
  // Settle provisioning before seeding, so a failed index build shows up here (every engine's writes wait
  // for their model's indexes anyway; Mongo's didn't before redmine-4 was fixed).
  await orm.ready();
  await seedGitea(m);
  return { orm, m };
}

/** A second process over the same store (fresh identity map) — reads back what was really persisted. */
function reopen(backend: Backend): GiteaModels {
  return defineGiteaModels(new RepositoryManager({ backend }));
}

const ids = (rows: Array<{ id: number }>): number[] => rows.map((r) => r.id);

/** Did the store refuse this write? (The error class differs per engine: UniqueConstraintError on the reference/SQLite only.) */
async function refused(write: () => Promise<unknown>): Promise<boolean> {
  try {
    await write();
    return false;
  } catch {
    return true;
  }
}

describe("gitea", () => {
  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // users and organizations — one table, `type` discriminator, lower_name identity
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — user_model.getUserByNameWithTypes / GetIndividualUserByName / IsUserExist and the
  // case-insensitive UNIQUE(lower_name): Gitea maintains `lower_name` itself (strings.ToLower) and looks every
  // name up through it, so case-insensitive identity needs no collation from the store — only a unique index.
  // Users, organizations and bots share the table; the type filter is an explicit `IN`.
  onEveryEngine(engines, "users/orgs in one table: GetUserByName with types, IsUserExist, UNIQUE(lower_name)", async (backend) => {
    const { m } = await site(backend);
    const byName = async (name: string, ...types: number[]) => (await getUserByName(m, name, ...types))?.id ?? null;
    const lookups = {
      alice: await byName("ALICE"),
      orgAsIndividual: await byName("go-gitea", UserType.Individual),
      org: await byName("GO-GITEA", UserType.Organization),
      bot: await byName("Renovate", UserType.Individual, UserType.Bot),
      missing: await byName("nobody")
    };
    expect(lookups).toEqual({ alice: 2, orgAsIndividual: null, org: 5, bot: 7, missing: null });

    const exists = [await isUserExist(m, 0, "BOB"), await isUserExist(m, 3, "bob"), await isUserExist(m, 0, "nobody"), await isUserExist(m, 0, "")];
    expect(exists).toEqual([true, false, false, false]);

    // "alice" differs from "Alice" by case only: UNIQUE(name) lets it through, UNIQUE(lower_name) refuses it.
    const dup = await refused(async () => {
      m.users.save(m.users.createInstance({ uuid: "50", id: 50, name: "alice", lower_name: "alice" }));
      await m.users.persist();
    });
    m.users.save(m.users.createInstance({ uuid: "51", id: 51, name: "Alicia", lower_name: "alicia", full_name: "Alicia Ñandú" }));
    await m.users.persist();
    const fresh = reopen(backend);
    const people = await fresh.users.all().filter(eq("type", UserType.Individual)).sort("id").list();
    expect(dup).toBe(true);
    return { lookups, exists, dup, people: people.map((u) => [u.id, u.lower_name, u.full_name]) };
  });

  // SUPPORTED — organization.CreateOrganization (the org row, the creator's org_user, the Owners team with every
  // unit, the team_user — one db.WithTx), FindOrgOptions (`type = org AND id IN (SELECT org_id FROM org_user …)
  // AND visibility <= ? ORDER BY lower_name`) and GetOrgsCanCreateRepoByUserID (team_user ⋈ team with
  // `authorize = owner OR can_create_org_repo`). The IN-subqueries become semi-join queries.
  onEveryEngine(engines, "organizations: CreateOrganization (tx), FindOrgOptions, GetOrgsCanCreateRepoByUserID", async (backend) => {
    const { orm, m } = await site(backend);
    const carol = (await m.users.get("4"))!;
    const orgId = await createOrganization(orm, m, { name: "Tea-Lovers", full_name: "Tea Lovers ☕" }, carol, NOW);
    const duplicate = await createOrganization(orm, m, { name: "ACME" }, carol, NOW).then(
      () => "created",
      (e: Error) => e.message
    );

    const f = reopen(backend);
    const org = (await f.users.get(String(orgId)))!;
    const owners = (await f.teams.all().filter(eq("org_id", orgId)).list())[0]!;
    const units = await f.teamUnits.all().filter(eq("team_id", owners.id)).sort("type").list();
    const orgsOf = async (userId: number | undefined, includeVisibility: number) => ids(await findOrgs(f, { userId, includeVisibility }));
    const result = {
      org: [org.id, org.lower_name, org.type, org.num_teams, org.num_members],
      owners: [owners.name, owners.authorize, owners.includes_all_repositories, owners.visibility],
      units: units.map((u) => [u.type, u.access_mode]),
      memberships: (await f.teamUsers.all().filter(eq("uid", 4)).list()).map((tu) => tu.team_id).sort((a, b) => a - b),
      duplicate,
      // alice viewing herself (private) / anonymous viewing alice (public memberships, public orgs only)
      aliceSelf: await orgsOf(2, Visible.Private),
      alicePublic: await orgsOf(2, Visible.Public),
      bobLimited: await orgsOf(3, Visible.Limited),
      carolSelf: await orgsOf(4, Visible.Private),
      explorePublic: await orgsOf(undefined, Visible.Public),
      exploreSignedIn: await orgsOf(undefined, Visible.Limited),
      canCreateCarol: ids(await getOrgsCanCreateRepoByUserID(f, 4)),
      canCreateBob: ids(await getOrgsCanCreateRepoByUserID(f, 3))
    };
    expect(result).toMatchObject({
      duplicate: "ErrUserAlreadyExist: ACME",
      aliceSelf: [6, 5],
      alicePublic: [5],
      bobLimited: [8],
      carolSelf: [5, orgId],
      explorePublic: [5, orgId],
      exploreSignedIn: [5, 8, orgId],
      canCreateCarol: [5, orgId],
      canCreateBob: [8]
    });
    expect(result.units).toHaveLength(10);
    return result;
  });

  // SUPPORTED — organization.Team.UnitAccessModeEx (max(unit grant, team authorize), capped at the unit's
  // MaxPerm: Admin, Read for external wiki/tracker) and TeamList.AnyRepoUnitMaxAccess over a user's teams in an
  // org (Owners short-circuits to Owner). UNIQUE(team_id, type) on team_unit.
  onEveryEngine(engines, "team units: UnitAccessModeEx, AnyRepoUnitMaxAccess, UNIQUE(team_id, type)", async (backend) => {
    const { m } = await site(backend);
    const team = async (id: number) => (await m.teams.get(String(id)))!;
    const modes: Record<string, unknown> = {};
    for (const [name, teamId] of [["owners", 1], ["developers", 2], ["triage", 3]] as const) {
      const t = await team(teamId);
      modes[name] = await Promise.all([Unit.Code, Unit.Issues, Unit.Releases, Unit.ExternalWiki, Unit.ExternalTracker].map(async (u) => {
        const { mode, exist } = await teamUnitAccessMode(m, t, u);
        return `${mode}${exist ? "" : "?"}`;
      }));
    }
    const anyMax = {
      carolCode: await anyRepoUnitMaxAccess(m, 5, 4, Unit.Code),
      carolIssues: await anyRepoUnitMaxAccess(m, 5, 4, Unit.Issues),
      carolExtWiki: await anyRepoUnitMaxAccess(m, 5, 4, Unit.ExternalWiki),
      aliceCode: await anyRepoUnitMaxAccess(m, 5, 2, Unit.Code),
      bobInAcme: await anyRepoUnitMaxAccess(m, 6, 3, Unit.Code)
    };
    const dup = await refused(async () => {
      m.teamUnits.save(m.teamUnits.createInstance({ uuid: "900", id: 900, org_id: 5, team_id: 2, type: Unit.Code, access_mode: Access.Read }));
      await m.teamUnits.persist();
    });
    expect(modes).toEqual({ owners: ["3", "3", "3", "1", "1"], developers: ["2", "2", "0?", "0?", "0?"], triage: ["1", "2", "0?", "1", "0?"] });
    expect(anyMax).toEqual({ carolCode: Access.Write, carolIssues: Access.Write, carolExtWiki: Access.Read, aliceCode: Access.Owner, bobInAcme: Access.None });
    expect(dup).toBe(true);
    return { modes, anyMax, dup };
  });

  // SUPPORTED — the per-user settings store (models/user/setting.go): SetUserSetting's update-else-insert as an
  // `upsert` on the (user_id, setting_key) key, GetSettings (`user_id = ? AND setting_key IN (…)` → map), and the
  // pivot the issue page needs — one setting for several users at once, with a default for users without a
  // row. UNIQUE(user_id, setting_key) refuses a second row for the same key.
  onEveryEngine(engines, "user_setting meta store: SetUserSetting (upsert), GetSettings, pivot by key, UNIQUE(key_userid)", async (backend) => {
    const { m } = await site(backend);
    await setUserSetting(m, 2, "ui.theme", "gitea-auto"); // update
    await setUserSetting(m, 4, "ui.theme", "arc-green"); // insert
    await setUserSetting(m, 2, "ui.theme", "gitea-auto"); // unchanged — still one row
    const badKey = await setUserSetting(m, 2, "UI.Theme", "x").then(() => "stored", (e: Error) => e.message);
    const dup = await refused(async () => {
      m.userSettings.save(m.userSettings.createInstance({ uuid: "99", id: 99, user_id: 3, setting_key: "ui.theme", setting_value: "again" }));
      await m.userSettings.persist();
    });

    const f = reopen(backend);
    const settings = await getSettings(f, 2, ["ui.theme", "issue.hidden_comment_types", "missing"]);
    const userIds = [1, 2, 3, 4];
    const rows = await f.userSettings.all().filter(and(inList("user_id", userIds), eq("setting_key", "ui.theme"))).list();
    const pivot = Object.fromEntries(userIds.map((uid) => [uid, rows.find((r) => r.user_id === uid)?.setting_value ?? "gitea-auto(default)"]));
    const all = (await f.userSettings.all().list()).map((r) => [r.id, r.user_id, r.setting_key, r.setting_value]).sort((a, b) => Number(a[0]) - Number(b[0]));
    expect(settings).toEqual({ "ui.theme": "gitea-auto", "issue.hidden_comment_types": "1,2" });
    expect(pivot).toEqual({ 1: "gitea-auto(default)", 2: "gitea-auto", 3: "gitea-light", 4: "arc-green" });
    expect(dup).toBe(true);
    return { settings, pivot, all, badKey, dup };
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // repositories — UNIQUE(owner_id, lower_name), JSON topics, forks
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — repo_model.GetRepositoryByOwnerAndName (`repository JOIN user … lower_name = ? AND
  // user.lower_name = ?` → two lookups), UNIQUE(owner_id, lower_name) (a repo name is unique per owner,
  // case-insensitively), and the `topics` JSON column: "has topics" (SearchRepository's OnlyShowRelevant,
  // `topics != '[]'`) and topic membership.
  onEveryEngine(engines, "repositories: GetRepositoryByOwnerAndName, UNIQUE(owner_id, lower_name), topics JSON", async (backend) => {
    const { m } = await site(backend);
    const lookup = async (owner: string, name: string) => (await getRepositoryByOwnerAndName(m, owner, name))?.id ?? null;
    const found = [await lookup("go-gitea", "GITEA"), await lookup("BOB", "Gitea"), await lookup("alice", "gitea"), await lookup("acme", "nope"), await lookup("nobody", "gitea")];
    expect(found).toEqual([2, 3, 4, null, null]);

    const sameOwner = await refused(async () => {
      m.repos.save(m.repos.createInstance({ uuid: "20", id: 20, owner_id: 5, owner_name: "Go-Gitea", name: "Gitea", lower_name: "gitea" }));
      await m.repos.persist();
    });
    m.repos.save(m.repos.createInstance({ uuid: "21", id: 21, owner_id: 1, owner_name: "admin", name: "Gitea", lower_name: "gitea", topics: ["mirror"] }));
    await m.repos.persist();

    const f = reopen(backend);
    const withTopics = ids(await f.repos.all().filter(not(size("topics", 0))).sort("id").list());
    const goTopic = ids(await f.repos.all().filter(contains("topics", "go")).sort("id").list());
    const named = ids(await f.repos.all().filter(eq("lower_name", "gitea")).sort("id").list());
    const big = (await f.repos.get("2"))!.size;
    expect(sameOwner).toBe(true);
    expect(withTopics).toEqual([1, 2, 6, 21]);
    expect(goTopic).toEqual([2, 6]);
    return { found, sameOwner, withTopics, goTopic, named, big };
  });

  // SUPPORTED — forks are a parent pointer (`fork_id`): repo_model.GetRepositoriesByForkID / findForks (`fork_id
  // = ? ORDER BY id`), GetForkedRepo (`owner_id = ? AND fork_id = ?`), walking a fork-of-a-fork to its root (one
  // query per level — Gitea itself never recurses), and repo_service.ConvertForkToNormalRepository (detach a
  // subtree: `is_fork = false, fork_id = 0` + DecrementRepoForkNum on the old parent, one transaction).
  onEveryEngine(engines, "forks: GetForks, GetForkedRepo, ancestor chain, ConvertForkToNormalRepository (tx)", async (backend) => {
    const { orm, m } = await site(backend);
    const forksOf = async (repoId: number, mm = m) => ids(await mm.repos.all().filter(eq("fork_id", repoId)).sort("id").list());
    const ancestors = async (repoId: number, mm = m) => {
      const chain: number[] = [];
      let repo = await mm.repos.get(String(repoId));
      while (repo && repo.is_fork && repo.fork_id) {
        chain.push(repo.fork_id);
        repo = await mm.repos.get(String(repo.fork_id));
      }
      return chain;
    };
    const before = {
      forksOf2: await forksOf(2),
      forksOf3: await forksOf(3),
      forkedByAlice: ids(await m.repos.all().filter(and(eq("owner_id", 2), eq("fork_id", 3))).list()),
      ancestorsOf4: await ancestors(4)
    };
    expect(before).toEqual({ forksOf2: [3], forksOf3: [4], forkedByAlice: [4], ancestorsOf4: [3, 2] });

    await orm.transaction(async (scope) => {
      const t = scoped(scope);
      const repo = (await t.repos.get("3"))!;
      if (!repo.is_fork) return;
      const parent = (await t.repos.get(String(repo.fork_id)))!;
      parent.num_forks -= 1;
      t.repos.save(parent);
      repo.is_fork = false;
      repo.fork_id = 0;
      t.repos.save(repo);
    });
    const f = reopen(backend);
    const after = {
      forksOf2: await forksOf(2, f),
      forksOf3: await forksOf(3, f),
      ancestorsOf4: await ancestors(4, f),
      numForks2: (await f.repos.get("2"))!.num_forks
    };
    expect(after).toEqual({ forksOf2: [], forksOf3: [4], ancestorsOf4: [3], numForks2: 0 });
    return { before, after };
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // issues — creation, the per-repo index, listing
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — issues_model.NewIssue (issue_update.go): GetNextResourceIndex("issue_index", repo) + the insert +
  // UpdateMilestoneCounters + milestone comment + IncrRepoIssueNumbers + per label: issue_label, Label comment,
  // updateLabelCols — one db.WithTx. Labels of another repo are silently dropped; org labels of the repo's owner
  // are allowed. A pull request is the same insert with is_pull (num_pulls instead of num_issues). A repo without
  // an issue_index row starts at 1. Counters are recomputed from the store adjusted for the new row (see
  // services.ts on transactions) — the GAP half (no atomic increment-and-return) is the next cases.
  onEveryEngine(engines, "NewIssue: index allocation, milestone/label/repo counters, comments (one transaction)", async (backend) => {
    const { orm, m } = await site(backend);
    const a = await newIssue(orm, m, { repo_id: 2, poster_id: 3, name: "  Webhooks time out  ", content: "Seen on 1.25\u0000rc1", milestone_id: 1 }, [1, 6, 8], NOW);
    const b = await newIssue(orm, m, { repo_id: 2, poster_id: 4, name: "Fix webhook timeout", is_pull: true, milestone_id: 4 /* repo 1's: dropped */ }, [3], NOW + 60);
    const c = await newIssue(orm, m, { repo_id: 4, poster_id: 2, name: "First issue in a fork" }, [], NOW + 120);

    const f = reopen(backend);
    const issue = (await getIssueByIndex(f, 2, a.index))!;
    const pull = (await getIssueByIndex(f, 2, b.index))!;
    const repo2 = (await f.repos.get("2"))!;
    const ms1 = (await f.milestones.get("1"))!;
    const labelCounts = (await f.labels.all().filter(inList("id", [1, 3, 6, 8])).sort("id").list()).map((l) => [l.id, l.num_issues, l.num_closed_issues]);
    const comments = (await f.comments.all().filter(inList("issue_id", [a.id, b.id])).sort("id").list()).map((x) => [x.issue_id, x.type, x.label_id, x.milestone_id, x.content]);
    const result = {
      allocated: [a.index, b.index, c.index],
      issue: [issue.id, issue.name, issue.content, issue.milestone_id, issue.is_pull, issue.created_unix],
      pull: [pull.id, pull.is_pull, pull.milestone_id],
      counters: (await f.issueIndexes.all().sort("group_id").list()).map((x) => [x.group_id, x.max_index]),
      repo2: [repo2.num_issues, repo2.num_pulls, repo2.num_closed_issues],
      repo4: (await f.repos.get("4"))!.num_issues,
      ms1: [ms1.num_issues, ms1.num_closed_issues, ms1.completeness],
      labelCounts,
      links: (await f.issueLabels.all().filter(inList("issue_id", [a.id, b.id])).list()).map((l) => [l.issue_id, l.label_id]).sort(),
      comments
    };
    expect(result).toMatchObject({
      allocated: [11, 12, 1],
      issue: [14, "Webhooks time out", "Seen on 1.25 rc1", 1, false, NOW],
      pull: [15, true, 0],
      counters: [[1, 2], [2, 12], [3, 1], [4, 1]],
      repo2: [8, 4, 2],
      repo4: 1,
      ms1: [4, 1, 25],
      labelCounts: [[1, 5, 1], [3, 2, 0], [6, 2, 0], [8, 1, 0]]
    });
    return result;
  });

  // SUPPORTED — UNIQUE(repo_id, index) (xorm `UNIQUE(repo_index)`) and issues_model.GetIssueByIndex: an index is
  // per repository (index 1 exists in three repos), a second issue #3 in repo 2 is refused, `index` (a reserved
  // word in every SQL dialect) works as a column in filters, sorts and aggregates.
  onEveryEngine(engines, "UNIQUE(repo_id, index) and GetIssueByIndex; `index` as a column name", async (backend) => {
    const { m } = await site(backend);
    const ones = ids(await m.issues.all().filter(eq("index", 1)).sort("repo_id").list());
    const dup = await refused(async () => {
      m.issues.save(m.issues.createInstance({ uuid: "40", id: 40, repo_id: 2, index: 3, name: "duplicate #3" }));
      await m.issues.persist();
    });
    const f = reopen(backend);
    const byIndex = [(await getIssueByIndex(f, 2, 3))?.id, (await getIssueByIndex(f, 1, 2))?.id, (await getIssueByIndex(f, 2, 0))?.id ?? null, (await getIssueByIndex(f, 3, 9))?.id ?? null];
    // RecalculateIssueIndexForRepo: `SELECT MAX(index) FROM issue WHERE repo_id = ?`
    const { maxIndex } = await f.issues.all().filter(eq("repo_id", 2)).aggregate((a) => ({ maxIndex: a.max("index") }));
    const top = (await f.issues.all().filter(eq("repo_id", 2)).sort("index", true).slice(0, 3).list()).map((i) => i.index);
    expect([ones, dup, byIndex, maxIndex, top]).toEqual([[11, 1, 13], true, [3, 12, null, null], 10, [10, 9, 8]]);
    return { ones, dup, byIndex, maxIndex, top };
  });

  // GAP — GetNextResourceIndex is "INSERT … ON CONFLICT (group_id) DO UPDATE SET max_index = max_index + 1
  // RETURNING max_index" (Postgres) / "UPDATE … SET max_index = max_index + 1" under the row lock + SELECT
  // (MySQL/SQLite) inside the issue's transaction. The ORM has no atomic increment-and-return and no row lock:
  // inside `orm.transaction` the increment is refused on the batching engines (it would commit immediately),
  // and outside one a `patch(inc(1))` returns a RE-READ, so concurrent allocators are handed the same number (and
  // on the read-modify-write engines the increments themselves are lost). The UNIQUE(repo_id, index) key is
  // what keeps the data correct: of two requests that read the same counter, the second insert is refused —
  // Gitea would have serialized them instead. Pinned below on every engine (the stale second request is refused)
  // and per engine for the racing increments.
  onEveryEngine(engines, "GAP: no atomic increment-and-return — two requests reading the same issue_index collide on UNIQUE(repo_id, index)", async (backend) => {
    const { m } = await site(backend);
    const seenByA = (await m.issueIndexes.get("2"))!.max_index;
    const seenByB = (await reopen(backend).issueIndexes.get("2"))!.max_index;
    const write = async (mm: GiteaModels, id: number, index: number) => {
      mm.issues.save(mm.issues.createInstance({ uuid: String(id), id, repo_id: 2, index, name: `request ${id}`, created_unix: NOW }));
      mm.issueIndexes.save({ ...(await mm.issueIndexes.get("2"))!, max_index: index });
      await mm.issues.persist();
    };
    await write(m, 30, seenByA + 1);
    const second = await refused(() => write(reopen(backend), 31, seenByB + 1));
    const f = reopen(backend);
    const result = { seen: [seenByA, seenByB], second, issues: ids(await f.issues.all().filter(gt("id", 13)).sort("id").list()), counter: (await f.issueIndexes.get("2"))!.max_index };
    expect(result).toEqual({ seen: [10, 10], second: true, issues: [30], counter: 11 });
    return result;
  });

  for (const [engine, expected] of [
    ["reference", { returned: [3, 3, 3], stored: 3 }],
    ["SQLite", { returned: [2, 3, 3], stored: 3 }]
  ] as const) {
    it(`GAP: three concurrent patch(inc(1)) allocations on issue_index hand out duplicates [${engine}]`, async () => {
      const backend = engine === "reference" ? engines.reference() : (await engines.list.find((e) => e.name === engine)!.open())!;
      const orm = new RepositoryManager({ backend });
      const m = defineGiteaModels(orm);
      await orm.ready();
      m.issueIndexes.save(m.issueIndexes.createInstance({ uuid: "9", group_id: 9, max_index: 0 }));
      await m.issueIndexes.persist();
      const returned = await Promise.all([0, 1, 2].map(async () => (await m.issueIndexes.patch("9", { max_index: inc(1) }))!.max_index));
      const stored = (await reopen(backend).issueIndexes.get("9"))!.max_index;
      // Both atomic now (every increment lands, stored 3), but the callers share the record's one instance and
      // read whatever it holds when their patch returns — there is no increment-and-return.
      // Either way the allocator hands out the same index more than once.
      expect(new Set(returned).size).toBeLessThan(returned.length);
      expect({ returned, stored }).toEqual(expected);
    });
  }

  // SUPPORTED — issues_model.Issues (issue_search.go): applyConditions (repo, is_closed, is_pull, poster,
  // milestone incl. "no milestone" = 0, updated_unix range) × applySorts (every column-list sort type, each
  // ending in `id` so ties on created_unix/updated_unix/num_comments are deterministic) × applyLimit
  // (LIMIT/OFFSET pages). The keyset `page()` over the same order returns the same sequence.
  onEveryEngine(engines, "Issues(): filters × every column sort with ties × LIMIT/OFFSET; keyset page() agrees", async (backend) => {
    const { m } = await site(backend);
    const sorts = ["", "oldest", "recentupdate", "leastupdate", "mostcomment", "leastcomment", "priority", "recentclose"];
    const bySort: Record<string, number[]> = {};
    for (const sortType of sorts) bySort[sortType || "newest"] = ids(await findIssues(m, { repoIds: [2], sortType }));
    expect(bySort).toMatchObject({
      newest: [10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
      oldest: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
      recentupdate: [8, 3, 1, 10, 2, 9, 4, 6, 7, 5],
      mostcomment: [1, 5, 3, 2, 10, 9, 8, 7, 6, 4],
      priority: [8, 1, 5, 10, 9, 7, 6, 4, 3, 2]
    });
    const pages = await Promise.all([1, 2, 3, 4].map(async (page) => ids(await findIssues(m, { repoIds: [2], page, pageSize: 3 }))));
    const filters = {
      openIssues: ids(await findIssues(m, { repoIds: [2], isClosed: false, isPull: false })),
      closedPulls: ids(await findIssues(m, { repoIds: [2], isClosed: true, isPull: true })),
      byBob: ids(await findIssues(m, { repoIds: [1, 2, 3], posterId: 3 })),
      noMilestone: ids(await findIssues(m, { repoIds: [2], milestoneIds: [-1] })),
      milestones12: ids(await findIssues(m, { repoIds: [2], milestoneIds: [1, 2], sortType: "oldest" })),
      updatedWindow: ids(await findIssues(m, { repoIds: [2], updatedAfterUnix: NOW - 3 * DAY, updatedBeforeUnix: NOW - 2 * DAY })),
      allRepos: ids(await findIssues(m, { sortType: "oldest", pageSize: 4, page: 2 }))
    };
    expect(pages).toEqual([[10, 9, 8], [7, 6, 5], [4, 3, 2], [1]]);
    expect(filters).toEqual({
      openIssues: [9, 7, 5, 2, 1],
      closedPulls: [6],
      byBob: [8, 13, 3, 2],
      noMilestone: [9, 5],
      milestones12: [1, 2, 3, 7, 8, 10],
      updatedWindow: [10, 9, 4, 2],
      allRepos: [3, 4, 13, 5]
    });

    // the same newest-first order through keyset pagination (uuid is appended as the final tie-break)
    let query = m.issues.all().filter(await issueConditions(m, { repoIds: [2] }));
    for (const key of issueSortKeys("")) query = query.sort(key.property, key.descending);
    const keyset: number[][] = [];
    let page = await query.page({ limit: 4 });
    keyset.push(ids(page.items));
    while (page.hasMore) {
      page = await query.page({ limit: 4, after: page.nextCursor });
      keyset.push(ids(page.items));
    }
    expect(keyset.flat()).toEqual(bySort.newest);
    return { bySort, pages, filters, keyset };
  });

  // SUPPORTED — applyLabelsCondition and GetIssueStats / CountIssuesByRepo. Gitea's "has ALL of these labels" is
  // a correlated `(SELECT count(*) FROM issue_label WHERE issue_id = issue.id AND label_id IN (…)) = N`, excluded
  // labels `… = 0`, and "no label" `issue.id NOT IN (SELECT issue_id FROM issue_label)`: each is a query on
  // issue_label (a pushed-down `groupBy` count per issue, the `= N` check in JS — no HAVING) feeding an IN/NOT IN.
  // CountIssuesByRepo is `GROUP BY repo_id` (keys pass through Number(): Postgres returns them as strings,
  // wordpress-6).
  onEveryEngine(engines, "label filters (all-of / exclude / no label) + GetIssueStats + CountIssuesByRepo", async (backend) => {
    const { m } = await site(backend);
    const list = async (labelIds: number[]) => ids(await findIssues(m, { repoIds: [2], labelIds, sortType: "oldest" }));
    const filters = {
      bugAndHigh: await list([1, 3]),
      bug: await list([1]),
      notBug: await list([-1]),
      enhancementNotGfi: await list([2, -6]),
      repeated: await list([1, 1, 3]),
      noLabel: await list([0]),
      orgLabel: await list([6])
    };
    expect(filters).toEqual({ bugAndHigh: [1], bug: [1, 3, 5, 8], notBug: [2, 4, 6, 7, 9, 10], enhancementNotGfi: [10], repeated: [1], noLabel: [7, 9], orgLabel: [2] });
    const stats = {
      bug: await getIssueStats(m, { repoIds: [2], labelIds: [1] }),
      pullsOnly: await getIssueStats(m, { repoIds: [2], isPull: true }),
      all3: await getIssueStats(m, { repoIds: [1, 2, 3] })
    };
    const openIssuesByRepo = await countIssuesByRepo(m, { repoIds: [1, 2, 3], isClosed: false, isPull: false });
    expect(stats).toEqual({ bug: { open: 3, closed: 1 }, pullsOnly: { open: 2, closed: 1 }, all3: { open: 9, closed: 4 } });
    expect(openIssuesByRepo).toEqual({ 1: 1, 2: 5, 3: 1 });
    return { filters, stats, openIssuesByRepo };
  });

  // GAP — the "nearduedate"/"farduedate" sorts are `LEFT JOIN milestone … ORDER BY CASE WHEN issue.deadline_unix
  // = 0 AND (milestone.deadline_unix = 0 OR milestone.deadline_unix IS NULL) THEN 253370764800 WHEN … END`: an
  // ORDER BY over a computed expression of two tables (and the LEFT JOIN's NULL for "no milestone" is distinct
  // from a milestone with deadline 0). There is no ORDER BY expression and no join. Workaround: load the
  // candidates and their milestones (inList), compute the CASE key in JS, sort and page in JS — the page can no
  // longer be cut in the database. (Projecting the key with `select({ key: cond(…) })` would at least compute it
  // in the store, but select() drops the fields a cond/switch reads: gitea-1.)
  onEveryEngine(engines, "GAP: nearduedate / farduedate — ORDER BY CASE over issue ⟕ milestone, computed in JS", async (backend) => {
    const { m } = await site(backend);
    const candidates = await m.issues.all().filter(await issueConditions(m, { repoIds: [2], isClosed: false, isPull: false })).list();
    const milestones = new Map((await m.milestones.all().filter(inList("id", [...new Set(candidates.map((i) => i.milestone_id))])).list()).map((x) => [x.id, x]));
    const SENTINEL = 253_370_764_800; // 01/01/9999
    const near = (i: IssueRow): number => {
      const ms = milestones.get(i.milestone_id)?.deadline_unix ?? null; // LEFT JOIN: NULL when there is no row
      if (i.deadline_unix === 0 && (ms === 0 || ms === null)) return SENTINEL;
      if (ms === 0 || ms === null) return i.deadline_unix;
      if (ms < i.deadline_unix || i.deadline_unix === 0) return ms;
      return i.deadline_unix;
    };
    const far = (i: IssueRow): number => {
      const ms = milestones.get(i.milestone_id)?.deadline_unix ?? null;
      if (ms === null) return i.deadline_unix;
      if (ms < i.deadline_unix || i.deadline_unix === 0) return ms;
      return i.deadline_unix;
    };
    const nearduedate = [...candidates].sort((a, b) => near(a) - near(b) || a.created_unix - b.created_unix || a.id - b.id);
    const farduedate = [...candidates].sort((a, b) => far(b) - far(a) || b.created_unix - a.created_unix || b.id - a.id);
    const result = { nearduedate: ids(nearduedate), farduedate: ids(farduedate), keys: Object.fromEntries(ids(nearduedate).map((id, k) => [id, near(nearduedate[k]!)])) };
    expect(result.nearduedate).toEqual([5, 1, 2, 7, 9]);
    expect(result.farduedate).toEqual([2, 1, 5, 9, 7]);
    return result;
  });

  // GAP — two more ORDER BY expressions from applySorts: "priorityrepo" (`CASE WHEN issue.repo_id = ? THEN 1 ELSE
  // 2 END, created_unix DESC, id DESC` — the user's priority repo first on the dashboard) and "scope-<name>"
  // (`COALESCE((SELECT MIN(label.exclusive_order) FROM issue_label JOIN label … AND label.name LIKE 'priority/%'),
  // 2147483647), issue.id DESC`). Workarounds: priorityrepo = two queries (the repo, then the others) with the
  // OFFSET/LIMIT carried across the seam by hand (a count of the first segment); scope sort = the scope's labels
  // and links loaded, the key computed and sorted in JS (no paging in the database).
  onEveryEngine(engines, "GAP: priorityrepo and scope-<label> sorts — two-segment paging / JS key", async (backend) => {
    const { m } = await site(backend);
    const newest = issueSortKeys("");
    const segment = (filter: ReturnType<typeof eq>) => {
      let q = m.issues.all().filter(and(inList("repo_id", [1, 2]), eq("is_closed", false), filter));
      for (const key of newest) q = q.sort(key.property, key.descending);
      return q;
    };
    const priorityRepoPage = async (priorityRepoId: number, page: number, pageSize: number): Promise<number[]> => {
      const start = (page - 1) * pageSize;
      const first = segment(eq("repo_id", priorityRepoId));
      const firstCount = await first.count();
      const head = start < firstCount ? await first.slice(start, Math.min(firstCount, start + pageSize)).list() : [];
      const restStart = Math.max(0, start - firstCount);
      const tail = await segment(neq("repo_id", priorityRepoId)).slice(restStart, restStart + pageSize - head.length).list();
      return ids([...head, ...tail]);
    };
    const priorityrepo = [await priorityRepoPage(1, 1, 3), await priorityRepoPage(1, 2, 3), await priorityRepoPage(1, 3, 3)];
    expect(priorityrepo).toEqual([[11, 10, 9], [7, 5, 3], [2, 1]]);

    const scopeLabels = (await m.labels.all().filter(and(eq("repo_id", 2), neq("exclusive_order", 0))).list()).filter((l) => l.name.startsWith("priority/"));
    const links = await m.issueLabels.all().filter(inList("label_id", scopeLabels.map((l) => l.id))).list();
    const orderOf = new Map(scopeLabels.map((l) => [l.id, l.exclusive_order]));
    const key = (issueId: number) => Math.min(2_147_483_647, ...links.filter((l) => l.issue_id === issueId).map((l) => orderOf.get(l.label_id)!));
    const scopeSorted = (await m.issues.all().filter(eq("repo_id", 2)).list()).sort((a, b) => key(a.id) - key(b.id) || b.id - a.id);
    expect(ids(scopeSorted)).toEqual([1, 5, 10, 9, 8, 7, 6, 4, 3, 2]);
    return { priorityrepo, scope: ids(scopeSorted) };
  });

  // SUPPORTED (ASCII) / GAP (Unicode) — issues_model.FindIssuesSuggestionByKeyword: `LOWER(name) LIKE %kw%`
  // (db.BuildCaseInsensitiveLike) `ORDER BY updated_unix DESC, index DESC LIMIT n`. A keyword with a LIKE
  // metacharacter ("100%") matches literally. GAP: case folding is ASCII-only (documented), so "über" does not
  // find "Über-long titles…". That is exactly Gitea-on-SQLite (BuildCaseInsensitiveLike uses ToLowerASCII
  // there), but on Postgres/MySQL Gitea folds Unicode with LOWER() — a German or Turkish instance's search
  // misses titles. Workaround cost: a lower-cased shadow column, or a JS fold over every candidate title.
  onEveryEngine(engines, "FindIssuesSuggestionByKeyword: ci LIKE, LIKE metacharacters, tie order; GAP Unicode folding", async (backend) => {
    const { m } = await site(backend);
    const suggest = async (kw: string, isPull?: boolean, excluded = 0) => ids(await findIssuesSuggestionByKeyword(m, 2, kw, isPull, excluded, 5));
    const result = {
      crash: await suggest("CRASH"),
      crashIssuesOnly: await suggest("crash", false),
      crashExcluding3: await suggest("crash", undefined, 3),
      percent: await suggest("100%"),
      underscore: await suggest("_"),
      asciiFold: await suggest("TITLES"),
      exactUnicode: await suggest("Über"),
      unicodeFold: await suggest("über"), // GAP: Gitea on Postgres/MySQL returns [5]
      dark: await suggest("dark theme")
    };
    expect(result).toEqual({ crash: [3, 1], crashIssuesOnly: [1], crashExcluding3: [1], percent: [9], underscore: [], asciiFold: [5], exactUnicode: [5], unicodeFold: [], dark: [10, 2] });
    return result;
  });

  // SUPPORTED — CloseIssue / ReopenIssue → SetIssueAsClosed / setIssueAsReopen + updateIssueNumbers, and
  // PullRequest.SetMerged (merge = close with a MergePull comment): label counters, milestone counters and
  // completeness, the repo's num_closed_issues / num_closed_pulls, the timeline comment — one transaction each.
  // Gitea's guarded `UPDATE … WHERE is_closed = ?` (ErrIssueAlreadyChanged) is a read-check here: a guarded
  // patch is refused in a batching transaction, and a boolean patch throws on SQLite (gitea-6). Finally the
  // recount queries (Gitea's `SET n = (SELECT COUNT(*) …)`) are re-run and must agree with the stored counters.
  onEveryEngine(engines, "close / reopen / merge: counters on labels, milestone, repo + timeline comment (tx)", async (backend) => {
    const { orm, m } = await site(backend);
    const closeComment = await changeIssueStatus(orm, m, 1, 2, true, NOW);
    const again = await changeIssueStatus(orm, m, 1, 2, true, NOW).then(() => "closed twice", (e: Error) => e.message);
    const reopenComment = await changeIssueStatus(orm, m, 8, 3, false, NOW + HOUR);
    const mergeComment = await setMerged(orm, m, 1, 2, "abc123", NOW + 2 * HOUR);
    const mergeAgain = await setMerged(orm, m, 1, 2, "abc123", NOW + 2 * HOUR).then(() => "merged twice", (e: Error) => e.message);

    const f = reopen(backend);
    const issue = async (id: number) => {
      const i = (await f.issues.get(String(id)))!;
      return [i.is_closed, i.closed_unix, i.updated_unix];
    };
    const labelCounts = (await f.labels.all().filter(inList("id", [1, 3])).sort("id").list()).map((l) => [l.id, l.num_issues, l.num_closed_issues]);
    const milestones = (await f.milestones.all().filter(inList("id", [1, 2])).sort("id").list()).map((x) => [x.id, x.num_issues, x.num_closed_issues, x.completeness]);
    const repo = (await f.repos.get("2"))!;
    const pull = (await f.pulls.get("1"))!;
    const timeline = (await f.comments.all().filter(inList("id", [closeComment, reopenComment, mergeComment])).sort("id").list()).map((c) => [c.id, c.issue_id, c.type, c.poster_id]);

    // the recount Gitea runs (updateLabelCols / UpdateMilestoneCounters / repo stats) agrees with what is stored
    const recount = async (labelId: number) => {
      const linked = (await f.issueLabels.all().filter(eq("label_id", labelId)).list()).map((l) => l.issue_id);
      return [labelId, linked.length, await f.issues.all().filter(and(inList("id", linked), eq("is_closed", true))).count()];
    };
    const recounted = {
      labels: [await recount(1), await recount(3)],
      milestones: await Promise.all([1, 2].map(async (id) => {
        const n = await f.issues.all().filter(eq("milestone_id", id)).count();
        const closed = await f.issues.all().filter(and(eq("milestone_id", id), eq("is_closed", true))).count();
        return [id, n, closed, completeness(n, closed, false)];
      })),
      repo: [
        await f.issues.all().filter(and(eq("repo_id", 2), eq("is_pull", false), eq("is_closed", true))).count(),
        await f.issues.all().filter(and(eq("repo_id", 2), eq("is_pull", true), eq("is_closed", true))).count()
      ]
    };
    const result = {
      again,
      mergeAgain,
      issue1: await issue(1),
      issue8: await issue(8),
      issue3: await issue(3),
      pull: [pull.has_merged, pull.merger_id, pull.merged_unix, pull.merged_commit_id],
      labelCounts,
      milestones,
      repo: [repo.num_closed_issues, repo.num_closed_pulls],
      timeline,
      recounted
    };
    expect(result).toMatchObject({
      again: "ErrIssueIsClosed",
      mergeAgain: "ErrPullRequestHasMerged",
      issue1: [true, NOW, NOW],
      issue8: [false, 0, NOW + HOUR],
      labelCounts: [[1, 4, 2], [3, 1, 1]],
      milestones: [[1, 3, 1, 33], [2, 3, 1, 33]],
      repo: [2, 2],
      timeline: [[13, 1, CommentType.Close, 2], [14, 8, CommentType.Reopen, 3], [15, 3, CommentType.MergePull, 2]]
    });
    expect([recounted.labels, recounted.milestones, recounted.repo]).toEqual([labelCounts, milestones, [repo.num_closed_issues, repo.num_closed_pulls]]);
    return result;
  });

  // SUPPORTED — pull requests are issues (`is_pull`) plus a 1:1 pull_request row: issues_model.PullRequests (count +
  // applySorts on the joined issue + paging; label join "any of"; base-branch filter), GetUnmergedPullRequest /
  // GetUnmergedPullRequestsByHeadInfo (pull-side columns + `issue.is_closed = false` through the join),
  // GetLatestPullRequestByHeadInfo (`ORDER BY id DESC`), GetPullRequestByIndex (`base_repo_id, index`), and
  // PullRequestList.LoadIssues through the `issue` relation (eager, batched). The join is driven from the issue
  // side because ORDER BY a joined column is not expressible.
  onEveryEngine(engines, "pull requests: PullRequests list, GetUnmergedPullRequest, by head/index, LoadIssues relation", async (backend) => {
    const { m } = await site(backend);
    const list = async (opts: Parameters<typeof listPullRequests>[2]) => {
      const { pulls, total } = await listPullRequests(m, 2, opts);
      return [ids(pulls), total];
    };
    const lists = {
      open: await list({ isClosed: false }),
      withBug: await list({ labels: [1, 5] }),
      page1: await list({ pageSize: 2 }),
      page2: await list({ pageSize: 2, page: 2 }),
      oldestMain: await list({ baseBranch: "main", sortType: "oldest" }),
      byCarol: await list({ posterId: 4 })
    };
    const lookups = {
      unmerged: (await getUnmergedPullRequest(m, 3, 2, "fix-crash", "main"))?.id ?? null,
      merged: (await getUnmergedPullRequest(m, 4, 2, "docs-typo", "main"))?.id ?? null,
      byHead: ids(await m.pulls.all().filter(and(eq("head_repo_id", 2), eq("head_branch", "dark-theme"), eq("has_merged", false), eq("flow", 0))).list()),
      latestByHead: ids(await m.pulls.all().filter(and(eq("head_repo_id", 4), eq("head_branch", "docs-typo"), eq("flow", 0))).sort("id", true).slice(0, 1).list()),
      byIndex: ids(await m.pulls.all().filter(and(eq("base_repo_id", 2), eq("index", 6))).list()),
      conflicted: ids(await m.pulls.all().filter(not(size("conflicted_files", 0))).list())
    };
    const loaded = (await reopen(backend).pulls.all().filter(eq("base_repo_id", 2)).sort("id").list()).map((p) => [p.id, p.issue_id, p.issue?.index ?? null, p.issue?.name ?? null, p.issue?.is_closed ?? null]);
    expect(lists).toEqual({ open: [[3, 1], 2], withBug: [[2, 1], 2], page1: [[3, 2], 3], page2: [[1], 3], oldestMain: [[1, 2, 3], 3], byCarol: [[3], 1] });
    expect(lookups).toEqual({ unmerged: 1, merged: null, byHead: [3], latestByHead: [2], byIndex: [2], conflicted: [3] });
    expect(loaded).toEqual([[1, 3, 3, "Fix crash on startup", false], [2, 6, 6, "Docs: fix typo", true], [3, 10, 10, "Implement dark theme", false]]);
    return { lists, lookups, loaded };
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // milestones — counters, completeness (integer division), listing
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED (with a workaround) — issues_model.UpdateMilestoneCounters outside a transaction and
  // ChangeMilestoneStatusByRepoIDAndID (guarded on `is_closed = !isClosed`, then updateRepoMilestoneNum, one tx).
  // Gitea computes completeness in SQL: `CASE WHEN is_closed AND num_issues = 0 THEN 100 ELSE
  // 100*num_closed_issues/(CASE WHEN num_issues > 0 THEN num_issues ELSE 1 END) END` with INTEGER division
  // (2 of 3 → 66). The value-expression port of that statement is gitea-2 (`div` is float division, so 66.67 is
  // refused for the integer column on every engine); here the counts are two count() queries and the
  // percentage is computed in JS (Math.trunc) and written as a literal.
  onEveryEngine(engines, "UpdateMilestoneCounters (integer completeness) + ChangeMilestoneStatus (tx, guarded)", async (backend) => {
    const { orm, m } = await site(backend);
    // an issue of milestone 1 is closed by some other code path (e.g. a commit message "fixes #2")
    m.issues.save({ ...(await m.issues.get("2"))!, is_closed: true, closed_unix: NOW });
    await m.issues.persist();
    const ms1 = await updateMilestoneCounters(m, 1);

    const closed2 = await changeMilestoneStatus(orm, m, 2, 2, true, NOW);
    const closed2Again = await changeMilestoneStatus(orm, m, 2, 2, true, NOW);
    const wrongRepo = await changeMilestoneStatus(orm, m, 1, 3, false, NOW);
    const reopened3 = await changeMilestoneStatus(orm, m, 2, 3, false, NOW);

    const f = reopen(backend);
    const row = (x: MilestoneRow) => [x.id, x.is_closed, x.num_issues, x.num_closed_issues, x.completeness, x.closed_date_unix];
    const repo = (await f.repos.get("2"))!;
    const result = {
      ms1: [ms1.num_issues, ms1.num_closed_issues, ms1.completeness],
      statusChanges: [closed2, closed2Again, wrongRepo, reopened3],
      milestones: (await f.milestones.all().filter(eq("repo_id", 2)).sort("id").list()).map(row),
      repo: [repo.num_milestones, repo.num_closed_milestones]
    };
    expect(result).toMatchObject({
      ms1: [3, 2, 66],
      statusChanges: [true, false, false, true],
      milestones: [[1, false, 3, 2, 66, 0], [2, true, 3, 0, 0, NOW], [3, false, 2, 2, 100, NOW - 20 * DAY]],
      repo: [3, 1]
    });
    return result;
  });

  // SUPPORTED — FindMilestoneOptions (repo, is_closed, case-insensitive name LIKE) × ToOrders (every sort type;
  // the default `deadline_unix ASC, name ASC` puts "no deadline" = 0 first), GetMilestonesStatsByRepoCondAndKw
  // (`UPPER(name) LIKE`, open/closed counts) and CountMilestonesMap (`GROUP BY repo_id`).
  onEveryEngine(engines, "FindMilestones sorts + name filter, GetMilestonesStatsByRepoCondAndKw, CountMilestonesMap", async (backend) => {
    const { m } = await site(backend);
    const find = async (opts: Parameters<typeof findMilestones>[1]) => ids(await findMilestones(m, opts));
    const sorts: Record<string, number[]> = {};
    for (const sortType of ["", "furthestduedate", "leastcomplete", "mostcomplete", "leastissues", "mostissues", "id", "name"]) {
      sorts[sortType || "default"] = await find({ repoId: 2, sortType });
    }
    const filters = {
      open: await find({ repoId: 2, isClosed: false }),
      nameCi: await find({ repoId: 2, name: "V1.2" }),
      name26: await find({ repoIds: [1, 2], name: "26" }),
      page2: await find({ repoIds: [1, 2], pageSize: 2, page: 2 })
    };
    const stats = { all: await milestoneStats(m, [1, 2], ""), v1: await milestoneStats(m, [1, 2], "V1") };
    const perRepo = Object.fromEntries((await m.milestones.all().filter(inList("repo_id", [1, 2])).groupBy("repo_id", (a) => ({ n: a.count() }))).map((g) => [Number(g.key), g.n]));
    expect(sorts).toEqual({
      default: [2, 3, 1],
      furthestduedate: [1, 3, 2],
      leastcomplete: [2, 1, 3],
      mostcomplete: [3, 1, 2],
      leastissues: [3, 1, 2],
      mostissues: [1, 2, 3],
      id: [1, 2, 3],
      name: [2, 1, 3]
    });
    expect(filters).toEqual({ open: [2, 1], nameCi: [2, 3, 1], name26: [2], page2: [4, 1] });
    expect(stats).toEqual({ all: { open: 3, closed: 1 }, v1: { open: 2, closed: 1 } });
    expect(perRepo).toEqual({ 1: 1, 2: 3 });
    return { sorts, filters, stats, perRepo };
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // labels — repo vs org scope, exclusive scopes, many-to-many with ordering
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — GetLabelsByRepoID / GetLabelsByOrgID (name ASC|DESC, id), the labels an issue of repo 2 can carry
  // (`repo_id = ? OR org_id = <owner>`, not archived: archived_unix NULL — never archived — or 0 — un-archived),
  // GetLabelsByIssueID (`label JOIN issue_label … ORDER BY label.name`) and IssueList.LoadLabels for a page of
  // issues (one query per table, stitched in JS), plus Label.ExclusiveScope as a computed field.
  onEveryEngine(engines, "labels: repo vs org scope, archived NULL/0, GetLabelsByIssueID, IssueList.LoadLabels", async (backend) => {
    const { m } = await site(backend);
    const result = {
      repo2: ids(await getLabels(m, { repoId: 2 })),
      repo2Reverse: ids(await getLabels(m, { repoId: 2 }, "reversealphabetically")),
      org5: ids(await getLabels(m, { orgId: 5 })),
      usable: (await m.labels.all().filter(and(or(eq("repo_id", 2), eq("org_id", 5)), labelNotArchived())).sort("name").list()).map((l) => l.name),
      archived: ids(await m.labels.all().filter(and(isNotNull("archived_unix"), neq("archived_unix", 0))).list()),
      neverArchived: ids(await m.labels.all().filter(isNull("archived_unix")).sort("id").list()),
      ofIssue1: (await getLabelsByIssueID(m, 1)).map((l) => l.name),
      page: await loadLabelsForIssues(m, [1, 2, 3, 4, 5, 7]),
      scopes: (await m.labels.all().filter(eq("repo_id", 2)).sort("id").list()).map((l) => [l.name, l.exclusive_scope, exclusiveScope(l)])
    };
    expect(result).toMatchObject({
      repo2: [1, 2, 5, 3, 4],
      repo2Reverse: [4, 3, 5, 2, 1],
      org5: [6, 7, 9],
      usable: ["bug", "enhancement", "good first issue", "kind/docs", "needs triage", "priority/high", "priority/low"],
      archived: [7],
      ofIssue1: ["bug", "priority/high"],
      page: { 1: ["bug", "priority/high"], 2: ["enhancement", "good first issue"], 3: ["bug"], 4: ["kind/docs"], 5: ["bug", "priority/low"], 7: [] }
    });
    return result;
  });

  // GAP — GetLabelsByRepoID's "leastissues"/"mostissues" sort is `ORDER BY num_issues - num_closed_issues ASC|DESC,
  // id` (open issues per label): no ORDER BY over an expression. Workaround: load the repo's labels and sort in
  // JS (fine for labels, which are few — the cost is no paging in the database).
  onEveryEngine(engines, "GAP: labels sorted by open issues (ORDER BY num_issues - num_closed_issues) — JS sort", async (backend) => {
    const { m } = await site(backend);
    const thrown = await getLabels(m, { repoId: 2 }, "leastissues").then(() => "sorted", (e: Error) => e.message);
    const labels = await m.labels.all().filter(eq("repo_id", 2)).list();
    const open = (l: { num_issues: number; num_closed_issues: number }) => l.num_issues - l.num_closed_issues;
    const least = [...labels].sort((a, b) => open(a) - open(b) || a.id - b.id);
    const most = [...labels].sort((a, b) => open(b) - open(a) || a.id - b.id);
    expect([ids(least), ids(most)]).toEqual([[5, 3, 4, 2, 1], [1, 2, 3, 4, 5]]);
    return { thrown, least: ids(least), most: ids(most) };
  });

  // SUPPORTED — issues_model.NewIssueLabel with an exclusive scope (RemoveDuplicateExclusiveIssueLabels: adding
  // "priority/low" removes "priority/high"), HasIssueLabel (adding twice is a no-op), the repo/org validity check,
  // and deleteLabel's cascade (`DELETE FROM issue_label WHERE label_id = ?`, `DELETE FROM comment WHERE label_id
  // = ?` — no delete-by-filter: loaded rows removed one by one inside the transaction).
  onEveryEngine(engines, "NewIssueLabel (exclusive scope swap, idempotent, validity) + DeleteLabel cascade (tx)", async (backend) => {
    const { orm, m } = await site(backend);
    const outcomes = [
      await newIssueLabel(orm, m, 1, 4, 2, NOW), // priority/low replaces priority/high
      await newIssueLabel(orm, m, 1, 4, 2, NOW), // already there
      await newIssueLabel(orm, m, 1, 8, 2, NOW), // repo 1's label on a repo 2 issue
      await newIssueLabel(orm, m, 1, 6, 2, NOW + 1) // the org's label
    ];
    const afterAdd = reopen(backend);
    const counts = (await afterAdd.labels.all().filter(inList("id", [3, 4, 6])).sort("id").list()).map((l) => [l.id, l.num_issues]);
    const labelComments = (await afterAdd.comments.all().filter(and(eq("issue_id", 1), eq("type", CommentType.Label), gt("id", 12))).sort("id").list()).map((c) => [c.label_id, c.content]);
    const ofIssue1 = (await getLabelsByIssueID(afterAdd, 1)).map((l) => l.name);

    // delete "enhancement": the label, its two issue links (issues 2 and 10); it has no label comments in the seed
    const cascade = await deleteLabel(orm, m, { repoId: 2 }, 2);
    const wrongOwner = await deleteLabel(orm, m, { orgId: 5 }, 1);
    const f = reopen(backend);
    const result = {
      outcomes,
      counts,
      labelComments,
      ofIssue1,
      cascade,
      wrongOwner,
      label2: await f.labels.get("2"),
      links2: await f.issueLabels.all().filter(eq("label_id", 2)).count(),
      issue2Labels: (await getLabelsByIssueID(f, 2)).map((l) => l.name)
    };
    expect(result).toMatchObject({
      outcomes: ["added", "exists", "invalid", "added"],
      counts: [[3, 0], [4, 2], [6, 2]],
      labelComments: [[3, ""], [4, "1"], [6, "1"]],
      ofIssue1: ["bug", "good first issue", "priority/low"],
      cascade: 3,
      wrongOwner: 0,
      label2: null,
      links2: 0,
      issue2Labels: ["good first issue"]
    });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // comments — the wide typed timeline table
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — issues_model.FindComments (FindCommentsOptions.ToConds: issue, since/before on updated_unix, type,
  // ExcludeTypes as NOT IN, `ORDER BY created_unix, id`, paging), UpdateIssueNumComments (`num_comments = (SELECT
  // COUNT(*) … type IN (Comment, Review))`), GetParticipantsIDsByIssueID (DISTINCT poster_id), UpdateComment's
  // optimistic lock (`WHERE id = ? AND content_version = ?` → ErrCommentAlreadyChanged), the polymorphic
  // cross-reference columns (`ref_issue_id`/`ref_is_pull` — "referenced by pull #3") and the nullable JSON
  // `comment_meta_data`.
  onEveryEngine(engines, "comments: FindComments, num_comments recount, participants, content_version lock, refs, JSON meta", async (backend) => {
    const { m } = await site(backend);
    const find = async (opts: Parameters<typeof findComments>[1]) => ids(await findComments(m, opts));
    const lists = {
      timeline: await find({ issueId: 1 }),
      noLabelEvents: await find({ issueId: 1, excludeTypes: [CommentType.Label] }),
      since: await find({ issueId: 1, since: NOW - 8 * DAY }),
      window: await find({ issueIds: [1, 2, 3], since: NOW - 8 * DAY, before: NOW - 2 * DAY }),
      plainOnly: await find({ issueIds: [1, 2, 5], type: CommentType.Comment }),
      page2: await find({ issueIds: [1, 2, 3], pageSize: 3, page: 2 })
    };
    expect(lists).toEqual({
      timeline: [2, 1, 7, 3],
      noLabelEvents: [1, 7, 3],
      since: [1, 7, 3],
      window: [1, 7, 10, 9, 3],
      plainOnly: [1, 9, 12, 3],
      page2: [10, 9, 3]
    });

    // the recount: issue 1 has two plain comments; issue 3 one review (its code comment is not a conversation comment)
    const recount = [await updateIssueNumComments(m, 1), await updateIssueNumComments(m, 3)];
    const participants = { 1: await getParticipantsIDsByIssueID(m, 1), 3: await getParticipantsIDsByIssueID(m, 3) };
    const edited = await updateComment(m, 1, "I can reproduce this 🐛 (edited)", 0, NOW);
    const stale = await updateComment(m, 1, "a concurrent edit", 0, NOW).then(() => "saved", (e: Error) => e.message);
    const f = reopen(backend);
    const refs = (await f.comments.all().filter(and(eq("ref_issue_id", 3), eq("ref_is_pull", true))).list()).map((c) => [c.id, c.issue_id, c.ref_repo_id, c.ref_comment_id, c.ref_action]);
    const meta = (await f.comments.all().filter(inList("id", [1, 10])).sort("id").list()).map((c) => c.comment_meta_data ?? null);
    const result = { lists, recount, participants, edited: [edited.content_version, edited.updated_unix], stale, stored: (await f.comments.get("1"))!.content, refs, meta };
    expect(result).toMatchObject({
      recount: [2, 1],
      participants: { 1: [2, 3], 3: [4] },
      edited: [1, NOW],
      stale: "ErrCommentAlreadyChanged",
      stored: "I can reproduce this 🐛 (edited)",
      refs: [[7, 1, 2, 0, 1]],
      meta: [null, { ProjectTitle: "Roadmap", ProjectColumnTitle: "Todo", ProjectColumnID: 3 }]
    });
    return result;
  });

  // SUPPORTED — issues_model.DeleteComment: delete the row, recount num_comments when the type counts as
  // conversation, DeleteCommentAllReactions (`DELETE FROM reaction WHERE comment_id = ?`) — one transaction.
  onEveryEngine(engines, "DeleteComment: recount + reaction cascade (tx)", async (backend) => {
    const { orm, m } = await site(backend);
    await deleteComment(orm, m, 1);
    await deleteComment(orm, m, 2); // a Label event: num_comments unchanged
    const f = reopen(backend);
    const result = {
      left: ids(await findComments(f, { issueId: 1 })),
      numComments: (await f.issues.get("1"))!.num_comments,
      commentReactions: await f.reactions.all().filter(eq("comment_id", 1)).count(),
      issueReactions: await f.reactions.all().filter(and(eq("issue_id", 1), eq("comment_id", 0))).count()
    };
    expect(result).toEqual({ left: [7, 3], numComments: 1, commentReactions: 0, issueReactions: 5 });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // reactions — the seven-column natural key, issue vs comment targets
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — issues_model.CreateReaction (insert; on the UNIQUE(user_id, issue_id, comment_id, release_id,
  // original_author_id, original_author, type) violation, Get the existing row → ErrReactionAlreadyExist),
  // FindReactions (issue-only: `comment_id = 0`; with comments; `type IN (setting.UI.Reactions)` hides retired
  // types; `ORDER BY issue_id, comment_id, created_unix, id`; FindAndCount with paging), ReactionList.GroupByType
  // (JS), and DeleteIssueReaction (`… AND original_author_id = 0`: a migrated reaction is never deleted by a local
  // user). Insert-or-detect is `save()` + the refusal of the unique key: the insert-only `create()` exists on the
  // in-memory and SQLite backends only (documented; GAP for this pattern), and the refusal's error class differs
  // per engine (UniqueConstraintError on the reference/SQLite only), so any refusal is followed by the lookup.
  onEveryEngine(engines, "reactions: CreateReaction on the 7-column key, FindReactions, GroupByType, DeleteIssueReaction", async (backend) => {
    const { m } = await site(backend);
    const created = [
      await createReaction(m, { type: "eyes", doerId: 2, issueId: 1 }, NOW),
      await createReaction(m, { type: "+1", doerId: 3, issueId: 1 }, NOW), // bob already +1'd issue 1
      await createReaction(m, { type: "+1", doerId: 3, issueId: 1, commentId: 1 }, NOW) // same user/type on a comment: a different key
    ].map(({ reaction, existed }) => [reaction.id, reaction.comment_id, existed]);
    const forbidden = await createReaction(m, { type: "unicorn", doerId: 2, issueId: 1 }, NOW).then(() => "created", (e: Error) => e.message);

    const issueOnly = await findReactions(m, { issueIdOnly: 1 });
    const withComments = await findReactions(m, { issueIdWithComments: 1, pageSize: 3, page: 2 });
    const onComment = await findReactions(m, { commentId: 1 });
    const groups: Record<string, number[]> = {};
    for (const r of issueOnly.rows) (groups[r.type] ??= []).push(r.user_id || -r.original_author_id);
    const deleted = [await deleteIssueReaction(m, 4, 1, "+1"), await deleteIssueReaction(m, 0, 1, "+1"), await deleteIssueReaction(m, 4, 1, "rocket")];
    const left = ids((await findReactions(reopen(backend), { issueIdOnly: 1 })).rows);
    const result = { created, forbidden, issueOnly: [ids(issueOnly.rows), issueOnly.total], withComments: [ids(withComments.rows), withComments.total], onComment: ids(onComment.rows), groups, deleted, left };
    expect(result).toEqual({
      created: [[8, 0, false], [1, 0, true], [9, 1, false]],
      forbidden: "ErrForbiddenIssueReaction: unicorn",
      issueOnly: [[1, 2, 3, 5, 8], 5],
      withComments: [[5, 8, 4], 7],
      onComment: [4, 9],
      groups: { "+1": [3, 4, -9001], heart: [4], eyes: [2] },
      deleted: [1, 0, 0],
      left: [1, 3, 5, 8]
    });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // tracked time — soft-delete flag, sums through a join, date ranges
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — GetTrackedSeconds (`SUM(time)` with `deleted = false` and FindTrackedTimesOptions: issue, user,
  // repository/milestone through `INNER JOIN issue` → a semi-join, created_unix range), GetIssueTotalTrackedTime
  // split by issue.is_closed, MilestoneList.LoadTotalTrackedTimes (`GROUP BY milestone_id` across the join →
  // grouped by issue, folded per milestone), and DeleteIssueUserTimes → deleteTimes (`UPDATE tracked_time SET
  // deleted = true` — a soft delete; its natural `patchWhere` port throws on SQLite: gitea-6).
  onEveryEngine(engines, "tracked time: SUM with soft-delete flag, join filters, date range, milestone totals, deleteTimes", async (backend) => {
    const { m } = await site(backend);
    const sums = {
      issue1: await getTrackedSeconds(m, { issueId: 1 }),
      bob: await getTrackedSeconds(m, { userId: 3 }),
      repo2: await getTrackedSeconds(m, { repositoryId: 2 }),
      milestone1: await getTrackedSeconds(m, { milestoneId: 1 }),
      window: await getTrackedSeconds(m, { createdAfterUnix: NOW - 7 * DAY, createdBeforeUnix: NOW - 3 * DAY }),
      closedIssues: await getTrackedSeconds(m, { repositoryId: 2 }).then(async () => {
        const closed = await m.issues.all().filter(and(eq("repo_id", 2), eq("is_closed", true))).distinct("id");
        return (await m.trackedTimes.all().filter(and(eq("deleted", false), inList("issue_id", closed))).aggregate((a) => ({ s: a.sum("time") }))).s;
      })
    };
    const perMilestone = await milestoneTotalTrackedTimes(m, [1, 2, 3]);
    const removed = await deleteTimes(m, { issueId: 1, userId: 3 });
    const f = reopen(backend);
    const after = {
      issue1: await getTrackedSeconds(f, { issueId: 1 }),
      flagged: ids(await f.trackedTimes.all().filter(eq("deleted", true)).sort("id").list()),
      rowsKept: await f.trackedTimes.all().count()
    };
    expect({ sums, perMilestone, removed, after }).toEqual({
      sums: { issue1: 4200, bob: 10800, repo2: 13500, milestone1: 12600, window: 2700, closedIssues: 8100 },
      perMilestone: { 1: 12600, 2: 0, 3: 900 },
      removed: 3600,
      after: { issue1: 600, flagged: [1, 2], rowsKept: 6 }
    });
    return { sums, perMilestone, removed, after };
  });

  // GAP — activities.getUserHeatmapData groups the feed into 15-minute buckets with integer division
  // (`created_unix / 900 * 900`, MySQL `DIV`). There is no integer division / FLOOR: `div` is float division by
  // design, and the `sub(x, mod(x, 900))` formulation pushes down on SQLite/Mongo but fails on pg-mem (no
  // trunc(): osticket-9) and comes back as STRING keys on Postgres and MySQL (gitea-5). Workaround pinned here:
  // GROUP BY the exact second (pushed down, keys via Number()) and fold into buckets in JS — as many groups as
  // distinct seconds cross the wire instead of ≤ 35,000 buckets.
  onEveryEngine(engines, "GAP: heatmap 15-minute buckets — GROUP BY second + JS fold (no integer division)", async (backend) => {
    const { m } = await site(backend);
    const heatmap = await getUserHeatmapData(m, 3, NOW);
    const T = NOW - 8 * DAY;
    expect(heatmap).toEqual([
      { timestamp: T, contributions: 3 },
      { timestamp: T + 900, contributions: 1 },
      { timestamp: NOW - 2 * DAY, contributions: 1 }
    ]);
    return heatmap;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // value domains — Unicode, long text, NUL, ids at the 2^53 edge, transactions that throw
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED (< 64 KB) — issue.content / comment.content are LONGTEXT in Gitea: a 20,700-character CJK body
  // (62 KB of UTF-8), emoji (surrogate pairs), RTL text, combining marks and a ZWJ sequence round-trip on every
  // engine. Above 64 KB MySQL refuses the write (gitea-4: `text()` is TEXT). A NUL byte is replaced by Gitea itself
  // (sanitizeDatabaseStringContent, because "postgresql doesn't like \x00") — so newIssue does the same; a raw
  // NUL is refused by Postgres only (gitea-3).
  onEveryEngine(engines, "Unicode + 60 KB issue body round-trip; Gitea's NUL sanitizer", async (backend) => {
    const { orm, m } = await site(backend);
    const body = "漢字かなカナ한국어".repeat(2_300) + "\n🧑‍💻 👍🏽 é (é) مرحبا بالعالم שלום";
    const { id } = await newIssue(orm, m, { repo_id: 1, poster_id: 2, name: "Ünïcödé — 「テスト」 🚀", content: body + "\u0000end" }, [], NOW);
    const f = reopen(backend);
    const issue = (await f.issues.get(String(id)))!;
    const found = ids(await f.issues.all().filter(eq("name", "Ünïcödé — 「テスト」 🚀")).list());
    const result = { length: issue.content.length, bytes: Buffer.byteLength(issue.content), same: issue.content === body + " end", title: issue.name, found };
    expect(result.same).toBe(true);
    expect(result.bytes).toBeGreaterThan(60_000);
    return result;
  });

  // SUPPORTED — Gitea's ids are int64 AUTO_INCREMENT; ids up to Number.MAX_SAFE_INTEGER (2^53 − 1) store, compare,
  // sort, IN-match and aggregate exactly on every engine (`integer()` is BIGINT on Postgres/MySQL). Beyond 2^53 a
  // JS number cannot hold an int64 at all; Gitea never gets there (ids are sequential), so a BigInt id is not
  // needed for this application (the scalar()+BigInt route is broken on Postgres/MySQL anyway: mastodon-6).
  onEveryEngine(engines, "ids at the 2^53 − 1 edge: store, filter, sort, IN, max", async (backend) => {
    const { m } = await site(backend);
    const big = Number.MAX_SAFE_INTEGER;
    m.comments.save(m.comments.createInstance({ uuid: String(big), id: big, issue_id: 1, poster_id: 2, type: CommentType.Comment, created_unix: NOW, ref_comment_id: big - 1 }));
    m.comments.save(m.comments.createInstance({ uuid: String(big - 2), id: big - 2, issue_id: 1, poster_id: 2, type: CommentType.Comment, created_unix: NOW }));
    await m.comments.persist();
    const f = reopen(backend);
    const result = {
      byId: (await f.comments.all().filter(eq("id", big)).list()).map((c) => [c.id, c.ref_comment_id]),
      gt: ids(await f.comments.all().filter(gt("id", big - 2)).list()),
      inList: ids(await f.comments.all().filter(inList("id", [big, big - 2, 1])).sort("id", true).list()),
      max: (await f.comments.all().aggregate((a) => ({ max: a.max("id") }))).max,
      next: (await idAllocator(f.comments))() > big
    };
    expect(result).toEqual({ byId: [[big, big - 1]], gt: [big], inList: [big, big - 2, 1], max: big, next: true });
    return result;
  });

  // SUPPORTED — db.WithTx rollback: a NewIssue whose callback fails after queuing its writes (the access check
  // Gitea does after allocating the index, repo_model.IsErrUserDoesNotHaveAccessToRepo) leaves nothing behind —
  // no issue, no counter bump, no comment — on every engine (batching engines discard the queue, Postgres/MySQL
  // roll back).
  onEveryEngine(engines, "transaction rollback: a failing NewIssue leaves index, issue and counters untouched", async (backend) => {
    const { orm, m } = await site(backend);
    const error = await orm
      .transaction(async (scope) => {
        const t = scoped(scope);
        const counter = (await t.issueIndexes.get("2"))!;
        counter.max_index += 1;
        t.issueIndexes.save(counter);
        t.issues.save(t.issues.createInstance({ uuid: "60", id: 60, repo_id: 2, index: counter.max_index, name: "never stored" }));
        const repo = (await t.repos.get("2"))!;
        repo.num_issues += 1;
        t.repos.save(repo);
        throw new GiteaError("ErrUserDoesNotHaveAccessToRepo");
      })
      .then(() => "committed", (e: Error) => e.message);
    const f = reopen(backend);
    const result = { error, issue: await f.issues.get("60"), counter: (await f.issueIndexes.get("2"))!.max_index, numIssues: (await f.repos.get("2"))!.num_issues };
    expect(result).toEqual({ error: "ErrUserDoesNotHaveAccessToRepo", issue: null, counter: 10, numIssues: 7 });
    return result;
  });
});
