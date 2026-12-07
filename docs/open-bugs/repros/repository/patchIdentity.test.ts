/**
 * Review repros: patch()/patchWhere() evict before writing — identity and freshness afterwards.
 */
import { describe, it, expect } from "vitest";
import { useEngines, type Engine } from "../testing/engines.testutil.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { integer, text, relationToOne } from "../properties/factories.js";
import { eq } from "../expressions/builders.js";
import { inc } from "../repository/patch.js";
import type { Backend } from "../core/Backend.js";
import type { Model } from "../repository/Repository.js";

const engines = useEngines("zzrv_");
const every: Engine[] = [{ name: "reference", open: async () => engines.reference() }, ...engines.list];

function define(orm: RepositoryManager) {
  const authors = orm.define({ name: "zzrv_authors", properties: { name: text(), score: integer() } });
  const posts = orm.define({ name: "zzrv_posts", properties: { title: text(), author: relationToOne<Model<typeof authors>>({ model: "zzrv_authors" }) } });
  return { authors, posts };
}

async function seed(backend: Backend) {
  const orm = new RepositoryManager({ backend });
  const models = define(orm);
  await orm.ready();
  const a = models.authors.createInstance({ uuid: "a1", name: "Ann", score: 1 });
  models.authors.save(a);
  models.posts.save(models.posts.createInstance({ uuid: "p1", title: "T", author: a }));
  await models.authors.persist();
  return { orm, ...models };
}

describe("patch identity and freshness", () => {
  for (const engine of every) {
    describe(engine.name, () => {
      it("an instance reached through a relation after a patch: stale, and saving it reverts the patch", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        // load everything through a fresh manager, so instances come from the store
        await seed(backend);
        const orm = new RepositoryManager({ backend });
        const { authors, posts } = define(orm);
        await orm.ready();
        const post = await posts.get("p1");
        const viaRelation = post!.author!;
        const patched = await authors.patch("a1", { score: inc(10) });
        const out: Record<string, unknown> = {
          patchedScore: patched?.score,
          sameObject: viaRelation === (await authors.get("a1")),
          relationScoreAfterPatch: viaRelation.score,
          relationThroughGetAgain: (await posts.get("p1"))!.author!.score
        };
        // edit an unrelated field through the relation and save it
        viaRelation.name = "Renamed";
        authors.save(viaRelation);
        await authors.persist();
        const fresh = define(new RepositoryManager({ backend })).authors;
        const stored = await fresh.get("a1");
        out.storedAfterSave = { name: stored?.name, score: stored?.score };
        console.log(`[${engine.name}] relation`, JSON.stringify(out));
        (backend as Partial<{ close(): void }>).close?.();
        expect(stored?.score).toBe(11);
      });

      it("a refused guarded patch evicts the instance: get() and the cached list() disagree", async (context) => {
        const backend = await engine.open();
        if (!backend) return context.skip();
        const { authors } = await seed(backend);
        const held = await authors.get("a1");
        const [listedBefore] = await authors.all().list();
        const result = await authors.patch("a1", { score: inc(1) }, { where: eq("score", 999) });
        const afterGet = await authors.get("a1");
        const [listedAfter] = await authors.all().list();
        const out = {
          result,
          heldIsListed: held === listedBefore,
          getAfterIsHeld: afterGet === held,
          listAfterIsGetAfter: listedAfter === afterGet,
          listAfterIsHeld: listedAfter === held
        };
        console.log(`[${engine.name}] refused`, JSON.stringify(out));
        let validationError = "";
        try {
          await authors.patch("a1", { score: inc(0.5) });
        } catch (e) {
          validationError = (e as Error).name;
        }
        const afterInvalid = await authors.get("a1");
        console.log(`[${engine.name}] invalid inc`, validationError, "getAfterInvalidIsPrevious:", afterInvalid === afterGet);
        (backend as Partial<{ close(): void }>).close?.();
        // a patch that wrote nothing (guard failed; computed value refused) leaves the identity map as it was
        expect.soft(out.getAfterIsHeld).toBe(true);
        expect.soft(out.listAfterIsGetAfter).toBe(true);
        expect.soft(validationError).toBe("ValidationError");
        expect.soft(afterInvalid === afterGet).toBe(true);
      });
    });
  }
});
