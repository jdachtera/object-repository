import type { Context } from "../../core/types.ts";
import { SCHEMA_HEADER, type Transport, type WireRequest, type WireResponse, type WireUnsubscribe } from "../../core/Transport.ts";
import { ObjectRepositoryError, RemoteError } from "../../core/errors.ts";
import { TextGatherer } from "../bytes.ts";
import { deliverEvent } from "../deliverEvent.ts";

export interface HttpTransportOptions {
  /** Fetch implementation (defaults to the global). */
  fetch?: typeof fetch;
  /** Path for request/response RPC (default `/rpc`). */
  rpcPath?: string;
  /** Path for the SSE change feed (default `/changes`). */
  changesPath?: string;
  /**
   * Headers sent with every request and with the change feed: a fixed set, or a function called each
   * time (for a token that is refreshed): `headers: async () => ({ authorization: `Bearer ${await token()}` })`.
   */
  headers?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  /** Give up on a request after this many ms (default: no timeout); it fails with code `TIMEOUT`. */
  timeoutMs?: number;
  /**
   * Retry a request that only reads (`query`, `queryUuids`, `count`, `aggregate`, a search, `handshake`,
   * `migrationState`, `pull`) this many times (default 2) when the network fails or the server answers
   * 502/503/504, after 200 ms, then 400 ms, … A write (`persist`, `command`, `push`) is never retried:
   * it may have been applied.
   */
  retries?: number;
  /**
   * Reopen the change feed when it ends (default on): after `initialDelayMs` (default 500), doubling up
   * to `maxDelayMs` (default 30,000). A feed the server refuses (a stale client's schema) isn't retried.
   */
  reconnect?: false | { initialDelayMs?: number; maxDelayMs?: number };
  /** Called each time the change feed is back after a drop; changes made meanwhile are not replayed. */
  onReconnect?: () => void;
}

