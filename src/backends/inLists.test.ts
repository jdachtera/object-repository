/**
 * IN lists, held to the in-memory reference on every engine (src/testing/engines.testutil.ts).
 *
 * - Length. The library builds long lists itself (`getMany`, relation loads, a filter across a relation),
 *   as long as the rows they match. One placeholder per value would pass the engine's bound-parameter
 *   limit: SQLite refuses more than 32,766 ("too many SQL variables"), Postgres reads the count in 16 bits
 *   (65,536 wraps to 0), and D1 refuses more than 100. So SQLite and D1 bind a list as one JSON parameter
 *   (`json_each`), and Postgres a list over 1,000 values as one array (`= ANY`). A filter across a to-many
 *   relation (an OR of one `contains` per matching target) is one membership test on SQLite too (its
 *   expression depth stops at 1,000), and so are the texts any of which an array is to hold, or none.
 * - Repeats. A repeated value is bound once: pg-mem returns a row once per repeat of its value in an IN
 *   list over an indexed column.
 */
import { describe, expect, it } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import type { Model } from "../repository/Repository.js";
import { array, boolean, decimal, float, integer, relationToMany, relationToOne, text } from "../properties/factories.js";
import { and, contains, eq, inList, neq, not, notInList, or } from "../expressions/index.js";
import { compileWhere } from "./sql/compile.js";
import { mysqlDialect, postgresDialect } from "./sql/dialect.js";
import { D1Backend, type D1Database, type D1PreparedStatement } from "./sqlite/D1Backend.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

const engines = useEngines("inl_");

async function open(name: string): Promise<Backend | null> {
  return engines.list.find((engine) => engine.name === name)!.open();
}

const range = (n: number, from = 1) => Array.from({ length: n }, (_, i) => i + from);

// ─── repeated values ─────────────────────────────────────────────────────────────────────────────

onEveryEngine(engines, "a value repeated in an IN list matches its row once (list, count, aggregate)", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const accounts = orm.define({ name: "inl_accounts", properties: { id: text({ unique: true }), n: integer({ index: true }), domain: text() } });
  await orm.ready();
  [["1", 1, "a"], ["2", 2, "b"], ["3", 3, "b"]].forEach(([id, n, domain]) =>
    accounts.save(accounts.createInstance({ uuid: `u${id}`, id: id as string, n: n as number, domain: domain as string }))
  );
  await accounts.persist();
  const seen = async (where: ReturnType<typeof inList>) => {
    const query = accounts.all().filter(where);
    return {
      listed: (await query.list()).map((row) => row.id).sort(),
      count: await query.count(),
      agg: await query.aggregate((a) => ({ n: a.count(), domains: a.countDistinct("domain"), sum: a.sum("n") }))
    };
  };
  return {
    unique: await seen(inList("id", ["1", "1", "2", "1", "3"])),
    uuid: await seen(inList("uuid", ["u1", "u1", "u3"])),
    indexed: await seen(inList("n", [2, 2, 3, 2])),
    excluded: await seen(notInList("id", ["1", "1"])),
    mixedTypes: await seen(inList("id", ["1", 1, "1", 2])), // 1 and "1" stay apart: only the string matches
    nested: await seen(or(inList("id", ["2", "2"]), and(inList("uuid", ["u3", "u3"]), eq("domain", "b"))))
  };
});

// ─── long lists ──────────────────────────────────────────────────────────────────────────────────

/** Strings a Postgres array literal must quote or escape, and a JSON list must too. */
const AWKWARD = ['say "hi"', "back\\slash", "NULL", "", "{brace}", "a,b", " padded ", "ünï", "日本"];

