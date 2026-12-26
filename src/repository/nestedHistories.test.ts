/** Random programs of transactions inside transactions leave what a plain model says, on every engine (`nestedHistories.testutil.ts`). */
import { describe, it } from "vitest";
import { useEngines, withD1, withReplicaSet } from "../testing/engines.testutil.js";
import { HooksBackend } from "../backends/decorators/HooksBackend.js";
import { runHistory } from "./nestedHistories.testutil.js";

const engines = useEngines("nhi_");
withD1(engines, { isRemote: true });
withReplicaSet(engines);

/** How many programs on each engine, and from which seed on: more than the default to look for what these don't meet. */
const SEEDS = Number(process.env.NESTED_HISTORIES_SEEDS ?? 8);
const FROM = Number(process.env.NESTED_HISTORIES_FROM ?? 1);
/** For so long (s) at most, with more seeds than fit. */
const SECONDS = Number(process.env.NESTED_HISTORIES_SECONDS ?? 100);
/** Go on after a program that fails, and print how many do, by what is wrong first (to see what there is to be found). */
const GOES_ON = process.env.NESTED_HISTORIES_GO_ON !== undefined;
/** In memory, where one takes a few milliseconds. */
const SEEDS_IN_MEMORY = SEEDS * 25;

describe("random programs of transactions inside transactions", () => {
  const list = [
    { name: "reference", open: async () => engines.reference() },
    ...engines.list.filter(({ name }) => name !== "Postgres (pg-mem)"), // (no savepoints there)
    { name: "hooks over Postgres", open: async () => engines.list.find(({ name }) => name === "Postgres")!.open().then((store) => store && new HooksBackend(store, {})) }
  ];
  it.each(list.map((engine) => [engine.name, engine] as const))("leave what the model says [%s]", async (name, engine) => {
    const backend = await engine.open();
    if (!backend) return;
    const until = Date.now() + SECONDS * 1000;
    const failures = new Map<string, number[]>();
    try {
      let seed = FROM;
      for (; seed < FROM + (name === "reference" ? SEEDS_IN_MEMORY : SEEDS) && Date.now() < until; seed++) {
        const log: string[] = [];
        await runHistory(backend, seed, log).catch((error: Error) => {
          if (GOES_ON) {
            const kind = error.message.split(": got")[0]!.split("\n")[0]!.replace(/\b[a-e]\b/g, "x").replace(/scope \d/g, "a scope");
            return void failures.set(kind, [...(failures.get(kind) ?? []), seed]);
          }
          error.message = `seed ${seed}: ${error.message}\n${log.join("\n")}`;
          throw error;
        });
      }
      if (process.env.NESTED_HISTORIES_SEEDS) console.log(`${name}: ${seed - FROM} programs, from seed ${FROM}`);
      for (const [kind, seeds] of [...failures].sort(([, a], [, b]) => b.length - a.length)) {
        console.log(`${seeds.length} x ${kind}: ${seeds.slice(0, 5).join(" ")}`);
      }
    } finally {
      (backend as Partial<{ close(): void }>).close?.();
    }
  }, 900_000);
});
