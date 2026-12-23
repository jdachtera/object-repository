import type { IncomingMessage, ServerResponse } from "node:http";
import type { Context } from "../../core/types.ts";
import { SYSTEM_CONTEXT } from "../../core/types.ts";
import type { WireRequest } from "../../core/Transport.ts";
import { SCHEMA_HEADER, type TransportAdapter, type WireError } from "../../core/Transport.ts";
import { answer, CHANGES, INTERNAL, subscribeSafely, tell } from "../answer.ts";
import { TextGatherer } from "../bytes.ts";
import { isJson, NOT_JSON } from "../crossSite.ts";
import { Connection, type FeedLimits } from "../connection.ts";
import { inTurn } from "./inTurn.ts";

export interface HttpServerOptions extends FeedLimits {
  /**
   * Build the request context (identity) from the HTTP request — this is the authentication seam
   * (ARCHITECTURE.md §8). Defaults to the system context.
   */
  context?: (request: IncomingMessage) => Context | Promise<Context>;
  rpcPath?: string;
  changesPath?: string;
  /** Reject a request body larger than this many bytes with 413 (default 1 MiB). Guards against OOM. */
  maxBodyBytes?: number;
}

/**
 * A `node:http`-compatible request listener that exposes a `BackendAdapter` over HTTP
 * (ARCHITECTURE.md §10): `POST /rpc` for request/response, `GET /changes` for the SSE change feed.
 * A request that isn't sent as `content-type: application/json` is refused (415): without it, a page of
 * another origin could send one with the user's cookie.
 * Only `node:http` *types* are imported (erased at build), so this stays free of a runtime Node
 * dependency; mount it with `http.createServer(listener)` or adapt it to any framework.
 */
export function createRequestListener(
  adapter: TransportAdapter,
  options: HttpServerOptions = {}
): (req: IncomingMessage, res: ServerResponse) => void {
  const contextFor = options.context ?? (() => SYSTEM_CONTEXT);
  const rpcPath = options.rpcPath ?? "/rpc";
  const changesPath = options.changesPath ?? "/changes";
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;

  return inTurn((req, res, stays) => {
    if (req.method === "POST" && req.url === rpcPath) {
      if (!isJson(req.headers["content-type"])) return refuse(res, 415, NOT_JSON);
      const body = new TextGatherer(maxBodyBytes);
      let aborted = false;
      // Stop buffering and reject before the process runs out of memory.
      const tooLarge = () => {
        aborted = true;
        body.clear();
        refuse(res, 413, { code: "PAYLOAD_TOO_LARGE", message: `Body exceeds ${maxBodyBytes} bytes.` });
        req.destroy();
      };
      req.on("data", (chunk: Buffer) => {
        if (!aborted && !body.add(chunk)) tooLarge();
      });
      req.on("end", () => {
        if (aborted) return;
        // Authentication runs inside the promise chain: a `context()` that throws (or rejects) for an
        // unauthenticated request answers 401 — it must not escape as an uncaught exception, which
        // would take the whole process, and every other client, down with it.
        void Promise.resolve()
          .then(() => contextFor(req))
          .then(
            (ctx) => handleRpc(adapter, body.take(), ctx, res),
            () => unauthorized(res)
          )
          .catch((error) => failed(adapter, error, res));
      });
      // A mid-request socket error would otherwise emit an unhandled 'error' event on the stream.
      req.on("error", () => {
        aborted = true;
      });
      if (Number(req.headers["content-length"]) > maxBodyBytes) tooLarge();
      return;
    }

    if (req.method === "GET" && req.url === changesPath) {
      // A pull/push-only adapter (e.g. a SyncTarget) has no change feed — there's nothing to stream.
      if (!adapter.subscribe) {
        refuse(res, 501, { code: "NO_CHANGE_FEED", message: "This endpoint has no change stream." });
        return;
      }
      void Promise.resolve()
        .then(() => contextFor(req))
        .then(
          (ctx) => {
            if (res.destroyed || !res.socket) return; // the client left while being authenticated: nothing to stream
            const refusal = adapter.admitSubscriber?.(schemaHeader(req)) ?? null;
            if (refusal) return refuse(res, 409, refusal);
            const lastId = req.headers["last-event-id"];
            const frames: string[] = [];
            let open = false;
            const connection = new Connection(
              { write: (frame, sent) => void res.write(frame, sent), unsent: () => res.writableLength, end: () => void res.destroy() },
              options
            );
            stays();
            // Before the head: a feed that fails to open is answered as any failure is.
            const unsubscribe = subscribeSafely(
              adapter,
              (event, id) => {
                const frame = `${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(event)}\n\n`;
                if (open) connection.event(frame);
                else frames.push(frame); // a resume replays before `subscribe` returns
              },
              ctx,
              typeof lastId === "string" && lastId ? lastId : undefined
            )!;
            res.on("close", () => unsubscribe());
            req.resume(); // a body, which nobody asked for: left unread, it would keep the client's leaving from being heard of
            res.writeHead(200, {
              "content-type": "text/event-stream",
              "cache-control": "no-cache",
              connection: "keep-alive"
            });
            // Comment frame so the client knows the stream is open: `:resumed` when it continues the
            // subscription whose last event the client names (`Last-Event-ID`), with nothing missed.
            res.write(unsubscribe.resumed ? ":resumed\n\n" : ":ok\n\n");
            for (const frame of frames) connection.event(frame);
            open = true;
          },
          () => unauthorized(res)
        )
        .catch((error) => failed(adapter, error, res));
      return;
    }

    res.writeHead(404);
    res.end();
  });
}

/** The subscriber's schema advertisement, from its header; absent or unreadable counts as none. */
function schemaHeader(req: IncomingMessage): WireRequest["schema"] {
  const raw = req.headers[SCHEMA_HEADER];
  if (typeof raw !== "string") return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === "object" ? (parsed as WireRequest["schema"]) : undefined;
  } catch {
    return undefined;
  }
}

function refuse(res: ServerResponse, status: number, error: WireError): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: false, error }));
}

function unauthorized(res: ServerResponse): void {
  refuse(res, 401, { code: "UNAUTHORIZED", message: "The request could not be authenticated." });
}

/** The end of every request's promise chain: a rejection nobody handles ends the process. */
function failed(adapter: TransportAdapter, error: unknown, res: ServerResponse): void {
  tell(adapter, error, CHANGES, SYSTEM_CONTEXT);
  if (res.headersSent) res.destroy();
  else refuse(res, 500, INTERNAL);
}

async function handleRpc(
  adapter: TransportAdapter,
  body: string,
  ctx: Context,
  res: ServerResponse
): Promise<void> {
  let request: WireRequest;
  try {
    request = JSON.parse(body) as WireRequest;
  } catch {
    refuse(res, 400, { code: "BAD_REQUEST", message: "The request body is not valid JSON." });
    return;
  }
  const { status, text } = await answer(adapter, request, ctx);
  res.writeHead(status, { "content-type": "application/json" });
  res.end(text);
}