onEveryEngine(
  engines,
  "an IN list of 1,500 values: in, not in, uuid lookups and getMany",
  async (backend) => {
    const orm = new RepositoryManager({ backend });
    const entries = orm.define({ name: "inl_entries", properties: { issue: integer(), label: text(), hours: float() } });
    await orm.ready();
    entries.save(entries.createInstance({ uuid: "e1", issue: 7, label: 'say "hi"', hours: 2 }));
    entries.save(entries.createInstance({ uuid: "e2", issue: 2000, label: "back\\slash", hours: 3 }));
    entries.save(entries.createInstance({ uuid: "e3", issue: 1499, label: "plain", hours: 5 }));
    entries.save(entries.createInstance({ uuid: "e4", label: "NULL", hours: 1 } as never)); // no issue
    await entries.persist();
    const ids = range(1500);
    const labels = [...AWKWARD, ...range(1500).map((i) => `label ${i}`)];
    const uuids = [...range(1500).map((i) => `missing-${i}`), "e1", "e3"];
    const sorted = async (query: ReturnType<typeof entries.all>) => (await query.list()).map((row) => row.uuid).sort();
    return {
      inIds: await sorted(entries.all().filter(inList("issue", ids))),
      ninIds: await sorted(entries.all().filter(notInList("issue", ids))), // e4 has no issue: it matches
      inLabels: await sorted(entries.all().filter(inList("label", labels))),
      ninLabels: await sorted(entries.all().filter(notInList("label", labels))),
      count: await entries.all().filter(inList("issue", ids)).count(),
      hours: await entries.all().filter(inList("issue", ids)).aggregate((a) => ({ h: a.sum("hours") })),
      byUuid: await sorted(entries.all().filter(inList("uuid", uuids))),
      getMany: (await entries.getMany(uuids)).map((row) => row.uuid),
      sortedPage: (await entries.all().filter(inList("issue", ids)).sort("issue", true).slice(0, 1).list()).map((row) => row.uuid)
    };
  },
  240_000
);

onEveryEngine(
  engines,
  "a filter across a relation matching 1,100 records (to-one and to-many)",
  async (backend) => {
    const orm = new RepositoryManager({ backend });
    const users = orm.define({ name: "inl_users", properties: { login: text(), active: boolean() } });
    const projects = orm.define({ name: "inl_projects", properties: { project_id: integer() } });
    const issues = orm.define({
      name: "inl_issues",
      properties: {
        subject: text(),
        project: relationToOne<Model<typeof projects>>({ model: "inl_projects" }),
        watchers: relationToMany<Model<typeof users>>({ model: "inl_users" })
      }
    });
    await orm.ready();
    const project = projects.createInstance({ uuid: "p1", project_id: 1 });
    projects.save(project);
    const watchers = range(1100).map((i) => users.createInstance({ uuid: `w${i}`, login: `w${i}`, active: true }));
    for (const user of watchers) users.save(user);
    for (const i of range(1100)) issues.save(issues.createInstance({ uuid: `i${i}`, subject: `issue ${i}`, project: i % 2 ? project : null, watchers: [] }));
    issues.save(issues.createInstance({ uuid: "watched", subject: "watched", project, watchers: [watchers[0]!, watchers[1099]!] }));
    await projects.persist();
    await users.persist();
    await issues.persist();
    const inProject = issues.all().filter(eq("project.project_id", 1));
    return {
      inProject: await inProject.count(),
      unwatched: await issues.all().filter(neq("watchers.active", true)).count(), // by none of the 1,100
      unwatchedOf: await issues.all().filter(notInList("watchers.login", watchers.map((user) => user.login))).count(),
      watched: (await issues.all().filter(eq("watchers.active", true)).list()).map((row) => row.uuid),
      watchedOr: await issues.all().filter(or(eq("watchers.login", "w1"), eq("subject", "issue 3"))).count(),
      loaded: (await issues.get("watched"))!.watchers.map((user) => user.login).sort()
    };
  },
  240_000
);

