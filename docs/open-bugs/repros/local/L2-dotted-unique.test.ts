/**
 * L2 (verified): a unique index over an embedded field's dotted path (the README's `paid_billing`
 * example) is not enforced by the reference, nor by IndexedDB's partial check, because `uniqueKey` reads
 * `record["billing.customerId"]` — always undefined. Asserts the correct behaviour (the second "pro"
 * account with the same customer id is refused). Fails today: reference (full and partial) and
 * IndexedDB (partial). SQLite passes (native json_extract index).
 */
import { describe, it, expect } from "vitest";
import "fake-indexeddb/auto";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, embedded } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { SQLiteBackend } from "../backends/sqlite/SQLiteBackend.js";
import { IndexedDBBackend } from "../backends/indexeddb/IndexedDBBackend.js";
import type { Backend } from "../core/Backend.js";

const { DatabaseSync } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");

let idbN = 0;
const engines: Array<[string, () => Backend]> = [
  ["reference", () => new InMemoryBackend()],
  ["SQLite", () => new SQLiteBackend(new DatabaseSync(":memory:"))],
  ["IndexedDB", () => new IndexedDBBackend({ name: `zlv2_${idbN++}` })]
];

describe("L2: unique over a dotted path", () => {
  for (const [name, open] of engines) {
    for (const partial of [false, true]) {
      it(`two pro accounts sharing billing.customerId are refused (${partial ? "partial" : "full"}) [${name}]`, async () => {
        const orm = new RepositoryManager({ backend: open() });
        const accounts = orm.define({
          name: `zlv2_acct_${partial ? "p" : "f"}`,
          properties: { tier: text(), billing: embedded<{ customerId: string }>() },
          indexes: [{ name: "paid_billing", fields: ["billing.customerId"], unique: true, ...(partial ? { where: eq("tier", "pro") } : {}) }]
        });
        await orm.ready();
        accounts.save(accounts.createInstance({ uuid: "a", tier: "pro", billing: { customerId: "cus_1" } }));
        await accounts.persist();
        accounts.save(accounts.createInstance({ uuid: "b", tier: "pro", billing: { customerId: "cus_1" } }));
        await expect(accounts.persist()).rejects.toThrow();
        // A "free" account outside the partial scope may share it.
        if (partial) {
          accounts.save(accounts.createInstance({ uuid: "c", tier: "free", billing: { customerId: "cus_1" } }));
          await expect(accounts.persist()).resolves.toBeDefined();
        }
      });
    }
  }
});
