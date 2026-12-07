// DOCS-2 verify: README's model example declares
//   { name: "paid_billing", fields: ["billing.customerId"], unique: true, where: eq("tier", "pro") }
// and says unique indexes work "also over ... an embedded field's dotted path". A second "pro" account with
// the same billing.customerId must be refused (and a "free" one sharing it accepted) on the reference and
// every engine. uniqueKey() reads record["billing.customerId"] (undefined), so the reference and IndexedDB's
// partial path (rebuilt non-unique, checked in JS) enforce nothing.
import { describe, it, expect } from "vitest";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text, embedded } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import type { Backend } from "../core/Backend.js";

const engines = useEngines("zzdv2_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

async function scenario(backend: Backend, partial: boolean): Promise<Record<string, string>> {
  const orm = new RepositoryManager({ backend, onProvisionError: () => {} });
  const accounts = orm.define({
    name: partial ? "zzdv2_acc_p" : "zzdv2_acc_f",
    properties: { handle: text(), tier: text(), billing: embedded<{ customerId: string }>() },
    indexes: [
      partial
        ? { name: "paid_billing", fields: ["billing.customerId"], unique: true, where: eq("tier", "pro") }
        : { name: "billing_u", fields: ["billing.customerId"], unique: true }
    ]
  });
  const ready = await orm.ready().then(() => "ok", (e: Error) => e.message.slice(0, 80));
  accounts.save(accounts.createInstance({ handle: "a", tier: "pro", billing: { customerId: "cus_1" } }));
  await accounts.persist();
  const out: Record<string, string> = { ready };
  if (partial) {
    accounts.save(accounts.createInstance({ handle: "f", tier: "free", billing: { customerId: "cus_1" } }));
    out.freeSharing = await accounts.persist().then(() => "accepted", () => "refused");
  }
  accounts.save(accounts.createInstance({ handle: "b", tier: "pro", billing: { customerId: "cus_1" } }));
  out.secondPro = await accounts.persist().then(() => "accepted", () => "refused");
  return out;
}

describe("DOCS-2 dotted-path unique (README paid_billing)", () => {
  for (const engine of every) {
    for (const partial of [false, true]) {
      it(`${engine.name} ${partial ? "partial" : "full"}`, async () => {
        const backend = await engine.open();
        if (!backend) return;
        const out = await scenario(backend, partial);
        console.log("DOCS-2", engine.name, partial ? "partial" : "full", JSON.stringify(out));
        expect(out).toEqual(partial ? { ready: "ok", freeSharing: "accepted", secondPro: "refused" } : { ready: "ok", secondPro: "refused" });
      }, 60_000);
    }
  }
});
