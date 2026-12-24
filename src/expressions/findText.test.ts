/**
 * A text looked for in others takes as long as they are, not as long as the two multiplied: a client chooses the one, and
 * may have stored the other.
 */
import { describe, expect, it } from "vitest";
import { indexOfText, replaceText } from "./findText.js";
import { endsWith, eq, field, includesText, or, replaceAll, strLen, type Expression } from "./index.js";
import { textScore } from "./textSearch.js";
import { RepositoryManager } from "../repository/RepositoryManager.js";
import { text } from "../properties/factories.js";
import { onEveryEngine, useEngines } from "../testing/engines.testutil.js";
import { seededRandom } from "../testing/random.testutil.js";

const LONG = "a".repeat(500_000);
/** Those that differ from a text of "a" alone where a comparison comes to last. */
const HOSTILE = ["a".repeat(10_000) + "b" + "a".repeat(10_000), "a".repeat(20_000) + "b", "b" + "a".repeat(20_000)];

describe("a long text in another", () => {
  it("is found where the engine's own search finds it", () => {
    const random = seededRandom(3);
    const some = (length: number, letters: string) => Array.from({ length }, () => letters[Math.floor(random() * letters.length)]).join("");
    for (let i = 0; i < 3_000; i++) {
      const letters = i % 3 ? "ab" : "aaaaaaaaab";
      const part = some(1 + Math.floor(random() * 12), letters);
      const find = i % 2 ? part.repeat(Math.ceil((60 + random() * 60) / part.length)) : some(60 + Math.floor(random() * 20), "a") + part;
      const held = `${some(40, letters)}${find}${some(9, letters)}${find.slice(0, 50)}${find}${find.slice(3)}`;
      for (const from of [0, 1, 45, held.length]) expect(indexOfText(held, find, from)).toBe(held.indexOf(find, from));
      expect(replaceText(held, find, "xy")).toBe(held.split(find).join("xy"));
    }
  });

  it("is looked for at once, whatever the two are", () => {
    const start = performance.now();
    for (const find of HOSTILE) {
      expect(indexOfText(LONG, find)).toBe(-1);
      expect(includesText("t", find, { fold: true }).match({ t: LONG })).toBe(false);
      expect(replaceAll(field("t"), find, "x").evaluate({ t: LONG })).toBe(LONG);
      expect(textScore({ t: LONG }, ["t"], find)).toBe(0);
    }
    expect(performance.now() - start).toBeLessThan(1_500); // some 0.1 s; half a minute by the engine's own search
  });
});

const engines = useEngines("fnd_");
onEveryEngine(engines, "a long text is found, and replaced, in a stored one, which takes no store seconds", async (backend) => {
  const orm = new RepositoryManager({ backend });
  const notes = orm.define({ name: "fnd_notes", properties: { t: text() } });
  await orm.ready();
  const [middle, end, first] = HOSTILE as [string, string, string];
  const texts = { plain: LONG, middle: `x${middle}`, end: `x${end}`, first };
  for (const [uuid, t] of Object.entries(texts)) notes.save(notes.createInstance({ uuid, t }));
  await notes.persist();
  const start = performance.now();
  const found = async (where: Expression) => (await notes.all().filter(where).sort("uuid").list()).map((row) => row.uuid);
  const answers = [
    await found(or(...HOSTILE.map((find) => includesText("t", find)))),
    await found(includesText("t", middle.toUpperCase(), { caseInsensitive: true })),
    await found(endsWith("t", end)),
    await found(eq(strLen(replaceAll(field("t"), middle, "")), 1)),
    await found(eq(replaceAll(field("t"), end, "!"), "x!"))
  ];
  expect(performance.now() - start).toBeLessThan(4_000);
  await notes.patch("middle", { t: replaceAll(field("t"), middle, "y") });
  await notes.upsert(endsWith("t", end), { set: { t: `z${end}` } });
  return [...answers, (await notes.get("middle"))?.t, (await notes.get("end"))?.t === `z${end}`];
});
