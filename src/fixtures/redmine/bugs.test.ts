/**
 * Bugs found while porting Redmine — minimal reproductions, now regression tests: each asserts the correct
 * behaviour as a plain `it` (the bugs are fixed). Each one was run once as a plain `it` before the fix and
 * failed for the reason stated in its comment. Engine-specific bugs open that engine
 * directly; the live engines skip (rather than pass) when unreachable.
 *
 * redmine-1 … redmine-4 and redmine-7 are new. redmine-5, -6 and -8 were reported by the wordpress/magento
 * fixtures too; they are pinned here with the Redmine code path that hits them.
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
  // redmine-1 · An aggregate over a `date()` field is computed over HYDRATED instances on the in-memory
  // reference and IndexedDB (QueryCollection.aggregate / groupByKeys fall back to `applyAggregates` over
  // `fetchAll()`, whose rows carry `Date` objects), and `aggregateReduce.numericValues` drops every
  // non-number — so min/max/sum of a date is 0 there, while SQLite/Postgres/MySQL/Mongo push the
  // aggregate down over the stored epoch-ms and return the real value. A value expression comparing a
  // date inside an aggregate (`cmp(field("due_date"), "<", today)`) likewise never matches there.
  // Redmine: Issue#recalculate_attributes_for (`p.children.minimum(:start_date)` / `maximum(:due_date)`
  // for derived parent dates), Version#start_date (`fixed_issues.minimum(:start_date)`), Version#due_date
  // fallbacks, and "overdue issues" counts. The parent's start date becomes 1970-01-01 on the reference.
  // Confirmed as a plain `it`: "expected +0 to be 1767657600000".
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

  // Confirmed as a plain `it`: "expected +0 to be 1" (IndexedDB has no aggregate push-down and inherits
  // the reference's fallback).
  it("redmine-1: an overdue count (sum of cond(due_date < today)) counts the overdue issues on IndexedDB", async () => {
    const issues = await seedChildren((await open("IndexedDB"))!);
    const today = utc(2026, 1, 12).getTime();
    const { overdue } = await issues.all().filter(eq("fixed_version_id", 2)).aggregate((a) => ({ overdue: a.sum(cond(cmp(field("due_date"), "<", today), 1, 0)) }));
    expect(overdue).toBe(1);
  });

  // redmine-2 · `groupBy` keys are not decoded through the property codec on the push-down engines: a
  // `date()` key comes back as the epoch NUMBER on SQLite/MySQL/Mongo and as a numeric STRING on
  // Postgres, while the reference/IndexedDB return a `Date` — the type `groupBy` declares (`key: T[K]`).
  // A `boolean()` key comes back as 1 on SQLite (and MySQL). (Postgres integer keys as strings and MySQL
  // boolean keys were reported as wordpress-6; the date keys and SQLite booleans are new here.) Redmine:
  // Redmine::Helpers::TimeReport groups by `spent_on` (the "day" column) and Issue.count_and_group_by /
  // Version#load_counts group by `issue_statuses.is_closed`. Confirmed as a plain `it`: "expected
  // 1767657600000 to be an instance of Date" (SQLite) and "expected 1 to be true" (SQLite boolean).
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

  // redmine-3 · MySQL: an index whose physical name `<model>_<name>` is longer than MySQL's 64-character
  // identifier limit is never created — `CREATE INDEX` fails with ER_TOO_LONG_IDENT and
  // `SqlBackend.provision` swallows it (`.catch(() => {})`), so a declared UNIQUE constraint silently
  // does not exist (and neither `onProvisionError` nor `ready()` reports it, contrary to UPGRADING.md's
  // "Provisioning failures are reported"). Rails' generated names are long: Redmine's
  // `index_issue_relations_on_issue_from_id_and_issue_to_id` (20111201201315) becomes a 73-character
  // physical name, so duplicate issue relations are accepted — which IssueRelation#reverse_if_needed
  // relies on the index to prevent ("so that uniqueness index in DB is triggered on concurrent access").
  // Postgres truncates to 63 characters and builds it. Confirmed as a plain `it`: the second insert
  // resolves, "expected 'accepted' to be 'rejected'".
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

  // redmine-4 · Mongo: `define()` starts building a model's indexes asynchronously, and MongoBackend's
  // `persist()` used not to wait for them (the SQL backends gate every write on `ensure(model)`). Writes made
  // right after `define()` — the README quick start's own pattern — raced the unique-index build:
  // duplicates were accepted, the index build then failed on them, and the collection was left with NO
  // unique index. Redmine's importers (members, issue_relations, watchers) write as soon as the app boots.
  // Fixed: persist awaits the model's index build. To make the race deterministic the index build is
  // delayed here, so a persist that does not wait stores both duplicates every time.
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
      expect((error as { message?: string } | null)?.message).toMatch(/E11000/);
      const indexes = (await (db as unknown as { collection: (n: string) => { indexes: () => Promise<Array<{ name: string }>> } }).collection("rm_members").indexes()).map((i) => i.name);
      expect(indexes).toContain("members_user_project");
    } finally {
      db.collection = collection;
    }
  });

  // redmine-7 · Reads build one bound parameter per IN-list value and never chunk (writes are chunked at
  // 500 rows "to stay well under driver parameter limits"): an `inList` / `getMany` over more than 32,766
  // values throws "too many SQL variables" on SQLite, and over 65,535 on Postgres the 16-bit parameter
  // count wraps ("bind message has 4464 parameter formats but 0 parameters"). Reference, IndexedDB, MySQL
  // and Mongo answer. Without joins, IN-lists ARE the port's join strategy — and the library's own
  // relation-filter rewrite (`preprocessWhere` → `inList(relation, uuids)`) and batched relation loads
  // produce them too: Version#spent_hours (time entries of the version's issues), `watched_by`, custom
  // field filters ("issues whose cf_N matches"), a 40k-issue CSV export's relation preload. Redmine
  // instances with 10^5–10^6 issues are common. Confirmed as a plain `it`: "too many SQL variables".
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

  // Confirmed as a plain `it`: "bind message has 4464 parameter formats but 0 parameters".
  it("redmine-7: inList with 70,000 ids answers on Postgres (past the 65,536 parameter count)", async (context) => {
    const backend = await open("Postgres");
    if (!backend) return context.skip();
    const entries = new RepositoryManager({ backend }).define({ name: "rm_time_entries", properties: { issue_id: integer(), hours: float() } });
    entries.save(entries.createInstance({ uuid: "1", issue_id: 7, hours: 2 }));
    await entries.persist();
    const n = await entries.all().filter(inList("issue_id", Array.from({ length: 70_000 }, (_, i) => i + 1))).count();
    expect(n).toBe(1);
  });

  // redmine-5 (same root cause as wordpress-4 / magento-3) · MySQL maps `text()` to TEXT (65,535 bytes).
  // Redmine makes issues.description and journals.notes 16 MB on MySQL (20161010081301 /
  // 20161010081600) because pasted logs and stack traces exceed 64 KB routinely. Confirmed as a plain
  // `it`: "Data too long for column 'notes' at row 1".
  it("redmine-5: a 70 KB journal note is stored on MySQL", async (context) => {
    const backend = await open("MySQL");
    if (!backend) return context.skip();
    const journals = new RepositoryManager({ backend }).define({ name: "rm_journals", properties: { journalized_id: integer(), notes: text() } });
    const notes = "NoMethodError (undefined method `name' for nil)\n".repeat(1500); // ~70 KB
    journals.save(journals.createInstance({ uuid: "1", journalized_id: 1, notes }));
    await journals.persist();
    expect((await journals.get("1"))!.notes.length).toBe(notes.length);
  });

  // redmine-6 (same root cause as wordpress-1 / magento-1) · live Postgres compares and orders text by the
  // database collation (en_US.utf8), the reference and every other engine by code point.
  // ProjectNestedSet#target_lft places a project after its siblings whose `name < :name` — with Redmine's
  // own fixture names, "eCookbook" < "OnlineStore" on Postgres but not elsewhere, so the same tree gets
  // different lft/rgt (and a keyset cursor over a name skips rows). Confirmed as a plain `it`:
  // "expected [ 'eCookbook' ] to deeply equal []".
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

  // redmine-8 (same root cause as magento-9) · SQLite: a `patchWhere`/`patch` that sets a `boolean()` binds
  // the raw JS boolean ("Provided value cannot be bound to SQLite parameter 1"). Redmine:
  // Enumeration#check_default (`Enumeration.where(type:).update_all(is_default: false)`), Project#close's
  // siblings, Journal private_notes toggles. Confirmed as a plain `it`: that TypeError.
  it("redmine-8: Enumeration#check_default update_all(is_default: false) writes on SQLite", async () => {
    const enums = new RepositoryManager({ backend: (await open("SQLite"))! }).define({ name: "rm_enumerations", properties: { type: text(), name: text(), is_default: boolean() } });
    enums.save(enums.createInstance({ uuid: "5", type: "IssuePriority", name: "Normal", is_default: true }));
    await enums.persist();
    expect(await enums.patchWhere(eq("type", "IssuePriority"), { is_default: false })).toBe(1);
  });
});
