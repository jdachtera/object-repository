/**
 * Transport-as-backend layer (ARCHITECTURE.md §10): the `Backend` contract carried across a
 * process boundary. `RemoteBackend` (client) proxies to a `BackendAdapter` (server) wrapping a real
 * backend, over a `Transport`. The in-process transport runs the whole stack with no network.
 */
export { RemoteBackend, SchemaMismatchError, SchemaTooOldError, SchemaTooNewError } from "./RemoteBackend.ts";
export { BackendAdapter } from "./BackendAdapter.ts";
export { SyncTargetAdapter } from "./SyncTargetAdapter.ts";
export { InProcessTransport } from "./InProcessTransport.ts";
export type { InProcessTransportOptions } from "./InProcessTransport.ts";
export { HttpTransport } from "./http/HttpTransport.ts";
export type { HttpTransportOptions } from "./http/HttpTransport.ts";
export { createRequestListener } from "./http/createRequestListener.ts";
export type { HttpServerOptions } from "./http/createRequestListener.ts";
export { WebSocketTransport } from "./ws/WebSocketTransport.ts";
export type { WebSocketTransportOptions, WebSocketLike, WebSocketCtor } from "./ws/WebSocketTransport.ts";
export { attachWebSocketServer } from "./ws/attachWebSocketServer.ts";
export type { WebSocketServerOptions } from "./ws/attachWebSocketServer.ts";
export { StreamTransport } from "./stream/StreamTransport.ts";
export type { StreamTransportOptions, DuplexLike } from "./stream/StreamTransport.ts";
export { attachStreamServer } from "./stream/attachStreamServer.ts";
export type { StreamServerOptions, StreamServerLike, StreamHello } from "./stream/attachStreamServer.ts";
export { command, commandClient, invokeCommand, executeCommand, CommandError, isChangeDeliverable, requireIdentity, requireRole } from "./command.ts";
export type { Command, CommandMap, CommandMiddleware, CommandClient, CommandClientOptions, CommandReply, ChangeDeliverable } from "./command.ts";
export { DurableObjectSocketHost } from "./ws/DurableObjectSocketHost.ts";
export type {
  DurableObjectSocketHostOptions,
  DurableObjectStateLike,
  HibernatableSocket
} from "./ws/DurableObjectSocketHost.ts";