onEveryEngine(
  engines,
  "a list of 1,500 amounts, and of 1,500 texts none of which an array holds",
  async (backend) => {
    const orm = new RepositoryManager({ backend });
    const orders = orm.define({ name: "inl_orders", properties: { total: decimal({ precision: 10, scale: 2 }), codes: array<string>() } });
    await orm.ready();
    const rows = { low: ["7.00", ["c7"]], high: ["9000.50", ["other", "c1499"]], other: ["7.01", ["other"]], none: ["0.00", []] } as const;
    for (const [uuid, [total, codes]] of Object.entries(rows)) await orders.create({ uuid, total, codes: [...codes] });
    await orders.create({ uuid: "blank" } as never);
    const totals = [...range(1500).map((i) => `${i}.00`), "9000.50"];
    const codes = range(1500).map((i) => `c${i}`);
    const matching = async (where: ReturnType<typeof inList>) => (await orders.all().filter(where).listUuids()).sort();
    const out = {
      among: await matching(inList("total", totals)),
      outside: await matching(notInList("total", totals)),
      holding: await matching(inList("codes", codes)),
      without: await matching(notInList("codes", codes))
    };
    expect(out).toEqual({ among: ["high", "low"], outside: ["blank", "none", "other"], holding: ["high", "low"], without: ["blank", "none", "other"] });
    return out;
  },
  240_000
);

onEveryEngine(engines, "a filter for any of several texts in an array matches as each by itself does", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const notes = orm.define({ name: "inl_notes", properties: { n: integer(), tags: array<string | number | boolean | null>(), labels: array<string>() } });
  await orm.ready();
  const tags: Record<string, Array<string | number | boolean | null>> = { one: ["a", "b"], number: [1, true], text: ["1", "true"], case: ["A", "é"], odd: ['x"y', "\\", ""], null: [null, "null"], empty: [] };
  for (const [uuid, value] of Object.entries(tags)) await notes.create({ uuid, n: value.length, tags: value, labels: ["red", uuid] });
  await notes.create({ uuid: "none", n: 9 });
  const has = (...texts: Array<string | number>) => texts.map((value) => contains("tags", value));
  const filters = {
    several: or(...has("a", "zz", "É")),
    exact: or(...has("1", "true", "b")),
    mixed: or(...has("1", 1), contains("labels", "case"), contains("labels", "odd"), eq("n", 9)),
    odd: or(...has('x"y', "\\", "null")),
    blank: or(...has("", "q")),
    repeated: or(...has("a", "a")),
    negated: not(or(...has("a", "A", "1"))),
    neither: and(...has("a", "A", "1").map((held) => not(held))),
    neitherOfAny: and(not(contains("tags", 1)), ...has("a", "A").map((held) => not(held)), not(contains("labels", "odd")), not(contains("labels", "empty"))),
    both: and(or(...has("a", "A")), or(...has("b", "é")))
  };
  const out: Record<string, unknown> = {};
  for (const [name, filter] of Object.entries(filters)) out[name] = [(await notes.all().filter(filter).list()).map((note) => note.uuid).sort(), await notes.all().filter(filter).count()];
  expect(out.several).toEqual([["one"], 1]);
  expect(out.negated).toEqual([["empty", "none", "null", "number", "odd"], 5]);
  expect(out.neither).toEqual(out.negated);
  expect(out.neitherOfAny).toEqual([["none", "null", "text"], 3]);
  return out;
});

// ─── past each engine's bound-parameter limit ────────────────────────────────────────────────────

async function timeEntries(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const entries = orm.define({ name: "inl_time_entries", properties: { issue_id: integer(), hours: float() } });
  await orm.ready();
  entries.save(entries.createInstance({ uuid: "7", issue_id: 7, hours: 2 }));
  entries.save(entries.createInstance({ uuid: "x", hours: 4 } as never)); // no issue_id
  await entries.persist();
  return entries;
}

async function pastTheLimit(backend: Backend, n: number) {
  const entries = await timeEntries(backend);
  const ids = range(n);
  const uuids = ids.map(String);
  return {
    count: await entries.all().filter(inList("issue_id", ids)).count(),
    hours: await entries.all().filter(inList("issue_id", ids)).aggregate((a) => ({ h: a.sum("hours") })),
    excluded: (await entries.all().filter(notInList("issue_id", ids)).list()).map((row) => row.uuid),
    byUuid: (await entries.all().filter(inList("uuid", uuids)).list()).map((row) => row.uuid),
    getMany: (await entries.getMany(uuids)).map((row) => row.issue_id)
  };
}

