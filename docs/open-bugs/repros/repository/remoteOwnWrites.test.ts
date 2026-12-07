/**
 * Review repro: RemoteBackend reports its own writes from the persist reply only when it has no
 * subscription. HttpTransport always "subscribes" (even when the server has no feed), and an SSE feed
 * is a separate channel from the persist reply.
 */
import { describe, it, expect } from "vitest";
import { createServer, type Server, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { BackendAdapter } from "../transport/BackendAdapter.js";
import { HttpTransport } from "../transport/http/HttpTransport.js";
import { createRequestListener } from "../transport/http/createRequestListener.js";
import { RemoteBackend } from "../transport/RemoteBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";

async function serve(listener: RequestListener): Promise<{ server: Server; url: string }> {
  const server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function scenario(url: string, inner: InMemoryBackend): Promise<string> {
  const orm = new RepositoryManager({ backend: new RemoteBackend(new HttpTransport(url), inner.capabilities) });
  const users = orm.define({ name: "U", properties: { name: text() } });
  await new Promise((r) => setTimeout(r, 50)); // let the feed connect (or be refused)
  const before = (await users.all().list()).length;
  users.save(users.createInstance({ uuid: "a", name: "Ada" }));
  await users.persist();
  const immediately = (await users.all().list()).length;
  await new Promise((r) => setTimeout(r, 200));
  const later = (await users.all().list()).length;
  return `list() before=${before}, right after persist()=${immediately}, 200ms later=${later} (stored: ${(await inner.query({ model: "U", where: { type: "all" }, order: [], paging: { start: 0 } }, {} as never)).length})`;
}

describe("RemoteBackend over HTTP: does list() see the client's own write?", () => {
  it("server with no /changes feed (rpc only)", async () => {
    const inner = new InMemoryBackend();
    const full = createRequestListener(new BackendAdapter(inner));
    const { server, url } = await serve((req, res) => {
      if (req.url?.startsWith("/changes")) {
        res.statusCode = 404;
        res.end();
        return;
      }
      full(req, res);
    });
    try {
      const out = await scenario(url, inner);
      process.stderr.write(`[rpc-only server] ${out}\n`);
      // the client's own persisted write must reach its cached list() (the feed was refused, so the
      // persist reply is the only report there is)
      expect(out).toMatch(/right after persist\(\)=1, 200ms later=1/);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("server with an SSE feed", async () => {
    const inner = new InMemoryBackend();
    const { server, url } = await serve(createRequestListener(new BackendAdapter(inner)));
    try {
      process.stderr.write(`[SSE server] ${await scenario(url, inner)}\n`);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
