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
import { eq } from "../expressions/builders.js";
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
  const notes: Array<{ title: string }> = [];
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
    /** The application keeps the record it has read, and nothing else of the manager. */
    keep: {
      handler: async ({ title }: { title: string }, ctx) => {
        const [note] = await define(ctx).all().filter(eq("title", title)).list();
        notes.push(note!);
      }
    },
    retitle: {
      handler: async ({ title, to }: { title: string; to: string }, ctx) => {
        await define(ctx).patchWhere(eq("title", title), { title: to });
      }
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
  return { call, notes, listeners: () => listeners };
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

  it("goes on bringing a record up to date that is all the application keeps of it", async () => {
    const { call, notes } = serve();
    await call("note", { title: "a" });
    await call("keep", { title: "a" });
    for (let i = 0; i < 5; i++) {
      await turn(2);
      collect();
    }
    await call("retitle", { title: "a", to: "b" });
    expect(notes.map((note) => note.title)).toEqual(["b"]);
  });
});

it("a manager that isn't of a command is let go with its store, though nobody has ended its live query", async () => {
  const managers: Array<WeakRef<RepositoryManager>> = [];
  const session = async () => {
    const orm = new RepositoryManager({ backend: new InMemoryBackend() });
    liveQuery(orm.define({ name: "Note", properties: { title: text() } }).all()).subscribe(() => {});
    managers.push(new WeakRef(orm));
    await turn();
  };
  for (let i = 0; i < 10; i++) await session();
  const left = () => managers.filter((manager) => manager.deref()).length;
  for (let i = 0; i < 20 && left() > 2; i++) {
    await turn(2);
    collect();
  }
  expect(left()).toBeLessThanOrEqual(2);
});
