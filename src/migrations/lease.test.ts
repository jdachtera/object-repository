/** The migration lease (with and without a native compare-and-set) and journal row decoding. */
import { describe, it, expect } from "vitest";
import {
  acquireLock,
  decodeRow,
  encodeRow,
  BackendJournal,
  MigrationLockedError,
  LOCK_ID,
  LOCK_LEASE_MS,
  LOCK_RENEW_MS,
  SCHEMA_STATE_MODEL,
  type JournalRow
} from "./journal.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import type { Backend } from "../core/Backend.js";

const ctx = SYSTEM_CONTEXT;

/** A backend with no compare-and-set: forwards everything except the leasing capability. */
function withoutLeasing(inner: InMemoryBackend): Backend {
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === "acquireLease" || prop === "releaseLease") return undefined;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as unknown as Backend;
}

const lockRow = async (backend: Backend) =>
  (await backend.query({ model: SCHEMA_STATE_MODEL, where: { type: "all" } as never, order: [], paging: { start: 0 } }, ctx)).find(
    (row) => row.uuid === LOCK_ID
  );

describe("acquireLock without a native compare-and-set (read, write, read back)", () => {
  it("excludes a second runner until the lease expires, then lets it take over", async () => {
    const backend = withoutLeasing(new InMemoryBackend());
    let time = 1_000;
    const now = () => time;

    const first = await acquireLock(backend, ctx, now, "runner-1");
    expect(first).not.toBeNull();
    expect(await acquireLock(backend, ctx, now, "runner-2")).toBeNull();

    time += LOCK_LEASE_MS + 1; // the holder is presumed dead
    const second = await acquireLock(backend, ctx, now, "runner-2");
    expect(second).not.toBeNull();

    // The stalled first runner discovers it lost the lease the moment it must prove it holds it.
    await expect(first!.renew(true)).rejects.toBeInstanceOf(MigrationLockedError);
  });

  it("renews only after the renew interval unless forced, and extends the expiry", async () => {
    const backend = withoutLeasing(new InMemoryBackend());
    let time = 5_000;
    const lease = (await acquireLock(backend, ctx, () => time, "me"))!;
    const initial = Number((await lockRow(backend))!.expiresAt);

    time += LOCK_RENEW_MS - 1;
    await lease.renew(); // too soon: no write
    expect(Number((await lockRow(backend))!.expiresAt)).toBe(initial);

    time += 1;
    await lease.renew();
    expect(Number((await lockRow(backend))!.expiresAt)).toBe(initial + LOCK_RENEW_MS);

    time += 10;
    await lease.renew(true); // forced even though the interval hasn't elapsed
    expect(Number((await lockRow(backend))!.expiresAt)).toBe(initial + LOCK_RENEW_MS + 10);
  });

  it("releases only a lease that is still its own", async () => {
    const backend = withoutLeasing(new InMemoryBackend());
    let time = 0;
    const first = (await acquireLock(backend, ctx, () => time, "a"))!;
    await first.release();
    expect(await lockRow(backend)).toBeUndefined();
    await first.release(); // nothing held: a no-op, not an error

    const stale = (await acquireLock(backend, ctx, () => time, "a"))!;
    time += LOCK_LEASE_MS + 1;
    const successor = (await acquireLock(backend, ctx, () => time, "b"))!;
    await stale.release(); // must not free the successor's lease
    expect(String((await lockRow(backend))!.owner)).toBe("b");
    await successor.release();
    expect(await lockRow(backend)).toBeUndefined();
  });
});

describe("journal row encoding", () => {
  const row: JournalRow = {
    name: "0001_x",
    phase: "expand",
    status: "pending",
    version: 3,
    ops: [{ kind: "dropModel", model: "Old" } as never],
    opsHash: "abc",
    cursor: "u9",
    appliedAt: 42
  };

  it("round-trips", () => {
    expect(decodeRow(encodeRow(row))).toEqual(row);
  });

  it("decodes defensively: corrupt or missing ops become empty, absent fields take defaults", () => {
    for (const ops of ["{not json", "", 7, '{"a":1}', undefined]) {
      expect(decodeRow({ ...encodeRow(row), ops: ops as never }).ops).toEqual([]);
    }
    const bare = decodeRow({ name: "n", phase: "contract", status: "weird" } as never);
    expect(bare).toMatchObject({ status: "applied", version: 0, opsHash: "", cursor: null, appliedAt: 0 });
    expect(decodeRow({ ...encodeRow(row), cursor: null }).cursor).toBeNull();
  });
});

describe("BackendJournal schema state", () => {
  it("reads null before any state is written, and removes a staged row", async () => {
    const backend = new InMemoryBackend();
    const journal = new BackendJournal(backend, ctx);
    expect(await journal.readSchemaState()).toBeNull();

    const row: JournalRow = { name: "m", phase: "expand", status: "applied", version: 1, ops: [], opsHash: "h", cursor: null, appliedAt: 1 };
    await journal.write(row);
    expect(await journal.load()).toHaveLength(1);
    await journal.remove("m", "expand");
    expect(await journal.load()).toHaveLength(0);
  });
});
