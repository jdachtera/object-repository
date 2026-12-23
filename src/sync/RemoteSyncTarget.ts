import type { Context } from "../core/types.ts";
import { remoteError } from "../transport/remoteErrors.ts";
import { isSchemaRefusal, type SchemaAdvertisement, type SchemaCompatibility } from "../core/schema.ts";
import type { Transport, WireRequest, WireResponse } from "../core/Transport.ts";
import { SyncSchemaError } from "./SyncBackend.ts";
import type {
  SyncChange,
  SyncCursor,
  SyncHandshake,
  SyncPullOptions,
  SyncPullResult,
  SyncPushOptions,
  SyncPushResult,
  SyncTarget,
  SyncChangesListener
} from "../core/SyncTarget.ts";

/**
 * A client `SyncTarget` that proxies `pull`/`push` to a server over a `Transport` — the sync
 * counterpart of `RemoteBackend`. Point it at any transport the server's `SyncTargetAdapter` is served
 * behind (`HttpTransport`, `InProcessTransport`, …) and hand it to a `SyncBackend` as its `remote`:
 *
 * ```ts
 * const remote = new RemoteSyncTarget(new HttpTransport("https://api.example.com/sync"));
 * const backend = new SyncBackend({ local: new IndexedDBBackend(), remote, nodeId });
 * ```
 */
export class RemoteSyncTarget implements SyncTarget {
  /** Sent with every request, so a versioned server can judge each one (set by `handshake`). */
  private advertisement: SchemaAdvertisement | undefined;

  constructor(private readonly transport: Transport) {}

  async pull(cursor: SyncCursor | null, ctx: Context, options?: SyncPullOptions): Promise<SyncPullResult> {
    return expect(await this.send({ method: "pull", params: { cursor, ...options } }, ctx), "Sync pull failed.") as SyncPullResult;
  }

  async push(changes: SyncChange[], ctx: Context, options?: SyncPushOptions): Promise<SyncPushResult> {
    const params = { changes, ...(options?.part ? { part: true } : {}) };
    return expect(await this.send({ method: "push", params }, ctx), "Sync push failed.") as SyncPushResult;
  }

  /**
   * Ask the server whether this client's schema is still serveable. A failure other than a schema
   * refusal (an authorization error, a gateway's 401) is an error, not a pass: failing open here would
   * be remembered for the session.
   */
  async handshake(client: SyncHandshake, ctx: Context): Promise<SchemaCompatibility & { features?: readonly string[] }> {
    const { features: _features, ...advertisement } = client;
    this.advertisement = advertisement;
    const response = await this.transport.request({ method: "handshake", params: { ...client } }, ctx);
    if (response.ok) {
      const { basis, features } = (response.result ?? {}) as { basis?: unknown; features?: unknown };
      return {
        compatible: true,
        basis: basis === "fingerprint" || basis === "unchecked" ? basis : "version",
        features: Array.isArray(features) ? features.map(String) : []
      };
    }
    const code = response.error?.code;
    if (isSchemaRefusal(code)) return { compatible: false, code, message: response.error?.message ?? code };
    throw new Error(`Schema handshake failed: ${code ?? "error"}: ${response.error?.message ?? ""}`);
  }

  /**
   * Hear the server's notices that there are changes to pull (the `SyncTargetAdapter`'s change feed,
   * over whichever transport carries it). The listener gets no changes: pull them. Throws if the
   * transport has no change feed.
   */
  subscribe(listener: SyncChangesListener, ctx: Context, onEnd?: () => void): () => void {
    if (!this.transport.subscribe) {
      throw new Error("RemoteSyncTarget.subscribe needs a transport with a change feed (HTTP, WebSocket, stream or in-process).");
    }
    const op: WireRequest = this.advertisement ? { method: "changes", params: {}, schema: this.advertisement } : { method: "changes", params: {} };
    return this.transport.subscribe(op, () => listener([]), ctx, onEnd);
  }

  private send(request: WireRequest, ctx: Context): Promise<WireResponse> {
    return this.transport.request(this.advertisement ? { ...request, schema: this.advertisement } : request, ctx);
  }
}

/** The result, or — for a schema refusal on any request, not only the handshake — a `SyncSchemaError`. */
function expect(response: WireResponse, fallback: string): unknown {
  if (response.ok) return response.result;
  const code = response.error?.code;
  if (isSchemaRefusal(code)) throw new SyncSchemaError(code, response.error?.message ?? code);
  throw remoteError(response.error, fallback);
}
