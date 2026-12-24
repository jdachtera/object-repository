/**
 * Errors keep their type across the wire: every library error is an `ObjectRepositoryError` with a
 * stable `code`, a server answers a refusal with that code and its details, and `RemoteBackend`
 * rebuilds the typed error, so the same `catch` works in-process and remote. Internal errors stay on
 * the server, reported to `onError`. And the SQL backends say when a query was answered by a scan.
 */
import { describe, it, expect } from "vitest";
import { newDb } from "pg-mem";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PolicyBackend, PolicyError } from "../backends/decorators/PolicyBackend.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import type { ScanEvent } from "../backends/sql/SqlBackend.js";
import { BackendAdapter } from "./BackendAdapter.js";
import { InProcessTransport } from "./InProcessTransport.js";
import { RemoteBackend } from "./RemoteBackend.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { and, eq, includesText, startsWith } from "../expressions/builders.js";
import { ObjectRepositoryError, RemoteError, TransactionConflictError, isObjectRepositoryError } from "../core/errors.js";
import { ValidationError } from "../properties/schema.js";
import { UniqueConstraintError } from "../backends/util/unique.js";
import type { Backend } from "../core/Backend.js";
import type { WireRequest } from "../core/Transport.js";
import { SYSTEM_CONTEXT } from "../core/types.js";

function models(orm: RepositoryManager) {
  return orm.define({ name: "Account", properties: { email: text({ unique: true }), name: text({ required: true }), age: integer() } });
}

function stack(store: Backend, options: { maxRows?: number; onError?: (error: unknown, request: WireRequest) => void } = {}) {
  const serverOrm = new RepositoryManager({ backend: store });
  models(serverOrm);
  const adapter = new BackendAdapter({ backend: store, models: serverOrm, ...options });
  const remote = new RemoteBackend(new InProcessTransport(adapter), new InMemoryBackend().capabilities);
  const client = new RepositoryManager({ backend: remote });
  return { accounts: models(client), serverOrm };
}

async function caught(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
}

describe("typed errors over the wire", () => {
  it("a unique key taken is a UniqueConstraintError on the client, with its model and fields", async () => {
    const { accounts } = stack(new InMemoryBackend());
    await accounts.create({ email: "a@x", name: "A" });
    const error = await caught(accounts.create({ email: "a@x", name: "B" }));
    expect(error).toBeInstanceOf(UniqueConstraintError);
    expect(error).toMatchObject({ code: "UNIQUE_CONSTRAINT", model: "Account", fields: ["email"] });
    expect(isObjectRepositoryError(error)).toBe(true);
  });

  it("a write the server's model refuses is a ValidationError on the client, with its issues", async () => {
    const store = new InMemoryBackend();
    const serverOrm = new RepositoryManager({ backend: store });
    serverOrm.define({ name: "Account", properties: { email: text(), name: text({ required: true }) } });
    const adapter = new BackendAdapter({ backend: store, models: serverOrm });
    const remote = new RemoteBackend(new InProcessTransport(adapter), store.capabilities);
    remote.save("Account", { uuid: "a", email: "a@x" }, SYSTEM_CONTEXT);
    const error = await caught(remote.persist(SYSTEM_CONTEXT));
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as ValidationError).issues[0]).toMatchObject({ path: ["name"] });
  });

  it("an access-policy refusal is a PolicyError on the client", async () => {
    const store = new PolicyBackend(new InMemoryBackend(), { write: () => false });
    const { accounts } = stack(store);
    const error = await caught(accounts.create({ email: "a@x", name: "A" }));
    expect(error).toBeInstanceOf(PolicyError);
    expect(error).toMatchObject({ code: "FORBIDDEN" });
  });

  it("a transaction that lost to another one on the server is a TransactionConflictError on the client", async () => {
    const store = new InMemoryBackend();
    const { accounts } = stack(store);
    store.persist = async () => {
      throw new TransactionConflictError("Account", "a"); // of a hook of the server's, say
    };
    const error = await caught(accounts.create({ email: "a@x", name: "A" }));
    expect(error).toBeInstanceOf(TransactionConflictError);
    expect(error).toMatchObject({ code: "TRANSACTION_CONFLICT", model: "Account", uuid: "a" });
  });

  it("any other code is a RemoteError carrying it", async () => {
    const { accounts } = stack(new InMemoryBackend(), { maxRows: 1 });
    await accounts.create({ email: "a@x", name: "A" });
    await accounts.create({ email: "b@x", name: "B" });
    const error = await caught(accounts.all().list());
    expect(error).toBeInstanceOf(RemoteError);
    expect(error).toMatchObject({ code: "TOO_MANY_ROWS" });
    expect((error as Error).message).toMatch(/^TOO_MANY_ROWS: /);
  });

  it("an internal error stays on the server: the client gets a generic answer, onError the error", async () => {
    const store = new InMemoryBackend();
    store.query = async () => {
      throw new Error('relation "secret_table" does not exist');
    };
    const reported: unknown[] = [];
    const { accounts } = stack(store, { onError: (error) => reported.push(error) });
    const error = await caught(accounts.all().list());
    expect(error).toBeInstanceOf(RemoteError);
    expect((error as Error).message).toBe("BACKEND_ERROR: An internal error occurred.");
    expect(reported).toHaveLength(1);
    expect((reported[0] as Error).message).toMatch(/secret_table/);
  });

  it("every library error is an ObjectRepositoryError with a code", () => {
    for (const error of [new ValidationError([{ message: "x" }]), new UniqueConstraintError("M", ["f"]), new PolicyError("no")]) {
      expect(error).toBeInstanceOf(ObjectRepositoryError);
      expect(error).toBeInstanceOf(Error);
      expect(typeof error.code).toBe("string");
      expect(error.name).toBe(error.constructor.name);
    }
  });
});

describe("SqlBackendOptions.onScan", () => {
  it("reports a query answered in memory, and whether the compilable part narrowed the read", async () => {
    const events: ScanEvent[] = [];
    const backend = new PostgresBackend(new (newDb().adapters.createPg().Pool)(), undefined, { onScan: (event) => events.push(event) });
    const orm = new RepositoryManager({ backend });
    const accounts = models(orm);
    await orm.ready();
    accounts.save(accounts.createInstance({ email: "a@x", name: "Ann", age: 30 }));
    accounts.save(accounts.createInstance({ email: "b@x", name: "Bob", age: 40 }));
    await accounts.persist();

    await accounts.all().filter(eq("age", 30)).list(); // compiles whole: no event
    expect(events).toEqual([]);
    expect(await accounts.all().filter(and(eq("age", 30), includesText("name", "ANN", { caseInsensitive: true }))).count()).toBe(1);
    expect(events).toEqual([expect.objectContaining({ model: "Account", narrowed: true, rows: 1 })]);
    await accounts.all().filter(startsWith("name", "A_")).list();
    expect(events[1]).toMatchObject({ narrowed: false, rows: 2 });
  });
});
