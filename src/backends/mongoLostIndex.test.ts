/**
 * An index Mongo reports as built without building it is noticed, on a fake server.
 *
 * On a collection that doesn't exist yet every `createIndex` creates it, and one that sees it just before
 * another's creation commits builds nothing and still answers ok. A unique index lost that way let
 * duplicates in without any error. So the first build runs alone, and what was built is looked up
 * afterwards and built again when missing (another process may be provisioning the same database).
 */
import { describe, expect, it } from "vitest";
import { MongoBackend, type MongoCollection, type MongoDatabase, type MongoIdentity } from "./mongo/MongoBackend.js";
import { isProvisionWarning, type FieldSpec, type IndexSpec } from "../core/Backend.js";
import { SYSTEM_CONTEXT } from "../core/types.js";
import { eq } from "../expressions/index.js";

interface Listed {
  name: string;
  key: Record<string, unknown>;
  [option: string]: unknown;
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
const mongoError = (code: number) => Object.assign(new Error(`E${code}`), { code });

/** A server with one collection, whose `createIndex` can report success without building the index. */
class FakeServer {
  exists = false;
  indexes: Listed[] = [];
  /** The name of each index asked for, in order. */
  asked: string[] = [];
  /** How many more times each index is reported as built without being built. */
  lose: Record<string, number> = {};
  /** The error code each index is refused with. */
  refuse: Record<string, number> = {};
  writes = 0;
  listings = 0;

  private async createIndex(key: Record<string, unknown>, options: Record<string, unknown> = {}): Promise<string> {
    const name = String(options.name ?? Object.entries(key).map((entry) => entry.join("_")).join("_"));
    this.asked.push(name);
    const creating = !this.exists;
    await tick();
    if (this.refuse[name] !== undefined) throw mongoError(this.refuse[name]);
    // The race: this one meant to create the collection, and another one did so first.
    if (creating && this.exists) return name;
    this.exists = true;
    if ((this.lose[name] ?? 0) > 0) {
      this.lose[name]!--;
      return name;
    }
    if (!this.indexes.some((index) => index.name === name)) this.indexes.push({ ...options, name, key });
    return name;
  }

  db(options: { listIndexes?: boolean } = {}): MongoDatabase {
    const collection = {
      createIndex: (key: Record<string, unknown>, indexOptions?: Record<string, unknown>) => this.createIndex(key, indexOptions),
      find: () => ({ toArray: async () => [] }),
      updateMany: async () => ({ matchedCount: 0 }),
      bulkWrite: async () => {
        this.writes++;
        return {};
      },
      ...(options.listIndexes === false
        ? {}
        : {
            listIndexes: () => ({
              toArray: async () => {
                this.listings++;
                if (!this.exists) throw mongoError(26);
                return this.indexes.map((index) => ({ ...index }));
              }
            })
          })
    };
    return { collection: () => collection as unknown as MongoCollection };
  }

