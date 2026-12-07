/**
 * Redmine's queries, replayed on every engine (reference, SQLite, IndexedDB, pg-mem, Postgres, MySQL 8,
 * Mongo). Each case ports one real code path from redmine/redmine (file + method named in its title and
 * comment) against the models in models.ts and the instance in seed.ts, and is labelled:
 *
 * - SUPPORTED — expressible with the public API; `onEveryEngine` holds every engine to the reference, and
 *   the scenario also asserts the answer Redmine itself gives for the seed.
 * - GAP — not expressible (or only with a workaround). The test pins the workaround that DOES work (so the
 *   fixture still exercises the library), and the comment says what is missing and what it costs.
 *
 * Bugs found while porting live in bugs.test.ts (as `it.fails`). Where the natural port hit one of them,
 * the comment here names it (redmine-N) and the case uses the formulation that works.
 */
import { describe, expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import type { Expression } from "../../expressions/Expression.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import {
  and,
  or,
  not,
  eq,
  neq,
  gt,
  gte,
  lt,
  lte,
  between,
  inList,
  notInList,
  isNull,
  isNotNull,
  includesText,
  startsWith
} from "../../expressions/builders.ts";
import { field, add, sub, cond, cmp, switchExpr, allOf, dateToString } from "../../expressions/values.ts";
import { inc, unset } from "../../repository/patch.ts";
import { useEngines, onEveryEngine } from "../../testing/engines.testutil.ts";
import { defineRedmineModels, STATUS_ACTIVE, STATUS_ARCHIVED, STATUS_CLOSED, type RedmineModels } from "./models.ts";
import { seedRedmine, utc, cwyear, BUG, FEATURE, DEVELOPER, MANAGER, NEW, ASSIGNED, RESOLVED, CLOSED, FEEDBACK, REJECTED } from "./seed.ts";

const engines = useEngines("rm_");

/** A seeded Redmine on `backend`. */
async function site(backend: Backend): Promise<{ orm: RepositoryManager; m: RedmineModels }> {
  const orm = new RepositoryManager({ backend });
  const m = defineRedmineModels(orm);
  // Wait for the stores to finish building their indexes before the first write, so a failed build shows
  // up here. (Writes wait for it anyway; on Mongo they didn't before redmine-4 was fixed.)
  await orm.ready();
  await seedRedmine(m);
  return { orm, m };
}

/** A second process over the same store (empty identity map), to read back what was really persisted. */
function reopen(backend: Backend): RedmineModels {
  return defineRedmineModels(new RepositoryManager({ backend }));
}

const ids = (rows: Array<{ id: number }>): number[] => rows.map((row) => row.id);
const sortedIds = (rows: Array<{ id: number }>): number[] => ids(rows).sort((a, b) => a - b);
const day = (d: Date | undefined): string | null => (d ? d.toISOString().slice(0, 10) : null);

/** Ids of the statuses Redmine treats as open/closed (`issue_statuses.is_closed`) — the `joins(:status)` half. */
async function statusIds(m: RedmineModels, closed: boolean): Promise<number[]> {
  return ids(await m.issueStatuses.all().filter(eq("is_closed", closed)).list());
}

/** A project's `self_and_descendants` ids (lft/rgt range). */
async function subtreeProjectIds(m: RedmineModels, projectId: number): Promise<number[]> {
  const p = (await m.projects.get(String(projectId)))!;
  return sortedIds(await m.projects.all().filter(and(gte("lft", p.lft), lte("rgt", p.rgt))).list());
}

// ─────────────────────────────────────────────────────────────────────────────────────────────────
// Working-day arithmetic (lib/redmine/utils/date_calculation.rb) with Redmine's default
// non_working_week_days = [6, 7] and no NonWorkingDate rows. Pure application code.
const DAY = 86_400_000;
const isWeekend = (d: Date): boolean => d.getUTCDay() === 0 || d.getUTCDay() === 6;
const nextWorkingDate = (d: Date): Date => {
  let x = d;
  while (isWeekend(x)) x = new Date(x.getTime() + DAY);
  return x;
};
const workingDays = (from: Date, to: Date): number => {
  let n = 0;
  for (let t = from.getTime() + DAY; t <= to.getTime(); t += DAY) if (!isWeekend(new Date(t))) n++;
  return n;
};
const addWorkingDays = (date: Date, n: number): Date => {
  if (n <= 0) return date;
  let x = date;
  let left = n;
  while (left > 0) {
    x = new Date(x.getTime() + DAY);
    if (!isWeekend(x)) left--;
  }
  return nextWorkingDate(x);
};

