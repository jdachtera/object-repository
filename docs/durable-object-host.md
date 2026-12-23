# WebSocket transport inside a Cloudflare Durable Object

`DurableObjectSocketHost` (from `object-repository/transport/server`) is the server side of
`WebSocketTransport` for a Durable Object that uses the WebSocket hibernation API. It speaks the
same frames as `attachWebSocketServer`, so a client cannot tell which host it is talking to.

```ts
import { DurableObject } from "cloudflare:workers";
import { BackendAdapter, DurableObjectSocketHost } from "object-repository/transport/server";
import type { ChangeEvent } from "object-repository";

export class Room extends DurableObject<Env> {
  private readonly host: DurableObjectSocketHost<WebSocket>;

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    // Build the host in the constructor: it runs again on every wake, which is when the per-socket
    // change-feed subscriptions are rebuilt from `state.getWebSockets()`.
    this.host = new DurableObjectSocketHost(state, new BackendAdapter({ backend: backendFor(env), models: modelsFor(env) }), {
      context: (request) => authenticate(request, env), // throw -> 401, no socket accepted
      allowedOrigins: ["https://app.example.com"],       // other origins whose pages may connect with a cookie, else 403
      visible: (event, ctx) => canSee(event, ctx)         // gate for publish() only
    });
  }

  // Clients: only ever a WebSocket upgrade, which `context` authenticates.
  fetch(request: Request): Promise<Response> {
    return this.host.upgrade(request);
  }

  // Your own Workers, about writes made outside this object. A method, not a path of `fetch`: only code that
  // holds the binding can call it (`await env.ROOM.get(id).publish(events)`), never a client.
  publish(events: ChangeEvent[]): void {
    this.host.publish(events);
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

Whoever can call `publish` can make every connected client believe in a record. A Worker that passes
requests on to the object as they come (`env.ROOM.get(id).fetch(request)`) opens every path of the object's
`fetch` to the world, so a `/publish` or `/notify` there would need a check of its own, of a secret only your
Workers know. `visible` is no such check: it judges the event as it was sent.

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
`PolicyBackend` cannot tell who may see their records. `options.visible(event, ctx)` is their only gate, and
without it every socket receives every published event. The rest of what the feed keeps back is kept back
here too: events of models the adapter doesn't expose, and of the library's own, are not sent, and the
fields the policy hides from a reader are taken out of the record it gets. (`visible` is asked about the
event as you published it. A reader it throws for goes without the event, and `onError` hears of it.) An adapter
of your own says so in `published(event, ctx)`.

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
pushing to the same D1) has to tell the object, which calls `adapter.notify()`, from a method only your own
Workers can call:

```ts
import { DurableObject } from "cloudflare:workers";
import { SyncTargetAdapter, DurableObjectSocketHost } from "object-repository/transport/server";
import { BackendSyncTarget } from "object-repository/sync";

export class SyncRoom extends DurableObject<Env> {
  private readonly adapter: SyncTargetAdapter;
  private readonly host: DurableObjectSocketHost<WebSocket>;

  constructor(state: DurableObjectState, env: Env) {
    super(state, env);
    this.adapter = new SyncTargetAdapter({ target: new BackendSyncTarget(d1Backend(env)), models: modelsFor(env), policy });
    this.host = new DurableObjectSocketHost(state, this.adapter, { context: (request) => authenticate(request, env) });
  }

  fetch(request: Request): Promise<Response> {
    return this.host.upgrade(request);
  }
  notify(): void {
    this.adapter.notify(); // another Worker pushed to the changelog: await env.SYNC.get(id).notify()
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
