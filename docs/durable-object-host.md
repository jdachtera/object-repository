# WebSocket transport inside a Cloudflare Durable Object

`DurableObjectSocketHost` (from `object-repository/transport`) is the server side of
`WebSocketTransport` for a Durable Object that uses the WebSocket hibernation API. It speaks the
same frames as `attachWebSocketServer` (both use `src/transport/ws/frames.ts`), so a client cannot
tell which host it is talking to.

```ts
import { BackendAdapter, DurableObjectSocketHost } from "object-repository/transport";

export class Room {
  private readonly host: DurableObjectSocketHost<WebSocket>;

  constructor(state: DurableObjectState, env: Env) {
    // Build the host in the constructor: it runs again on every wake, which is when the per-socket
    // change-feed subscriptions are rebuilt from `state.getWebSockets()`.
    this.host = new DurableObjectSocketHost(state, new BackendAdapter(backendFor(env)), {
      context: (request) => authenticate(request, env), // throw -> 401, no socket accepted
      visible: (event, ctx) => canSee(event, ctx)         // gate for publish() only
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/publish") {
      this.host.publish(await request.json()); // writes made outside this object
      return new Response(null, { status: 204 });
    }
    return this.host.upgrade(request);
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    return this.host.webSocketMessage(ws, message);
  }
  webSocketClose(ws: WebSocket, code: number, reason: string) {
    this.host.webSocketClose(ws, code, reason);
  }
  webSocketError(ws: WebSocket) {
    this.host.webSocketError(ws);
  }
}
```

## How it stays hibernation-safe

- No listener is attached to any socket. The runtime calls the Durable Object's
  `webSocketMessage`/`webSocketClose`/`webSocketError`, which forward to the host.
- Each socket's id and `Context` live in its attachment (`serializeAttachment`). The host owns
  the attachment, so do not overwrite it. workerd limits its size, so keep the context small
  (identity and a few claims, not a whole profile).
- Each socket has its own change-feed subscription, opened under that socket's context, so a
  `PolicyBackend` below the adapter filters the feed per socket. Subscriptions live in memory and
  are rebuilt from `state.getWebSockets()` when the host is constructed.

## The change feed only sees this object's writes

The adapter's feed carries writes made through this Durable Object's backend. A write made
elsewhere, such as a Pages Function writing the same D1 database, never reaches it. Send those
events to the object and call `publish(events)`. Published events bypass the backend, so a
`PolicyBackend` cannot filter them. `options.visible(event, ctx)` is their only gate, and without
it every socket receives every published event.

## Runtime surface

The `object-repository/transport` entry imports nothing Node-only at runtime
(`src/transport/workerSafe.test.ts` walks the import graph to keep it that way). `upgrade()` needs
the Workers `WebSocketPair` and a `Response` that accepts status 101 and `webSocket`. Outside
workerd, inject `options.WebSocketPair` or call `accept(serverSocket, ctx)` yourself.

## Note for the D1 migration plan (saztunes-labs `docs/d1-migration.md`, slice O6)

Section 7 of the plan describes O6 as `createFetchHandler` (a fetch-style command endpoint).
Section 9 describes O6 as this Durable Object host. Section 9 owns the slice, and L2 needs this
host, so this is what was built. The fetch handler was not built, because labs hand-rolls its
command endpoint (`lib/adsRpc.ts`).

The plan also leaves one gap that L2 has to fill. The Durable Object's feed only sees writes made
through its own backend, but L1 writes the room models from Pages Functions. So L2 has to forward
those change events to the object, which then calls `publish()`. Another option is to route the
room writes through the object.

This note lives here, not in the plan, because another agent was editing saztunes-labs at the time.
