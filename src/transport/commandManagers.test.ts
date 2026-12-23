/**
 * A command that writes as its caller makes a manager for that. A server goes through thousands of them, and nobody tells
 * it that one isn't needed any more: it has to forget each with its command, and not go on telling all of them of every change.
 */
import { describe, expect, it } from "vitest";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PolicyBackend } from "../backends/decorators/PolicyBackend.js";
import { liveQuery } from "../repository/liveQuery.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { BackendAdapter } from "./BackendAdapter.js";
import type { CommandMap } from "./command.js";
import { text } from "../properties/factories.js";
import type { Context } from "../core/types.js";
import type { WireResponse } from "../core/Transport.js";

setFlagsFromString("--expose_gc");
const collect = runInNewContext("gc") as () => void;
const turn = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

function serve() {
  const store = new InMemoryBackend();
  let listeners = 0;
  const changes = store.changes.bind(store);
  store.changes = (listener, ctx) => {
    const stop = changes(listener, ctx);
    listeners++;
    return () => {
      listeners--;
      stop();
    };
  };
  const secured = new PolicyBackend(store, { read: () => null });
  const define = (context?: Context) => {
    const orm = new RepositoryManager({ backend: secured, context });
    return orm.define({ name: "Note", properties: { title: text() } });
  };
  const kept = new Map<string, ReturnType<typeof define>>();
  const commands: CommandMap = {
    note: {
      handler: async ({ title }: { title: string }, ctx) => {
        await define(ctx).create({ title });
        return title;
      }
    },
    /** Answers with the titles once there are as many. */
    waitFor: {
      handler: ({ count }: { count: number }, ctx) =>
        new Promise((resolve) => {
          const live = liveQuery(define(ctx).all().sort("title"));
          live.subscribe(() => {
            const notes = live.getSnapshot().data ?? [];
            if (notes.length >= count) resolve(notes.map((note) => note.title));
          });
        })
    },
    // With a manager for each user, which the application keeps.
    first: {
      handler: async (_input: unknown, ctx) => {
        const user = ctx.identity!.id;
        if (!kept.has(user)) kept.set(user, define(ctx));
        return (await kept.get(user)!.all().sort("title").list()).map((note) => note.title);
      }
    }
  };
  const server = define();
  const adapter = new BackendAdapter({ backend: secured, models: { repository: () => server }, commands });
  const call = async (name: string, input: object = {}) => {
    const ann: Context = { identity: { id: "ann" } };
    const { result, error }: WireResponse = await adapter.handle({ method: "command", params: { name, input } } as never, ann);
    return (result as { value?: unknown } | undefined)?.value ?? error;
  };
  return { call, listeners: () => listeners };
}

describe("a manager made for a command", () => {
  it("is forgotten with it", async () => {
    const { call, listeners } = serve();
    const before = listeners();
    for (let i = 0; i < 50; i++) expect(await call("note", { title: `${i}` })).toBe(`${i}`);
    for (let i = 0; i < 20 && listeners() > before + 5; i++) {
      await turn();
      collect();
      await turn(5);
    }
    expect(listeners()).toBeLessThanOrEqual(before + 5);
  });

  it("isn't while it is waited on, or kept by the application", async () => {
    const { call } = serve();
    expect(await call("first")).toEqual([]);
    const waiting = call("waitFor", { count: 2 });
    for (let i = 0; i < 5; i++) {
      await turn(2);
      collect();
    }
    await call("note", { title: "a" });
    expect(await call("first")).toEqual(["a"]);
    await call("note", { title: "b" });
    expect(await waiting).toEqual(["a", "b"]);
    expect(await call("first")).toEqual(["a", "b"]);
  });
});
