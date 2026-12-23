# WebSocket transport inside a Cloudflare Durable Object

`DurableObjectSocketHost` (from `object-repository/transport/server`) is the server side of
`WebSocketTransport` for a Durable Object that uses the WebSocket hibernation API. It speaks the
same frames as `attachWebSocketServer`, so a client cannot tell which host it is talking to.

```ts
import { BackendAdapter, DurableObjectSocketHost } from "object-repository/transport/server";

export class Room {
  private readonly host: DurableObjectSocketHost<WebSocket>;

  constructor(state: DurableObjectState, env: Env) {
    // Build the host in the constructor: it runs again on every wake, which is when the per-socket
    // change-feed subscriptions are rebuilt from `state.getWebSockets()`.
    this.host = new DurableObjectSocketHost(state, new BackendAdapter({ backend: backendFor(env), models: modelsFor(env) }), {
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
- The context is the one resolved at the upgrade, for as long as the socket stays open, through any number
  of hibernations. When a user loses access, close their sockets, so that `context` is asked again:
  `for (const ws of state.getWebSockets()) if (ws.deserializeAttachment()?.ctx.identity?.id === userId) ws.close(4001, "Access changed.")`.

## The change feed only sees this object's writes

The adapter's feed carries writes made through this Durable Object's backend. A write made
elsewhere, such as a Pages Function writing the same D1 database, never reaches it. Send those
events to the object and call `publish(events)`. Published events bypass the backend, so a
`PolicyBackend` cannot filter them. `options.visible(event, ctx)` is their only gate, and without
it every socket receives every published event.

## What one socket may take

`maxConcurrentRequests` (32) of a socket's requests run at a time; the others wait. The runtime offers no way
to leave a socket unread, so they wait in memory, and a client that sends more than 32 MiB ahead of its
answers is closed with 1008. Nor does it tell how much of what it was sent a client has yet to read, so one
that doesn't read is noticed only where the socket has a `bufferedAmount` (`maxFeedBacklogBytes`, 16 MiB).
[deployment.md](deployment.md#what-one-connection-may-take) has the rest.

## Serving sync

The host serves a `SyncTargetAdapter` too: clients' `RemoteSyncTarget` reaches it over a
`WebSocketTransport`, and `SyncBackend.watch()` reconciles on the adapter's notices. A push through the
object notifies its subscribers on its own; a write that reaches the changelog elsewhere (a Worker
pushing to the same D1) has to tell the object, which calls `adapter.notify()`:

```ts
import { SyncTargetAdapter, DurableObjectSocketHost } from "object-repository/transport/server";
import { BackendSyncTarget } from "object-repository/sync";

export class SyncRoom {
  private readonly adapter: SyncTargetAdapter;
  private readonly host: DurableObjectSocketHost<WebSocket>;

  constructor(state: DurableObjectState, env: Env) {
    this.adapter = new SyncTargetAdapter({ target: new BackendSyncTarget(d1Backend(env)), models: modelsFor(env), policy });
    this.host = new DurableObjectSocketHost(state, this.adapter, { context: (request) => authenticate(request, env) });
  }

  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === "/notify") {
      this.adapter.notify(); // another Worker pushed to the changelog
      return new Response(null, { status: 204 });
    }
    return this.host.upgrade(request);
  }
  // webSocketMessage / webSocketClose / webSocketError forward to the host as above
}
```

A hibernated object needs nothing extra: on wake, each socket's feed is rebuilt and sends a notice,
so the clients reconcile what they missed. To serve sync and live queries from one object, give each
host its own `state` view that accepts and lists only its sockets (`acceptWebSocket(ws, [tag])` and
`getWebSockets(tag)`): a host treats every socket its state lists as its own.

## Runtime surface

The `object-repository/transport` and `object-repository/transport/server` entries import nothing
Node-only at runtime. `upgrade()` needs
the Workers `WebSocketPair` and a `Response` that accepts status 101 and `webSocket`. Outside
workerd, inject `options.WebSocketPair` or call `accept(serverSocket, ctx)` yourself.
