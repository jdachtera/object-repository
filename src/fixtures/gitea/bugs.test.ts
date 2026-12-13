/**
 * Bugs found while porting Gitea, kept as regression tests: each case asserts the correct behaviour. Controls
 * show the same code is right elsewhere. Engine-specific cases open that engine directly; the live engines
 * skip when unreachable.
 */
import { describe, expect, it } from "vitest";
import type { Backend } from "../../core/Backend.ts";
import { RepositoryManager } from "../../repository/RepositoryManager.ts";
import { integer, text, boolean } from "../../properties/factories.ts";
import { and, eq, inList } from "../../expressions/builders.ts";
import { field, cond, cmp, allOf, mul, div, sub, mod, year, switchExpr } from "../../expressions/values.ts";
import { useEngines } from "../../testing/engines.testutil.ts";

const engines = useEngines("gt_");
const open = async (name: string): Promise<Backend | null> => (name === "reference" ? engines.reference() : engines.list.find((e) => e.name === name)!.open());

const NOW = 1_767_225_600; // 2026-01-01T00:00:00Z in unix seconds

describe("gitea bugs", () => {
  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-1 · `select()` with a computed field built from cond / switchExpr / cmp / allOf / anyOf / negate /
  // datePart / dateToString fetches the fields the expression reads, on every engine. Gitea: the "nearduedate"
  // sort key (`CASE WHEN issue.deadline_unix = 0 … THEN 253370764800 … END`), the heatmap's date bucket.
  for (const engine of ["reference", "SQLite", "Postgres"]) {
    it(`gitea-1: select({ key: cond(…) }) fetches the fields it reads [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      const orm = new RepositoryManager({ backend });
      const issues = orm.define({ name: "gt_issue", properties: { id: integer(), deadline_unix: integer() } });
      await orm.ready();
      issues.save(issues.createInstance({ uuid: "1", id: 1, deadline_unix: 0 }));
      issues.save(issues.createInstance({ uuid: "2", id: 2, deadline_unix: NOW }));
      await issues.persist();
      const rows = await issues.all().sort("id").select({ key: cond(cmp(field("deadline_unix"), "=", 0), 253_370_764_800, field("deadline_unix")) });
      expect(rows.map((r) => r.key)).toEqual([253_370_764_800, NOW]);
    });
  }

  it("gitea-1: select({ y: year(…) }) and select({ k: switchExpr(…) }) fetch the fields they read [reference]", async () => {
    const orm = new RepositoryManager({ backend: engines.reference() });
    const milestones = orm.define({ name: "gt_milestone", properties: { id: integer(), is_closed: boolean(), num_issues: integer(), deadline_unix: integer() } });
    milestones.save(milestones.createInstance({ uuid: "1", id: 1, is_closed: true, num_issues: 0, deadline_unix: 0 }));
    milestones.save(milestones.createInstance({ uuid: "2", id: 2, is_closed: false, num_issues: 3, deadline_unix: NOW }));
    await milestones.persist();
    const years = await milestones.all().sort("id").select({ y: year(mul(field("deadline_unix"), 1000)) });
    const kinds = await milestones.all().sort("id").select({ k: switchExpr([[allOf(cmp(field("is_closed"), "=", true), cmp(field("num_issues"), "=", 0)), 1]], 2) });
    expect(years.map((r) => r.y)).toEqual([1970, 2026]);
    expect(kinds.map((r) => r.k)).toEqual([1, 2]);
  });

  it("gitea-1 (control): an arithmetic computed field projects the field it reads", async () => {
    const orm = new RepositoryManager({ backend: engines.reference() });
    const issues = orm.define({ name: "gt_issue", properties: { id: integer(), num_comments: integer() } });
    issues.save(issues.createInstance({ uuid: "1", id: 1, num_comments: 2 }));
    await issues.persist();
    const [row] = await issues.all().select({ n: mul(field("num_comments"), 10) });
    expect(row!.n).toBe(20);
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-2 · A computed write (`patch`/`patchWhere` with a value expression) into an `integer()` column is held
  // to the field's schema like a literal: 66.67 is refused on every engine (not stored, not rounded to 67).
  // Gitea: UpdateMilestoneCounters' `completeness = 100*num_closed_issues/num_issues` is integer division
  // (2 of 3 closed → 66); `div` is float division.
  async function completenessAfterPatch(backend: Backend): Promise<{ outcome: string; stored: number }> {
    const orm = new RepositoryManager({ backend });
    const milestones = orm.define({ name: "gt_milestone", properties: { id: integer(), is_closed: boolean(), num_issues: integer(), num_closed_issues: integer(), completeness: integer() } });
    await orm.ready();
    milestones.save(milestones.createInstance({ uuid: "1", id: 1, is_closed: false, num_issues: 3, num_closed_issues: 2, completeness: 33 }));
    await milestones.persist();
    let outcome = "written";
    try {
      await milestones.patchWhere(eq("id", 1), {
        completeness: cond(
          allOf(cmp(field("is_closed"), "=", true), cmp(field("num_issues"), "=", 0)),
          100,
          div(mul(100, field("num_closed_issues")), cond(cmp(field("num_issues"), ">", 0), field("num_issues"), 1))
        )
      });
    } catch (error) {
      outcome = `refused: ${(error as Error).name}: ${(error as Error).message}`;
    }
    const fresh = new RepositoryManager({ backend }).define({ name: "gt_milestone", properties: { completeness: integer() } });
    return { outcome, stored: (await fresh.get("1"))!.completeness };
  }

  const refused = { outcome: "refused: ValidationError: Expected an integer", stored: 33 };

  it("gitea-2: a computed patch of 66.666… into an integer() column is refused [reference]", async () => {
    expect(await completenessAfterPatch(engines.reference())).toEqual(refused);
  });

  it("gitea-2: the same computed patch is refused, not rounded to 67 [MySQL]", async (context) => {
    const backend = await open("MySQL");
    if (!backend) return context.skip();
    expect(await completenessAfterPatch(backend)).toEqual(refused);
  });

  it("gitea-2: the same computed patch is refused by the schema, not by the database [Postgres]", async (context) => {
    const backend = await open("Postgres");
    if (!backend) return context.skip();
    expect(await completenessAfterPatch(backend)).toEqual(refused);
  });

  for (const engine of ["SQLite", "IndexedDB", "Postgres (pg-mem)", "Mongo"]) {
    it(`gitea-2: the same computed patch is refused [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      expect(await completenessAfterPatch(backend)).toEqual(refused);
    });
  }

  // The workaround the port uses (and the integer division Gitea means): truncate via `x - x % n` — shown on
  // the reference and MySQL.
  for (const engine of ["reference", "MySQL"]) {
    it(`gitea-2 (control): integer division as (x - x % n) / n writes 66 [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      const orm = new RepositoryManager({ backend });
      const milestones = orm.define({ name: "gt_milestone", properties: { id: integer(), num_issues: integer(), num_closed_issues: integer(), completeness: integer() } });
      await orm.ready();
      milestones.save(milestones.createInstance({ uuid: "1", id: 1, num_issues: 3, num_closed_issues: 2, completeness: 0 }));
      await milestones.persist();
      const x = mul(100, field("num_closed_issues"));
      await milestones.patchWhere(eq("id", 1), { completeness: div(sub(x, mod(x, field("num_issues"))), field("num_issues")) });
      const fresh = new RepositoryManager({ backend }).define({ name: "gt_milestone", properties: { completeness: integer() } });
      expect((await fresh.get("1"))!.completeness).toBe(66);
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-3 · A `text()` value containing U+0000 is refused by `text()` validation on every engine (Postgres text
  // cannot hold NUL), before any store sees the write, so the rest of the batch is kept. Gitea strips NUL itself
  // (sanitizeDatabaseStringContent, after go-gitea/gitea#28890).
  const nulTitle = async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const issues = orm.define({ name: "gt_issue", properties: { name: text() } });
    await orm.ready();
    issues.save(issues.createInstance({ uuid: "0", name: "clean" }));
    let refused = "accepted";
    try {
      issues.save(issues.createInstance({ uuid: "1", name: "pasted from a log\u0000 file" }));
    } catch (error) {
      refused = (error as Error).name;
    }
    await issues.persist();
    const fresh = new RepositoryManager({ backend }).define({ name: "gt_issue", properties: { name: text() } });
    const stored = (await fresh.all().list()).map((issue) => issue.name);
    return { refused, stored, search: await fresh.all().filter(eq("name", "pasted from a log\u0000 file")).count() };
  };
  it("gitea-3: an issue title containing NUL is refused by text() validation, the rest of the batch kept [Postgres]", async (context) => {
    const backend = await open("Postgres");
    if (!backend) return context.skip();
    expect(await nulTitle(backend)).toEqual({ refused: "ValidationError", stored: ["clean"], search: 0 });
  });

  it("gitea-3 (control): the same NUL title is refused alike on SQLite and the reference", async () => {
    expect(await nulTitle((await open("SQLite"))!)).toEqual(await nulTitle(engines.reference()));
    expect(await nulTitle(engines.reference())).toEqual({ refused: "ValidationError", stored: ["clean"], search: 0 });
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-4 · MySQL: `text()` holds more than 64 KB. Gitea declares issue.content, comment.content and
  // comment.patch LONGTEXT; a 70 KB issue body (a pasted log) must be stored.
  it("gitea-4: a 70 KB issue body is stored [MySQL]", async (context) => {
    const backend = await open("MySQL");
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const issues = orm.define({ name: "gt_issue", properties: { content: text() } });
    await orm.ready();
    const body = "panic: runtime error: index out of range [3] with length 3\n".repeat(1_200); // ~70 KB
    issues.save(issues.createInstance({ uuid: "1", content: body }));
    await issues.persist();
    const fresh = new RepositoryManager({ backend }).define({ name: "gt_issue", properties: { content: text() } });
    expect((await fresh.get("1"))!.content.length).toBe(body.length);
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-5 · `groupByExpr` over a numeric value expression returns numeric keys on every engine (Postgres numeric
  // and MySQL DECIMAL come back from the driver as strings). Gitea: getUserHeatmapData's `created_unix / 900 * 900`.
  for (const engine of ["Postgres", "MySQL"]) {
    it(`gitea-5: heatmap bucket keys (x - x % 900) come back as numbers [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      const orm = new RepositoryManager({ backend });
      const actions = orm.define({ name: "gt_action", properties: { user_id: integer(), created_unix: integer() } });
      await orm.ready();
      actions.save(actions.createInstance({ uuid: "1", user_id: 3, created_unix: NOW + 100 }));
      actions.save(actions.createInstance({ uuid: "2", user_id: 3, created_unix: NOW + 899 }));
      await actions.persist();
      const [bucket] = await actions.all().filter(eq("user_id", 3)).groupByExpr(sub(field("created_unix"), mod(field("created_unix"), 900)), (a) => ({ n: a.count() }));
      expect(bucket!.key).toBeTypeOf("number");
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-6 · SQLite (Gitea's default database): `patch`/`patchWhere` can carry a boolean. SetIssueAsClosed's
  // guarded `UPDATE issue SET is_closed = true … WHERE is_closed = false` and deleteTimes' `SET deleted = true`.
  it("gitea-6: closing an issue with a guarded boolean patch writes it [SQLite]", async () => {
    const orm = new RepositoryManager({ backend: (await open("SQLite"))! });
    const issues = orm.define({ name: "gt_issue", properties: { is_closed: boolean(), closed_unix: integer() } });
    issues.save(issues.createInstance({ uuid: "1", is_closed: false, closed_unix: 0 }));
    await issues.persist();
    const closed = await issues.patch("1", { is_closed: true, closed_unix: NOW }, { where: eq("is_closed", false) });
    expect(closed?.is_closed).toBe(true);
  });

  it("gitea-6: deleteTimes' patchWhere({ deleted: true }) writes the boolean [SQLite]", async () => {
    const orm = new RepositoryManager({ backend: (await open("SQLite"))! });
    const times = orm.define({ name: "gt_tracked_time", properties: { issue_id: integer(), user_id: integer(), time: integer(), deleted: boolean() } });
    times.save(times.createInstance({ uuid: "1", issue_id: 1, user_id: 3, time: 3600, deleted: false }));
    await times.persist();
    expect(await times.patchWhere(and(eq("issue_id", 1), eq("user_id", 3), eq("deleted", false)), { deleted: true })).toBe(1);
  });

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-7 · Concurrent `orm.transaction()` calls are isolated on the batching engines (reference, SQLite,
  // IndexedDB, Mongo): (a) a transaction that throws must not discard another in-flight transaction's writes, and
  // (b) one that commits must not commit another's half-done writes. Gitea is a web server: two requests at once,
  // one creating an issue, one failing. Postgres and MySQL run each transaction on its own connection (control).
  async function interleaved(backend: Backend, aFails: boolean): Promise<{ a: string; b: string; stored: string[] }> {
    const defineComments = (orm: RepositoryManager) => orm.define({ name: "gt_comment", properties: { issue_id: integer(), content: text() } });
    const orm = new RepositoryManager({ backend });
    const comments = defineComments(orm);
    await orm.ready();
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => (releaseA = resolve));
    // request A: queues its comment, then awaits more work (Gitea's NewIssue reads milestone, labels, …)
    const a = orm.transaction(async (tx) => {
      const r = tx.repository<typeof comments>("gt_comment");
      r.save(r.createInstance({ uuid: "A", issue_id: 1, content: "from request A" }));
      await gateA;
      if (aFails) throw new Error("A fails");
    });
    // request B: queues its comment, then fails (or succeeds) while A is still running
    const b = orm.transaction(async (tx) => {
      const r = tx.repository<typeof comments>("gt_comment");
      r.save(r.createInstance({ uuid: "B", issue_id: 1, content: "from request B" }));
      if (!aFails) throw new Error("B fails");
    });
    const bOutcome = await b.then(() => "committed", () => "rolled back");
    releaseA();
    const aOutcome = await a.then(() => "committed", () => "rolled back");
    const stored = (await defineComments(new RepositoryManager({ backend })).all().list()).map((c) => c.uuid).sort();
    return { a: aOutcome, b: bOutcome, stored };
  }

  for (const engine of ["reference", "SQLite", "IndexedDB", "Mongo"]) {
    it(`gitea-7: a failing transaction leaves a concurrent committed transaction's writes stored [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      expect(await interleaved(backend, false)).toEqual({ a: "committed", b: "rolled back", stored: ["A"] });
    });
  }

  for (const engine of ["reference", "SQLite"]) {
    it(`gitea-7: a committing transaction does not persist a concurrent failed transaction's writes [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      expect(await interleaved(backend, true)).toEqual({ a: "rolled back", b: "committed", stored: ["B"] });
    });
  }

  for (const engine of ["Postgres", "MySQL"]) {
    it(`gitea-7 (control): interleaved transactions are isolated [${engine}]`, async (context) => {
      const backend = await open(engine);
      if (!backend) return context.skip();
      expect(await interleaved(backend, false)).toEqual({ a: "committed", b: "rolled back", stored: ["A"] });
      const again = await open(engine);
      expect(await interleaved(again!, true)).toEqual({ a: "rolled back", b: "committed", stored: ["B"] });
    });
  }

  // ─────────────────────────────────────────────────────────────────────────────────────────────────
  // gitea-8 · live Postgres: text sorts in code-point order, as on the other engines.
  // GetOrgsCanCreateRepoByUserID's `ORDER BY user.name` must list "Go-Gitea" before "acme".
  it("gitea-8: organizations ordered by name follow code-point order [Postgres]", async (context) => {
    const backend = await open("Postgres");
    if (!backend) return context.skip();
    const orm = new RepositoryManager({ backend });
    const users = orm.define({ name: "gt_user", properties: { id: integer(), name: text(), type: integer() } });
    await orm.ready();
    users.save(users.createInstance({ uuid: "5", id: 5, name: "Go-Gitea", type: 1 }));
    users.save(users.createInstance({ uuid: "6", id: 6, name: "acme", type: 1 }));
    await users.persist();
    const names = (await users.all().filter(inList("id", [5, 6])).sort("name").list()).map((u) => u.name);
    expect(names).toEqual(["Go-Gitea", "acme"]);
  });
});

