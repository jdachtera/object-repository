// M10: a value-expression field path starting with '$' reaches an aggregation variable on Mongo:
// groupByExpr(field('$ROOT')) returns whole stored documents (_id, __ttl, every field) as group keys.
// The reference reads a field named '$ROOT' (null). Fails on Mongo only (pre-existing).
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { field } from "../expressions/values.js";
import { useMongo, parity } from "./vharness.testutil.js";
import type { Backend } from "../core/Backend.js";

const m = useMongo();
describe("M10 '$'-prefixed value paths", () => {
  parity(m, "groupByExpr(field('$ROOT')) is null (or refused), never a whole document", async (backend: Backend) => {
    const orm = new RepositoryManager({ backend });
    const rows = orm.define({ name: "zzmv_m10", properties: { name: text(), secret: text() } });
    await orm.ready();
    rows.save(rows.createInstance({ uuid: "1", name: "a", secret: "s3cr3t" }));
    await rows.persist();
    const groups = (await (rows.all() as any).groupByExpr(field("$ROOT"), (a: any) => ({ c: a.count() }))) as Array<{ key: unknown }>;
    return groups.map((g) => g.key);
  });
});
