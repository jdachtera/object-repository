/**
 * A value a patch sets is stored in the form the engine keeps the field in: a filter, a sort and a second
 * patch find it as they find one that was saved.
 */
import { describe } from "vitest";
import { useEngines, onEveryEngine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { inc } from "./patch.js";
import { bigint, decimal, text } from "../properties/factories.js";
import { eq, gt } from "../expressions/index.js";

const engines = useEngines("psf_");

describe("a patched bigint or decimal", () => {
  onEveryEngine(engines, "is found, sorted and patched again as a saved one is", async (backend) => {
    const accounts = new RepositoryManager({ backend }).define({ name: "psf_accounts", properties: { name: text(), total: decimal({ scale: 2 }), big: bigint() } });
    await accounts.create({ uuid: "a", name: "a", total: "1.00", big: 1n });
    await accounts.create({ uuid: "b", name: "b", total: "5.00", big: 5n });
    await accounts.patch("a", { total: "10.00", big: 10n });
    const out: unknown[] = [(await accounts.all().filter(eq("total", "10.00")).listUuids()), await accounts.all().filter(eq("big", 10n as never)).listUuids()];
    await accounts.patch("a", { total: inc("1.50" as never), big: inc(1) });
    await accounts.patchWhere(gt("total", "11.00"), { total: inc("0.25" as never), big: inc(2n as never) });
    out.push(await accounts.all().filter(gt("total", "5.00")).listUuids(), await accounts.all().sort("big").listUuids(), await accounts.all().sort("total", true).listUuids());
    const a = (await accounts.get("a"))!;
    out.push(a.total, String(a.big));
    return out;
  });
});
