/**
 * orm.transaction over a SQL executor with no transaction hook can't isolate or roll back, so it holds the
 * transaction's writes and drops them when the callback throws (the write-batching path).
 */
import { describe, it, expect } from "vitest";
import { createPool } from "mysql2/promise";
import { useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { MySqlBackend } from "../backends/sql/MySqlBackend.js";
import { integer, text } from "../properties/factories.js";

useEngines("btx_"); // holds the live databases for this file
const MYSQL_URL = process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test";

describe("transaction over a SQL executor without a transaction hook", () => {
  it("a throwing transaction's writes are never stored, not even by a later persist()", async () => {
    const pool = createPool({ uri: MYSQL_URL });
    try {
      await pool.query("DROP TABLE IF EXISTS btx_tx");
      const backend = new MySqlBackend({ query: (sql: string, params: unknown[]) => pool.query(sql, params) } as never);
      expect(backend.capabilities.transactions).toBe(false);
      const orm = new RepositoryManager({ backend });
      const items = orm.define({ name: "btx_tx", properties: { tag: text(), n: integer() } });
      await orm.ready();

      await orm
        .transaction(async (tx) => {
          const scoped = tx.repository<typeof items>("btx_tx");
          scoped.save(scoped.createInstance({ uuid: "rolled-back-queued", tag: "q", n: 1 }));
          scoped.save(scoped.createInstance({ uuid: "rolled-back-persisted", tag: "p", n: 1 }));
          await scoped.persist();
          throw new Error("roll back");
        })
        .catch(() => {});

      items.save(items.createInstance({ uuid: "later", tag: "l", n: 0 }));
      await items.persist();

      const [rows] = (await pool.query("SELECT uuid FROM btx_tx ORDER BY uuid")) as unknown as [Array<{ uuid: string }>];
      expect(rows.map((r) => r.uuid)).toEqual(["later"]);

      // And a transaction that returns commits what it wrote.
      await orm.transaction(async (tx) => {
        const scoped = tx.repository<typeof items>("btx_tx");
        scoped.save(scoped.createInstance({ uuid: "kept", tag: "k", n: 2 }));
      });
      const [after] = (await pool.query("SELECT uuid FROM btx_tx ORDER BY uuid")) as unknown as [Array<{ uuid: string }>];
      expect(after.map((r) => r.uuid)).toEqual(["kept", "later"]);
    } finally {
      await pool.end();
    }
  });

  it("the backend's own transaction() drops what a throwing callback queued", async () => {
    const pool = createPool({ uri: MYSQL_URL });
    try {
      await pool.query("DROP TABLE IF EXISTS btx_direct");
      const backend = new MySqlBackend({ query: (sql: string, params: unknown[]) => pool.query(sql, params) } as never);
      const orm = new RepositoryManager({ backend });
      const items = orm.define({ name: "btx_direct", properties: { tag: text(), n: integer() } });
      await orm.ready();
      await backend
        .transaction(async () => {
          items.save(items.createInstance({ uuid: "rolled-back", tag: "r", n: 1 }));
          throw new Error("roll back");
        }, {} as never)
        .catch(() => {});
      await backend.persist({} as never);
      const [rows] = (await pool.query("SELECT uuid FROM btx_direct")) as unknown as [Array<{ uuid: string }>];
      expect(rows).toEqual([]);
    } finally {
      await pool.end();
    }
  });
});
