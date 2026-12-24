/**
 * Command middleware — the command-plane analogue of PolicyBackend. `use: [...]` guards run before the
 * handler: they can deny (throw → FORBIDDEN, or a CommandError to pick the code), augment the context
 * the handler sees, and short-circuit so the handler never runs. Covers the built-in `requireIdentity`
 * / `requireRole` and custom middleware.
 */
import { describe, it, expect } from "vitest";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { command, commandClient, requireIdentity, requireRole, CommandError, type CommandMiddleware } from "./command.js";
import type { Context } from "../core/types.js";
import type { QueryPlan } from "../core/QueryPlan.js";
import type { StandardSchemaV1 } from "../core/standardSchema.js";
import { z } from "zod";
import { SQLiteBackend } from "../backends/sqlite/index.js";
import { PolicyError } from "../backends/decorators/PolicyBackend.js";
import { ValidationError } from "../properties/schema.js";
import { RemoteError } from "../core/errors.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

let handlerRuns = 0;

const commands = {
  whoami: command({
    use: [requireIdentity],
    handler: (_input, ctx) => {
      handlerRuns++;
      return ctx.identity!.id;
    }
  }),
  adminOnly: command({
    use: [requireRole("admin")],
    handler: () => {
      handlerRuns++;
      return "ok";
    }
  }),
  // a middleware that augments the context, which the handler then reads
  greetTenant: command({
    use: [(_input, ctx): Context => ({ ...ctx, scope: { tenant: "acme" } })],
    handler: (_input, ctx) => `tenant=${ctx.scope?.tenant as string}`
  }),
  // a guard that denies with a custom code, plus a plain-throw guard
  customDeny: command({
    use: [
      (): void => {
        throw new CommandError("TEAPOT", "no coffee here");
      }
    ],
    handler: () => "unreachable"
  }),
  plainDeny: command({
    use: [
      (): void => {
        throw new Error("nope");
      }
    ],
    handler: () => "unreachable"
  })
};

function client(ctx?: Context) {
  const transport = new InProcessTransport(new BackendAdapter({ backend: new InMemoryBackend(), models: null, commands }));
  return commandClient<typeof commands>(transport, { context: ctx });
}

