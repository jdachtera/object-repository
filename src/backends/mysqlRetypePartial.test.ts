/**
 * MySQL's retypeField rebuilds an index whose key parts are expressions over the retyped column — every
 * part of a partial unique index is one. Rebuilt from the index's declaration, the key is typed for the
 * new type; the catalog's text of it kept the old bigint key, so text was refused and "1.0" collided with "1"
 * (SQL-6). Every engine is compared with the reference.
 */
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("mrbi_");

async function outcome(write: () => Promise<unknown>): Promise<string> {
  try {
    await write();
    return "accepted";
  } catch (error) {
    return "rejected";
  }
}


describe("migrations over a partial unique index", () => {
  onEveryEngine(engines, "retype an integer key of a partial unique index to text", async (backend: Backend) => {
    const before = new RepositoryManager({ backend });
    const old = before.define({
      name: "mrbi_codes",
      properties: { code: integer(), status: text() },
      indexes: [{ name: "live_code", fields: ["code"], unique: true, where: eq("status", "live") }]
    });
    await before.ready();
    old.save(old.createInstance({ uuid: "c1", code: 1, status: "live" }));
    await old.persist();
    const orm = new RepositoryManager({ backend });
    const codes = orm.define({
      name: "mrbi_codes",
      properties: { code: text(), status: text() },
      indexes: [{ name: "live_code", fields: ["code"], unique: true, where: eq("status", "live") }]
    });
    let migrated = "ok";
    try {
      await orm.migrate([{ name: "mrbi_codes_text", up: (m) => m.retypeField("mrbi_codes", "code", "integer", "text") }]);
    } catch (error) {
      migrated = "failed";
    }
    const write = (uuid: string, code: string, status: string) =>
      outcome(async () => {
        codes.save(codes.createInstance({ uuid, code, status }));
        await codes.persist();
      });
    return {
      migrated,
      a: await write("c2", "x", "live"),
      draft: await write("c3", "x", "draft"),
      dup: await write("c4", "x", "live")
    };
  });
});
