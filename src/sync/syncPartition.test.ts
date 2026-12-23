/**
 * A log split into partitions by a field of the record (a project): each client hears of what happens to the records
 * of its own, whoever changes them and whatever that device takes their project to be.
 */
import { describe, expect, it } from "vitest";
import type { SyncTarget } from "../core/SyncTarget.js";
import type { Context } from "../core/types.js";
import { MODES, open, serve, type Mode } from "./replicas.testutil.js";

const tick = () => new Promise((resolve) => setTimeout(resolve, 3));
const within = (project: string | null): Context => ({ identity: null, ...(project ? { scope: { project } } : {}) });

/** Devices of one server, each with the project its pulls are scoped to (`tag` names a record's); `null`: all of them. */
function shared(mode: Mode, projects: Record<string, string | null>) {
  const seen: string[] = [];
  const { remote, target } = serve(mode, {
    target: {
      partition: {
        of: (change) => {
          seen.push(`${change.kind} ${change.uuid} of ${String(change.record?.tag)}`);
          return (change.record?.tag as string | undefined) ?? null;
        },
        scope: (c) => (c.scope?.project as string | undefined) ?? null
      }
    }
  });
  const devices = Object.fromEntries(
    Object.entries(projects).map(([id, project]) => {
      const scoped: SyncTarget = {
        pull: (cursor, _c, options) => remote.pull(cursor, within(project), options),
        push: (changes, _c, options) => remote.push(changes, within(project), options)
      };
      return [id, open(scoped, id, mode)];
    })
  );
  return { devices: devices as Record<keyof typeof projects, ReturnType<typeof open>>, target, seen };
}

describe.each(MODES)("a partitioned log [%s]", (mode) => {
  it("tells a project's clients of a removal", async () => {
    const { devices, seen } = shared(mode, { admin: null, red: "red", blue: "blue" });
    const { admin, red, blue } = devices as Record<string, ReturnType<typeof open>>;
    await admin!.notes.create({ uuid: "r", title: "t0", tag: "red" });
    await admin!.notes.create({ uuid: "b", title: "t0", tag: "blue" });
    for (const device of [admin, red, blue]) await device!.sync();
    expect([(await red!.rows()).length, (await blue!.rows()).length]).toEqual([1, 1]);
    await admin!.remove("r");
    for (const device of [admin, red, blue]) await device!.sync();
    expect([(await red!.rows()).length, (await blue!.rows()).length]).toEqual([0, 1]);
    expect(seen.at(-1)).toBe("removed r of red");
    // Made again and removed again, the last by one who never saw it live.
    await red!.notes.create({ uuid: "r", title: "again", tag: "red" });
    await red!.sync();
    await admin!.sync();
    await tick();
    await admin!.remove("r");
    for (const device of [admin, red]) await device!.sync();
    expect(await red!.rows()).toEqual([]);
  });

  it("tells them of an edit by a device that doesn't know the record has moved to them", async () => {
    if (mode !== "field") return; // whole records: the later change is the record, project and all, or it is refused
    const { devices, target } = shared(mode, { admin: null, late: null, red: "red", blue: "blue" });
    const { admin, late, red, blue } = devices as Record<string, ReturnType<typeof open>>;
    await admin!.notes.create({ uuid: "n1", title: "t0", body: "b0", tag: "red" });
    for (const device of [admin, late, red, blue]) await device!.sync();
    await admin!.edit("n1", { tag: "blue" });
    await admin!.sync();
    await blue!.sync();
    await tick();
    await late!.edit("n1", { title: "late" }); // still red there
    await late!.sync();
    await blue!.sync();
    const moved = { uuid: "n1", title: "late", body: "b0", tag: "blue" };
    expect(await blue!.rows()).toEqual([moved]);
    // Two changes in one push, the second by what the first leaves.
    const [last] = await target.history("Note", "n1", { limit: 1 });
    const v = (n: number) => `${String(Date.now() + n).padStart(15, "0")}:000000:X`;
    const change = (n: number, fields: Record<string, string>) => ({ ...last!, version: v(n), record: { ...last!.record, uuid: "n1", ...fields }, fieldVersions: { ...last!.fieldVersions, ...Object.fromEntries(Object.keys(fields).map((field) => [field, v(n)])) } });
    await target.push([change(1, { tag: "green" }), change(2, { body: "b1" })].map(({ seq: _seq, ...each }) => each), within(null));
    const green = await target.pull(null, within("green"));
    expect(green.changes.map((each) => each.version)).toEqual([v(1), v(2)].map((version) => expect.stringContaining(version.slice(-7))));
  });
});
