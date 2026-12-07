/**
 * Review repros: a transaction is manager-wide, and a throwing one discards writes it never made.
 */
import { describe, it, expect } from "vitest";
import { newDb } from "pg-mem";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { InMemoryBackend } from "../backends/memory/InMemoryBackend.js";
import { PostgresBackend } from "../backends/sql/PostgresBackend.js";
import { integer, text } from "../properties/factories.js";
import type { Backend } from "../core/Backend.js";

const define = (orm: RepositoryManager) => orm.define({ name: "zzrv_items", properties: { tag: text(), n: integer() } });

const backends: Array<[string, () => Backend]> = [
  ["memory", () => new InMemoryBackend()],
  ["pg-mem", () => new PostgresBackend(new (newDb().adapters.createPg().Pool)())]
];

describe("transactions are manager-wide", () => {
  for (const [name, make] of backends) {
    it(`[${name}] an unrelated request's patch() is refused while another request's transaction is open`, async () => {
      const backend = make();
      const orm = new RepositoryManager({ backend });
      const items = define(orm);
      await orm.ready();
      items.save(items.createInstance({ uuid: "x", tag: "a", n: 1 }));
      await items.persist();

      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const txDone = orm.transaction(async () => {
        await gate;
      });
      await new Promise((r) => setTimeout(r, 10));
      // request B: not in any transaction
      let error: unknown = null;
      try {
        await items.patch("x", { n: 2 });
      } catch (e) {
        error = e;
      }
      release();
      await txDone;
      console.log(`[${name}] unrelated patch() while a transaction is open:`, error ? String(error) : "ok");
      expect(error).toBeNull();
    });

    it(`[${name}] a throwing transaction discards an unrelated request's queued save, whose persist() then resolves`, async () => {
      const backend = make();
      const orm = new RepositoryManager({ backend });
      const items = define(orm);
      await orm.ready();

      // request B: queues a save, awaits something, then persists — never inside a transaction
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const b = (async () => {
        items.save(items.createInstance({ uuid: "y", tag: "b", n: 5 }));
        await gate;
        await items.persist();
        return "B persisted without error";
      })();
      await new Promise((r) => setTimeout(r, 10));

      // request A: a transaction that fails
      await orm.transaction(async () => {
        throw new Error("A failed");
      }).catch(() => {});
      release();
      const bOutcome = await b;

      const fresh = define(new RepositoryManager({ backend }));
      const y = await fresh.get("y");
      console.log(`[${name}] B: ${bOutcome}; stored y =`, y ? { tag: y.tag, n: y.n } : null);
      expect(y).not.toBeNull();
    });

    it(`[${name}] a save queued before a transaction is discarded by its throw`, async () => {
      const backend = make();
      const orm = new RepositoryManager({ backend });
      const items = define(orm);
      await orm.ready();
      items.save(items.createInstance({ uuid: "z", tag: "before", n: 1 }));
      await orm.transaction(async () => {
        throw new Error("fail");
      }).catch(() => {});
      await items.persist();
      const fresh = define(new RepositoryManager({ backend }));
      const z = await fresh.get("z");
      console.log(`[${name}] save queued before the tx, persisted after its throw: stored z =`, z ? z.tag : null);
      expect(z).not.toBeNull();
    });
  }
});
