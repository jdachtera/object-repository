import type { Context } from "../../core/types.ts";
import { SCHEMA_HEADER, type Transport, type WireRequest, type WireResponse, type WireUnsubscribe } from "../../core/Transport.ts";

export interface HttpTransportOptions {
  /** Fetch implementation (defaults to the global). */
  fetch?: typeof fetch;
  /** Path for request/response RPC (default `/rpc`). */
  rpcPath?: string;
  /** Path for the SSE change feed (default `/changes`). */
  changesPath?: string;
  /** Extra headers sent on every RPC and SSE request (functions are evaluated per request). */
  headers?: Record<string, string> | (() => Record<string, string>);
}

/**
 * HTTP client transport (ARCHITECTURE.md §10). Request/response ops go over `POST /rpc`; the
 * change feed rides Server-Sent Events on `GET /changes` (server→client push over plain HTTP — a
 * WebSocket transport would implement the same `subscribe` contract). Works in the browser and in
 * Node ≥ 18 via the global `fetch`/`ReadableStream`/`AbortController`.
 */
export class HttpTransport implements Transport {
  private readonly fetchImpl: typeof fetch;
  private readonly rpcPath: string;
  private readonly changesPath: string;
  private readonly extraHeaders?: Record<string, string> | (() => Record<string, string>);

  constructor(
    private readonly baseUrl: string,
    options: HttpTransportOptions = {}
  ) {
    // Bind to `globalThis`: the browser's `fetch` throws "Illegal invocation" if called as a method
    // of any other object (which `this.fetchImpl(...)` would be). A caller-supplied fetch is used as-is.
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.rpcPath = options.rpcPath ?? "/rpc";
    this.changesPath = options.changesPath ?? "/changes";
    this.extraHeaders = options.headers;
  }

  private resolveHeaders(): Record<string, string> {
    if (!this.extraHeaders) return {};
    return typeof this.extraHeaders === "function" ? this.extraHeaders() : this.extraHeaders;
  }

  async request(op: WireRequest, _ctx: Context): Promise<WireResponse> {
    const response = await this.fetchImpl(this.baseUrl + this.rpcPath, {
      method: "POST",
      headers: { ...this.resolveHeaders(), "content-type": "application/json" },
      body: JSON.stringify(op)
    });
    return (await response.json()) as WireResponse;
  }

  subscribe(op: WireRequest, onEvent: (event: unknown) => void, _ctx: Context): WireUnsubscribe {
    const controller = new AbortController();
    void this.stream(controller.signal, onEvent, op.schema);
    return () => controller.abort();
  }

  private async stream(signal: AbortSignal, onEvent: (event: unknown) => void, schema: WireRequest["schema"]): Promise<void> {
    try {
      const response = await this.fetchImpl(this.baseUrl + this.changesPath, {
        headers: {
          ...this.resolveHeaders(),
          accept: "text/event-stream",
          ...(schema ? { [SCHEMA_HEADER]: JSON.stringify(schema) } : {})
        },
        signal
      });
      if (!response.ok) return; // refused (a stale client) or unavailable: no events to deliver
      const body = response.body;
      if (!body) return;

      const reader = body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) buffer += decoder.decode(value, { stream: true });

        let boundary: number;
        while ((boundary = buffer.indexOf("\n\n")) >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of frame.split("\n")) {
            if (line.startsWith("data:")) onEvent(JSON.parse(line.slice(5).trim()));
          }
        }
      }
    } catch {
      // Aborted by the caller or the connection closed — nothing to do.
    }
  }
}
