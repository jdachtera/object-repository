/**
 * Transport-as-backend layer (ARCHITECTURE.md §10): the `Backend` contract carried across a
 * process boundary. `RemoteBackend` (client) proxies to a `BackendAdapter` (server) wrapping a real
 * backend, over a `Transport`. The in-process transport runs the whole stack with no network.
 *
 * This entry is the client half plus what both halves share (commands). The adapters and the
 * HTTP, WebSocket and Durable Object hosts are in `object-repository/transport/server`.
 */
export { RemoteBackend, SchemaMismatchError, SchemaTooOldError, SchemaTooNewError } from "./RemoteBackend.ts";
export { InProcessTransport } from "./InProcessTransport.ts";
export type { InProcessTransportOptions } from "./InProcessTransport.ts";
export { HttpTransport } from "./http/HttpTransport.ts";
export type { HttpTransportOptions } from "./http/HttpTransport.ts";
export { WebSocketTransport } from "./ws/WebSocketTransport.ts";
export type { WebSocketTransportOptions, WebSocketLike, WebSocketCtor } from "./ws/WebSocketTransport.ts";
export { StreamTransport } from "./stream/StreamTransport.ts";
export type { StreamTransportOptions, DuplexLike } from "./stream/StreamTransport.ts";
export { command, commandClient, invokeCommand, executeCommand, CommandError, isChangeDeliverable, requireIdentity, requireRole } from "./command.ts";
export type { Command, CommandMap, CommandMiddleware, CommandClient, CommandClientOptions, CommandReply, ChangeDeliverable } from "./command.ts";