const EXPECTED = { count: 1, hours: { h: 2 }, excluded: ["x"], byUuid: ["7"], getMany: [7] };

describe("an IN list past the engine's bound-parameter limit", () => {
  it("40,000 values on SQLite (limit 32,766)", async () => {
    expect(await pastTheLimit((await open("SQLite"))!, 40_000)).toEqual(EXPECTED);
  });

  for (const name of ["Postgres", "MySQL", "Mongo"]) {
    it(`70,000 values on ${name} (Postgres: limit 65,535)`, async (context) => {
      const backend = await open(name);
      if (!backend) return context.skip();
      expect(await pastTheLimit(backend, 70_000)).toEqual(EXPECTED);
    }, 120_000);
  }

  it("a filter across a relation matching 33,000 records on SQLite", async () => {
    const orm = new RepositoryManager({ backend: (await open("SQLite"))! });
    const issues = orm.define({ name: "inl_big_issues", properties: { project_id: integer() } });
    const entries = orm.define({ name: "inl_big_entries", properties: { issue: relationToOne<Model<typeof issues>>({ model: "inl_big_issues" }), hours: integer() } });
    await orm.ready();
    const all = range(33_000).map((i) => issues.createInstance({ uuid: `i${i}`, project_id: 1 }));
    for (const issue of all) issues.save(issue);
    await issues.persist();
    entries.save(entries.createInstance({ uuid: "e", issue: all[32_999]!, hours: 3 }));
    await entries.persist();
    expect(await entries.all().filter(eq("issue.project_id", 1)).count()).toBe(1);
  });
});

/**
 * Cloudflare D1 over node:sqlite, with D1's documented cap of 100 bound parameters a statement (and
 * D1's `prepare().bind().all()` / `batch()` shape).
 */
