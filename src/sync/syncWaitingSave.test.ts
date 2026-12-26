/**
 * An edit that waits to be stored while what the server says of its record is. It counts once it is stored, laid over that; if it
 * comes to nothing (it changes nothing, doesn't fit a unique index, is discarded, or the application ends first), the device is left
 * as the server has the record all the same.
 */
import { describe, expect, it } from "vitest";
import { SYSTEM_CONTEXT as ctx } from "../core/types.js";
import type { BackendSyncTargetOptions } from "./BackendSyncTarget.js";
import type { SyncTargetAdapterOptions } from "../transport/SyncTargetAdapter.js";
import { MODES, interrupted, open, serve, settle, withClock, type Mode, type Replica } from "./replicas.testutil.js";

const indexes = [{ name: "tag", fields: ["tag"], unique: true }];
const HOURS = 3_600_000;

/** What becomes of a save that is made while a request is answered, once the answer is stored. */
const NOTHING = {
  "changes nothing": async (a: Replica, uuid = "n1") => {
    a.notes.save((await a.notes.get(uuid))!);
    return () => a.notes.persist();
  },
  "doesn't fit": async (a: Replica, uuid = "n1") => {
    const note = (await a.notes.get(uuid))!;
    note.tag = "taken";
    a.notes.save(note);
    return () => expect(a.notes.persist()).rejects.toThrow(/unique/i);
  },
  "is discarded": async (a: Replica, uuid = "n1") => {
    const note = (await a.notes.get(uuid))!;
    note.body = "typed";
    a.notes.save(note);
    return async () => a.backend.discardPending!();
  },
  "is never stored": async (a: Replica, uuid = "n1") => {
    const note = (await a.notes.get(uuid))!;
    note.body = "typed";
    a.notes.save(note);
    return async () => undefined;
  }
};
type Nothing = keyof typeof NOTHING;
const how = Object.keys(NOTHING) as Nothing[];

/**
 * Two devices with n1 and n2, which holds the tag "taken". `meanwhile`: what happens during the first one's requests. `end`: what is
 * left to come of a save, and a restart where the application ended first.
 */
async function devices(mode: Mode, target: BackendSyncTargetOptions = {}, adapter: Partial<SyncTargetAdapterOptions> = {}) {
  const served = serve(mode, { target, adapter });
  const { meanwhile, target: remote } = interrupted(served.remote);
  const a = open(remote, "A", mode, { indexes });
  const b = open(served.remote, "B", mode, { indexes });
  await b.notes.create({ uuid: "n1", title: "0", body: "0" });
  await b.notes.create({ uuid: "n2", title: "0", tag: "taken" });
  await settle([b, a], 1);
  const end = async (then: () => Promise<unknown>, kind: Nothing): Promise<Replica> => {
    await then();
    return kind === "is never stored" ? open(remote, "A", mode, { indexes, local: a.local }) : a;
  };
  const isLikeNew = async (device: Replica) => {
    const fresh = open(served.remote, "C", mode, { indexes });
    await settle([device, b, fresh]);
    const last = await fresh.rows();
    expect([await device.rows(), await b.rows(), await device.outbox()]).toEqual([last, last, []]);
    return last;
  };
  return { a, b, server: served.target, meanwhile, end, isLikeNew };
}

