/**
 * The public API, as `api-report.md` records it: a change to an exported name, signature or member fails
 * here until the report is regenerated (`pnpm api:report`) and the change is reviewed with it. See
 * docs/STABILITY.md for what may change in a minor or patch release.
 */
import { it, expect } from "vitest";
import { apiReport } from "./testing/apiReport.testutil.js";

const { readFileSync, writeFileSync } = process.getBuiltinModule("node:fs") as typeof import("node:fs");
const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

it("the public API matches api-report.md", () => {
  const entries = (JSON.parse(readFileSync(`${root}/jsr.json`, "utf8")) as { exports: Record<string, string> }).exports;
  const report = apiReport(root, Object.fromEntries(Object.entries(entries).map(([entry, file]) => [entry, file.replace(/^\.\//, "")])));
  if (process.env.UPDATE_API_REPORT) writeFileSync(`${root}/api-report.md`, report);
  let stored = "";
  try {
    stored = readFileSync(`${root}/api-report.md`, "utf8");
  } catch {
    // no report yet: the comparison below fails with the whole report as the difference
  }
  expect(report, "The public API changed: review it and run `pnpm api:report`.").toBe(stored);
}, 120_000);
