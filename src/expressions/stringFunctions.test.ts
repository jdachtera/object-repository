/**
 * `strLen`, `substr` and `replaceAll` on every engine, in filters, sorts, group keys, projections and
 * patches, with the in-memory reference as the spec: text is counted and cut in code points (an emoji
 * is one character), `replaceAll` matches exactly, and anything but text is null. The SQL engines and
 * Mongo compute them in the store (`onScan` reports no scan on SQLite).
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { eq, gt, inList } from "./builders.js";
import { field, lit, strLen, substr, replaceAll, applyFn, concat, md5, upper } from "./values.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";
import type { ScanEvent } from "../backends/sql/SqlBackend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
const engines = useEngines("strf_");

const ROWS = [
  { uuid: "a", name: "Ann-Marie", sku: "AB-1234", n: 3 },
  { uuid: "b", name: "Zoë", sku: "ab-99", n: 12 },
  { uuid: "c", name: "🙂 smile", sku: "XY", n: 0 },
  { uuid: "d", name: "", sku: "AB-AB-AB" },
  { uuid: "e", n: 7 },
  { uuid: "f", name: "Straße", sku: "A.B*C" }
];

function define(orm: RepositoryManager) {
  return orm.define({ name: "strf_rows", properties: { name: text(), sku: text(), n: integer() } });
}

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const rows = define(orm);
  await orm.ready();
  for (const row of ROWS) rows.save(rows.createInstance(row as never));
  await rows.persist();
  return rows;
}

const uuids = (list: Array<{ uuid: string }>) => list.map((row) => row.uuid).sort();

describe("the reference", () => {
  it("counts and cuts code points, replaces exactly, and gives null for anything but text", () => {
    expect(["abc", "Zoë", "🙂x", "", 5, null].map((v) => applyFn("length", v as never))).toEqual([3, 3, 2, 0, null, null]);
    expect(applyFn("substr", "🙂abc", [0, 2])).toBe("🙂a");
    expect(applyFn("substr", "abc", [1])).toBe("bc");
    expect(applyFn("substr", "abc", [5, 2])).toBe("");
    expect(applyFn("replaceAll", "a.b.a", [".", "-"])).toBe("a-b-a");
    expect(applyFn("replaceAll", "AaA", ["a", "x"])).toBe("AxA");
    expect(applyFn("replaceAll", 12 as never, ["1", "x"])).toBeNull();
  });

  it("refuses arguments no engine reads alike", () => {
    expect(() => substr(field("name"), -1)).toThrow(TypeError);
    expect(() => substr(field("name"), 0, 1.5)).toThrow(TypeError);
    expect(() => replaceAll(field("name"), "", "x")).toThrow(TypeError);
  });
});

describe("string functions on every engine", () => {
  onEveryEngine(engines, "in filters, sorts and group keys", async (backend) => {
    const rows = await seed(backend);
    const groups = await rows.all().groupByExpr(substr(field("sku"), 0, 2), (a) => ({ n: a.count() }));
    return {
      long: uuids(await rows.all().filter(gt(strLen(field("name")), 5)).list()),
      three: uuids(await rows.all().filter(eq(strLen(field("name")), 3)).list()),
      empty: uuids(await rows.all().filter(eq(strLen(field("name")), 0)).list()),
      none: uuids(await rows.all().filter(eq(strLen(field("name")), null)).list()),
      prefix: uuids(await rows.all().filter(eq(substr(field("sku"), 0, 3), "AB-")).list()),
      tail: uuids(await rows.all().filter(eq(substr(field("sku"), 3), "1234")).list()),
      replaced: uuids(await rows.all().filter(eq(replaceAll(field("sku"), "AB", "x"), "x-x-x")).list()),
      literal: uuids(await rows.all().filter(eq(replaceAll(field("sku"), ".", ""), "AB*C")).list()),
      byLength: (await rows.all().filter(inList("uuid", ["a", "b", "c", "f"])).sort(strLen(field("name"))).sort("uuid").list()).map((row) => row.uuid),
      groups: groups.map((g) => [g.key, g.n]).sort((x, y) => String(x[0]).localeCompare(String(y[0])))
    };
  });

  onEveryEngine(engines, "over a text of the query's own", async (backend) => {
    const rows = await seed(backend);
    const written = replaceAll(lit("A/B"), "/", "-");
    return {
      equal: uuids(await rows.all().filter(eq(concat(written, field("sku")), "A-BXY")).list()),
      beside: uuids(await rows.all().filter(eq(written, "A-B")).filter(eq("sku", "XY")).list()),
      groups: (await rows.all().groupByExpr(concat(written, field("sku")), (a) => ({ n: a.count() }))).map((g) => [g.key, g.n]).sort(),
      cut: uuids(await rows.all().filter(eq(concat(substr(lit("XYZ"), 0, 2), upper(lit("z"))), concat(field("sku"), "Z"))).list())
    };
  });

  onEveryEngine(engines, "in projections and patches", async (backend) => {
    const rows = await seed(backend);
    const projected = await rows
      .all()
      .sort("uuid")
      .select({ len: strLen(field("name")), first: substr(field("name"), 0, 1), dashless: replaceAll(field("sku"), "-", "") } as never);
    await rows.patchWhere(inList("uuid", ["a", "b"]), { sku: concat(substr(field("sku"), 0, 2), "!") });
    await rows.patch("c", { n: strLen(field("name")) });
    return { projected, patched: (await rows.all().filter(inList("uuid", ["a", "b", "c"])).sort("uuid").list()).map((row) => [row.sku, row.n]) };
  });
});

describe("SQLite computes them in the store", () => {
  it("reports no scan", async () => {
    const scans: ScanEvent[] = [];
    const rows = await seed(new SQLiteBackend(new DatabaseSync(":memory:"), { onScan: (event) => scans.push(event) }));
    expect(uuids(await rows.all().filter(eq(substr(field("sku"), 0, 3), "AB-")).list())).toEqual(["a", "d"]);
    expect(uuids(await rows.all().filter(eq(replaceAll(field("sku"), "AB", "x"), "x-x-x")).list())).toEqual(["d"]);
    expect(uuids(await rows.all().filter(eq(strLen(field("name")), 7)).list())).toEqual(["c"]);
    expect(scans).toEqual([]);
  });
});

describe("md5 on every engine", () => {
  const { createHash } = process.getBuiltinModule("node:crypto") as typeof import("node:crypto");
  const hex = (s: string) => createHash("md5").update(s, "utf8").digest("hex");

  it("the reference hashes the UTF-8 bytes", () => {
    for (const s of ["", "abc", "Zoë 🙂", "x".repeat(56), "y".repeat(1000)]) expect(applyFn("md5", s)).toBe(hex(s));
    expect(applyFn("md5", 5 as never)).toBeNull();
  });

  onEveryEngine(engines, "in filters, projections and patches", async (backend) => {
    const rows = await seed(backend);
    const projected = await rows.all().sort("uuid").select({ h: md5(field("name")) } as never);
    const found = uuids(await rows.all().filter(eq(md5(field("name")), hex("Zoë"))).list());
    await rows.patch("a", { sku: md5(field("name")) });
    return { projected, found, patched: (await rows.get("a"))!.sku };
  });
});
