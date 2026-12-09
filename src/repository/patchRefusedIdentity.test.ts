/**
 * A patch that writes nothing (its guard fails, or a computed value is refused) leaves the identity map
 * as it was: get() and the cached list() keep returning the one object for the uuid.
 */
import { describe, it, expect } from "vitest";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "./RepositoryManager.js";
import { integer, text } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { inc } from "./patch.js";

const engines = useEngines("pri_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

async function seed(engine: Engine) {
  const backend = await engine.open();
  if (!backend) return null;
  const orm = new RepositoryManager({ backend });
  const authors = orm.define({ name: "pri_authors", properties: { name: text(), score: integer() } });
  await orm.ready();
  authors.save(authors.createInstance({ uuid: "a1", name: "Ann", score: 1 }));
  await authors.persist();
  return { backend, authors };
}

describe("a refused patch keeps the identity map", () => {
  for (const engine of every) {
    describe(engine.name, () => {
      it("a failed guard resolves null and get() and list() still return the held object", async (context) => {
        const seeded = await seed(engine);
        if (!seeded) return context.skip();
        const { backend, authors } = seeded;
        try {
          const held = await authors.get("a1");
          const [listedBefore] = await authors.all().list();
          expect(listedBefore).toBe(held);
          expect(await authors.patch("a1", { score: inc(1) }, { where: eq("score", 999) })).toBeNull();
          expect(await authors.get("a1")).toBe(held);
          expect((await authors.all().list())[0]).toBe(held);
        } finally {
          (backend as Partial<{ close(): void }>).close?.();
        }
      });

      it("a refused computed value throws ValidationError and keeps the held object", async (context) => {
        const seeded = await seed(engine);
        if (!seeded) return context.skip();
        const { backend, authors } = seeded;
        try {
          const held = await authors.get("a1");
          await expect(authors.patch("a1", { score: inc(0.5) })).rejects.toMatchObject({ name: "ValidationError" });
          expect(await authors.get("a1")).toBe(held);
          expect((await authors.all().list())[0]).toBe(held);
        } finally {
          (backend as Partial<{ close(): void }>).close?.();
        }
      });

      it("a patch of a missing uuid resolves null", async (context) => {
        const seeded = await seed(engine);
        if (!seeded) return context.skip();
        const { backend, authors } = seeded;
        try {
          expect(await authors.patch("nope", { score: inc(1) })).toBeNull();
          expect(await authors.get("nope")).toBeNull();
        } finally {
          (backend as Partial<{ close(): void }>).close?.();
        }
      });
    });
  }
});
