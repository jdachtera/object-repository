/**
 * The server half of the transport layer: the adapters that serve a backend or a sync target over
 * a `Transport`, and the HTTP, WebSocket and Durable Object hosts that carry them. A separate entry so
 * a browser client importing `object-repository/transport` never sees `node:http` in its types.
 */
export { BackendAdapter } from "./BackendAdapter.ts";
export type { BackendAdapterOptions, ModelSource } from "./BackendAdapter.ts";
export { SyncTargetAdapter } from "./SyncTargetAdapter.ts";
export type { SyncTargetAdapterOptions } from "./SyncTargetAdapter.ts";
export type { AllowedOrigins } from "./crossSite.ts";
export { createRequestListener } from "./http/createRequestListener.ts";
export type { HttpServerOptions } from "./http/createRequestListener.ts";
export { createFetchHandler } from "./http/createFetchHandler.ts";
export type { FetchHandlerOptions } from "./http/createFetchHandler.ts";
export { attachWebSocketServer } from "./ws/attachWebSocketServer.ts";
export type { WebSocketServerOptions, UpgradeRequest } from "./ws/attachWebSocketServer.ts";
export { attachStreamServer } from "./stream/attachStreamServer.ts";
export type { StreamServerOptions, StreamServerLike, StreamHello } from "./stream/attachStreamServer.ts";
export { DurableObjectSocketHost } from "./ws/DurableObjectSocketHost.ts";
export type {
  DurableObjectSocketHostOptions,
  DurableObjectStateLike,
  HibernatableSocket
} from "./ws/DurableObjectSocketHost.ts";
