/**
 * Replicas of one server, for the sync tests that hold in every mode: the documented server (a
 * `SyncTargetAdapter` over a durable `BackendSyncTarget`, reached over a transport that carries JSON) and
 * devices with a repository each. `open` again over a device's `local` is a restart.
 */
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import type { Backend } from "../core/Backend.js";
import type { SyncTarget } from "../core/SyncTarget.js";
import { SYSTEM_CONTEXT as ctx, type JsonObject } from "../core/types.js";
import { text } from "../properties/factories.js";
import { RepositoryManager, type IndexDecl } from "../repository/RepositoryManager.js";
import { InProcessTransport } from "../transport/InProcessTransport.js";
import { SyncTargetAdapter, type SyncTargetAdapterOptions } from "../transport/SyncTargetAdapter.js";
import { BackendSyncTarget, type BackendSyncTargetOptions } from "./BackendSyncTarget.js";
import { RemoteSyncTarget } from "./RemoteSyncTarget.js";
import { SyncBackend, type SyncBackendOptions } from "./SyncBackend.js";

export type Mode = "plain" | "field" | "based";
export const MODES: readonly Mode[] = ["plain", "field", "based"];

export const NOTE = { title: text(), body: text(), tag: text() };
const everything = (model: string) => ({ model, where: { type: "all" as const }, order: [], paging: { start: 0 } });

export function serve(mode: Mode, options: { store?: Backend; target?: BackendSyncTargetOptions; adapter?: Partial<SyncTargetAdapterOptions>; model?: string } = {}) {
  const models = new RepositoryManager({ backend: new InMemoryBackend() });
  models.define({ name: options.model ?? "Note", properties: NOTE });
  const target = new BackendSyncTarget(options.store ?? new InMemoryBackend(), { compareAndSet: mode === "based", ...options.target });
  const adapter = new SyncTargetAdapter({ target, models, ...options.adapter });
  return { target, adapter, remote: new RemoteSyncTarget(new InProcessTransport(adapter)) as SyncTarget };
}

export function open(remote: SyncTarget, nodeId: string, mode: Mode, options: { local?: Backend; model?: string; sync?: Partial<SyncBackendOptions>; indexes?: IndexDecl[] } = {}) {
  const local = options.local ?? new InMemoryBackend();
  const model = options.model ?? "Note";
  /** What the hooks heard: `rejected <code> <uuid>`, `conflict <uuid>`, `<uuid> waits for <holder> (<fields>)`. */
  const heard: string[] = [];
  const backend = new SyncBackend({
    local,
    remote,
    nodeId,
    fieldLevel: mode === "field",
    based: mode === "based",
    onRejected: ({ code, uuid }) => void heard.push(`rejected ${code} ${uuid}`),
    onConflict: ({ uuid }) => void heard.push(`conflict ${uuid}`),
    onUniqueConflict: ({ uuid, holder, fields }) => void heard.push(`${uuid} waits for ${holder} (${fields.join(", ")})`),
    ...options.sync
  });
  const orm = new RepositoryManager({ backend });
  const notes = orm.define({ name: model, properties: NOTE, ...(options.indexes ? { indexes: options.indexes } : {}) });
  /** The records as the store holds them, without the sync layer's own fields. */
  const rows = async (): Promise<JsonObject[]> =>
    (await backend.query(everything(model), ctx))
      .map((row) => Object.fromEntries(Object.entries(row).filter(([key, value]) => !key.startsWith("_") && value !== null)) as JsonObject)
      .sort((a, b) => (String(a.uuid) < String(b.uuid) ? -1 : 1));
  /** Load, change and save a record, as an application does. */
  const edit = async (uuid: string, values: Partial<Record<keyof typeof NOTE, string | undefined>>): Promise<void> => {
    const note = (await notes.get(uuid))!;
    Object.assign(note, values);
    notes.save(note);
    await notes.persist();
  };
  const remove = async (uuid: string): Promise<void> => {
    notes.remove((await notes.get(uuid))!);
    await notes.persist();
  };
  const outbox = async (): Promise<JsonObject[]> => local.query(everything("_outbox"), ctx);
  return { local, backend, orm, notes, rows, edit, remove, outbox, heard, nodeId, sync: () => backend.reconcile(ctx) };
}

export type Replica = ReturnType<typeof open>;

/** Reconcile the replicas in turn, `rounds` times. */
export async function settle(replicas: readonly Replica[], rounds = 3): Promise<void> {
  for (let round = 0; round < rounds; round++) for (const replica of replicas) await replica.sync();
}

/** Run `fn` with the clock `offset` ms ahead. */
export async function withClock<T>(offset: number, fn: () => Promise<T>): Promise<T> {
  const real = Date.now;
  Date.now = () => real() + offset;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
}