describe("command middleware / authorization", () => {
  it("requireIdentity denies an anonymous caller and admits an authenticated one", async () => {
    handlerRuns = 0;
    await expect(client().whoami(undefined)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(handlerRuns).toBe(0); // handler never ran

    expect(await client({ identity: { id: "u1" } }).whoami(undefined)).toBe("u1");
    expect(handlerRuns).toBe(1);
  });

  it("requireRole enforces roles", async () => {
    await expect(client({ identity: { id: "u1" } }).adminOnly(undefined)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(client().adminOnly(undefined)).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(await client({ identity: { id: "u1", roles: ["admin"] } }).adminOnly(undefined)).toBe("ok");
  });

  it("middleware can augment the context the handler receives", async () => {
    expect(await client({ identity: { id: "u1" } }).greetTenant(undefined)).toBe("tenant=acme");
  });

  it("a CommandError thrown in middleware keeps its code; a plain throw becomes FORBIDDEN", async () => {
    await expect(client().customDeny(undefined)).rejects.toMatchObject({ code: "TEAPOT", message: "no coffee here" });
    await expect(client().plainDeny(undefined)).rejects.toMatchObject({ code: "FORBIDDEN", message: "nope" });
  });

  it("runs guards in order and stops at the first denial", async () => {
    const calls: string[] = [];
    const trace =
      (name: string, deny = false): CommandMiddleware =>
      () => {
        calls.push(name);
        if (deny) throw new CommandError("FORBIDDEN", `${name} denied`);
      };
    const cmds = {
      guarded: command({ use: [trace("a"), trace("b", true), trace("c")], handler: () => "done" })
    };
    const transport = new InProcessTransport(new BackendAdapter({ backend: new InMemoryBackend(), models: null, commands: cmds }));
    await expect(commandClient<typeof cmds>(transport).guarded(undefined)).rejects.toMatchObject({ message: "b denied" });
    expect(calls).toEqual(["a", "b"]); // "c" never ran
  });
});

describe("an error in a command's guard or input check", () => {
  /** Runs one command whose guard, and whose input check, does `fail`; what the client is told, and what `onError` hears. */
  const run = async (fail: () => unknown) => {
    const heard: unknown[] = [];
    const input: StandardSchemaV1<unknown, unknown> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate: async (value) => {
          await fail();
          return { value };
        }
      }
    };
    const cmds = {
      guarded: command({ use: [async (): Promise<void> => void (await fail())], handler: () => "done" }),
      checked: command({ input, handler: () => "done" })
    };
    const onError = (error: unknown, request: { method: string }) => heard.push([request.method, error]);
    const adapter = new BackendAdapter({ backend: new InMemoryBackend(), models: null, commands: cmds, onError });
    const answer = async (name: string) =>
      (await adapter.handle({ method: "command", params: { name, input: 1 } }, { identity: null })).error;
    return { guarded: await answer("guarded"), checked: await answer("checked"), heard };
  };
  const throwing = (error: unknown) => () => {
    throw error;
  };

  const REFUSED = { code: "FORBIDDEN", message: "The command was refused." };
  const UNCHECKED = { code: "INVALID_INPUT", message: "The input could not be checked." };

  it("goes to onError and not to the client where a store, a driver or a bug threw it", async () => {
    const db = new DatabaseSync(":memory:");
    const store = new SQLiteBackend(db, { ensureSchema: false });
    const plan: QueryPlan = { model: "internal_acl", where: { type: "all" }, order: [], paging: { start: 0 } };
    const failures: [string, () => unknown][] = [
      ["a missing table, by the driver", () => db.prepare("SELECT * FROM internal_acl").all()],
      ["a missing table, by a backend", () => store.query(plan, { identity: null })],
      ["a refused connection", () => fetch("http://127.0.0.1:1/internal_acl")],
      ["a driver's plain Error with a code", throwing(Object.assign(new Error("connect 10.0.3.7:5432"), { code: "ECONNREFUSED" }))],
      ["one with an errno", throwing(Object.assign(new Error("read ECONNRESET 10.0.3.7"), { errno: -104 }))],
      ["one with a cause (D1)", throwing(new Error("D1_ERROR: no such table: internal_acl", { cause: new Error("no such table") }))],
      ["a class of the driver's own", throwing(new (class DatabaseError extends Error {})("relation \"internal_acl\" does not exist"))],
      ["a bug", () => (undefined as unknown as { role: string }).role],
      ["another server's error", throwing(new RemoteError("BACKEND_ERROR", "BACKEND_ERROR: internal"))],
      ["no error at all", throwing({ host: "10.0.3.7" })]
    ];
    for (const [what, fail] of failures) {
      const { guarded, checked, heard } = await run(fail);
      expect([what, guarded, checked]).toEqual([what, REFUSED, UNCHECKED]);
      expect([what, heard]).toEqual([what, [["command", expect.anything()], ["command", expect.anything()]]]);
    }
  });

  it("reaches the client with its text where the application or the library wrote it for them", async () => {
    const issues = z.object({ n: z.number() }).safeParse({ n: "x" }).error!;
    for (const [error, forbidden, invalid] of [
      [new Error("Only team leads may do this."), "Only team leads may do this.", "Error: Only team leads may do this."],
      [new PolicyError("Not yours."), "Not yours.", "PolicyError: Not yours."],
      [new ValidationError([{ message: "Too long" }]), "Too long", "Too long"]
    ] as const) {
      const { guarded, checked, heard } = await run(throwing(error));
      expect(guarded).toEqual({ code: "FORBIDDEN", message: forbidden });
      expect(checked).toEqual({ code: "INVALID_INPUT", message: invalid });
      expect(heard).toEqual([]);
    }
    // What describes the input is for whoever sent it.
    const { guarded, checked, heard } = await run(() => z.object({ n: z.number() }).parse({ n: "x" }));
    expect(checked).toEqual({ code: "INVALID_INPUT", message: String(issues) });
    expect(guarded).toEqual({ code: "FORBIDDEN", message: issues.message });
    expect(heard).toEqual([]);
    const teapot = { code: "TEAPOT", message: "no coffee here" };
    expect((await run(throwing(new CommandError(teapot.code, teapot.message)))).guarded).toEqual(teapot);
  });
});
