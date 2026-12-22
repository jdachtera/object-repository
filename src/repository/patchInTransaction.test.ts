/**
 * A patch in a transaction, of a record another connection has changed since the transaction began. It computes from
 * the record as it stands, also on MySQL, whose transactions go on reading what was there at their first read.
 */
import { describe, expect } from "vitest";
import { onEveryEngine, useEngines, withReplicaSet } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { inc, set } from "./patch.js";
import { bigint, decimal, embedded, integer, text } from "../properties/factories.js";
import { concat, eq, field, gte, inList } from "../expressions/index.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("pit_");
withReplicaSet(engines);

function define(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const docs = orm.define({
    name: "pit_docs",
    properties: { name: text(), total: decimal({ scale: 2 }), big: bigint(), n: integer(), info: embedded<{ b: number; c: number }>() }
  });
  return { orm, docs };
}
type Docs = ReturnType<typeof define>["docs"];

/** Each patch of "a", in the transaction. The other connection's comes first: total 10.00, big 10, n 10, info.c 9, name "x". */
const patches: Record<string, (docs: Docs) => Promise<unknown>> = {
  "a decimal inc": (docs) => docs.patch("a", { total: inc("1.00") } as never).then((doc) => doc?.total),
  "a decimal inc, by a filter": (docs) => docs.patchWhere(inList("uuid", ["a", "b"]), { total: inc("1.00") } as never),
  "a bigint inc, guarded": (docs) => docs.patch("a", { big: inc(1) } as never, { where: gte("n", 10) }).then((doc) => String(doc?.big)),
  "a guard that no longer holds": (docs) => docs.patch("a", { total: inc("1.00") } as never, { where: eq("n", 1) }),
  "a key inside an embedded value": (docs) => docs.patch("a", { "info.b": set(2) } as never).then((doc) => doc?.info),
  "a computed text": (docs) => docs.patch("a", { name: set(concat(field("name"), "!")) } as never).then((doc) => doc?.name),
  "an integer inc": (docs) => docs.patch("a", { n: inc(1) } as never).then((doc) => doc?.n),
  "an integer inc, returning": (docs) => docs.patch("a", { n: inc(1) } as never, { returning: true }).then((row) => [row?.before.n, row?.after.n]),
  "a decimal inc, returning": (docs) => docs.patch("a", { total: inc("1.00") } as never, { returning: true }).then((row) => [row?.before.total, row?.after.total]),
  "a key inside an embedded value, returning": (docs) => docs.patch("a", { "info.b": set(2) } as never, { returning: true }).then((row) => [row?.before.info, row?.after.info])
};

async function scenario(backend: Backend) {
  const { orm, docs } = define(backend);
  await orm.ready();
  const other = define(backend).docs;
  const out: Record<string, unknown> = {};
  for (const [name, patch] of Object.entries(patches)) {
    await other.removeWhere(inList("uuid", ["a", "b"]));
    for (const uuid of ["a", "b"]) await other.create({ uuid, name: "n", total: "1.00", big: 1n, n: 1, info: { b: 1, c: 1 } });
    const told = await orm.transaction(async (tx) => {
      const mine = tx.repository<Docs>("pit_docs");
      await mine.get("b"); // the transaction's first read
      await other.patch("a", { total: "10.00", big: 10n, n: 10, name: "x", "info.c": 9 } as never);
      return patch(mine);
    });
    const [stored] = await define(backend).docs.all().filter(eq("uuid", "a")).list();
    out[name] = { told, stored: { ...stored, big: String(stored?.big) } };
  }
  return out;
}

describe("a patch in a transaction, of a record changed since the transaction began", () => {
  onEveryEngine(engines, "is of the record as it stands", async (backend) => {
    const out = (await scenario(backend)) as Record<string, { told: unknown; stored: Record<string, unknown> }>;
    expect(out["a decimal inc"]).toEqual({ told: "11.00", stored: { uuid: "a", name: "x", total: "11.00", big: "10", n: 10, info: { b: 1, c: 9 } } });
    expect(out["a guard that no longer holds"]!.told).toBeNull();
    expect(out["an integer inc, returning"]!.told).toEqual([10, 11]);
    expect(out["a key inside an embedded value"]!.stored.info).toEqual({ b: 2, c: 9 });
    return out;
  });

  onEveryEngine(engines, "a sequence goes on from the number another connection has taken", async (backend) => {
    const { orm, docs } = define(backend);
    await orm.ready();
    const other = define(backend).orm;
    const taken = [await orm.sequence("pit").next()];
    await orm.transaction(async (tx) => {
      await tx.repository<Docs>("pit_docs").get("b");
      taken.push(await other.sequence("pit").next(), await orm.sequence("pit").next());
    });
    await docs.persist();
    expect(taken).toEqual([1, 2, 3]);
    return taken;
  });
});
