import type { Context } from "../../core/types.ts";
import { SYSTEM_CONTEXT } from "../../core/types.ts";
import type { WireRequest } from "../../core/Transport.ts";
import { SCHEMA_HEADER, type TransportAdapter } from "../../core/Transport.ts";
import { answer, CHANGES, INTERNAL, subscribeSafely, tell } from "../answer.ts";
import { TextGatherer } from "../bytes.ts";
import { isJson, NOT_JSON } from "../crossSite.ts";
import { DEFAULT_FEED_BACKLOG, type FeedLimits } from "../connection.ts";

export interface FetchHandlerOptions extends FeedLimits {
  /**
   * Build the request context (identity) from the request: the authentication seam (ARCHITECTURE.md §8).
   * A throw or rejection answers 401. Defaults to the system context.
   */
  context?: (request: Request) => Context | Promise<Context>;
  /** Path of the RPC endpoint (default `/rpc`), matched against the URL's pathname. */
  rpcPath?: string;
  /** Path of the SSE change feed (default `/changes`). */
  changesPath?: string;
  /** Reject a request body larger than this many bytes with 413 (default 1 MiB). */
  maxBodyBytes?: number;
}

const encoder = new TextEncoder();

/**
 * A WHATWG `fetch` handler, `(Request) => Promise<Response>`, that serves an adapter over HTTP: the same
 * protocol as `createRequestListener` (`POST /rpc`, the `GET /changes` SSE feed), for runtimes that
 * speak `Request`/`Response` rather than `node:http`: Cloudflare Workers, Deno, Bun, and the edge.
 *
 *   const handle = createFetchHandler(adapter, { context: authenticate });
 *   export default { fetch: (request) => handle(request) };       // a Worker
 *   Deno.serve(handle);  Bun.serve({ fetch: handle });
 *
 * `HttpTransport` is its client, unchanged. A path the handler doesn't serve answers 404, so it can sit
 * behind a router that tries it first.
 */
export function createFetchHandler(adapter: TransportAdapter, options: FetchHandlerOptions = {}): (request: Request) => Promise<Response> {
  const contextFor = options.context ?? (() => SYSTEM_CONTEXT);
  const rpcPath = options.rpcPath ?? "/rpc";
  const changesPath = options.changesPath ?? "/changes";
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;

  const serve = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;

    if (request.method === "POST" && path === rpcPath) {
      if (!isJson(request.headers.get("content-type"))) return json(415, { ok: false, error: NOT_JSON });
      let body: string | null;
      try {
        body = await readBody(request, maxBodyBytes);
      } catch {
        return json(400, { ok: false, error: { code: "BAD_REQUEST", message: "The request body broke off." } });
      }
      if (body === null) {
        return json(413, { ok: false, error: { code: "PAYLOAD_TOO_LARGE", message: `Body exceeds ${maxBodyBytes} bytes.` } });
      }
      let ctx: Context;
      try {
        ctx = await contextFor(request);
      } catch {
        return unauthorized();
      }
      let request_: WireRequest;
      try {
        request_ = JSON.parse(body) as WireRequest;
      } catch {
        return json(400, { ok: false, error: { code: "BAD_REQUEST", message: "The request body is not valid JSON." } });
      }
      const { status, text } = await answer(adapter, request_, ctx);
      return jsonText(status, text);
    }

    if (request.method === "GET" && path === changesPath) {
      // A pull/push-only adapter has no change feed: nothing to stream.
      if (!adapter.subscribe) {
        return json(501, { ok: false, error: { code: "NO_CHANGE_FEED", message: "This endpoint has no change stream." } });
      }
      let ctx: Context;
      try {
        ctx = await contextFor(request);
      } catch {
        return unauthorized();
      }
      const refusal = adapter.admitSubscriber?.(schemaHeader(request)) ?? null;
      if (refusal) return json(409, { ok: false, error: refusal });
      return new Response(changeStream(adapter, ctx, request, options.maxFeedBacklogBytes ?? DEFAULT_FEED_BACKLOG), {
        status: 200,
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" }
      });
    }

    return new Response(null, { status: 404 });
  };
  return (request) =>
    serve(request).catch((error) => {
      tell(adapter, error, CHANGES, SYSTEM_CONTEXT);
      return json(500, { ok: false, error: INTERNAL });
    });
}

/**
 * The SSE body: a comment frame so the client knows the stream is open, then one `data:` frame per
 * event. The subscription ends when the client goes (the response body is cancelled, or the request's
 * signal aborts, whichever the runtime reports), or when `backlog` bytes of it wait to be read.
 */
function changeStream(adapter: TransportAdapter, ctx: Context, request: Request, backlog: number): ReadableStream<Uint8Array> {
  // The stream holds the Request, not just its signal: in undici a Request's signal follows the
  // caller's through a weak reference, so a Request collected mid-stream stops reporting the abort.
  let held: Request | null = request;
  const signal = request.signal;
  let unsubscribe: (() => void) | null = null;
  const stop = () => {
    const end = unsubscribe;
    unsubscribe = null;
    held = null;
    end?.();
  };
  const unread = { highWaterMark: backlog, size: (chunk: Uint8Array) => chunk.byteLength };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal.aborted || !held) {
        controller.close();
        return;
      }
      // `:resumed` when the subscription continues the one whose last event the client names.
      const frames: string[] = [];
      let open = false;
      const send = (frame: string) => {
        try {
          if ((controller.desiredSize ?? 0) < 0) {
            controller.error(new Error("The client doesn't read its change feed.")); // drops what waits
            return stop();
          }
          controller.enqueue(encoder.encode(frame));
        } catch {
          stop(); // the stream is already closed: the client is gone
        }
      };
      const subscription = subscribeSafely(
        adapter,
        (event, id) => {
          const frame = `${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(event)}\n\n`;
          if (open) send(frame);
          else frames.push(frame); // a resume replays before `subscribe` returns
        },
        ctx,
        request.headers.get("last-event-id") || undefined
      )!;
      unsubscribe = subscription;
      send(subscription.resumed ? ":resumed\n\n" : ":ok\n\n");
      for (const frame of frames) send(frame);
      open = true;
      signal.addEventListener(
        "abort",
        () => {
          stop();
          try {
            controller.close();
          } catch {
            // already closed
          }
        },
        { once: true }
      );
    },
    cancel: stop
  }, unread);
}

/** The body as text, or `null` once it passes `limit` bytes (read no further). */
async function readBody(request: Request, limit: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) return null;
  if (!request.body) return "";
  const reader = request.body.getReader();
  const body = new TextGatherer(limit);
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return body.take();
    if (!body.add(value)) {
      await reader.cancel().catch(() => {});
      return null;
    }
  }
}

/** The subscriber's schema advertisement, from its header; absent or unreadable counts as none. */
function schemaHeader(request: Request): WireRequest["schema"] {
  const raw = request.headers.get(SCHEMA_HEADER);
  if (raw === null) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as WireRequest["schema"]) : undefined;
  } catch {
    return undefined;
  }
}

function json(status: number, body: unknown): Response {
  return jsonText(status, JSON.stringify(body));
}

function jsonText(status: number, text: string): Response {
  return new Response(text, { status, headers: { "content-type": "application/json" } });
}

function unauthorized(): Response {
  return json(401, { ok: false, error: { code: "UNAUTHORIZED", message: "The request could not be authenticated." } });
}
