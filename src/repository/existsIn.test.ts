/**
 * Semi- and anti-joins — `existsIn` / `notExistsIn` — on every engine: files referenced (or not) by an
 * attachment, topics a user has (or hasn't) a row for, with a filter on the other model, its soft-delete
 * honored, an array field matched by element, nested and combined with other filters, and live queries
 * re-run when the other model changes.
 */
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "./RepositoryManager.js";
import { array, integer, text } from "../properties/factories.js";
import { and, eq, existsIn, gte, notExistsIn, or } from "../expressions/builders.js";
import { liveQuery } from "./liveQuery.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("exi_");

function models(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const files = orm.define({ name: "exi_files", properties: { fid: integer(), ft: text() } });
  const attachments = orm.define({ name: "exi_attachments", properties: { file_id: integer(), kind: text() }, softDelete: true });
  const bundles = orm.define({ name: "exi_bundles", properties: { file_ids: array<number>() } });
  return { orm, files, attachments, bundles };
}

async function scenario(backend: Backend) {
  const { orm, files, attachments, bundles } = models(backend);
  await orm.ready();
  for (const [fid, ft] of [[1, "T"], [2, "T"], [3, "L"], [4, "T"], [5, "T"]] as const) files.save(files.createInstance({ uuid: `f${fid}`, fid, ft }));
  for (const [id, file_id, kind] of [["a1", 1, "inline"], ["a2", 2, "mail"], ["a3", 2, "inline"], ["a4", 4, "mail"]] as const) {
    attachments.save(attachments.createInstance({ uuid: id, file_id, kind }));
  }
  bundles.save(bundles.createInstance({ uuid: "b1", file_ids: [3, 5] }));
  await files.persist();
  attachments.remove((await attachments.get("a4"))!); // soft-deleted: no longer references file 4
  await attachments.persist();

  const ids = async (filter: ReturnType<typeof existsIn>) =>
    (await files.all().filter(filter).sort("fid").list()).map((f) => f.fid);
  const result = {
    referenced: await ids(existsIn("exi_attachments", { fid: "file_id" })),
    orphans: await ids(notExistsIn("exi_attachments", { fid: "file_id" })),
    inline: await ids(existsIn("exi_attachments", { fid: "file_id" }, eq("kind", "inline"))),
    orphanTexts: await ids(and(eq("ft", "T"), notExistsIn("exi_attachments", { fid: "file_id" }))),
    bundled: await ids(existsIn("exi_bundles", { fid: "file_ids" })),
    either: await ids(or(existsIn("exi_bundles", { fid: "file_ids" }), existsIn("exi_attachments", { fid: "file_id" }, eq("kind", "mail")))),
    nested: await ids(existsIn("exi_attachments", { fid: "file_id" }, existsIn("exi_files", { file_id: "fid" }, gte("fid", 2)))),
    none: await ids(existsIn("exi_attachments", { fid: "file_id" }, eq("kind", "nothing"))),
    count: await files.all().filter(notExistsIn("exi_attachments", { fid: "file_id" })).count()
  };
  // A live query over a semi-join re-runs when the other model changes.
  const live = liveQuery(files.all().filter(existsIn("exi_attachments", { fid: "file_id" })));
  const stop = live.subscribe(() => {});
  const until = async (there: () => boolean) => {
    for (let i = 0; i < 1000 && !there(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  await until(() => !live.getSnapshot().loading);
  attachments.save(attachments.createInstance({ uuid: "a5", file_id: 5, kind: "inline" }));
  await attachments.persist();
  await until(() => (live.getSnapshot().data?.length ?? 0) > 2);
  const after = (live.getSnapshot().data ?? []).map((f) => f.fid).sort((x, y) => x - y);
  stop();
  return { ...result, live: after };
}

describe("existsIn / notExistsIn", () => {
  onEveryEngine(engines, "semi- and anti-joins", scenario);

  it("the reference's answers", async () => {
    expect(await scenario(engines.reference())).toEqual({
      referenced: [1, 2],
      orphans: [3, 4, 5],
      inline: [1, 2],
      orphanTexts: [4, 5],
      bundled: [3, 5],
      either: [2, 3, 5],
      nested: [2],
      none: [],
      count: 3,
      live: [1, 2, 5]
    });
  });

  it("refuses an unknown model and a pair that isn't one", async () => {
    const { orm, files } = models(engines.reference());
    await orm.ready();
    await expect(files.all().filter(existsIn("exi_nope", { fid: "x" })).list()).rejects.toThrow(/no model named "exi_nope"/);
    expect(() => existsIn("exi_attachments", { fid: "file_id", ft: "kind" })).toThrow(/exactly one pair/);
  });
});
