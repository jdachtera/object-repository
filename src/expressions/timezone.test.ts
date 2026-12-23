/**
 * Timezone-aware date parts. A `Date` near a local midnight buckets into different days depending on
 * the timezone; `year`/`dateToString(...)` with an IANA zone shift the boundary consistently on every
 * backend that runs the reference (in-memory, IndexedDB, and the SQL backends — which reduce a zoned
 * date part in memory, since SQLite's strftime has no IANA zones).
 */
import { describe, it, expect, vi } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { date, integer } from "../properties/factories.js";
import { checkTimezone, dateToString, year, dayOfMonth, field } from "./values.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

describe("a timezone there is none of", () => {
  it("is told from a name in another case and from an offset", () => {
    for (const known of [undefined, "", "UTC", "utc", "Europe/Berlin", "europe/berlin", "US/Pacific", "+05:30", "-0800", "+02"]) expect(() => checkTimezone(known)).not.toThrow();
    const unknowns = ["Mars/Olympus", "Berlin", "$zone", "+5:30", "+25:00", "2", "a".repeat(1_000_000)];
    for (const unknown of unknowns) expect(() => checkTimezone(unknown)).toThrow(TypeError);
  });

  it("doesn't take the place of a real one, however many a client names", () => {
    for (let i = 0; i < 2_500; i++) expect(() => checkTimezone(`Mars/${i}`)).toThrow(TypeError);
    // As many as there are to name: an offset is one.
    for (let i = 0; i < 1_440; i++) {
      const offset = `+${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`;
      expect(year(field("ts"), offset).evaluate({ ts: 0 })).toBe(1970);
    }
    const made = vi.spyOn(Intl, "DateTimeFormat");
    const local = dateToString(field("ts"), "%H", "Europe/Berlin");
    for (let i = 0; i < 100; i++) expect(local.evaluate({ ts: i * 86_400_000 })).toBe("01");
    expect(made.mock.calls.length).toBeLessThan(5); // not one for each record
    made.mockRestore();
  });

  it("isn't for a runtime without timezones to tell: it leaves them to the store", async () => {
    vi.stubGlobal("Intl", {});
    vi.resetModules();
    try {
      const values = await import("./values.js");
      expect(() => values.checkTimezone("Europe/Berlin")).not.toThrow();
      expect(() => values.checkTimezone("Mars/Olympus")).not.toThrow();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});

describe("timezone-aware date parts", () => {
  it("buckets a near-midnight instant into different days by zone (in-memory reference)", async () => {
    const orm = new RepositoryManager({ backend: new InMemoryBackend() });
    const events = orm.define({ name: "ev", properties: { ts: date(), n: integer() } });
    // 2024-01-01 23:30 UTC → still Jan 1 in UTC, but already Jan 2 in Berlin (UTC+1)
    events.save(events.createInstance({ ts: new Date("2024-01-01T23:30:00Z"), n: 1 }));
    await events.persist();

    const utc = await events.all().groupByExpr(dateToString(field("ts"), "%Y-%m-%d"), (a) => ({ c: a.count() }));
    const berlin = await events.all().groupByExpr(dateToString(field("ts"), "%Y-%m-%d", "Europe/Berlin"), (a) => ({ c: a.count() }));
    expect(utc[0]!.key).toBe("2024-01-01");
    expect(berlin[0]!.key).toBe("2024-01-02"); // the offset moved it to the next day
  });

  it("year()/dayOfMonth() honour the zone", async () => {
    const orm = new RepositoryManager({ backend: new InMemoryBackend() });
    const m = orm.define({ name: "m", properties: { ts: date() } });
    // 2023-12-31 23:30 UTC → 2024-01-01 in Berlin
    m.save(m.createInstance({ ts: new Date("2023-12-31T23:30:00Z") }));
    await m.persist();
    const [g] = await m.all().groupByMany([year(field("ts"), "Europe/Berlin"), dayOfMonth(field("ts"), "Europe/Berlin")], (a) => ({ c: a.count() }));
    expect(g!.key).toEqual([2024, 1]); // Berlin already rolled into the new year
  });

  it("SQLite pushes down a UTC date part and evaluates a zoned one in memory", async () => {
    const orm = new RepositoryManager({ backend: new SQLiteBackend(new DatabaseSync(":memory:")) });
    const ev = orm.define({ name: "ev", properties: { ts: date() } });
    ev.save(ev.createInstance({ ts: new Date("2024-01-01T23:30:00Z") }));
    await ev.persist();
    // UTC date parts still push down on SQLite:
    const utc = await ev.all().groupByExpr(dateToString(field("ts"), "%Y-%m-%d"), (a) => ({ c: a.count() }));
    expect(utc[0]!.key).toBe("2024-01-01");
    // SQLite has no IANA zones: a zoned one is grouped in memory, by the Berlin day (00:30 on the 2nd).
    const zoned = await ev.all().groupByExpr(dateToString(field("ts"), "%Y-%m-%d", "Europe/Berlin"), (a) => ({ c: a.count() }));
    expect(zoned).toEqual([{ key: "2024-01-02", c: 1 }]);
  });
});
