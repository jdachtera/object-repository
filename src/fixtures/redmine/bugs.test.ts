/**
 * Bugs found while porting Redmine, kept as regression tests: each case asserts the correct behaviour.
 * Engine-specific cases open that engine directly; the live engines skip when unreachable.
 */
import { describe, expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { integer, text, boolean, date, float } from "../../properties/factories.ts";
import { and, eq, inList, isNull, lt } from "../../expressions/builders.ts";
import { field, cond, cmp } from "../../expressions/values.ts";
import { useEngines } from "../../testing/engines.testutil.ts";

const engines = useEngines("rm_");
const open = async (name: string): Promise<Backend | null> => engines.list.find((e) => e.name === name)!.open();
const utc = (y: number, m: number, d: number): Date => new Date(Date.UTC(y, m - 1, d));

/** The issue columns the date-aggregate bugs need. */
function issuesOn(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  return orm.define({
    name: "rm_issues",
    properties: { id: integer(), parent_id: integer(), fixed_version_id: integer(), start_date: date(), due_date: date(), estimated_hours: float() }
  });
}

async function seedChildren(backend: Backend) {
  const issues = issuesOn(backend);
  issues.save(issues.createInstance({ uuid: "2", id: 2, parent_id: 1, fixed_version_id: 2, start_date: utc(2026, 1, 6), due_date: utc(2026, 1, 10) }));
  issues.save(issues.createInstance({ uuid: "3", id: 3, parent_id: 1, fixed_version_id: 2, start_date: utc(2026, 1, 8), due_date: utc(2026, 1, 15) }));
  await issues.persist();
  return issues;
}

describe("redmine bugs", () => {
  // redmine-1 · An aggregate over a `date()` field returns the real value on the reference and IndexedDB, which
  // reduce in memory, as on the engines that push it down over stored epoch ms. That holds for min/max of a
  // date and for a value expression comparing one (`cmp(field("due_date"), "<", today)`). Redmine:
  // Issue#recalculate_attributes_for (`p.children.minimum(:start_date)` / `maximum(:due_date)`),
  // Version#start_date, "overdue issues" counts.
  it("redmine-1: minimum(:start_date) over children is the earliest date on the reference", async () => {
    const issues = await seedChildren(engines.reference());
    const { first } = await issues.all().filter(eq("parent_id", 1)).aggregate((a) => ({ first: a.min(field("start_date")) }));
    expect(first).toBe(utc(2026, 1, 6).getTime());
  });

  it("redmine-1 (control): the same aggregate on SQLite returns the epoch of 2026-01-06", async () => {
    const issues = await seedChildren((await open("SQLite"))!);
    const { first, last } = await issues.all().filter(eq("parent_id", 1)).aggregate((a) => ({ first: a.min(field("start_date")), last: a.max(field("due_date")) }));
    expect([first, last]).toEqual([utc(2026, 1, 6).getTime(), utc(2026, 1, 15).getTime()]);
  });

  // IndexedDB reduces in memory like the reference.
  it("redmine-1: an overdue count (sum of cond(due_date < today)) counts the overdue issues on IndexedDB", async () => {
    const issues = await seedChildren((await open("IndexedDB"))!);
    const today = utc(2026, 1, 12).getTime();
    const { overdue } = await issues.all().filter(eq("fixed_version_id", 2)).aggregate((a) => ({ overdue: a.sum(cond(cmp(field("due_date"), "<", today), 1, 0)) }));
    expect(overdue).toBe(1);
  });

  // redmine-2 · `groupBy` keys are decoded through the property codec on every engine: a `date()` key is a
  // `Date` (the type `groupBy` declares, `key: T[K]`), a `boolean()` key a boolean. Redmine:
  // Redmine::Helpers::TimeReport groups by `spent_on`; Issue.count_and_group_by groups by
  // `issue_statuses.is_closed`.
  for (const name of ["SQLite", "Mongo"]) {
    it(`redmine-2: groupBy("spent_on") returns a Date key on ${name}`, async (context) => {
      const backend = await open(name);
      if (!backend) return context.skip();
      const entries = new RepositoryManager({ backend }).define({ name: "rm_time_entries", properties: { hours: float(), spent_on: date() } });
      entries.save(entries.createInstance({ uuid: "1", hours: 1.5, spent_on: utc(2026, 1, 6) }));
      entries.save(entries.createInstance({ uuid: "2", hours: 0.5, spent_on: utc(2026, 1, 6) }));
      await entries.persist();
      const [group] = await entries.all().groupBy("spent_on", (a) => ({ hours: a.sum("hours") }));
      expect(group!.key).toBeInstanceOf(Date);
    });
  }

  it("redmine-2: groupBy over a boolean (issue_statuses.is_closed) returns true, not 1, on SQLite", async () => {
    const statuses = new RepositoryManager({ backend: (await open("SQLite"))! }).define({ name: "rm_issue_statuses", properties: { name: text(), is_closed: boolean() } });
    statuses.save(statuses.createInstance({ uuid: "5", name: "Closed", is_closed: true }));
    await statuses.persist();
    const [group] = await statuses.all().groupBy("is_closed", (a) => ({ n: a.count() }));
    expect(group!.key).toBe(true);
  });

  // redmine-3 · MySQL builds an index whose physical name `<model>_<name>` is longer than MySQL's 64-character
  // identifier limit. Rails' generated names are long:
  // `index_issue_relations_on_issue_from_id_and_issue_to_id` becomes a 73-character physical name, and
  // IssueRelation#reverse_if_needed relies on that unique index to refuse duplicate relations.
  it("redmine-3: MySQL builds a unique index whose physical name exceeds 64 characters", async (context) => {
    const backend = await open("MySQL");
    if (!backend) return context.skip();
    const errors: unknown[] = [];
    const orm = new RepositoryManager({ backend, onProvisionError: (_model, error) => errors.push(error) });
    const relations = orm.define({
      name: "rm_issue_relations",
      properties: { issue_from_id: integer(), issue_to_id: integer(), relation_type: text() },
      indexes: [{ name: "index_issue_relations_on_issue_from_id_and_issue_to_id", fields: ["issue_from_id", "issue_to_id"], unique: true }]
    });
    await orm.ready();
    relations.save(relations.createInstance({ uuid: "1", issue_from_id: 4, issue_to_id: 7, relation_type: "blocks" }));
    await relations.persist();
    let outcome = "accepted";
    try {
      relations.save(relations.createInstance({ uuid: "2", issue_from_id: 4, issue_to_id: 7, relation_type: "relates" }));
      await relations.persist();
    } catch {
      outcome = "rejected";
    }
    expect({ outcome, reported: errors.length > 0 }).toEqual({ outcome: "rejected", reported: false });
  });

  // redmine-4 · Mongo: writes made right after `define()` wait for the model's index build, so a unique index
  // refuses duplicates written before it finished. Redmine's importers write as soon as the app boots. To make
  // the race deterministic the index build is delayed here.
  it("redmine-4: Mongo refuses duplicates written right after define() with E11000 and builds the index", async (context) => {
    const backend = await open("Mongo");
    if (!backend) return context.skip();
    type Coll = { createIndex: (...args: unknown[]) => Promise<unknown> };
    const db = (backend as unknown as { db: { collection: (name: string) => Coll } }).db;
    const collection = db.collection.bind(db);
    db.collection = (name: string) => {
      const coll = collection(name);
      const createIndex = coll.createIndex.bind(coll);
      coll.createIndex = async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return createIndex(...args);
      };
      return coll;
    };
    try {
      const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
      const members = orm.define({
        name: "rm_members",
        properties: { user_id: integer(), project_id: integer() },
        indexes: [{ name: "members_user_project", fields: ["user_id", "project_id"], unique: true }]
      });
      members.save(members.createInstance({ uuid: "1", user_id: 2, project_id: 1 }));
      members.save(members.createInstance({ uuid: "2", user_id: 2, project_id: 1 }));
      const error = await members.persist().then(
        () => null,
        (e: unknown) => e
      );
      expect((error as { cause?: { message?: string } } | null)?.cause?.message).toMatch(/E11000/);
      const indexes = (await (db as unknown as { collection: (n: string) => { indexes: () => Promise<Array<{ name: string }>> } }).collection("rm_members").indexes()).map((i) => i.name);
      expect(indexes).toContain("members_user_project");
    } finally {
      db.collection = collection;
    }
  });

  // redmine-7 · Read-side IN-lists over more than 32,766 values (SQLite) or 65,535 (Postgres) answer: the
  // parameters must be chunked, as writes are. Without joins, IN-lists are the port's join strategy, and the
  // library's own relation-filter rewrite and batched relation loads produce them too (Version#spent_hours,
  // `watched_by`, a 40k-issue CSV export's preload).
  it("redmine-7: inList with 40,000 issue ids answers on SQLite", async () => {
    const entries = new RepositoryManager({ backend: (await open("SQLite"))! }).define({ name: "rm_time_entries", properties: { issue_id: integer(), hours: float() } });
    entries.save(entries.createInstance({ uuid: "1", issue_id: 7, hours: 2 }));
    await entries.persist();
    const issueIds = Array.from({ length: 40_000 }, (_, i) => i + 1);
    const { h } = await entries.all().filter(inList("issue_id", issueIds)).aggregate((a) => ({ h: a.sum("hours") }));
    expect(h).toBe(2);
  });

  it("redmine-7: getMany of 40,000 uuids answers on SQLite", async () => {
    const issues = new RepositoryManager({ backend: (await open("SQLite"))! }).define({ name: "rm_issues", properties: { id: integer() } });
    issues.save(issues.createInstance({ uuid: "7", id: 7 }));
    await issues.persist();
    const found = await issues.getMany(Array.from({ length: 40_000 }, (_, i) => String(i + 1)));
    expect(found.map((i) => i.id)).toEqual([7]);
  });

  it("redmine-7: inList with 70,000 ids answers on Postgres (past the 65,536 parameter count)", async (context) => {
    const backend = await open("Postgres");
    if (!backend) return context.skip();
    const entries = new RepositoryManager({ backend }).define({ name: "rm_time_entries", properties: { issue_id: integer(), hours: float() } });
    entries.save(entries.createInstance({ uuid: "1", issue_id: 7, hours: 2 }));
    await entries.persist();
    const n = await entries.all().filter(inList("issue_id", Array.from({ length: 70_000 }, (_, i) => i + 1))).count();
    expect(n).toBe(1);
  });

  // redmine-5 · MySQL `text()` holds more than 64 KB. Redmine makes issues.description and journals.notes
  // 16 MB on MySQL because pasted logs and stack traces exceed 64 KB routinely.
  it("redmine-5: a 70 KB journal note is stored on MySQL", async (context) => {
    const backend = await open("MySQL");
    if (!backend) return context.skip();
    const journals = new RepositoryManager({ backend }).define({ name: "rm_journals", properties: { journalized_id: integer(), notes: text() } });
    const notes = "NoMethodError (undefined method `name' for nil)\n".repeat(1500); // ~70 KB
    journals.save(journals.createInstance({ uuid: "1", journalized_id: 1, notes }));
    await journals.persist();
    expect((await journals.get("1"))!.notes.length).toBe(notes.length);
  });

  // redmine-6 · live Postgres compares and orders text by code point, as the other engines do.
  // ProjectNestedSet#target_lft places a project after its siblings whose `name < :name`; with Redmine's own
  // fixture names, "eCookbook" must not sort before "OnlineStore".
  it("redmine-6: siblings with name < 'OnlineStore' exclude 'eCookbook' on live Postgres (code point order)", async (context) => {
    const backend = await open("Postgres");
    if (!backend) return context.skip();
    const projects = new RepositoryManager({ backend }).define({ name: "rm_projects", properties: { name: text(), parent_id: integer(), rgt: integer() } });
    projects.save(projects.createInstance({ uuid: "1", name: "eCookbook", rgt: 2 }));
    projects.save(projects.createInstance({ uuid: "2", name: "OnlineStore", rgt: 4 }));
    await projects.persist();
    const before = (await projects.all().filter(and(isNull("parent_id"), lt("name", "OnlineStore"))).list()).map((p) => p.name);
    expect(before).toEqual([]); // the reference: "OnlineStore" < "eCookbook" (O = U+004F < e = U+0065)
  });

  // redmine-8 · SQLite: `patchWhere`/`patch` can set a `boolean()`. Redmine: Enumeration#check_default
  // (`Enumeration.where(type:).update_all(is_default: false)`).
  it("redmine-8: Enumeration#check_default update_all(is_default: false) writes on SQLite", async () => {
    const enums = new RepositoryManager({ backend: (await open("SQLite"))! }).define({ name: "rm_enumerations", properties: { type: text(), name: text(), is_default: boolean() } });
    enums.save(enums.createInstance({ uuid: "5", type: "IssuePriority", name: "Normal", is_default: true }));
    await enums.persist();
    expect(await enums.patchWhere(eq("type", "IssuePriority"), { is_default: false })).toBe(1);
  });
});
