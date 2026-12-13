import { defineConfig } from "vitest/config";

/**
 * The suite Stryker runs per mutant: everything in-process. The live-database suites can't share one
 * server across parallel mutant workers, so the database URLs point at a closed port: the shared engine
 * harness skips those engines, and the files below, which need a live server for every case, are left
 * out. CI runs them against real engines on every push, and runs this suite as well (`test` job), so a
 * test that breaks Stryker's initial run fails the push rather than the nightly mutation job.
 */
const closed = "127.0.0.1:1";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    testTimeout: 30_000,
    env: {
      PG_URL: `postgres://x:x@${closed}/x`,
      MYSQL_URL: `mysql://x:x@${closed}/x`,
      MONGO_URL: `mongodb://${closed}`,
      PROPERTY_RUNS: process.env.PROPERTY_RUNS ?? "10",
      REQUIRE_LIVE_DBS: ""
    },
    exclude: [
      "src/backends/sqlIntegration.test.ts",
      "src/backends/mongoIntegration.test.ts",
      // A live server for every case:
      "src/backends/mysqlRenameColumn.test.ts",
      "src/backends/mysqlRenamePartialLiteral.test.ts",
      "src/backends/sqlProvisionRetryTransaction.test.ts",
      "src/backends/uniquePreCheckLarge.test.ts",
      "src/repository/bareExecutorTransaction.test.ts",
      // Engine bug repros that fail, by design, when their engine isn't reachable:
      "src/fixtures/mastodon/bugs.test.ts",
      "src/fixtures/zammad/bugs.test.ts"
    ]
  }
});