describe.each(MODES)("a save that waits while the server's answer is stored [%s]", (mode) => {
  const policy = { write: (_model: string, record: Record<string, unknown>) => record.title !== "bad" };

  it.each(how)("leaves nothing of an edit that is refused, where it %s", async (kind) => {
    const { a, meanwhile, end, isLikeNew } = await devices(mode, {}, { policy });
    await a.edit("n1", { title: "bad" });
    let then = async (): Promise<unknown> => undefined;
    meanwhile.pushed = async () => void (then = await NOTHING[kind](a));
    await a.sync();
    const last = await isLikeNew(await end(then, kind));
    expect(last[0]).toEqual({ uuid: "n1", title: "0", body: "0" });
    if (kind !== "is never stored") expect(a.heard).toEqual(["rejected FORBIDDEN n1"]);
  });

  it.each(how)("nor of a record made here that is, where it %s", async (kind) => {
    const { a, meanwhile, end, isLikeNew } = await devices(mode, {}, { policy });
    await a.notes.create({ uuid: "n3", title: "bad" });
    let then = async (): Promise<unknown> => undefined;
    meanwhile.pushed = async () => void (then = await NOTHING[kind](a, "n3"));
    await a.sync();
    expect((await isLikeNew(await end(then, kind))).map(({ uuid }) => uuid)).toEqual(["n1", "n2"]);
  });

  it.each(how)("doesn't keep what the server set on a pushed edit from the device, where it %s", async (kind) => {
    const stamp: BackendSyncTargetOptions["stamp"] = ({ record }) =>
      record.uuid === "n1" ? { ...record, tag: `${record.title}!` } : record;
    const { a, meanwhile, end, isLikeNew } = await devices(mode, { stamp });
    await a.edit("n1", { title: "A's" });
    let then = async (): Promise<unknown> => undefined;
    meanwhile.pushed = async () => void (then = await NOTHING[kind](a));
    await a.sync();
    expect((await isLikeNew(await end(then, kind)))[0]).toEqual({ uuid: "n1", title: "A's", body: "0", tag: "A's!" });
  });

  it.each(how)("takes no edit along that only has to go under another stamp, where it %s", async (kind) => {
    const { a, meanwhile, end, isLikeNew } = await devices(mode);
    await withClock(HOURS, () => a.edit("n1", { title: "A's" }));
    let then = async (): Promise<unknown> => undefined;
    meanwhile.pushed = async () => void (then = await NOTHING[kind](a));
    await a.sync();
    const last = await isLikeNew(await end(then, kind));
    expect(last[0]).toEqual({ uuid: "n1", title: "A's", body: "0" });
  });

  it.each(how)("keeps no record the server has lost, as the pull starts over, where it %s", async (kind) => {
    const { a, b, server, meanwhile, end, isLikeNew } = await devices(mode);
    await b.remove("n1");
    await b.sync();
    await withClock(HOURS, () => server.compact({ keepRemovalsMs: 1 }));
    let then = async (): Promise<unknown> => undefined;
    meanwhile.pulled = async () => void (then = await NOTHING[kind](a));
    await a.sync();
    expect(await isLikeNew(await end(then, kind))).toEqual([{ uuid: "n2", title: "0", tag: "taken" }]);
  });

  it("is laid over what the server has instead of a refused edit", async () => {
    const { a, meanwhile, isLikeNew } = await devices(mode, {}, { policy });
    await a.edit("n1", { title: "bad" });
    let then = async (): Promise<unknown> => undefined;
    meanwhile.pushed = async () => {
      const note = (await a.notes.get("n1"))!;
      note.body = "typed";
      a.notes.save(note);
      then = () => a.notes.persist();
    };
    await a.sync();
    await then();
    expect((await isLikeNew(a))[0]).toEqual({ uuid: "n1", title: "0", body: "typed" });
    expect(a.heard).toEqual(["rejected FORBIDDEN n1"]);
  });

  it("makes a record again that the server has lost, or in based mode asks", async () => {
    const { a, b, server, meanwhile, isLikeNew } = await devices(mode);
    await b.remove("n1");
    await b.sync();
    await withClock(HOURS, () => server.compact({ keepRemovalsMs: 1 }));
    let then = async (): Promise<unknown> => undefined;
    meanwhile.pulled = async () => {
      const note = (await a.notes.get("n1"))!;
      note.body = "typed";
      a.notes.save(note);
      then = () => a.notes.persist();
    };
    await a.sync();
    await then();
    await a.sync();
    if (mode === "based") {
      expect(a.heard).toEqual(["conflict n1"]);
      a.notes.save((await a.notes.get("n1"))!); // as it is
      await a.notes.persist();
    }
    expect((await isLikeNew(a))[0]).toEqual({ uuid: "n1", title: "0", body: "typed" });
  });
});

describe("a save that doesn't say what it changed [field]", () => {
  it("counts for what it changed, too, where the pull that it waits for starts over", async () => {
    const { a, b, server, meanwhile, isLikeNew } = await devices("field");
    await b.edit("n1", { title: "B's" });
    await b.remove("n2");
    await b.sync();
    await withClock(HOURS, () => server.compact({ keepRemovalsMs: 1 }));
    let then = async (): Promise<unknown> => undefined;
    meanwhile.pulled = async () => {
      a.backend.save("Note", { uuid: "n1", title: "0", body: "typed" }, ctx);
      then = () => a.backend.persist(ctx);
    };
    await a.sync();
    await then();
    expect(await isLikeNew(a)).toEqual([{ uuid: "n1", title: "B's", body: "typed" }]);
  });
});

