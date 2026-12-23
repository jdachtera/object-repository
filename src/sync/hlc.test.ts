import { describe, expect, it } from "vitest";
import { HybridLogicalClock, hlcMadeAt, hlcPhysicalTime } from "./hlc.js";
import { withClock } from "./replicas.testutil.js";

const at = (physical: number, counter = 0, node = "X") => `${String(physical).padStart(15, "0")}:${String(counter).padStart(6, "0")}:${node}`;

describe("HybridLogicalClock", () => {
  it("stamps an edit past the version it was made from, and nothing else", () => {
    const clock = new HybridLogicalClock("A");
    const fast = at(Date.now() + 60_000, 7, "Z");
    const edit = clock.after(fast);
    expect(edit > fast).toBe(true);
    expect(hlcPhysicalTime(edit)).toBe(hlcPhysicalTime(fast));
    expect(clock.after(undefined) < fast).toBe(true); // other records' stamps don't follow
    expect(clock.after(at(1)) > at(1)).toBe(true);
    expect(clock.after("no timestamp")).toMatch(/^\d{15}:\d{6}:A$/);
  });

  it("carries a counter that is full into the time, so later stamps sort later", () => {
    const clock = new HybridLogicalClock("A");
    const full = at(Date.now() + 1_000, 999_999, "Z");
    expect(clock.after(full) > full).toBe(true);
    clock.update(full);
    const stamps = [clock.now(), clock.now()];
    expect([full, ...stamps]).toEqual([full, ...stamps].sort());
    for (const stamp of stamps) expect(hlcPhysicalTime(stamp)).not.toBeNull();
  });

  it("goes just past a stamp whose counter another replica widened, and counts it for what it would carry over to", () => {
    const clock = new HybridLogicalClock("A");
    const time = Date.now() + 1_000;
    for (const digits of ["1500000", "9".repeat(16), "9".repeat(20), "9".repeat(400)]) {
      const wide = `${String(time).padStart(15, "0")}:${digits}:Z`;
      const edit = clock.after(wide);
      expect(edit > wide).toBe(true);
      expect(hlcPhysicalTime(edit)).toBe(time + 1);
      const other = new HybridLogicalClock("B");
      other.update(wide);
      expect(other.now() > wide).toBe(true);
      expect(hlcPhysicalTime(other.now())).toBe(time + 1);
    }
    // Up to 3.0.0-rc.9 an honest device could get to seven digits.
    expect(hlcPhysicalTime(at(time, 1_500_000))).toBe(time + 1);
    expect(hlcPhysicalTime(`${String(time).padStart(15, "0")}:${"9".repeat(16)}:Z`)).toBeGreaterThan(time + 100 * 86_400_000);
    expect(hlcPhysicalTime(`${String(time).padStart(15, "0")}:${"9".repeat(400)}:Z`)).toBeNull();
  });

  it("stamps a creation below every edit, and an earlier one above a later one", async () => {
    const clock = new HybridLogicalClock("A");
    const first = clock.created();
    const second = await withClock(1_000, async () => clock.created());
    expect(first > second).toBe(true);
    expect(first < at(Date.UTC(2001, 9, 1))).toBe(true);
    expect(Math.abs(hlcMadeAt(first)! - Date.now())).toBeLessThan(5_000);
    expect(hlcMadeAt(at(Date.UTC(2030, 0, 1)))).toBe(Date.UTC(2030, 0, 1));
    expect(hlcMadeAt("v1")).toBeNull();
  });
});
