// SQL-6: MySQL retypeField integer -> text of the key of a partial unique index keeps the bigint functional
// key part, so a non-numeric key is refused. Every engine is compared with the reference (InMemory).
import { describe } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, integer } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("zzsqve_");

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
      name: "zzsqve_codes",
      properties: { code: integer(), status: text() },
      indexes: [{ name: "live_code", fields: ["code"], unique: true, where: eq("status", "live") }]
    });
    await before.ready();
    old.save(old.createInstance({ uuid: "c1", code: 1, status: "live" }));
    await old.persist();
    const orm = new RepositoryManager({ backend });
    const codes = orm.define({
      name: "zzsqve_codes",
      properties: { code: text(), status: text() },
      indexes: [{ name: "live_code", fields: ["code"], unique: true, where: eq("status", "live") }]
    });
    let migrated = "ok";
    try {
      await orm.migrate([{ name: "zzsqve_codes_text", up: (m) => m.retypeField("zzsqve_codes", "code", "integer", "text") }]);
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
