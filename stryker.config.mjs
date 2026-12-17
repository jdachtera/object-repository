// @ts-check
/**
 * Mutation testing for the migration core: Stryker changes the code one small way at a time and
 * re-runs the tests; a mutant the tests don't notice marks code nothing actually checks.
 *
 *   pnpm run test:mutation
 *
 * @type {import('@stryker-mutator/api/core').PartialStrykerOptions}
 */
// The database URLs and PROPERTY_RUNS are set in vitest.stryker.config.ts.
export default {
  testRunner: "vitest",
  vitest: { configFile: "vitest.stryker.config.ts" },
  plugins: ["@stryker-mutator/vitest-runner"],
  mutate: [
    "src/migrations/run.ts",
    "src/migrations/execute.ts",
    "src/migrations/coerce.ts",
    "src/migrations/ops.ts",
    "src/migrations/evaluate.ts",
    "src/migrations/journal.ts",
    "src/migrations/plan.ts",
    "src/backends/sql/lower.ts"
  ],
  coverageAnalysis: "perTest",
  concurrency: 4,
  timeoutMS: 60000,
  // The initial run (the whole suite, with per-test coverage) takes about five minutes on a CI runner:
  // past Stryker's 5-minute default, which aborts the job before a mutant runs.
  dryRunTimeoutMinutes: 30,
  reporters: ["clear-text", "progress", "html", "json"],
  htmlReporter: { fileName: "reports/mutation/index.html" },
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  thresholds: { high: 85, low: 70, break: null }
};