  names(): string[] {
    return this.indexes.map((index) => index.name).sort();
  }
}

const FIELDS: FieldSpec[] = ["email", "handle", "city"].map((name) => ({ name, type: "text" }) as FieldSpec);
const INDEXES: IndexSpec[] = [
  { name: "email_u", fields: [{ path: "email" }], unique: true },
  { name: "handle_u", fields: [{ path: "handle" }], unique: true },
  { name: "city", fields: [{ path: "city" }] }
];
const ALL = ["city", "email_u", "handle_u", "uuid_1"];

describe("MongoBackend: an index reported as built that isn't", () => {
  it("builds the first index of a new collection alone, then the rest together", async () => {
    const server = new FakeServer();
    const registered = new MongoBackend(server.db()).registerModel("users", INDEXES, FIELDS);
    expect(server.asked).toEqual(["uuid_1"]);
    await registered;
    expect(server.names()).toEqual(ALL);
    expect(server.asked).toHaveLength(4); // none was lost, so none was asked for twice
    expect(server.listings).toBe(1);
  });

  it("does so over an _id key too, which has no index of its own to build", async () => {
    const server = new FakeServer();
    const identity: MongoIdentity = { field: "_id", encode: (id) => id, decode: String };
    await new MongoBackend(server.db(), identity).registerModel("users", INDEXES, FIELDS);
    expect(server.asked[0]).toBe("email_u");
    expect(server.names()).toEqual(["city", "email_u", "handle_u"]);
    expect(server.asked).toHaveLength(3);
  });

  it("builds a missing index again, the key's included, and only that one", async () => {
    for (const name of ALL) {
      const server = new FakeServer();
      server.lose = { [name]: 2 };
      await new MongoBackend(server.db()).registerModel("users", INDEXES, FIELDS);
      expect(server.names()).toEqual(ALL);
      expect(server.asked.filter((asked) => asked === name)).toHaveLength(3);
      expect(server.asked).toHaveLength(6);
    }
  });

  it("fails provisioning when it stays missing, and the next write builds it again", async () => {
    const server = new FakeServer();
    server.lose = { email_u: 5 };
    const backend = new MongoBackend(server.db());
    await expect(backend.registerModel("users", INDEXES, FIELDS)).rejects.toThrow(/can't provision "users".*"email_u"/);
    expect(server.asked.filter((asked) => asked === "email_u")).toHaveLength(5);

    server.lose = { email_u: 5 };
    backend.save("users", { uuid: "1", email: "a@x" }, SYSTEM_CONTEXT);
    await expect(backend.persist(SYSTEM_CONTEXT)).rejects.toThrow(/"email_u"/);
    expect(server.writes).toBe(0);

    backend.save("users", { uuid: "1", email: "a@x" }, SYSTEM_CONTEXT);
    await backend.persist(SYSTEM_CONTEXT);
    expect(server.names()).toEqual(ALL);
    expect(server.writes).toBe(1);
  });

  it("fails when building it again finds duplicates stored meanwhile", async () => {
    const server = new FakeServer();
    server.lose = { email_u: 1 };
    const backend = new MongoBackend(server.db());
    const registered = backend.registerModel("users", INDEXES, FIELDS);
    const refusedNext = (async () => {
      while (server.lose.email_u) await tick();
      server.refuse = { email_u: 11000 };
    })();
    await expect(registered).rejects.toMatchObject({ code: 11000 });
    await refusedNext;
  });

  it("checks a migration's addIndex the same way", async () => {
    const server = new FakeServer();
    server.lose = { email_u: 1 };
    await new MongoBackend(server.db()).lowerMigrationOp({ kind: "addIndex", model: "users", index: INDEXES[0]! }, SYSTEM_CONTEXT);
    expect(server.names()).toEqual(["email_u"]);
  });

  it("takes a driver view without listIndexes at its word", async () => {
    const server = new FakeServer();
    await new MongoBackend(server.db({ listIndexes: false })).registerModel("users", INDEXES, FIELDS);
    expect(server.names()).toEqual(ALL);
    expect(server.asked).toHaveLength(4);
  });

  it("sends every build even when the first fails, and throws that failure", async () => {
    const server = new FakeServer();
    server.exists = true;
    server.refuse = { uuid_1: 14031 };
    await expect(new MongoBackend(server.db()).registerModel("users", INDEXES, FIELDS)).rejects.toMatchObject({ code: 14031 });
    expect(server.names()).toEqual(["city", "email_u", "handle_u"]);
  });
});

describe("MongoBackend: an index already there under another name or options isn't missing", () => {
  it("a refusal that is accepted or reported (85, 86, 11000 on the key) isn't built again", async () => {
    for (const [key, plain] of [[85, 86], [86, 85], [11000, 85]] as const) {
      const server = new FakeServer();
      server.exists = true;
      server.refuse = { uuid_1: key, city: plain };
      server.indexes = [{ name: "city", key: { zip: 1 } }]; // what is in the way of the declared one
      const error = await new MongoBackend(server.db()).registerModel("users", INDEXES, FIELDS).catch((e: unknown) => e);
      expect(isProvisionWarning(error)).toBe(true);
      expect((error as Error).message).toContain('The index "city" on "users" can\'t be built as declared');
      expect((error as Error).message.includes("Remove the duplicates")).toBe(key === 11000);
      expect(server.asked).toHaveLength(4);
      expect(server.names()).toEqual(["city", "email_u", "handle_u"]);
      expect(server.indexes[0]!.key).toEqual({ zip: 1 });
    }
  });

  it("the same index under another name counts, one with other fields, order, uniqueness or filter doesn't", async () => {
    const declared: IndexSpec = { name: "mine", fields: [{ path: "email" }, { path: "city" }], where: eq("handle", "x").serialize() };
    const same = { name: "theirs", key: { email: 1, city: 1 }, partialFilterExpression: { handle: { $eq: "x" } } };
    const outcome = async (listed: Listed) => {
      const server = new FakeServer();
      server.exists = true;
      server.indexes = [listed];
      server.lose = { mine: 1 };
      await new MongoBackend(server.db()).registerModel("users", [declared], FIELDS);
      return server.names().includes("mine") ? "built again" : "accepted";
    };
    expect(await outcome(same)).toBe("accepted");
    expect(await outcome({ ...same, key: { city: 1, email: 1 } })).toBe("built again");
    expect(await outcome({ ...same, key: { email: 1 } })).toBe("built again");
    expect(await outcome({ ...same, unique: true })).toBe("built again");
    expect(await outcome({ ...same, partialFilterExpression: { handle: { $eq: "y" } } })).toBe("built again");
  });
});