/** Requests that only read: safe to send again when the first attempt's fate is unknown. */
const IDEMPOTENT = new Set(["query", "queryUuids", "count", "aggregate", "textSearch", "vectorSearch", "handshake", "migrationState", "pull"]);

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

  constructor(
    private readonly baseUrl: string,
    private readonly options: HttpTransportOptions = {}
  ) {
    // Bind to `globalThis`: the browser's `fetch` throws "Illegal invocation" if called as a method
    // of any other object (which `this.fetchImpl(...)` would be). A caller-supplied fetch is used as-is.
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.rpcPath = options.rpcPath ?? "/rpc";
    this.changesPath = options.changesPath ?? "/changes";
  }

  private async headers(): Promise<Record<string, string>> {
    const headers = this.options.headers;
    return typeof headers === "function" ? await headers() : (headers ?? {});
  }

  async request(op: WireRequest, _ctx: Context): Promise<WireResponse> {
    const retries = IDEMPOTENT.has(op.method) ? Math.max(0, this.options.retries ?? 2) : 0;
    for (let attempt = 0; ; attempt++) {
      try {
        const answer = await this.send(op);
        if (answer === "retry") {
          if (attempt < retries) {
            await delay(200 * 2 ** attempt);
            continue;
          }
          return { ok: false, error: { code: "HTTP_503", message: "The server is unavailable." } };
        }
        return answer;
      } catch (error) {
        if (error instanceof ObjectRepositoryError || attempt >= retries) throw error;
        await delay(200 * 2 ** attempt); // the network failed: the server may never have seen it
      }
    }
  }

  /**
   * One attempt, with the configured headers, the timeout covering the whole exchange (the answer's
   * body too: a server can stall mid-response). `"retry"` for a gateway's 502/503/504.
   */
  private async send(op: WireRequest): Promise<WireResponse | "retry"> {
    const timeoutMs = this.options.timeoutMs;
    const controller = timeoutMs ? new AbortController() : undefined;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : undefined;
    try {
      const response = await this.fetchImpl(this.baseUrl + this.rpcPath, {
        method: "POST",
        headers: { ...(await this.headers()), "content-type": "application/json" },
        body: JSON.stringify(op),
        ...(controller ? { signal: controller.signal } : {})
      });
      if (response.status === 502 || response.status === 503 || response.status === 504) {
        await response.body?.cancel().catch(() => {});
        return "retry";
      }
      return await wireResponse(response);
    } catch (error) {
      if (controller?.signal.aborted) throw new RemoteError("TIMEOUT", `TIMEOUT: no answer to ${op.method} within ${timeoutMs}ms`);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  subscribe(op: WireRequest, onEvent: (event: unknown) => void, _ctx: Context, onEnd?: () => void): WireUnsubscribe {
    const controller = new AbortController();
    const reconnect = this.options.reconnect;
    void (async () => {
      let delayMs = 0;
      let opened = false;
      // The id of the last event delivered: sent on a reconnect (`Last-Event-ID`) so a server that kept
      // the subscription replays what was missed instead of starting over.
      const feed = { lastId: undefined as string | undefined };
      for (;;) {
        const started = Date.now();
        const outcome = await this.stream(controller.signal, onEvent, op.schema, feed, (resumed) => {
          // Taken up where it dropped, nothing missed: no refetch needed.
          if (opened && !resumed) {
            try {
              this.options.onReconnect?.();
            } catch {
              // the app's callback must not stop the feed
            }
          }
          opened = true;
        });
        // A feed that stayed up a while starts its backoff over; one dropped at once (an auth proxy's
        // page, a balancer cutting streams) keeps backing off, or it would be reopened twice a second.
        if (Date.now() - started > 10_000) delayMs = 0;
        if (controller.signal.aborted) return;
        // Refused by the server (a stale client) or reconnecting turned off: the feed has ended.
        if (outcome === "refused" || reconnect === false) return onEnd?.();
        const initial = reconnect?.initialDelayMs ?? 500;
        delayMs = delayMs ? Math.min(delayMs * 2, reconnect?.maxDelayMs ?? 30_000) : initial;
        await delay(delayMs, controller.signal);
        if (controller.signal.aborted) return;
      }
    })();
    return () => controller.abort();
  }

  /**
   * Read the SSE feed until it ends. `"refused"` when the server answers it with an error status (it
   * won't serve this client), `"ended"` when the connection dropped or the stream finished.
   */
  private async stream(
    signal: AbortSignal,
    onEvent: (event: unknown) => void,
    schema: WireRequest["schema"],
    feed: { lastId: string | undefined },
    onOpen: (resumed: boolean) => void
  ): Promise<"refused" | "ended"> {
    try {
      const response = await this.fetchImpl(this.baseUrl + this.changesPath, {
        headers: {
          ...(await this.headers()),
          accept: "text/event-stream",
          ...(schema ? { [SCHEMA_HEADER]: JSON.stringify(schema) } : {}),
          ...(feed.lastId ? { "last-event-id": feed.lastId } : {})
        },
        signal
      });
      // Refused for good: a stale client's schema (409), or no feed served here (404, 405, 410, 501). Any
      // other failure — 401/403 while a token refreshes, 408, 429, a 5xx — is tried again later.
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return [400, 404, 405, 409, 410, 501].includes(response.status) ? "refused" : "ended";
      }
      const body = response.body;
      if (!body) return "refused";
      // Opened once the server's first frame tells whether it resumed (`:resumed`) or started over.
      let announced = false;
      const announce = (resumed: boolean) => {
        if (announced) return;
        announced = true;
        onOpen(resumed);
      };

      const reader = body.getReader();
      const line = new TextGatherer(Infinity);
      let frame: string[] = [];
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (let start = 0; start < value.byteLength; ) {
          const newline = value.indexOf(0x0a, start);
          line.add(value.subarray(start, newline < 0 ? undefined : newline));
          if (newline < 0) break;
          start = newline + 1;
          const text = line.take();
          if (text) {
            frame.push(text);
            continue;
          }
          // An empty line ends the frame. One the connection drops in the middle of was not delivered.
          announce(frame.length === 1 && frame[0] === ":resumed");
          let id: string | undefined;
          for (const field of frame) {
            if (field.startsWith("id:")) id = field.slice(3).trim();
            else if (field.startsWith("data:")) {
              deliverEvent(parsed(field.slice(5)), [onEvent]);
              // Also past one that can't be read: asked for again, it would come again. An id no header can hold
              // would fail every request from here on.
              if (id && /^[\x20-\x7e\x80-\xff]{1,1000}$/.test(id)) feed.lastId = id;
            }
          }
          frame = [];
        }
      }
    } catch {
      // Aborted by the caller, or the connection dropped.
    }
    return "ended";
  }
}

/** An event's text as JSON; `undefined` where it isn't any. */
function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The server's answer as a `WireResponse`. A reply that isn't one — a proxy's or a gateway's error
 * page, an auth layer's 401 — becomes an error with the HTTP status as its code (`HTTP_401`), rather
 * than a JSON parse failure.
 */
async function wireResponse(response: Response): Promise<WireResponse> {
  const text = await response.text();
  try {
    const parsed = JSON.parse(text) as WireResponse;
    if (parsed && typeof parsed === "object" && typeof parsed.ok === "boolean") return parsed;
  } catch {
    // not JSON: below
  }
  // An HTML page (a gateway's or a CDN's error page) is no message for a person: its status names it instead.
  const plain = !/^\s*</.test(text) && !(response.headers.get("content-type") ?? "").includes("html");
  const message = response.statusText || (plain ? text.trim().slice(0, 200) : "") || `HTTP ${response.status}`;
  return { ok: false, error: { code: `HTTP_${response.status}`, message } };
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}
