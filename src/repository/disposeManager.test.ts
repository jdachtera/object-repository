/** A manager made for one request of a server is told of nobody's writes once it is disposed of, and the backend keeps it no longer. */
import { expect, it } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { text } from "../properties/factories.js";
import { RepositoryManager } from "./RepositoryManager.js";

it("a manager that is disposed of listens to the backend no longer, with none of its repositories", async () => {
  const backend = new InMemoryBackend();
  const listening = new Set<unknown>();
  const changes = backend.changes.bind(backend);
  backend.changes = (listener, ctx) => {
    const stop = changes(listener, ctx);
    listening.add(stop);
    return () => {
      listening.delete(stop);
      stop();
    };
  };
  const define = () => {
    const orm = new RepositoryManager({ backend });
    return { orm, notes: orm.define({ name: "Note", properties: { title: text() } }), tags: orm.define({ name: "Tag", properties: { name: text() } }) };
  };
  const server = define();
  const request = define();
  await request.notes.create({ uuid: "n", title: "a" });
  await request.tags.create({ name: "t" });
  const before = listening.size;
  request.orm.dispose();
  request.orm.dispose(); // (once more does nothing)
  expect(listening.size).toBe(before / 2);
  await request.notes.persist();
  expect((await server.notes.get("n"))!.title).toBe("a");
});