describe("redmine", () => {
  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Issue nested set — lib/redmine/nested_set/issue_nested_set.rb + traversing.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — IssueNestedSet#add_to_nested_set_without_lock (a subtask) and #add_as_root.
  //   target_lft = where(root_id:, parent_id:).where(id: ...id).maximum(:rgt) + 1 (or parent.lft + 1)
  //   where(root_id:).where("lft >= ? OR rgt >= ?").update_all("lft = CASE WHEN lft >= :lft THEN lft + 2
  //   ELSE lft END, rgt = CASE WHEN rgt >= :lft THEN rgt + 2 ELSE rgt END")
  // The set-based CASE update is `patchWhere` with `cond` value expressions (native on SQLite/Mongo,
  // read-modify-write on the others). `maximum` over an empty scope is 0, not nil (see the min/max GAP) —
  // harmless here because a real rgt is >= 2.
  onEveryEngine(engines, "issue nested set: add a subtask and a root (add_to_nested_set / add_as_root)", async (backend) => {
    const { m } = await site(backend);
    const parent = (await m.issues.get("3"))!; // [4,7] with child 4 at [5,6]
    const newId = 11;
    const { maxRgt } = await m.issues
      .all()
      .filter(and(eq("root_id", parent.root_id), eq("parent_id", parent.id), lt("id", newId)))
      .aggregate((a) => ({ maxRgt: a.max("rgt") }));
    const lft = maxRgt > 0 ? maxRgt + 1 : parent.lft + 1;
    const shifted = await m.issues.patchWhere(and(eq("root_id", parent.root_id), or(gte("lft", lft), gte("rgt", lft))), {
      lft: cond(cmp(field("lft"), ">=", lft), add(field("lft"), 2), field("lft")),
      rgt: cond(cmp(field("rgt"), ">=", lft), add(field("rgt"), 2), field("rgt"))
    });
    m.issues.save(
      m.issues.createInstance({
        uuid: String(newId), id: newId, project_id: 1, tracker_id: BUG, status_id: NEW, priority_id: 5, author_id: 2,
        subject: "Import from CSV", parent_id: parent.id, root_id: parent.root_id, lft, rgt: lft + 1
      })
    );
    // add_as_root: after_create sets root_id = id, lft = 1, rgt = 2 with an update_all by id.
    m.issues.save(m.issues.createInstance({ uuid: "12", id: 12, project_id: 1, tracker_id: BUG, status_id: NEW, priority_id: 5, author_id: 2, subject: "Root" }));
    await m.issues.persist();
    await m.issues.patchWhere(eq("id", 12), { root_id: field("id"), lft: 1, rgt: 2 });

    const tree = reopen(backend);
    const rows = await tree.issues.all().filter(eq("root_id", 1)).sort("lft").list();
    const result = {
      lft,
      shifted,
      tree: rows.map((r) => [r.id, r.lft, r.rgt, r.parent_id ?? null]),
      root12: (({ root_id, lft: l, rgt }) => [root_id, l, rgt])((await tree.issues.get("12"))!)
    };
    expect(result).toEqual({
      lft: 7,
      shifted: 2,
      tree: [[1, 1, 10, null], [2, 2, 3, 1], [3, 4, 9, 1], [4, 5, 6, 3], [11, 7, 8, 3]],
      root12: [12, 1, 2]
    });
    return result;
  });

  // SUPPORTED — Redmine::NestedSet::Traversing (children, descendants, self_and_descendants, ancestors,
  // self_and_ancestors, root, leaves `rgt - lft = 1`, siblings, hierarchy) and Issue.self_and_descendants
  // (a self-join `ancestors.lft <= issues.lft AND ancestors.rgt >= issues.rgt`, here one range per root).
  onEveryEngine(engines, "issue tree traversal (children / descendants / ancestors / leaves / siblings / hierarchy)", async (backend) => {
    const { m } = await site(backend);
    const scope = (i: { root_id: number }): Expression => eq("root_id", i.root_id); // nested_set_scope
    const list = async (e: Expression) => ids(await m.issues.all().filter(e).sort("lft").list());
    const i1 = (await m.issues.get("1"))!;
    const i3 = (await m.issues.get("3"))!;
    const i4 = (await m.issues.get("4"))!;
    const i2 = (await m.issues.get("2"))!;
    // Issue.self_and_descendants([3, 6]): the ancestors self-join as one lft/rgt range per given issue.
    const given = await m.issues.getMany(["3", "6"]);
    // Issue#<=> orders across trees by (root_id, lft).
    const selfAndDescendants = ids(
      await m.issues.all().filter(or(...given.map((g) => and(eq("root_id", g.root_id), gte("lft", g.lft), lte("rgt", g.rgt))))).sort("root_id").sort("lft").list()
    );
    const result = {
      children: ids(await m.issues.all().filter(eq("parent_id", i1.id)).sort("lft").list()),
      descendants: await list(and(scope(i1), gt("lft", i1.lft), lt("rgt", i1.rgt))),
      selfAndDescendants3: await list(and(scope(i3), gte("lft", i3.lft), lte("rgt", i3.rgt))),
      ancestors4: await list(and(scope(i4), lt("lft", i4.lft), gt("rgt", i4.rgt))),
      root4: (await list(and(scope(i4), lte("lft", i4.lft), gte("rgt", i4.rgt))))[0],
      leaves1: await list(and(scope(i1), gt("lft", i1.lft), lt("rgt", i1.rgt), eq(sub(field("rgt"), field("lft")), 1))),
      allLeaves: (await m.issues.all().filter(eq(sub(field("rgt"), field("lft")), 1)).count()),
      siblings2: await list(and(scope(i2), eq("parent_id", i2.parent_id), neq("id", i2.id))),
      hierarchy3: await list(and(scope(i3), or(and(gte("lft", i3.lft), lte("rgt", i3.rgt)), and(lt("lft", i3.lft), gt("rgt", i3.rgt))))),
      selfAndDescendants
    };
    expect(result).toEqual({
      children: [2, 3],
      descendants: [2, 3, 4],
      selfAndDescendants3: [3, 4],
      ancestors4: [1, 3],
      root4: 1,
      leaves1: [2, 4],
      allLeaves: 8,
      siblings2: [3],
      hierarchy3: [1, 3, 4],
      selfAndDescendants: [3, 4, 6]
    });
    return result;
  });

  // SUPPORTED — IssueNestedSet#handle_parent_change: remove_from_nested_set then move_to_nested_set, moving
  // issue 3 (with its child 4) out of tree 1 under issue 9 (another root). Four set-based updates, two of
  // which mix a literal with computed columns: `update_all(["root_id = :id, lft = lft - :shift, rgt = rgt -
  // :shift", …])` → `{ root_id: 3, lft: sub(field("lft"), 3), rgt: … }`.
  onEveryEngine(engines, "issue nested set: move a subtree to another tree (remove_from_nested_set + move_to_nested_set)", async (backend) => {
    const { m } = await site(backend);
    const issue = (await m.issues.get("3"))!;
    const target = (await m.issues.get("9"))!;
    // remove_from_nested_set
    let { root_id, lft, rgt } = issue;
    await m.issues.patchWhere(and(eq("root_id", root_id), gte("lft", lft), lte("rgt", rgt)), {
      root_id: issue.id, lft: sub(field("lft"), lft - 1), rgt: sub(field("rgt"), lft - 1)
    });
    await m.issues.patchWhere(eq("root_id", root_id), {
      lft: cond(cmp(field("lft"), ">=", lft), sub(field("lft"), rgt - lft + 1), field("lft")),
      rgt: cond(cmp(field("rgt"), ">=", lft), sub(field("rgt"), rgt - lft + 1), field("rgt"))
    });
    [root_id, lft, rgt] = [issue.id, 1, rgt - lft + 1];
    // move_to_nested_set
    const previousRoot = root_id;
    const { maxRgt } = await m.issues
      .all()
      .filter(and(eq("root_id", target.root_id), eq("parent_id", target.id), lt("id", issue.id)))
      .aggregate((a) => ({ maxRgt: a.max("rgt") }));
    const lftAfterMove = maxRgt > 0 ? maxRgt + 1 : target.lft + 1;
    await m.issues.patchWhere(eq("root_id", target.root_id), {
      lft: cond(cmp(field("lft"), ">=", lftAfterMove), add(field("lft"), rgt - lft + 1), field("lft")),
      rgt: cond(cmp(field("rgt"), ">=", lftAfterMove), add(field("rgt"), rgt - lft + 1), field("rgt"))
    });
    await m.issues.patchWhere(eq("root_id", previousRoot), {
      root_id: target.root_id, lft: add(field("lft"), lftAfterMove - lft), rgt: add(field("rgt"), lftAfterMove - lft)
    });
    await m.issues.patch(String(issue.id), { parent_id: target.id });

    const r = reopen(backend);
    const tree = async (root: number) => (await r.issues.all().filter(eq("root_id", root)).sort("lft").list()).map((x) => [x.id, x.lft, x.rgt]);
    const result = { tree1: await tree(1), tree9: await tree(9), parent3: (await r.issues.get("3"))!.parent_id };
    expect(result).toEqual({ tree1: [[1, 1, 4], [2, 2, 3]], tree9: [[9, 1, 6], [3, 2, 5], [4, 3, 4]], parent3: 9 });
    return result;
  });

  // SUPPORTED (with a GAP inside) — Issue#destroy: IssueNestedSet#destroy_children (children destroyed
  // without nested-set update, then one `update_all` closing the gap with `lft > :lft` CASEs), and the
  // dependents: relations_from/relations_to `delete_all`, journals (+ details), time entries, watchers and
  // custom values (`:as => :customized, :dependent => :delete_all` — a polymorphic delete).
  // GAP: there is no delete-by-filter (`removeWhere`): every `delete_all` is a query + one `remove()` per
  // row, so deleting an issue with N journals costs N removes (batched in one persist).
  onEveryEngine(engines, "Issue#destroy: subtree removal, gap close, and polymorphic dependents", async (backend) => {
    const { m, orm } = await site(backend);
    const issue = (await m.issues.get("3"))!; // [4,7], child 4
    const doomed = await m.issues.all().filter(and(eq("root_id", issue.root_id), gte("lft", issue.lft), lte("rgt", issue.rgt))).list();
    const doomedIds = ids(doomed);
    await orm.transaction(async () => {
      for (const i of doomed) m.issues.remove(i);
      for (const r of await m.issueRelations.all().filter(or(inList("issue_from_id", doomedIds), inList("issue_to_id", doomedIds))).list()) m.issueRelations.remove(r);
      const journals = await m.journals.all().filter(and(eq("journalized_type", "Issue"), inList("journalized_id", doomedIds))).list();
      for (const d of await m.journalDetails.all().filter(inList("journal_id", ids(journals))).list()) m.journalDetails.remove(d);
      for (const j of journals) m.journals.remove(j);
      for (const t of await m.timeEntries.all().filter(inList("issue_id", doomedIds)).list()) m.timeEntries.remove(t);
      for (const w of await m.watchers.all().filter(and(eq("watchable_type", "Issue"), inList("watchable_id", doomedIds))).list()) m.watchers.remove(w);
      for (const c of await m.customValues.all().filter(and(eq("customized_type", "Issue"), inList("customized_id", doomedIds))).list()) m.customValues.remove(c);
    });
    const shift = issue.rgt - issue.lft + 1;
    await m.issues.patchWhere(and(eq("root_id", issue.root_id), or(gt("lft", issue.lft), gt("rgt", issue.lft))), {
      lft: cond(cmp(field("lft"), ">", issue.lft), sub(field("lft"), shift), field("lft")),
      rgt: cond(cmp(field("rgt"), ">", issue.lft), sub(field("rgt"), shift), field("rgt"))
    });

    const r = reopen(backend);
    const result = {
      tree1: (await r.issues.all().filter(eq("root_id", 1)).sort("lft").list()).map((x) => [x.id, x.lft, x.rgt]),
      relations: (await r.issueRelations.all().sort("id").list()).map((x) => x.id),
      journals: (await r.journals.all().sort("id").list()).map((x) => x.id),
      details: (await r.journalDetails.all().count()),
      timeEntries: (await r.timeEntries.all().sort("id").list()).map((x) => x.id),
      customValues: (await r.customValues.all().sort("id").list()).map((x) => `${x.customized_type}:${x.customized_id}`)
    };
    expect(result).toEqual({
      tree1: [[1, 1, 4], [2, 2, 3]],
      relations: [1, 3, 4, 5],
      journals: [1, 2, 3, 4, 6],
      details: 8,
      timeEntries: [1, 2, 5, 6, 7, 8],
      // Issue 3/4's values are gone; Project:1's value (same customized_id as issue 1) is untouched.
      customValues: ["Issue:1", "Issue:2", "Issue:1", "Issue:1", "Issue:2", "Project:1", "User:2", "Issue:5", "Issue:7", "Issue:7"]
    });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Project nested set — lib/redmine/nested_set/project_nested_set.rb, app/models/project.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — ProjectNestedSet#add_to_nested_set (siblings ordered by NAME: target_lft = siblings with
  // `name < :name` → maximum(:rgt) + 1) and #move_in_nested_set on rename (moving right: a 3-way CASE …
  // BETWEEN update → `switchExpr` over `allOf(cmp(>=), cmp(<=))` ranges).
  // The sibling names here all start with a capital and differ in the first letter: on live Postgres
  // `lt("name", …)` follows the database collation, and Redmine's own fixture name "eCookbook" sorts
  // differently there (BUG redmine-6).
  onEveryEngine(engines, "project nested set: add a subproject by name order, then rename-move it (move_in_nested_set)", async (backend) => {
    const { m } = await site(backend);
    const targetLft = async (parentId: number, name: string, selfId?: number): Promise<number> => {
      const filter = and(eq("parent_id", parentId), lt("name", name), ...(selfId ? [neq("id", selfId)] : []));
      const { maxRgt } = await m.projects.all().filter(filter).aggregate((a) => ({ maxRgt: a.max("rgt") }));
      if (maxRgt > 0) return maxRgt + 1;
      return (await m.projects.get(String(parentId)))!.lft + 1;
    };
    // add "Recipes" under Cookbook (1): siblings Mobile [2,5] < Recipes < Website [6,7]
    const lft = await targetLft(1, "Recipes");
    await m.projects.patchWhere(or(gte("lft", lft), gte("rgt", lft)), {
      lft: cond(cmp(field("lft"), ">=", lft), add(field("lft"), 2), field("lft")),
      rgt: cond(cmp(field("rgt"), ">=", lft), add(field("rgt"), 2), field("rgt"))
    });
    m.projects.save(m.projects.createInstance({ uuid: "7", id: 7, name: "Recipes", identifier: "recipes", parent_id: 1, lft, rgt: lft + 1 }));
    await m.projects.persist();

    // rename it "Zucchini": move_in_nested_set to the right of Website
    await m.projects.patch("7", { name: "Zucchini" });
    const me = (await m.projects.get("7"))!;
    const [a, b] = [me.lft, me.rgt];
    const c = await targetLft(1, "Zucchini", 7);
    const d = c - (b - a + 1);
    const inRange = (f: string, lo: number, hi: number) => allOf(cmp(field(f), ">=", lo), cmp(field(f), "<=", hi));
    const moved = await m.projects.patchWhere(or(between("lft", a, c - 1), between("rgt", a, c - 1)), {
      lft: switchExpr([[inRange("lft", a, b), add(field("lft"), d - a)], [inRange("lft", b + 1, c - 1), sub(field("lft"), b - a + 1)]], field("lft")),
      rgt: switchExpr([[inRange("rgt", a, b), add(field("rgt"), d - a)], [inRange("rgt", b + 1, c - 1), sub(field("rgt"), b - a + 1)]], field("rgt"))
    });

    const r = reopen(backend);
    const result = { lft, a, b, c, moved, tree: (await r.projects.all().sort("lft").list()).map((p) => [p.name, p.lft, p.rgt]) };
    expect(result).toEqual({
      lft: 6, a: 6, b: 7, c: 10, moved: 2,
      tree: [["Cookbook", 1, 10], ["Mobile", 2, 5], ["Mobile iOS", 3, 4], ["Website", 6, 7], ["Zucchini", 8, 9], ["OnlineStore", 11, 12], ["Zarchive", 13, 14]]
    });
    return result;
  });

  // SUPPORTED — Project#close / #reopen (self_and_descendants.status(X).update_all), #archive (its guard: no
  // issue OUTSIDE the subtree may use one of the subtree's versions — a 3-table join, here two semi-joins),
  // #archive! (recursive), #unarchive (self_and_ancestors.status(ARCHIVED).update_all with CLOSED when an
  // ancestor is closed) and Project.mark_for_deletion (`where(id: ids).update_all(status: 10)`).
  // Redmine has no soft delete: archived / scheduled-for-deletion projects are status values that every
  // visibility condition filters out (`status IN (1, 5)`), which is how the port models them too.
  onEveryEngine(engines, "project status: close / reopen / archive guard / archive! / unarchive / visible", async (backend) => {
    const { m } = await site(backend);
    const range = async (id: number) => {
      const p = (await m.projects.get(String(id)))!;
      return { p, self_and_descendants: and(gte("lft", p.lft), lte("rgt", p.rgt)), self_and_ancestors: and(lte("lft", p.lft), gte("rgt", p.rgt)) };
    };
    const cookbook = await range(1);
    const closed = await m.projects.patchWhere(and(cookbook.self_and_descendants, eq("status", STATUS_ACTIVE)), { status: STATUS_CLOSED });
    const website = await range(4);
    const reopened = await m.projects.patchWhere(and(website.self_and_descendants, eq("status", STATUS_CLOSED)), { status: STATUS_ACTIVE });

    // archive guard for Mobile (3) and for Website (4)
    const canArchive = async (id: number) => {
      const { p, self_and_descendants } = await range(id);
      const subtree = ids(await m.projects.all().filter(self_and_descendants).list());
      const versionIds = ids(await m.versions.all().filter(inList("project_id", subtree)).list());
      const outside = ids(await m.projects.all().filter(or(lt("lft", p.lft), gt("rgt", p.rgt))).list());
      const blocking = versionIds.length
        ? await m.issues.all().filter(and(inList("project_id", outside), inList("fixed_version_id", versionIds))).count()
        : 0;
      return blocking === 0;
    };
    const archivable = { mobile: await canArchive(3), website: await canArchive(4) };
    // archive! Mobile: children first, then itself — the same rows as its lft/rgt range
    const mobile = await range(3);
    const archived = await m.projects.patchWhere(mobile.self_and_descendants, { status: STATUS_ARCHIVED });
    // unarchive iOS (5): an ancestor (Cookbook) is closed → CLOSED
    const ios = await range(5);
    const ancestors = await m.projects.all().filter(and(lt("lft", ios.p.lft), gt("rgt", ios.p.rgt))).list();
    const newStatus = ancestors.some((a) => a.status === STATUS_CLOSED) ? STATUS_CLOSED : STATUS_ACTIVE;
    const unarchived = await m.projects.patchWhere(and(ios.self_and_ancestors, eq("status", STATUS_ARCHIVED)), { status: newStatus });
    // Project.mark_for_deletion(OnlineStore)
    await m.projects.patchWhere(inList("id", [2]), { status: 10 });

    const r = reopen(backend);
    const result = {
      closed, reopened, archivable, archived, unarchived,
      statuses: (await r.projects.all().sort("id").list()).map((p) => [p.id, p.status]),
      visible: sortedIds(await r.projects.all().filter(inList("status", [STATUS_ACTIVE, STATUS_CLOSED])).list())
    };
    expect(result).toEqual({
      closed: 4, reopened: 1, archivable: { mobile: true, website: true }, archived: 2, unarchived: 2,
      statuses: [[1, 5], [2, 10], [3, 5], [4, 1], [5, 5], [6, 9]],
      visible: [1, 3, 4, 5]
    });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Versions — app/models/version.rb, Project#shared_versions / #rolled_up_versions
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — Project#shared_versions: versions JOIN projects with the five sharing modes evaluated
  // against the joined project's lft/rgt/status. No join: each project-side condition becomes a set of
  // project ids (4 small queries), ORed into one versions filter; `preload(:project)` is the eager
  // `relationToOne`. Plus Project#rolled_up_versions (subtree, not archived).
  onEveryEngine(engines, "Project#shared_versions (none/descendants/hierarchy/tree/system) + rolled_up_versions", async (backend) => {
    const { m } = await site(backend);
    const shared = async (projectId: number) => {
      const p = (await m.projects.get(String(projectId)))!;
      const root = (await m.projects.all().filter(and(lte("lft", p.lft), gte("rgt", p.rgt), isNull("parent_id"))).list())[0]!;
      const projectIds = async (e: Expression) => ids(await m.projects.all().filter(e).list());
      const notArchived = await projectIds(neq("status", STATUS_ARCHIVED));
      const tree = await projectIds(and(gte("lft", root.lft), lte("rgt", root.rgt)));
      const ancestors = await projectIds(and(lt("lft", p.lft), gt("rgt", p.rgt)));
      const descendants = await projectIds(and(gt("lft", p.lft), lt("rgt", p.rgt)));
      const rows = await m.versions
        .all()
        .filter(
          or(
            eq("project_id", p.id),
            and(
              inList("project_id", notArchived),
              or(
                eq("sharing", "system"),
                and(inList("project_id", tree), eq("sharing", "tree")),
                and(inList("project_id", ancestors), inList("sharing", ["hierarchy", "descendants"])),
                and(inList("project_id", descendants), eq("sharing", "hierarchy"))
              )
            )
          )
        )
        .sort("id")
        .list();
      return rows.map((v) => `${v.name} (${v.project?.identifier})`);
    };
    const rolledUp = async (projectId: number) => {
      const p = (await m.projects.get(String(projectId)))!;
      const inSubtree = ids(await m.projects.all().filter(and(gte("lft", p.lft), lte("rgt", p.rgt), neq("status", STATUS_ARCHIVED))).list());
      return sortedIds(await m.versions.all().filter(inList("project_id", inSubtree)).list());
    };
    const result = { mobile: await shared(3), store: await shared(2), cookbook: await shared(1), rolledUp: await rolledUp(1) };
    expect(result).toEqual({
      mobile: ["1.0 (ecookbook)", "Mobile 1.0 (mobile)", "Store 1.0 (onlinestore)", "Web 1.0 (website)", "Tablet beta (ios)"],
      store: ["Store 1.0 (onlinestore)"],
      cookbook: ["0.1 (ecookbook)", "1.0 (ecookbook)", "2.0 (ecookbook)", "Mobile 1.0 (mobile)", "Store 1.0 (onlinestore)", "Web 1.0 (website)", "Tablet beta (ios)"],
      rolledUp: [1, 2, 3, 4, 7, 8]
    });
    return result;
  });

  // GAP — Version.sorted: `ORDER BY (CASE WHEN effective_date IS NULL THEN 1 ELSE 0 END), effective_date,
  // name, id` — undated versions LAST. The ORM sorts nulls first ascending on every engine and cannot
  // order by an expression (no NULLS LAST, no CASE in sort). Workaround pinned: two queries (dated, then
  // undated) concatenated. Costs a second round trip, and offset pagination across the seam must be done
  // by hand (count the first part, then slice the second).
  onEveryEngine(engines, "GAP Version.sorted (effective_date NULLS LAST): two queries concatenated", async (backend) => {
    const { m } = await site(backend);
    const scope = inList("id", [2, 4, 5, 7, 8]); // Mobile's shared versions
    const natural = ids(await m.versions.all().filter(scope).sort("effective_date").sort("name").sort("id").list());
    const dated = await m.versions.all().filter(and(scope, isNotNull("effective_date"))).sort("effective_date").sort("name").sort("id").list();
    const undated = await m.versions.all().filter(and(scope, isNull("effective_date"))).sort("name").sort("id").list();
    const result = { natural, redmine: [...ids(dated), ...ids(undated)] };
    expect(result).toEqual({ natural: [5, 8, 4, 7, 2], redmine: [4, 7, 2, 5, 8] });
    return result;
  });

  // SUPPORTED — Version FixedIssuesExtension: load_counts (`group(:status).count` split by is_closed),
  // estimated_hours (`sum(:estimated_hours).to_f` — NULLs ignored), completed_percent / closed_percent
  // (issues_progress weighted by total_estimated_hours with estimated_average for unestimated issues),
  // and Version#spent_hours (`TimeEntry.joins(:issue).where(issues.fixed_version_id = ?).sum(:hours)` →
  // a semi-join). Group keys are coerced with Number(): on Postgres they come back as strings (BUG
  // wordpress-6 / redmine-2).
  onEveryEngine(engines, "Version progress: load_counts, estimated_hours, completed_percent, spent_hours", async (backend) => {
    const { m } = await site(backend);
    const versionId = 2;
    const fixed = eq("fixed_version_id", versionId);
    const closedStatuses = new Set(await statusIds(m, true));
    const byStatus = await m.issues.all().filter(fixed).groupBy("status_id", (a) => ({ n: a.count() }));
    let open = 0;
    let closed = 0;
    for (const g of byStatus) closedStatuses.has(Number(g.key)) ? (closed += g.n) : (open += g.n);
    const { estimated } = await m.issues.all().filter(fixed).aggregate((a) => ({ estimated: a.sum("estimated_hours") }));
    // total_estimated_hours: leaf → estimated_hours; else sum over self_and_descendants (one query per parent)
    const issues = await m.issues.all().filter(fixed).sort("id").list();
    const total = new Map<number, number>();
    for (const i of issues) {
      if (i.rgt - i.lft === 1) total.set(i.id, i.estimated_hours ?? 0);
      else {
        const { s } = await m.issues.all().filter(and(eq("root_id", i.root_id), gte("lft", i.lft), lte("rgt", i.rgt))).aggregate((a) => ({ s: a.sum("estimated_hours") }));
        total.set(i.id, s);
      }
    }
    const withEstimate = issues.filter((i) => total.get(i.id)! > 0);
    const average = withEstimate.length ? withEstimate.reduce((s, i) => s + total.get(i.id)!, 0) / withEstimate.length : 1;
    const progress = (isOpen: boolean) =>
      issues
        .filter((i) => closedStatuses.has(i.status_id) !== isOpen)
        .reduce((s, i) => s + (total.get(i.id)! > 0 ? total.get(i.id)! : average) * (isOpen ? (i.done_ratio ?? 0) : 100), 0) /
      (average * issues.length);
    const issueIds = ids(issues);
    const { spent } = await m.timeEntries.all().filter(inList("issue_id", issueIds)).aggregate((a) => ({ spent: a.sum("hours") }));
    const round = (x: number) => Math.round(x * 1e4) / 1e4;
    const result = { open, closed, estimated, closedPercent: round(progress(false)), completedPercent: round(progress(false) + progress(true)), spent };
    expect(result).toEqual({ open: 3, closed: 1, estimated: 12.5, closedPercent: 30.9091, completedPercent: 46.3636, spent: 8 });
    return result;
  });

  // SUPPORTED — Issue.count_and_group_by (ReportsController#issue_report: by_tracker / by_priority /
  // by_subproject): `Issue.visible(project, with_subprojects).joins(:status).group(:status_id, :is_closed,
  // <fk>).count`, each row stringified. No join: group by (status_id, fk) and look `is_closed` up from the
  // statuses (the join's other side is a 6-row table). Redmine stringifies the keys itself, which also
  // hides the Postgres string keys (BUG wordpress-6); `is_closed` is not grouped on directly because a
  // boolean group key is 1 on SQLite/MySQL (BUG redmine-2).
  onEveryEngine(engines, "Issue.count_and_group_by (issue report by tracker / priority / subproject, with is_closed)", async (backend) => {
    const { m } = await site(backend);
    const projectIds = await subtreeProjectIds(m, 1);
    const closed = new Set(await statusIds(m, true));
    const report = async (fk: "tracker_id" | "priority_id" | "project_id") =>
      (await m.issues.all().filter(inList("project_id", projectIds)).groupByMany([field("status_id"), field(fk)], (a) => ({ total: a.count() })))
        .map((g) => ({ status_id: String(g.key[0]), closed: closed.has(Number(g.key[0])), [fk]: String(g.key[1]), total: String(g.total) }))
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const byTracker = await report("tracker_id");
    const bySubproject = (await report("project_id")).filter((r) => r.project_id !== "1");
    // the report table: open / closed / total per tracker
    const perTracker = new Map<string, { open: number; closed: number }>();
    for (const r of byTracker) {
      const tracker = String(r.tracker_id);
      const t = perTracker.get(tracker) ?? { open: 0, closed: 0 };
      r.closed ? (t.closed += Number(r.total)) : (t.open += Number(r.total));
      perTracker.set(tracker, t);
    }
    const result = { byTracker, bySubproject, perTracker: [...perTracker].sort(), byPriority: (await report("priority_id")).length };
    expect(result).toEqual({
      byTracker: [
        { status_id: "1", closed: false, tracker_id: "1", total: "4" },
        { status_id: "2", closed: false, tracker_id: "2", total: "2" },
        { status_id: "3", closed: false, tracker_id: "1", total: "1" },
        { status_id: "4", closed: false, tracker_id: "3", total: "1" },
        { status_id: "5", closed: true, tracker_id: "2", total: "1" }
      ],
      bySubproject: [
        { status_id: "1", closed: false, project_id: "3", total: "1" },
        { status_id: "2", closed: false, project_id: "4", total: "1" }
      ],
      perTracker: [["1", { open: 5, closed: 0 }], ["2", { open: 2, closed: 1 }], ["3", { open: 1, closed: 0 }]],
      byPriority: 7
    });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Parent attributes, time tracking — Issue#recalculate_attributes_for, #spent_hours, TimeReport
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED (natural port hits BUG redmine-1) — Issue#recalculate_attributes_for(parent) with
  // parent_issue_dates/priority/done_ratio = "derived":
  //   start_date = children.minimum(:start_date); due_date = children.maximum(:due_date)
  //   priority  = children.open.joins(:priority).maximum("enumerations.position") → find_by_position
  //   done_ratio = Σ(total_estimated_hours × ratio) / (average × n), closed children count as 100
  // `aggregate(a => a.min(field("start_date")))` is the direct port, but the reference and IndexedDB
  // reduce it to 0 (BUG redmine-1) — and an empty minimum is 0 (1970-01-01), not nil (GAP below). The
  // port therefore uses ORDER BY … LIMIT 1 over non-null values, which agrees everywhere.
  onEveryEngine(engines, "Issue#recalculate_attributes_for: derived dates, priority and done ratio", async (backend) => {
    const { m } = await site(backend);
    const parentId = 1;
    const children = eq("parent_id", parentId);
    const first = async (f: "start_date" | "due_date", desc: boolean) =>
      (await m.issues.all().filter(and(children, isNotNull(f))).sort(f, desc).slice(0, 1).list())[0]?.[f];
    let start = first("start_date", false);
    let due = first("due_date", true);
    let [s, d] = [await start, await due];
    if (s && d && d < s) [s, d] = [d, s];
    // priority: highest position among OPEN children
    const openIds = await statusIds(m, false);
    const priorityIds = [...new Set((await m.issues.all().filter(and(children, inList("status_id", openIds))).list()).map((i) => i.priority_id))];
    const { maxPos } = await m.enumerations.all().filter(and(eq("type", "IssuePriority"), inList("id", priorityIds))).aggregate((a) => ({ maxPos: a.max("position") }));
    const priority = (await m.enumerations.all().filter(and(eq("type", "IssuePriority"), eq("position", maxPos))).list())[0]!;
    // done ratio weighted by total_estimated_hours
    const closedIds = new Set(await statusIds(m, true));
    const kids = await m.issues.all().filter(children).sort("id").list();
    const totals: number[] = [];
    for (const c of kids) {
      const { t } = await m.issues.all().filter(and(eq("root_id", c.root_id), gte("lft", c.lft), lte("rgt", c.rgt))).aggregate((a) => ({ t: a.sum("estimated_hours") }));
      totals.push(t);
    }
    const estimated = totals.filter((t) => t > 0);
    const average = estimated.length ? estimated.reduce((x, y) => x + y, 0) / estimated.length : 1;
    const done = kids.reduce((acc, c, i) => acc + (totals[i]! > 0 ? totals[i]! : average) * (closedIds.has(c.status_id) ? 100 : (c.done_ratio ?? 0)), 0);
    const doneRatio = Math.floor(done / (average * kids.length));
    await m.issues.patch(String(parentId), { start_date: s, due_date: d, priority_id: priority.id, done_ratio: doneRatio, lock_version: inc(1) });

    const p = (await reopen(backend).issues.get(String(parentId)))!;
    const result = { start: day(p.start_date), due: day(p.due_date), priority: priority.name, done_ratio: p.done_ratio, lock_version: p.lock_version };
    expect(result).toEqual({ start: "2026-01-06", due: "2026-01-15", priority: "High", done_ratio: 84, lock_version: 1 });
    return result;
  });

  // GAP — `minimum`/`maximum` (and `sum`) of an empty or all-NULL scope is nil in Redmine (a parent whose
  // children have no start date keeps start_date = nil; Version#start_date of a version with no dated
  // issue is nil). The ORM's aggregates reduce an empty / all-null input to 0 by design (aggregate.ts),
  // so a derived date would become 1970-01-01 and "no estimate" reads as 0.0 hours. Workaround pinned:
  // a second `count()` over the non-null rows decides between nil and the value.
  onEveryEngine(engines, "GAP aggregate over an empty / all-NULL scope is 0, not nil (derived dates, estimates)", async (backend) => {
    const { m } = await site(backend);
    const noDates = and(eq("parent_id", 3), isNull("start_date")); // matches nothing
    const { total } = await m.issues.all().filter(eq("id", 1)).aggregate((a) => ({ total: a.sum("estimated_hours") })); // issue 1: NULL estimate
    const { maxRgt } = await m.issues.all().filter(noDates).aggregate((a) => ({ maxRgt: a.max("rgt") }));
    const present = await m.issues.all().filter(and(eq("id", 1), isNotNull("estimated_hours"))).count();
    const result = { total, maxRgt, redmineTotal: present ? total : null };
    expect(result).toEqual({ total: 0, maxRgt: 0, redmineTotal: null });
    return result;
  });

  // SUPPORTED — Issue#spent_hours / Issue.load_visible_spent_hours (`TimeEntry.where(issue_id: ids)
  // .group(:issue_id).sum(:hours)`), Issue.load_visible_total_spent_hours (time entries JOIN issues JOIN
  // issues parent ON parent.root_id = … AND parent.lft <= … AND parent.rgt >= … GROUP BY parent.id → one
  // subtree semi-join per parent), TimeEntry#other_hours_with_same_user_and_day (the max-hours-per-day
  // validation) and the project total with subprojects. Hours are float; the seed uses binary fractions
  // (0.25, 0.75, 1.5…) — sums of decimal fractions like 0.1 h differ across engines (BUG wordpress-11).
  onEveryEngine(engines, "time tracking: spent_hours, total_spent_hours over subtrees, hours per user per day", async (backend) => {
    const { m } = await site(backend);
    const page = [1, 2, 3, 4, 5];
    const spent = await m.timeEntries.all().filter(inList("issue_id", page)).groupBy("issue_id", (a) => ({ hours: a.sum("hours") }));
    const spentById = Object.fromEntries(spent.map((g) => [Number(g.key), g.hours]).sort((a, b) => a[0]! - b[0]!));
    const totalSpent: Record<number, number> = {};
    for (const parent of await m.issues.getMany(["1", "3"])) {
      const subtree = ids(await m.issues.all().filter(and(eq("root_id", parent.root_id), gte("lft", parent.lft), lte("rgt", parent.rgt))).list());
      totalSpent[parent.id] = (await m.timeEntries.all().filter(inList("issue_id", subtree)).aggregate((a) => ({ h: a.sum("hours") }))).h;
    }
    const sameDay = await m.timeEntries
      .all()
      .filter(and(eq("user_id", 3), eq("spent_on", utc(2026, 1, 6).getTime()), neq("id", 99)))
      .aggregate((a) => ({ h: a.sum("hours") }));
    const projectIds = await subtreeProjectIds(m, 1);
    const projectTotal = (await m.timeEntries.all().filter(inList("project_id", projectIds)).aggregate((a) => ({ h: a.sum("hours"), n: a.count() })));
    const result = { spentById, totalSpent, sameDay: sameDay.h, projectTotal };
    expect(result).toEqual({
      spentById: { 1: 0.5, 2: 3.75, 4: 3.75 },
      totalSpent: { 1: 8, 3: 3.75 },
      sameDay: 1.5,
      projectTotal: { h: 15.25, n: 8 }
    });
    return result;
  });

  // SUPPORTED — Redmine::Helpers::TimeReport#load_hours: `group(criteria + %w(tyear tmonth tweek spent_on))
  // .sum(:hours)`, then rows labelled year = tyear, month = "tyear-tmonth", week = "cwyear-tweek" (the
  // ISO year of spent_on — 2025-12-31 is week 1 of 2026), day = spent_on. Group keys are coerced with
  // Number() (Postgres returns them as strings, BUG redmine-2). The day is grouped as
  // `dateToString(spent_on, "%Y-%m-%d")`: grouping by the `date()` field itself gives a Date on the
  // reference but a number/string elsewhere (BUG redmine-2).
  onEveryEngine(engines, "TimeReport: group by user × activity × tyear/tmonth/tweek/day, sum(hours)", async (backend) => {
    const { m } = await site(backend);
    const projectIds = await subtreeProjectIds(m, 1);
    const groups = await m.timeEntries
      .all()
      .filter(inList("project_id", projectIds))
      .groupByMany([field("user_id"), field("activity_id"), field("tyear"), field("tmonth"), field("tweek"), dateToString(field("spent_on"), "%Y-%m-%d")], (a) => ({ hours: a.sum("hours") }));
    const rows = groups
      .map((g) => {
        const [user, activity, tyear, tmonth, tweek, dayKey] = g.key;
        const spentOn = new Date(`${String(dayKey)}T00:00:00Z`);
        return [Number(user), Number(activity), Number(tyear), `${Number(tyear)}-${Number(tmonth)}`, `${cwyear(spentOn)}-${Number(tweek)}`, String(dayKey), g.hours] as const;
      })
      .sort((a, b) => (a[5] < b[5] ? -1 : a[5] > b[5] ? 1 : a[0] - b[0] || a[1] - b[1]));
    const total = rows.reduce((s, r) => s + r[6], 0);
    const byWeek = new Map<string, number>();
    for (const r of rows) byWeek.set(r[4], (byWeek.get(r[4]) ?? 0) + r[6]);
    const result = { rows, total, byWeek: [...byWeek].sort() };
    expect(result).toEqual({
      rows: [
        [2, 9, 2025, "2025-12", "2026-1", "2025-12-31", 4],
        [2, 11, 2026, "2026-1", "2026-2", "2026-01-06", 0.5],
        [3, 10, 2026, "2026-1", "2026-2", "2026-01-06", 1.5],
        [3, 9, 2026, "2026-1", "2026-2", "2026-01-07", 2.25],
        [4, 10, 2026, "2026-1", "2026-2", "2026-01-09", 0.75],
        [3, 10, 2026, "2026-1", "2026-3", "2026-01-12", 3],
        [3, 10, 2026, "2026-2", "2026-6", "2026-02-03", 2],
        [4, 10, 2026, "2026-2", "2026-6", "2026-02-03", 1.25]
      ],
      total: 15.25,
      byWeek: [["2026-1", 4], ["2026-2", 5], ["2026-3", 3], ["2026-6", 3.25]]
    });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Issue relations and scheduling — app/models/issue_relation.rb, Issue#blocks? / #reschedule_on!
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — IssueRelation: reverse_if_needed (blocked/follows/duplicated/copied_from are stored as
  // their reverse; `relates` is stored with issue_from_id < issue_to_id so the unique index catches a
  // concurrent duplicate), UNIQUE (issue_from_id, issue_to_id), circular_dependency? for relates, Issue#relations
  // (`where('issue_from_id = ? OR issue_to_id = ?').sort` — ordered by TYPES[:order] then id, done in
  // Ruby; here in JS) and Issue.load_relations (`issue_from_id IN (:ids) OR issue_to_id IN (:ids)`).
  // The duplicate-key error is engine-specific (UniqueConstraintError only on reference/SQLite), so the
  // port only checks that the write is refused.
  onEveryEngine(engines, "IssueRelation: normalization, unique (from,to), Issue#relations ordering, load_relations", async (backend) => {
    const { m } = await site(backend);
    const REVERSE: Record<string, string> = { blocked: "blocks", follows: "precedes", duplicated: "duplicates", copied_from: "copied_to" };
    const ORDER: Record<string, number> = { relates: 1, duplicates: 2, duplicated: 3, blocks: 4, blocked: 5, precedes: 6, follows: 7, copied_to: 8, copied_from: 9 };
    let nextId = 6;
    const create = async (from: number, to: number, type: string, delay?: number): Promise<string> => {
      let [f, t, ty] = [from, to, type];
      if (REVERSE[ty]) [f, t, ty] = [to, from, REVERSE[ty]!];
      else if (ty === "relates" && f > t) [f, t] = [t, f];
      if (ty === "relates" && (await m.issueRelations.all().filter(and(eq("issue_from_id", t), eq("issue_to_id", f))).count()) > 0) return "circular";
      const rel = m.issueRelations.createInstance({ uuid: String(nextId), id: nextId, issue_from_id: f, issue_to_id: t, relation_type: ty, ...(ty === "precedes" ? { delay: delay ?? 0 } : {}) });
      try {
        m.issueRelations.save(rel);
        await m.issueRelations.persist();
        nextId++;
        return `created ${f}->${t} ${ty}`;
      } catch {
        return "rejected";
      }
    };
    const outcomes = [
      await create(7, 4, "blocked"), // = 4 blocks 7, already there
      await create(10, 9, "relates"), // = 9 relates 10, but (9,10) is taken by "precedes"
      await create(6, 9, "follows"), // = 9 precedes 6
      await create(10, 1, "relates") // stored 1 relates 10
    ];
    const relations = async (issueId: number) =>
      (await m.issueRelations.all().filter(or(eq("issue_from_id", issueId), eq("issue_to_id", issueId))).list())
        .sort((a, b) => ORDER[a.relation_type]! - ORDER[b.relation_type]! || a.id - b.id)
        .map((r) => `${r.issue_from_id} ${r.relation_type} ${r.issue_to_id}`);
    const loaded = await m.issueRelations.all().filter(or(inList("issue_from_id", [1, 2]), inList("issue_to_id", [1, 2]))).sort("id").list();
    const result = { outcomes, relations9: await relations(9), loaded: ids(loaded), count: await reopen(backend).issueRelations.all().count() };
    expect(result).toEqual({
      outcomes: ["rejected", "rejected", "created 9->6 precedes", "created 1->10 relates"],
      relations9: ["2 relates 9", "9 precedes 10", "9 precedes 6"],
      loaded: [3, 5, 7],
      count: 7
    });
    return result;
  });

  // SUPPORTED — Issue#blocks? (breadth-first over `relations_from.where(relation_type: 'blocks')`, one
  // query per level) and Issue#reschedule_following_issues → IssueRelation#set_issue_to_dates →
  // successor_soonest_start = add_working_days(due_date, 1 + delay) → Issue#reschedule_on! (keeps the
  // working duration). Working-day arithmetic is application code (Redmine::Utils::DateCalculation).
  onEveryEngine(engines, "Issue#blocks? traversal and rescheduling a following issue (precedes + delay)", async (backend) => {
    const { m } = await site(backend);
    // make a chain: 4 blocks 7 (seed), 7 blocks 2
    m.issueRelations.save(m.issueRelations.createInstance({ uuid: "6", id: 6, issue_from_id: 7, issue_to_id: 2, relation_type: "blocks" }));
    await m.issueRelations.persist();
    const blocks = async (from: number, other: number): Promise<boolean> => {
      const all = new Set([from]);
      let last = [from];
      while (last.length) {
        const rels = await m.issueRelations.all().filter(and(inList("issue_from_id", last), eq("relation_type", "blocks"))).list();
        const current = [...new Set(rels.map((r) => r.issue_to_id))].filter((id) => !all.has(id));
        if (current.includes(other)) return true;
        current.forEach((id) => all.add(id));
        last = current;
      }
      return false;
    };
    // move issue 9's due date to Thu 2026-01-29; issue 10 follows it (delay 0)
    await m.issues.patch("9", { due_date: utc(2026, 1, 29), lock_version: inc(1) });
    const predecessor = (await m.issues.get("9"))!;
    for (const rel of await m.issueRelations.all().filter(and(eq("issue_from_id", 9), eq("relation_type", "precedes"))).list()) {
      const soonest = addWorkingDays(predecessor.due_date ?? predecessor.start_date, 1 + (rel.delay ?? 0));
      const follower = (await m.issues.get(String(rel.issue_to_id)))!;
      if (!follower.start_date || follower.start_date.getTime() !== soonest.getTime()) {
        const wd = workingDays(nextWorkingDate(follower.start_date), follower.due_date);
        const start = nextWorkingDate(soonest);
        await m.issues.patch(String(follower.id), { start_date: start, due_date: addWorkingDays(start, wd), lock_version: inc(1) }, { where: eq("lock_version", follower.lock_version) });
      }
    }
    const f = (await reopen(backend).issues.get("10"))!;
    const result = { b4to2: await blocks(4, 2), b2to4: await blocks(2, 4), start: day(f.start_date), due: day(f.due_date), lock: f.lock_version };
    expect(result).toEqual({ b4to2: true, b2to4: false, start: "2026-01-30", due: "2026-02-03", lock: 1 });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Journals — app/models/journal.rb, Issue#prior_assigned_to / .load_visible_last_updated_by / notes
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — Journal#journalize_changes (one journal + one detail per changed attribute, saved with the
  // issue in one transaction), Issue#prior_assigned_to (journals JOIN details WHERE prop_key =
  // 'assigned_to_id' AND old_value IS NOT NULL ORDER BY journals.id DESC → semi-join), Issue.
  // load_visible_last_updated_by / load_visible_last_notes (`group(:journalized_id).maximum(:id)` with
  // Journal.visible_notes_condition: private_notes = false OR user_id = me) and
  // Issue#visible_journals_with_index (order created_on, id; index assigned before hiding private notes).
  onEveryEngine(engines, "journals: journalize_changes, prior_assigned_to, last_updated_by / last_notes, visible_journals_with_index", async (backend) => {
    const { m, orm } = await site(backend);
    // user 4 resolves issue 2 (50% → 90%), with a note
    await orm.transaction(async () => {
      const issue = (await m.issues.get("2"))!;
      const changes: Array<[string, string, string]> = [["status_id", String(issue.status_id), String(RESOLVED)], ["done_ratio", String(issue.done_ratio), "90"]];
      issue.status_id = RESOLVED;
      issue.done_ratio = 90;
      issue.lock_version += 1;
      m.issues.save(issue);
      m.journals.save(m.journals.createInstance({ uuid: "7", id: 7, journalized_id: 2, journalized_type: "Issue", user_id: 4, notes: "Ready for review", created_on: utc(2026, 1, 10, 9) }));
      changes.forEach(([prop_key, old_value, value], i) =>
        m.journalDetails.save(m.journalDetails.createInstance({ uuid: String(11 + i), id: 11 + i, journal_id: 7, property: "attr", prop_key, old_value, value }))
      );
    });
    const r = reopen(backend);
    // prior_assigned_to(issue 1)
    const journalIds = ids(await r.journals.all().filter(and(eq("journalized_type", "Issue"), eq("journalized_id", 1))).list());
    const detail = (await r.journalDetails.all().filter(and(inList("journal_id", journalIds), eq("prop_key", "assigned_to_id"), isNotNull("old_value"))).sort("journal_id", true).sort("id", true).slice(0, 1).list())[0]!;
    const prior = (await r.users.get(detail.old_value))!.login;
    // last_updated_by / last_notes for issues [1, 2, 4], seen by user 2 (no :view_private_notes)
    const me = 2;
    const visible = and(eq("journalized_type", "Issue"), inList("journalized_id", [1, 2, 4]), or(eq("private_notes", false), eq("user_id", me)));
    const lastIds = (await r.journals.all().filter(visible).groupBy("journalized_id", (a) => ({ last: a.max("id") }))).map((g) => g.last);
    const lastUpdatedBy = Object.fromEntries((await r.journals.getMany(lastIds.map(String))).map((j) => [j.journalized_id, j.user_id]));
    const noteIds = (await r.journals.all().filter(and(visible, neq("notes", ""))).groupBy("journalized_id", (a) => ({ last: a.max("id") }))).map((g) => g.last);
    const lastNotes = Object.fromEntries((await r.journals.getMany(noteIds.map(String))).map((j) => [j.journalized_id, j.notes]));
    // visible_journals_with_index(issue 1, user 2)
    const all = await r.journals.all().filter(and(eq("journalized_type", "Issue"), eq("journalized_id", 1))).sort("created_on").sort("id").list();
    const detailCounts = new Map<number, number>();
    for (const d of await r.journalDetails.all().filter(inList("journal_id", ids(all))).list()) detailCounts.set(d.journal_id, (detailCounts.get(d.journal_id) ?? 0) + 1);
    const history = all
      .map((j, i) => ({ j, indice: i + 1 }))
      .filter(({ j }) => !j.private_notes || j.user_id === me)
      .filter(({ j }) => j.notes || detailCounts.get(j.id))
      .map(({ j, indice }) => `#${indice} journal ${j.id}`);
    const issue2 = (await r.issues.get("2"))!;
    const result = { prior, lastUpdatedBy, lastNotes, history, issue2: [issue2.status_id, issue2.done_ratio, issue2.lock_version] };
    expect(result).toEqual({
      prior: "rhill",
      lastUpdatedBy: { 1: 4, 2: 4, 4: 4 },
      lastNotes: { 1: "Investigating the print stylesheet", 2: "Ready for review", 4: "Fixed in r42" },
      history: ["#1 journal 1", "#3 journal 3"],
      issue2: [RESOLVED, 90, 1]
    });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Custom fields — lib/plugins/acts_as_customizable, app/models/query.rb#sql_for_custom_field,
  // lib/redmine/field_format.rb (Numeric#order_statement / #total_for_scope)
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — custom_field_values (available IssueCustomFields + this issue's values; a `multiple`
  // field has one row per value), the polymorphic (customized_type, customized_id) key (the type must be
  // part of every lookup: Project 1's value shares customized_id 1), the list filters "=" (EXISTS …) / "!"
  // (NOT EXISTS …) / "*" (value <> '') as semi-joins, and save_custom_field_values on a multiple field
  // (delete the dropped values, insert the new ones, keep the rest).
  onEveryEngine(engines, "acts_as_customizable: custom_field_values, polymorphic key, list filters (= ! *), multi-value save", async (backend) => {
    const { m, orm } = await site(backend);
    const fields = await m.customFields.all().filter(and(eq("type", "IssueCustomField"), eq("is_for_all", true))).sort("position").list();
    const values = await m.customValues.all().filter(and(eq("customized_type", "Issue"), eq("customized_id", 1))).sort("id").list();
    const customFieldValues = Object.fromEntries(
      fields.map((f) => [
        f.name,
        f.multiple ? values.filter((v) => v.custom_field_id === f.id).map((v) => v.value).sort() : (values.find((v) => v.custom_field_id === f.id)?.value ?? null)
      ])
    );
    const untyped = await m.customValues.all().filter(eq("customized_id", 1)).count();
    const issueValues = (cf: number, e?: Expression) => m.customValues.all().filter(and(eq("customized_type", "Issue"), eq("custom_field_id", cf), ...(e ? [e] : [])));
    const customized = async (cf: number, e?: Expression) => [...new Set((await issueValues(cf, e).list()).map((v) => v.customized_id))].sort((a, b) => a - b);
    const mysqlIssues = await customized(2, inList("value", ["MySQL"]));
    const equals = sortedIds(await m.issues.all().filter(inList("id", mysqlIssues)).list());
    const notEquals = sortedIds(await m.issues.all().filter(notInList("id", mysqlIssues)).list());
    const anyValue = await customized(1, and(isNotNull("value"), neq("value", "")));
    // issue 1's "Database" := [MySQL, SQLite]
    const target = ["MySQL", "SQLite"];
    const existing = values.filter((v) => v.custom_field_id === 2);
    await orm.transaction(async () => {
      for (const v of existing) if (!target.includes(v.value)) m.customValues.remove(v);
      let id = 13;
      for (const t of target) {
        if (!existing.some((v) => v.value === t)) {
          m.customValues.save(m.customValues.createInstance({ uuid: String(id), id: id++, customized_type: "Issue", customized_id: 1, custom_field_id: 2, value: t }));
        }
      }
    });
    const after = (await reopen(backend).customValues.all().filter(and(eq("customized_type", "Issue"), eq("customized_id", 1), eq("custom_field_id", 2))).sort("id").list()).map((v) => [v.id, v.value]);
    const result = { customFieldValues, untyped, typed: values.length, equals, notEquals, anyValue, after };
    expect(result).toEqual({
      customFieldValues: { "Story points": "13", Database: ["MySQL", "PostgreSQL"], "Review date": null },
      untyped: 4,
      typed: 3,
      equals: [1, 2],
      notEquals: [3, 4, 5, 6, 7, 8, 9, 10],
      anyValue: [1, 2, 4, 7],
      after: [[6, "MySQL"], [13, "SQLite"]]
    });
    return result;
  });

  // GAP — numeric custom fields. Redmine filters, orders and totals an `int`/`float` custom field with
  // `CAST(CASE value WHEN '' THEN '0' ELSE value END AS decimal(30,3))`. The ORM has no CAST (and no value
  // expression that parses text), so the natural `gte("value", "10")` compares TEXT: "5" >= "10" and
  // "8" >= "10" are true. Workaround pinned: fetch the field's non-empty values and cast in JS — the
  // filter, the ORDER BY and the SUM all become full scans of that custom field's values, and the issue
  // query can no longer page in the database (sort + slice happen in memory). `date` custom fields
  // (ISO strings) do compare correctly as text.
  onEveryEngine(engines, "GAP int custom field: text comparison is wrong; filter / order / total cast in JS", async (backend) => {
    const { m } = await site(backend);
    const pointsValues = and(eq("customized_type", "Issue"), eq("custom_field_id", 1), neq("value", ""));
    const customized = (rows: Array<{ customized_id: number }>) => [...new Set(rows.map((v) => v.customized_id))].sort((a, b) => a - b);
    const asText = customized(await m.customValues.all().filter(and(pointsValues, gte("value", "10"))).list());
    const candidates = await m.customValues.all().filter(pointsValues).list();
    const cast = customized(candidates.filter((v) => Number(v.value) >= 10));
    const ordered = [...candidates].sort((a, b) => Number(b.value) - Number(a.value) || a.customized_id - b.customized_id).map((v) => v.customized_id);
    const total = candidates.reduce((sum, v) => sum + Number(v.value), 0);
    const reviewBefore = customized(await m.customValues.all().filter(and(eq("customized_type", "Issue"), eq("custom_field_id", 5), neq("value", ""), lte("value", "2026-02-01"))).list());
    const result = { asText, cast, ordered, total, reviewBefore };
    expect(result).toEqual({ asText: [1, 2, 4, 7], cast: [1, 4], ordered: [4, 1, 7, 2], total: 146, reviewBefore: [5] });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Watchers, members — lib/plugins/acts_as_watchable, app/models/watcher.rb, member.rb, member_role.rb
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — watcher_users, the `watched_by(principal)` scope (JOIN watchers WHERE user_id IN (user +
  // group ids) → semi-join), add_watcher (the natural-key uuid makes re-adding idempotent), the
  // (watchable_type, watchable_id, user_id) uniqueness, remove_watcher (`watchers.where(user_id:).delete_all`)
  // and Watcher.any_watched? — with a News watcher sharing watchable_id 1 to keep the type honest.
  onEveryEngine(engines, "acts_as_watchable: watcher_users, watched_by (user + groups), add/remove, any_watched?", async (backend) => {
    const { m } = await site(backend);
    const watcherUsers = async (type: string, id: number) =>
      (await m.watchers.all().filter(and(eq("watchable_type", type), eq("watchable_id", id))).list()).map((w) => w.user_id).sort((a, b) => a - b);
    const principalIds = async (userId: number) => [userId, ...(await m.groupsUsers.all().filter(eq("user_id", userId)).list()).map((g) => g.group_id)];
    const watchedBy = async (userId: number) =>
      [...new Set((await m.watchers.all().filter(and(eq("watchable_type", "Issue"), inList("user_id", await principalIds(userId)))).list()).map((w) => w.watchable_id))].sort((a, b) => a - b);
    const add = (type: string, id: number, user: number, uuid = `${type}:${id}:${user}`) =>
      m.watchers.save(m.watchers.createInstance({ uuid, watchable_type: type, watchable_id: id, user_id: user }));
    const before = { issue1: await watcherUsers("Issue", 1), news1: await watcherUsers("News", 1), watchedBy3: await watchedBy(3) };
    add("Issue", 5, 2);
    add("Issue", 5, 2); // add_watcher twice: same record
    await m.watchers.persist();
    let duplicate = "accepted";
    try {
      add("Issue", 5, 2, "legacy-row-17"); // the same watcher under another identity
      await m.watchers.persist();
    } catch {
      duplicate = "rejected";
    }
    for (const w of await m.watchers.all().filter(and(eq("watchable_type", "Issue"), eq("watchable_id", 1), eq("user_id", 3))).list()) m.watchers.remove(w);
    await m.watchers.persist();
    const anyWatched = async (issueIds: number[], userId: number) =>
      (await m.watchers.all().filter(and(eq("watchable_type", "Issue"), inList("watchable_id", issueIds), inList("user_id", await principalIds(userId)))).count()) > 0;
    const r = reopen(backend);
    const result = {
      before,
      issue5: (await r.watchers.all().filter(and(eq("watchable_type", "Issue"), eq("watchable_id", 5))).list()).map((w) => w.uuid),
      duplicate,
      issue1After: (await r.watchers.all().filter(and(eq("watchable_type", "Issue"), eq("watchable_id", 1))).list()).map((w) => w.user_id),
      anyWatched: [await anyWatched([5, 6], 4), await anyWatched([5], 4)]
    };
    expect(result).toEqual({
      before: { issue1: [2, 3], news1: [3], watchedBy3: [1, 2, 6] },
      issue5: ["Issue:5:2"],
      duplicate: "rejected",
      issue1After: [2],
      anyWatched: [true, false]
    });
    return result;
  });

  // SUPPORTED — memberships: UNIQUE (user_id, project_id); MemberRole#add_role_to_subprojects (after_create:
  // `member.project.children.where(inherit_members: true)` → Member.find_or_initialize_by(project_id:,
  // user_id:) + a MemberRole with inherited_from), MemberRole#remove_inherited_roles
  // (`MemberRole.where(inherited_from: id).destroy_all`, recursively) + #remove_member_if_empty, and
  // Project#users (active Users joined through members → semi-join).
  onEveryEngine(engines, "members: unique (user,project), inherited roles to subprojects, cascade removal, Project#users", async (backend) => {
    const { m, orm } = await site(backend);
    let nextId = 8;
    const addRole = async (memberId: number, roleId: number, inheritedFrom?: number): Promise<number> => {
      const id = nextId++;
      m.memberRoles.save(m.memberRoles.createInstance({ uuid: String(id), id, member_id: memberId, role_id: roleId, ...(inheritedFrom ? { inherited_from: inheritedFrom } : {}) }));
      await m.memberRoles.persist();
      // after_create :add_role_to_subprojects
      const member = (await m.members.get(String(memberId)))!;
      const project = (await m.projects.get(String(member.project_id)))!;
      if (project.rgt - project.lft > 1) {
        for (const child of await m.projects.all().filter(and(eq("parent_id", project.id), eq("inherit_members", true))).list()) {
          let childMember = (await m.members.all().filter(and(eq("project_id", child.id), eq("user_id", member.user_id))).list())[0];
          if (!childMember) {
            const mid = nextId++;
            childMember = m.members.createInstance({ uuid: String(mid), id: mid, user_id: member.user_id, project_id: child.id });
            m.members.save(childMember);
            await m.members.persist();
          }
          await addRole(childMember.id, roleId, id);
        }
      }
      return id;
    };
    const destroyRole = async (memberRoleId: number): Promise<void> => {
      const mr = (await m.memberRoles.get(String(memberRoleId)))!;
      m.memberRoles.remove(mr);
      await m.memberRoles.persist();
      if ((await m.memberRoles.all().filter(eq("member_id", mr.member_id)).count()) === 0) {
        m.members.remove((await m.members.get(String(mr.member_id)))!);
        await m.members.persist();
      }
      for (const inherited of await m.memberRoles.all().filter(eq("inherited_from", mr.id)).list()) await destroyRole(inherited.id);
    };
    const membership = async () =>
      (await m.members.all().filter(eq("user_id", 4)).sort("project_id").list()).map((x) => x.project_id);
    // add rhill (4) to Cookbook (1) as Developer
    m.members.save(m.members.createInstance({ uuid: "100", id: 100, user_id: 4, project_id: 1 }));
    await m.members.persist();
    const roleId = await addRole(100, DEVELOPER);
    const afterAdd = await membership();
    const inherited = (await m.memberRoles.all().filter(eq("inherited_from", roleId)).list()).map((x) => [x.role_id, x.inherited_from]);
    let duplicate = "accepted";
    try {
      await orm.transaction(async () => {
        m.members.save(m.members.createInstance({ uuid: "101", id: 101, user_id: 4, project_id: 1 }));
      });
    } catch {
      duplicate = "rejected";
    }
    await destroyRole(roleId);
    const afterDestroy = await membership();
    // Project#users of OnlineStore (2): active Users among its members (the group is a member too)
    const memberUserIds = (await m.members.all().filter(eq("project_id", 2)).list()).map((x) => x.user_id);
    const users = (await m.users.all().filter(and(inList("id", memberUserIds), eq("type", "User"), eq("status", 1))).sort("login").list()).map((u) => u.login);
    const result = { afterAdd, inherited, duplicate, afterDestroy, users };
    expect(result).toEqual({ afterAdd: [1, 2, 3], inherited: [[DEVELOPER, roleId]], duplicate: "rejected", afterDestroy: [2], users: ["dlopper", "rhill"] });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Workflows, enumerations — app/models/issue_status.rb, workflow_*.rb, enumeration.rb,
  // lib/redmine/acts/positioned.rb, Project#activities
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — IssueStatus.new_statuses_allowed: statuses JOIN workflows (type 'WorkflowTransition' —
  // the STI table also holds WorkflowPermission rows) WHERE old_status_id = ? (0 for a new issue),
  // role_id IN (…), tracker_id = ?, and the author/assignee rule (`author = ? OR assignee = ?` /
  // `author = false AND assignee = false`), distinct, ordered by position. Plus the readonly-field rules
  // (WorkflowPermission).
  onEveryEngine(engines, "IssueStatus.new_statuses_allowed (WorkflowTransition STI, author/assignee rules) + WorkflowPermission", async (backend) => {
    const { m } = await site(backend);
    const allowed = async (statusId: number, roleIds: number[], trackerId: number, author: boolean, assignee: boolean) => {
      const where: Expression[] = [eq("type", "WorkflowTransition"), eq("old_status_id", statusId), inList("role_id", roleIds), eq("tracker_id", trackerId)];
      if (!(author && assignee)) where.push(author || assignee ? or(eq("author", author), eq("assignee", assignee)) : and(eq("author", false), eq("assignee", false)));
      const newIds = [...new Set((await m.workflows.all().filter(and(...where)).list()).map((w) => w.new_status_id))];
      return (await m.issueStatuses.all().filter(inList("id", newIds)).sort("position").list()).map((st) => st.name);
    };
    const readonly = (await m.workflows.all().filter(and(eq("type", "WorkflowPermission"), eq("tracker_id", BUG), inList("role_id", [DEVELOPER]), eq("old_status_id", NEW), eq("rule", "readonly"))).list()).map((w) => w.field_name);
    const result = {
      newIssue: await allowed(0, [DEVELOPER], BUG, false, false),
      fromNew: await allowed(NEW, [DEVELOPER], BUG, false, false),
      asAuthor: await allowed(NEW, [DEVELOPER], BUG, true, false),
      asBoth: await allowed(NEW, [DEVELOPER], BUG, true, true),
      twoRoles: await allowed(NEW, [DEVELOPER, MANAGER], BUG, false, false),
      feature: await allowed(ASSIGNED, [DEVELOPER], FEATURE, false, false),
      asAssignee: await allowed(ASSIGNED, [DEVELOPER], BUG, false, true),
      readonly
    };
    expect(result).toEqual({
      newIssue: ["New"],
      fromNew: ["Assigned"],
      asAuthor: ["Assigned", "Feedback", "Rejected"],
      asBoth: ["Assigned", "Feedback", "Rejected"],
      twoRoles: ["Assigned", "Resolved"],
      feature: ["Closed"],
      asAssignee: ["Resolved", "Feedback"],
      readonly: ["due_date"]
    });
    return result;
  });

  // SUPPORTED — Enumeration (STI on `type`): IssuePriority.default, check_default
  // (`Enumeration.where(type:).update_all(is_default: false)` before saving the new default),
  // acts_as_positioned with scope [:project_id, :parent_id] (+ the STI type): insert_position
  // (`position >= ? AND id <> ?` → `position + 1`), shift_positions (`position BETWEEN min AND max`, and
  // Redmine checks the UPDATE's row count against max - min — `patchWhere` returns it), remove_position;
  // a NULL scope value is `IS NULL` (the project-level override list is separate) — and Project#activities
  // (system + project activities minus the overridden ones, active only).
  onEveryEngine(engines, "Enumeration STI: default, check_default, acts_as_positioned insert/shift/remove, Project#activities", async (backend) => {
    const { m } = await site(backend);
    const priorities = eq("type", "IssuePriority");
    const scope = and(priorities, isNull("project_id"), isNull("parent_id"));
    const names = async () => (await m.enumerations.all().filter(scope).sort("position").list()).map((e) => `${e.position}:${e.name}`);
    const defaultBefore = (await m.enumerations.all().filter(and(priorities, eq("is_default", true))).list())[0]!.name;
    // check_default for High. The direct port, `patchWhere(priorities, { is_default: false })`, throws on
    // SQLite ("Provided value cannot be bound to SQLite parameter 1" — a boolean `set` is bound raw: BUG
    // magento-9), so the rows are loaded and saved instead (read-modify-write, one write per priority).
    for (const e of await m.enumerations.all().filter(and(priorities, eq("is_default", true))).list()) m.enumerations.save({ ...e, is_default: false });
    const high = (await m.enumerations.get("6"))!;
    m.enumerations.save({ ...high, is_default: true });
    await m.enumerations.persist();
    // insert "Trivial" at position 1
    m.enumerations.save(m.enumerations.createInstance({ uuid: "15", id: 15, type: "IssuePriority", name: "Trivial", position: 1 }));
    await m.enumerations.persist();
    const inserted = await m.enumerations.patchWhere(and(scope, gte("position", 1), neq("id", 15)), { position: inc(1) });
    const afterInsert = await names();
    // move "Immediate" (8) from 6 to 2: offset = 6 <=> 2 = 1
    const [from, to] = [(await m.enumerations.get("8"))!.position, 2];
    await m.enumerations.patch("8", { position: to });
    const [min, max] = [Math.min(from, to), Math.max(from, to)];
    const shifted = await m.enumerations.patchWhere(and(scope, neq("id", 8), between("position", min, max)), { position: inc(Math.sign(from - to)) });
    const afterShift = await names();
    // destroy "Trivial" → remove_position
    const trivial = (await m.enumerations.get("15"))!;
    m.enumerations.remove(trivial);
    await m.enumerations.persist();
    await m.enumerations.patchWhere(and(scope, gte("position", trivial.position), neq("id", 15)), { position: inc(-1) });
    // Project#activities(project 1)
    const activityScope = and(eq("type", "TimeEntryActivity"), or(isNull("project_id"), eq("project_id", 1)));
    const overridden = (await m.enumerations.all().filter(and(eq("type", "TimeEntryActivity"), eq("project_id", 1), isNotNull("parent_id"))).list()).map((e) => e.parent_id);
    const activities = async (includeInactive: boolean) =>
      (await m.enumerations.all().filter(and(activityScope, notInList("id", overridden), ...(includeInactive ? [] : [eq("active", true)]))).sort("position").sort("id").list()).map((e) => e.name);
    const r = reopen(backend);
    const result = {
      defaultBefore,
      defaultAfter: (await r.enumerations.all().filter(and(priorities, eq("is_default", true))).list()).map((e) => e.name),
      inserted, afterInsert, shifted, shiftOk: shifted === max - min, afterShift,
      final: (await r.enumerations.all().filter(scope).sort("position").list()).map((e) => `${e.position}:${e.name}`),
      activities: await activities(false),
      allActivities: await activities(true)
    };
    expect(result).toEqual({
      defaultBefore: "Normal",
      defaultAfter: ["High"],
      inserted: 5,
      afterInsert: ["1:Trivial", "2:Low", "3:Normal", "4:High", "5:Urgent", "6:Immediate"],
      shifted: 4,
      shiftOk: true,
      afterShift: ["1:Trivial", "2:Immediate", "3:Low", "4:Normal", "5:High", "6:Urgent"],
      final: ["1:Immediate", "2:Low", "3:Normal", "4:High", "5:Urgent"],
      activities: ["Design", "QA"],
      allActivities: ["Design", "Development", "QA"]
    });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Users, settings, search — app/models/user.rb, setting.rb, lib/plugins/acts_as_searchable
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // GAP — case-insensitive identity. User.find_by_login tries the exact login, then `LOWER(login) = ?`;
  // `validates_uniqueness_of :login, case_sensitive: false` (and a `lower(login)` expression index on
  // Postgres/SQLite); Enumeration.named / Version.named use `LOWER(name) = LOWER(?)`. The ORM has no
  // case-insensitive equality, collation or expression index (only ci prefix/suffix/substring match,
  // ASCII-folded). Workaround pinned: an app-maintained lower-cased shadow (`login_key`) carrying the
  // unique index — every write path must keep it in sync — and a JS fold over the candidates for `named`.
  // A group has no login: its shadow stays absent, and NULLs-distinct keeps several groups legal.
  // `Project.like` (LOWER(identifier) LIKE LOWER('%…%')) maps directly to ci `includesText`.
  onEveryEngine(engines, "GAP case-insensitive login / named: lower-cased shadow column, JS fold", async (backend) => {
    const { m } = await site(backend);
    const findByLogin = async (login: string): Promise<number | null> => {
      const exact = (await m.users.all().filter(eq("login", login)).list()).find((u) => u.login === login);
      if (exact) return exact.id;
      return (await m.users.all().filter(eq("login_key", login.toLowerCase())).list())[0]?.id ?? null;
    };
    const register = async (id: number, login: string, type = "User"): Promise<string> => {
      try {
        m.users.save(m.users.createInstance({ uuid: String(id), id, type, login, ...(login ? { login_key: login.toLowerCase() } : {}) }));
        await m.users.persist();
        return "ok";
      } catch {
        return "rejected";
      }
    };
    const named = async (type: string, arg: string) =>
      (await m.enumerations.all().filter(eq("type", type)).sort("id").list()).filter((e) => e.name.toLowerCase() === arg.trim().toLowerCase()).map((e) => e.id);
    const like = (arg: string) => or(includesText("identifier", arg, { caseInsensitive: true }), includesText("name", arg, { caseInsensitive: true }));
    const result = {
      exactOnly: ids(await m.users.all().filter(eq("login", "JSmith")).list()),
      found: [await findByLogin("jsmith"), await findByLogin("JSmith"), await findByLogin("nobody")],
      register: [await register(20, "JSMITH"), await register(21, "jsmith2"), await register(22, "", "Group"), await register(23, "", "Group")],
      named: await named("IssuePriority", "  hIGH "),
      like: sortedIds(await m.projects.all().filter(like("MOBI")).list())
    };
    expect(result).toEqual({ exactOnly: [], found: [2, 2, null], register: ["rejected", "ok", "ok", "ok"], named: [6], like: [3, 5] });
    return result;
  });

  // SUPPORTED — Setting[name] = value (Setting#[]= : find_or_default(name) then save; the name is unique)
  // as an upsert on the unique key, and Setting.find_by(name:).
  onEveryEngine(engines, "Setting[name] = value: upsert on a unique name", async (backend) => {
    const { m } = await site(backend);
    await m.settings.upsert(eq("name", "app_title"), { set: { value: "My Redmine", updated_on: utc(2026, 1, 2) }, setOnInsert: { name: "app_title" } });
    await m.settings.upsert(eq("name", "per_page_options"), { set: { value: "25,50,100", updated_on: utc(2026, 1, 2) }, setOnInsert: { name: "per_page_options" } });
    let duplicate = "accepted";
    try {
      m.settings.save(m.settings.createInstance({ uuid: "dup", name: "text_formatting", value: "textile" }));
      await m.settings.persist();
    } catch {
      duplicate = "rejected";
    }
    const r = reopen(backend);
    const result = {
      settings: (await r.settings.all().sort("name").list()).map((x) => [x.name, x.value]),
      appTitle: (await r.settings.all().filter(eq("name", "app_title")).list())[0]?.value,
      duplicate
    };
    expect(result).toEqual({
      settings: [["app_title", "My Redmine"], ["cross_project_subtasks", "tree"], ["parent_issue_dates", "derived"], ["per_page_options", "25,50,100"], ["text_formatting", "common_mark"]],
      appTitle: "My Redmine",
      duplicate: "rejected"
    });
    return result;
  });

  // SUPPORTED — Redmine::Search via acts_as_searchable: every token must match (all_words) in ANY searchable
  // column (`(subject LIKE ? OR description LIKE ?) AND (…)`, case-insensitive — ILIKE on Postgres, LIKE on
  // MySQL's ci collation), a second query over journals.notes (private notes excluded), each returning
  // `[updated_on, id]` ranks ordered `updated_on DESC, id DESC` and limited, merged and re-sorted in Ruby.
  // ASCII tokens fold correctly everywhere; see the next GAP for Cyrillic.
  onEveryEngine(engines, "search: tokens × columns (ci), journals notes, ranks by updated_on desc, id desc, limit", async (backend) => {
    const { m } = await site(backend);
    const visibleProjects = ids(await m.projects.all().filter(inList("status", [STATUS_ACTIVE, STATUS_CLOSED])).list());
    const tokenMatch = (columns: string[], tokens: string[]) =>
      and(...tokens.map((t) => or(...columns.map((c) => includesText(c, t, { caseInsensitive: true })))));
    const ranks = async (e: Expression, limit: number) =>
      (await m.issues.all().filter(and(inList("project_id", visibleProjects), e)).sort("updated_on", true).sort("id", true).slice(0, limit).list()).map((i) => [i.updated_on.getTime(), i.id] as const);
    const search = async (tokens: string[], limit = 10) => {
      const direct = await ranks(tokenMatch(["subject", "description"], tokens), limit);
      const journalHits = (await m.journals.all().filter(and(eq("journalized_type", "Issue"), eq("private_notes", false), tokenMatch(["notes"], tokens))).list()).map((j) => j.journalized_id);
      const viaJournals = await ranks(inList("id", journalHits), limit);
      const merged = [...new Map([...direct, ...viaJournals].map((r) => [r[1], r])).values()].sort((a, b) => b[0] - a[0] || b[1] - a[1]);
      return merged.slice(0, limit).map((r) => r[1]);
    };
    const result = {
      printRecipes: await search(["PRINT", "recipe"]),
      footer: await search(["footer"]),
      r42: await search(["r42"]),
      ie11: await search(["ie11"]), // only in a private note
      limited: await search(["e"], 3)
    };
    expect(result).toEqual({ printRecipes: [1], footer: [10, 9], r42: [4], ie11: [], limited: [7, 4, 10] }); // 4 via its journal
    return result;
  });

  // GAP — Unicode case folding in search. Redmine::Database.like uses `unaccent(x) ILIKE unaccent(?)` on
  // Postgres (Unicode-aware, accent-insensitive) and the ci collation on MySQL, so "ошибка" finds
  // "Ошибка сохранения". The ORM's case-insensitive match folds ASCII only (documented), on every engine.
  // Workaround pinned: fetch the candidate issues and fold in JS (`toLocaleLowerCase`) — a scan of the
  // whole visible issue set per search, no paging in the database.
  onEveryEngine(engines, "GAP search with non-ASCII tokens: ci match folds ASCII only; JS fold over candidates", async (backend) => {
    const { m } = await site(backend);
    const token = "ошибка";
    const native = ids(await m.issues.all().filter(includesText("subject", token, { caseInsensitive: true })).list());
    const candidates = await m.issues.all().filter(inList("project_id", [1, 3, 4, 5])).list();
    const folded = sortedIds(candidates.filter((i) => `${i.subject}\n${i.description ?? ""}`.toLocaleLowerCase().includes(token.toLocaleLowerCase())));
    const caseSensitive = ids(await m.issues.all().filter(includesText("subject", "Ошибка")).list());
    const result = { native, folded, caseSensitive };
    expect(result).toEqual({ native: [], folded: [5], caseSensitive: [5] });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Issue queries — app/models/issue_query.rb / query.rb (sql_for_field operators), IssuesController#index
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — the issue list: open issues (status_id IN open statuses — the `o` operator's subquery),
  // in visible projects, "assigned to me or my groups" (`assigned_to_id IN (me + group ids)`), sorted
  // `updated_on DESC, id DESC` (four issues tie on updated_on), offset pagination (Redmine::Pagination:
  // OFFSET/LIMIT + a COUNT) — and keyset `page()` agrees with it.
  onEveryEngine(engines, "issue list: filters, updated_on desc + id desc with ties, offset pages + count, keyset agrees", async (backend) => {
    const { m } = await site(backend);
    const open = await statusIds(m, false);
    const visibleProjects = ids(await m.projects.all().filter(inList("status", [STATUS_ACTIVE, STATUS_CLOSED])).list());
    const base = m.issues.all().filter(and(inList("status_id", open), inList("project_id", visibleProjects)));
    const sorted = base.sort("updated_on", true).sort("id", true);
    const count = await base.count();
    const perPage = 3;
    const offsetPages: number[][] = [];
    for (let offset = 0; offset < count; offset += perPage) offsetPages.push(ids(await sorted.slice(offset, offset + perPage).list()));
    const keysetPages: number[][] = [];
    let page = await sorted.page({ limit: perPage });
    keysetPages.push(ids(page.items));
    while (page.hasMore) {
      page = await sorted.page({ limit: perPage, after: page.nextCursor });
      keysetPages.push(ids(page.items));
    }
    const mine = ids(await sorted.filter(inList("assigned_to_id", [3, ...(await m.groupsUsers.all().filter(eq("user_id", 3)).list()).map((g) => g.group_id)])).list());
    const result = { count, offsetPages, keysetPages, mine };
    expect(result).toEqual({
      count: 8,
      offsetPages: [[7, 6, 4], [10, 9, 5], [2, 1]],
      keysetPages: [[7, 6, 4], [10, 9, 5], [2, 1]],
      mine: [7, 6, 9, 2, 1]
    });
    return result;
  });

  // SUPPORTED — Query#sql_for_field operators over nullable columns and dates: "!*" (IS NULL), "*"
  // (IS NOT NULL), "!" (`x IS NULL OR x NOT IN (…)` — notInList keeps NULLs), the overdue rule
  // (`due_date < today AND status open`), "<t+" / "><" date ranges, float "=" as BETWEEN v±1e-5, "!*" on
  // a float, closed_on ranges, and clearing an optional date (a user empties "Due date").
  onEveryEngine(engines, "IssueQuery operators: none / any / not (NULL-aware), date ranges, overdue, float ±1e-5, clearing a date", async (backend) => {
    const { m } = await site(backend);
    const q = async (e: Expression) => sortedIds(await m.issues.all().filter(e).list());
    const today = utc(2026, 1, 21);
    const open = await statusIds(m, false);
    const before = {
      none: await q(isNull("assigned_to_id")),
      any: await q(isNotNull("assigned_to_id")),
      not3: await q(notInList("assigned_to_id", [3])),
      overdue: await q(and(lt("due_date", today.getTime()), inList("status_id", open))),
      dueNextWeek: await q(between("due_date", today.getTime(), today.getTime() + 7 * DAY)),
      startedBetween: await q(between("start_date", utc(2026, 1, 6).getTime(), utc(2026, 1, 9).getTime())),
      estimate25: await q(between("estimated_hours", 2.5 - 1e-5, 2.5 + 1e-5)),
      noEstimate: await q(isNull("estimated_hours")),
      closedInJanuary: await q(and(gte("closed_on", utc(2026, 1, 1).getTime()), lt("closed_on", utc(2026, 2, 1).getTime()))),
      notClosedStatus: await q(not(inList("status_id", await statusIds(m, true))))
    };
    await m.issues.patch("10", { due_date: unset(), lock_version: inc(1) });
    const noDue = sortedIds(await reopen(backend).issues.all().filter(isNull("due_date")).list());
    const result = { ...before, noDue };
    expect(result).toEqual({
      none: [3, 5, 8, 10],
      any: [1, 2, 4, 6, 7, 9],
      not3: [3, 4, 5, 6, 8, 10],
      overdue: [1, 2, 4, 5],
      dueNextWeek: [9, 10],
      startedBetween: [2, 3, 4],
      estimate25: [4],
      noEstimate: [1, 5, 8, 10],
      closedInJanuary: [3, 8],
      notClosedStatus: [1, 2, 4, 5, 6, 7, 9, 10],
      noDue: [6, 8, 10]
    });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Concurrency and atomicity — optimistic locking (issues.lock_version), Issue#save transactions
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — optimistic locking: Rails adds `WHERE lock_version = ?` and bumps it on every update; a
  // stale form raises ActiveRecord::StaleObjectError ("Data has been updated by another user"). Ported as
  // a conditional patch: `patch(id, { …, lock_version: inc(1) }, { where: eq("lock_version", seen) })`
  // resolves null when the guard fails. Sequential stale detection agrees on every engine; for
  // concurrent writers see the GAP below.
  onEveryEngine(engines, "lock_version: a stale update is refused (StaleObjectError)", async (backend) => {
    const { m } = await site(backend);
    const seen = (await m.issues.get("1"))!.lock_version;
    const first = await m.issues.patch("1", { subject: "Cannot print recipes (Firefox)", lock_version: inc(1) }, { where: eq("lock_version", seen) });
    const stale = await m.issues.patch("1", { subject: "Cannot print", lock_version: inc(1) }, { where: eq("lock_version", seen) });
    const row = (await reopen(backend).issues.get("1"))!;
    const result = { first: first?.lock_version ?? null, stale, final: [row.subject, row.lock_version] };
    expect(result).toEqual({ first: 1, stale: null, final: ["Cannot print recipes (Firefox)", 1] });
    return result;
  });

  // GAP — Issue#save in one transaction: Redmine creates a subtask inside `transaction { lock_nested_set {
  // update_all(CASE …) }; INSERT issue; INSERT journal }`. The natural port — `patchWhere` on the tx
  // scope — only runs on engines with interactive transactions (Postgres/MySQL); on the reference,
  // SQLite, IndexedDB and Mongo `orm.transaction` is write-batching and refuses an immediate write
  // (pinned in the next test). Workaround pinned here: read the rows the CASE update would touch, shift
  // them in JS and `save()` them, so the whole unit is queued writes that commit or roll back together on
  // every engine. Costs: the set-based UPDATE becomes a read + N row writes, and there is no lock — on
  // the write-batching engines another writer can shift the tree between the read and the commit
  // (Redmine takes `lock_nested_set` / an advisory lock precisely for this).
  onEveryEngine(engines, "GAP atomic subtask creation (nested-set shift + issue + journal) as queued writes in one transaction", async (backend) => {
    const { m, orm } = await site(backend);
    const createSubtask = async (id: number, parentId: number, fail: boolean) =>
      orm.transaction(async (tx) => {
        const issues = tx.repository<RedmineModels["issues"]>("rm_issues");
        const journals = tx.repository<RedmineModels["journals"]>("rm_journals");
        const parent = (await issues.get(String(parentId)))!;
        const lft = parent.rgt; // a new last child goes where the parent's rgt is
        for (const row of await issues.all().filter(and(eq("root_id", parent.root_id), or(gte("lft", lft), gte("rgt", lft)))).list()) {
          issues.save({ ...row, lft: row.lft >= lft ? row.lft + 2 : row.lft, rgt: row.rgt >= lft ? row.rgt + 2 : row.rgt });
        }
        issues.save(issues.createInstance({ uuid: String(id), id, project_id: parent.project_id, tracker_id: BUG, status_id: NEW, priority_id: 5, author_id: 2, subject: `Subtask ${id}`, parent_id: parentId, root_id: parent.root_id, lft, rgt: lft + 1 }));
        journals.save(journals.createInstance({ uuid: String(100 + id), id: 100 + id, journalized_id: parentId, journalized_type: "Issue", user_id: 2, notes: "", created_on: utc(2026, 1, 10) }));
        if (fail) throw new Error("validation failed");
      });
    let rolledBack = "no";
    try {
      await createSubtask(11, 2, true);
    } catch {
      rolledBack = "yes";
    }
    const afterFailure = (await reopen(backend).issues.all().filter(eq("root_id", 1)).sort("lft").list()).map((x) => [x.id, x.lft, x.rgt]);
    await createSubtask(11, 2, false);
    const r = reopen(backend);
    const result = {
      rolledBack,
      afterFailure,
      afterSuccess: (await r.issues.all().filter(eq("root_id", 1)).sort("lft").list()).map((x) => [x.id, x.lft, x.rgt]),
      journal: (await r.journals.get("111"))?.journalized_id ?? null
    };
    expect(result).toEqual({
      rolledBack: "yes",
      afterFailure: [[1, 1, 8], [2, 2, 3], [3, 4, 7], [4, 5, 6]],
      afterSuccess: [[1, 1, 10], [2, 2, 5], [11, 3, 4], [3, 6, 9], [4, 7, 8]],
      journal: 2
    });
    return result;
  });

  // ═══════════════════════════════════════════════════════════════════════════════════════════════
  // Text, Unicode, ids
  // ═══════════════════════════════════════════════════════════════════════════════════════════════

  // SUPPORTED — Redmine is used in every script: subjects and descriptions with Cyrillic, CJK, emoji (an
  // astral code point), combining marks and RTL text round-trip, compare by exact equality, and prefix-match
  // (`startsWith` → LIKE 'x%' push-down). A ~50 KB (UTF-8) description (a pasted stack trace) round-trips; over
  // 64 KB, MySQL refuses it (`text()` is TEXT there; Redmine makes issues.description / journals.notes
  // 16 MB MEDIUMTEXT/LONGTEXT on MySQL — BUG redmine-5).
  onEveryEngine(engines, "Unicode subjects and a 50 KB description round-trip; equality and prefix match", async (backend) => {
    const { m } = await site(backend);
    const subjects: Array<[number, string]> = [
      [21, "Не работает экспорт в PDF"],
      [22, "PDF出力が文字化けする"],
      [23, "Crash 💥 on emoji in subject 👍🏽"],
      [24, "Café crème — é vs é"],
      [25, "שגיאה בייצוא"]
    ];
    const trace = Array.from({ length: 800 }, (_, i) => `  at Redmine::Export::PDF line ${i} — ошибка 例外 ✓`).join("\n");
    for (const [id, subject] of subjects) {
      m.issues.save(m.issues.createInstance({ uuid: String(id), id, project_id: 1, tracker_id: BUG, status_id: NEW, priority_id: 5, author_id: 2, subject, root_id: id, lft: 1, rgt: 2, ...(id === 21 ? { description: trace } : {}) }));
    }
    await m.issues.persist();
    const r = reopen(backend);
    const back = await r.issues.getMany(subjects.map(([id]) => String(id)));
    const result = {
      roundTrip: back.map((i) => i.subject),
      descriptionBytes: new TextEncoder().encode(back[0]!.description).length,
      descriptionIntact: back[0]!.description === trace,
      equality: ids(await r.issues.all().filter(eq("subject", "PDF出力が文字化けする")).list()),
      prefix: sortedIds(await r.issues.all().filter(startsWith("subject", "Не ")).list()),
      combining: ids(await r.issues.all().filter(includesText("subject", "é")).list())
    };
    expect(result.descriptionBytes).toBeGreaterThan(45_000);
    expect(result.descriptionBytes).toBeLessThan(65_535);
    expect(result).toMatchObject({ roundTrip: subjects.map(([, s]) => s), descriptionIntact: true, equality: [22], prefix: [21], combining: [24] });
    return result;
  });

  // SUPPORTED — ids. Redmine's ids are `integer` (int4 on Postgres/MySQL, ceiling 2,147,483,647). The ORM's
  // `integer()` is a bigint column on Postgres/MySQL and a JS double, so ids past the int4 ceiling work
  // (filter, sort, IN, FK lookups, GROUP BY keys after Number()); ids beyond 2^53 are not representable
  // (no bigint type) — Redmine never needs them.
  onEveryEngine(engines, "ids past the int4 ceiling: filter, sort, IN, foreign keys, group keys", async (backend) => {
    const { m } = await site(backend);
    const big = 3_000_000_000;
    m.issues.save(m.issues.createInstance({ uuid: String(big), id: big, project_id: 1, tracker_id: BUG, status_id: NEW, priority_id: 5, author_id: 2, subject: "Imported", root_id: big, lft: 1, rgt: 2 }));
    m.timeEntries.save(m.timeEntries.createInstance({ uuid: String(big + 1), id: big + 1, project_id: 1, user_id: 2, issue_id: big, hours: 1, activity_id: 10, spent_on: utc(2026, 1, 13), tyear: 2026, tmonth: 1, tweek: 3 }));
    await m.issues.persist();
    const r = reopen(backend);
    const groups = await r.timeEntries.all().filter(gt("issue_id", 2_147_483_647)).groupBy("issue_id", (a) => ({ h: a.sum("hours") }));
    const result = {
      byId: (await r.issues.get(String(big)))?.id ?? null,
      gt: ids(await r.issues.all().filter(gt("id", 2_147_483_647)).list()),
      top: ids(await r.issues.all().sort("id", true).slice(0, 2).list()),
      in: ids(await r.issues.all().filter(inList("root_id", [big])).list()),
      groups: groups.map((g) => [Number(g.key), g.h])
    };
    expect(result).toEqual({ byId: big, gt: [big], top: [big, 10], in: [big], groups: [[big, 1]] });
    return result;
  });
});

// ═════════════════════════════════════════════════════════════════════════════════════════════════
// Engine-specific GAP pins (plain `it`, not onEveryEngine: the engines legitimately differ)
// ═════════════════════════════════════════════════════════════════════════════════════════════════
describe("redmine GAP pins on specific engines", () => {
  // GAP — concurrent optimistic locking. `patch(…, { where })` is one atomic UPDATE … WHERE only on
  // backends with `patchMany` (SQLite, Mongo); on the reference, IndexedDB, Postgres and MySQL it is
  // read-then-write (documented in the README). Two users submitting the same issue form at once both
  // pass the `lock_version = 0` guard there, and the second silently overwrites the first — exactly the
  // lost update Redmine's StaleObjectError exists to prevent. Pinned on the deterministic engines.
  it("GAP concurrent lock_version guard: both writers win on the reference, exactly one on SQLite", async () => {
    const race = async (backend: Backend) => {
      const { m } = await site(backend);
      const outcome = await Promise.all([
        m.issues.patch("1", { subject: "Alice's edit", lock_version: inc(1) }, { where: eq("lock_version", 0) }),
        m.issues.patch("1", { subject: "Bob's edit", lock_version: inc(1) }, { where: eq("lock_version", 0) })
      ]);
      const row = (await reopen(backend).issues.get("1"))!;
      return { winners: outcome.filter(Boolean).length, lock_version: row.lock_version };
    };
    expect(await race(engines.reference())).toEqual({ winners: 2, lock_version: 1 }); // lost update
    const sqlite = await engines.list.find((e) => e.name === "SQLite")!.open();
    expect(await race(sqlite!)).toEqual({ winners: 1, lock_version: 1 });
  });

  // GAP — the natural port of Issue#save's set-based nested-set update inside a transaction:
  // `tx.repository("rm_issues").patchWhere(…)` is refused on write-batching engines (reference, SQLite —
  // which has real transactions but no `SQLiteBackend.transaction`, see magento-5 —, IndexedDB, Mongo),
  // and works on Postgres (a real interactive transaction).
  it("GAP patchWhere inside orm.transaction: refused on the reference, committed on Postgres", async () => {
    const natural = async (backend: Backend) => {
      const { orm } = await site(backend);
      try {
        await orm.transaction(async (tx) => {
          await tx.repository<RedmineModels["issues"]>("rm_issues").patchWhere(and(eq("root_id", 1), gte("rgt", 3)), { rgt: add(field("rgt"), 2) });
        });
        return (await reopen(backend).issues.get("1"))!.rgt;
      } catch (error) {
        return (error as Error).message.split(" —")[0];
      }
    };
    expect(await natural(engines.reference())).toBe("patchWhere() cannot run inside a transaction on a non-transactional backend");
    const pg = await engines.list.find((e) => e.name === "Postgres")!.open();
    if (pg) expect(await natural(pg)).toBe(10);
  });
});

