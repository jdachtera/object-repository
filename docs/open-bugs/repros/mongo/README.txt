Verified Mongo repros (each asserts the reference's answer, so it fails on Mongo today).
Run: copy this folder's files into src/zz-review-<key>/ of the worktree (one level under src/), then
  MONGO_URL=mongodb://127.0.0.1:27017 pnpm exec vitest run src/zz-review-<key>/V_M2_setExprArrayOps.test.ts
V_M1 needs a mongod with ttlMonitorSleepSecs=1: MONGO_URL="mongodb://127.0.0.1:27018/?replicaSet=rs0".
V_M5 is a documented residual (docs/QUERY_SURFACE.md:80-82), kept for reference.