class CappedD1 implements D1Database {
  readonly bound: number[] = [];
  constructor(private readonly db = new DatabaseSync(":memory:")) {}
  prepare(sql: string): D1PreparedStatement {
    const db = this.db;
    const bound = this.bound;
    let params: unknown[] = [];
    const statement: D1PreparedStatement = {
      bind(...values: unknown[]) {
        if (values.length > 100) throw new Error(`D1_ERROR: too many SQL variables (${values.length} > 100)`);
        bound.push(values.length);
        params = values;
        return statement;
      },
      async all<T>() {
        return { results: db.prepare(sql).all(...(params as never[])) as T[] };
      },
      async run() {
        return { success: true, meta: { changes: Number(db.prepare(sql).run(...(params as never[])).changes) } };
      }
    };
    return statement;
  }
  async batch(statements: D1PreparedStatement[]): Promise<unknown[]> {
    this.db.exec("BEGIN");
    try {
      const results: unknown[] = [];
      for (const statement of statements) results.push(await statement.run());
      this.db.exec("COMMIT");
      return results;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  async exec(sql: string): Promise<unknown> {
    this.db.exec(sql);
    return {};
  }
}

it("D1 binds the texts looked for in one array as one parameter", async () => {
  const notes = new RepositoryManager({ backend: new D1Backend(new CappedD1()) }).define({ name: "inl_notes", properties: { tags: array<string>() } });
  await notes.create({ uuid: "a", tags: ["t4000"] });
  await notes.create({ uuid: "b", tags: ["t"] });
  const among = or(...range(5_000).map((i) => contains("tags", `t${i}`)));
  expect((await notes.all().filter(among).list()).map((note) => note.uuid)).toEqual(["a"]);
  expect(await notes.all().filter(not(among)).count()).toBe(1);
  expect(await notes.all().filter(notInList("tags", range(5_000).map((i) => `t${i}`))).listUuids()).toEqual(["b"]);
});

it("D1 binds a list of amounts as one parameter", async () => {
  const orders = new RepositoryManager({ backend: new D1Backend(new CappedD1()) }).define({ name: "inl_orders", properties: { total: decimal({ precision: 10, scale: 2 }) } });
  await orders.create({ uuid: "a", total: "4000.00" });
  await orders.create({ uuid: "b", total: "4000.01" });
  const totals = range(5_000).map((i) => `${i}.00`);
  expect(await orders.all().filter(inList("total", totals)).listUuids()).toEqual(["a"]);
  expect(await orders.all().filter(notInList("total", totals)).listUuids()).toEqual(["b"]);
});

it("D1 binds an IN list, getMany and a relation load as one parameter (D1 caps a statement at 100)", async () => {
  const d1 = new CappedD1();
  expect(await pastTheLimit(new D1Backend(d1), 5_000)).toEqual(EXPECTED);

  const orm = new RepositoryManager({ backend: new D1Backend(d1) });
  const tags = orm.define({ name: "inl_tags", properties: { name: text() } });
  const posts = orm.define({ name: "inl_posts", properties: { tags: relationToMany<Model<typeof tags>>({ model: "inl_tags" }) } });
  await orm.ready();
  const all = range(300).map((i) => tags.createInstance({ uuid: `t${i}`, name: `tag ${i}` }));
  for (const tag of all) tags.save(tag);
  await tags.persist();
  posts.save(posts.createInstance({ uuid: "p", tags: all }));
  await posts.persist();
  const fresh = new RepositoryManager({ backend: new D1Backend(d1) });
  fresh.define({ name: "inl_tags", properties: { name: text() } });
  const reread = fresh.define({ name: "inl_posts", properties: { tags: relationToMany<Model<typeof tags>>({ model: "inl_tags" }) } });
  expect((await reread.get("p"))!.tags).toHaveLength(300); // loads the 300 tags
  expect(await reread.all().filter(eq("tags.name", "tag 1")).count()).toBe(1); // an OR of 1 contains
  expect(await reread.all().filter(inList("tags.name", all.map((tag) => tag.name))).count()).toBe(1); // of 300
  expect(Math.max(...d1.bound)).toBeLessThanOrEqual(100);
});

// ─── the SQL each dialect binds ──────────────────────────────────────────────────────────────────

describe("the IN list the SQL compiler binds", () => {
  const columns = new Map([
    ["n", "integer"],
    ["name", "text"]
  ]);
  const long = range(1001);

  it("binds a value once, keeping 1 and '1' apart", () => {
    expect(compileWhere(inList("n", [1, 1, 2, 1]).serialize(), postgresDialect, columns)).toEqual({ sql: `"n" IN (?, ?)`, params: [1, 2] });
    expect(compileWhere(inList("post", ["a", "a", 1, "1"]).serialize(), mysqlDialect, columns)).toEqual({
      sql: "JSON_EXTRACT(`_extra`, '$.post') IN (CAST(? AS JSON), CAST(? AS JSON), CAST(? AS JSON))",
      params: ['"a"', "1", '"1"']
    });
  });

  it("binds a list over 1,000 values as one Postgres array, and every value on MySQL", () => {
    expect(compileWhere(inList("n", [...long, 1]).serialize(), postgresDialect, columns)).toEqual({
      sql: `"n" = ANY(?)`,
      params: [`{${long.join(",")}}`]
    });
    const names = [...AWKWARD, ...long.map(String)];
    const literal = `{"say \\"hi\\"","back\\\\slash","NULL","","{brace}","a,b"," padded ","ünï","日本",${long.map((n) => `"${n}"`).join(",")}}`;
    expect(compileWhere(notInList("name", names).serialize(), postgresDialect, columns)).toEqual({
      sql: `("name" IS NULL OR NOT ("name" = ANY(?)))`,
      params: [literal]
    });
    expect(compileWhere(inList("post", long.map(String)).serialize(), postgresDialect, columns)).toEqual({
      sql: `("_extra"::jsonb -> 'post') = ANY(?::jsonb[])`,
      params: [`{${long.map((n) => `"\\"${n}\\""`).join(",")}}`]
    });
    expect(compileWhere(inList("n", long).serialize(), mysqlDialect, columns)!.params).toHaveLength(1001);
    expect(compileWhere(inList("n", long.slice(1)).serialize(), postgresDialect, columns)!.params).toHaveLength(1000);
  });
});
