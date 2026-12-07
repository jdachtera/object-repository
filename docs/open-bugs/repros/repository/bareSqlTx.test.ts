/**
 * Review repro: SqlBackend.transaction() over an executor with no transaction hook (a bare `{ query }`
 * MySQL shim) — the manager takes the interactive path, but nothing is isolated or rolled back.
 */
import { describe, it, expect } from "vitest";
import { createPool } from "mysql2/promise";
import { useEngines } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { MySqlBackend } from "../backends/sql/MySqlBackend.js";
import { integer, text } from "../properties/factories.js";

useEngines("zzrv_"); // holds the live databases for this file
const MYSQL_URL = process.env.MYSQL_URL ?? "mysql://test:test@127.0.0.1:3306/test";

describe("transaction over a SQL executor without a transaction hook", () => {
  it("a throwing transaction's writes are committed by the next persist()", async () => {
    const pool = createPool({ uri: MYSQL_URL });
    await pool.query("DROP TABLE IF EXISTS zzrv_tx");
    const backend = new MySqlBackend({ query: (sql: string, params: unknown[]) => pool.query(sql, params) } as never);
    const orm = new RepositoryManager({ backend });
    const items = orm.define({ name: "zzrv_tx", properties: { tag: text(), n: integer() } });
    await orm.ready();

    let insideImmediate = "";
    await orm
      .transaction(async (tx) => {
        const scoped = tx.repository<typeof items>("zzrv_tx");
        scoped.save(scoped.createInstance({ uuid: "rolled-back-queued", tag: "q", n: 1 }));
        const early = scoped.createInstance({ uuid: "rolled-back-persisted", tag: "p", n: 1 });
        scoped.save(early);
        await scoped.persist(); // interactive: "visible to the next tx read" — and committed at once here
        insideImmediate = "persisted inside";
        throw new Error("roll back");
      })
      .catch(() => {});

    // Later, an unrelated write and flush.
    items.save(items.createInstance({ uuid: "later", tag: "l", n: 0 }));
    await items.persist();

    const [rows] = (await pool.query("SELECT uuid FROM zzrv_tx ORDER BY uuid")) as unknown as [Array<{ uuid: string }>];
    const stored = rows.map((r) => r.uuid);
    process.stderr.write(`[bare MySQL executor] capabilities.transactions=${String(backend.capabilities.transactions)} ${insideImmediate}; stored after rollback + later persist: ${JSON.stringify(stored)}\n`);
    await pool.end();
    expect(stored).toEqual(["later"]);
  });
});
