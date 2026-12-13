import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    // Each file's own Postgres schema and MySQL database, so the live-database files run in parallel.
    setupFiles: ["src/testing/isolateLiveDbs.testutil.ts"],
    // `onEveryEngine` runs a scenario's seven engines as concurrent tests.
    maxConcurrency: 7,
    // Live-database tests that change schemas can pass 5 s on a loaded machine without anything being wrong.
    testTimeout: 30_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "html"],
      // Cover the library source only — not tests, barrels, or type-only files (interfaces/type
      // aliases compile to nothing, so v8 reports them as 0% and skews the totals).
      include: ["src/**/*.ts"],
      exclude: [
        "src/**/*.test.ts",
        "src/**/*.testutil.ts",
        "src/**/index.ts",
        "src/**/types.ts",
        "src/core/QueryPlan.ts",
        "src/core/SyncTarget.ts",
        "src/core/Transport.ts",
        "src/expressions/visitor.ts",
        "src/expressions/Expression.ts",
        "src/properties/infer.ts",
        "src/properties/infer.types.ts"
      ],
      // A ratchet just below the current numbers, enforced by the pre-push hook and CI so coverage can't
      // silently drop. Raise them as coverage climbs.
      thresholds: { statements: 93.5, branches: 86, functions: 94.5, lines: 95.5 }
    }
  }
});
