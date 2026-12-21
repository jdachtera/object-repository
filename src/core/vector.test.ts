/** Vectors as text, their scores, and the compact copy a `portable` vector index keeps. */
import { describe, expect, it } from "vitest";
import { compactScorer, compactVector, formatVector, parseVector, vectorIssue, vectorScore } from "./vector.js";
import { seededRandom } from "../testing/random.testutil.js";

describe("the stored form", () => {
  it("is the shortest text that reads back as the same 32-bit numbers", () => {
    expect(formatVector([0.1, -2, 0, -0, 1e-7])).toBe("[0.1,-2,0,0,1e-7]");
    const random = seededRandom(1);
    const vector = Array.from({ length: 2000 }, () => (random() - 0.5) * 10 ** Math.floor(random() * 12 - 6));
    const read = parseVector(formatVector(vector))!;
    expect(read.map(Math.fround)).toEqual(vector.map(Math.fround));
    expect(formatVector(read)).toBe(formatVector(vector)); // stable: a re-save writes the same text
  });

  it("reads anything else as no vector", () => {
    for (const value of [undefined, null, 5, "", "[1,", '["a"]', "{}", [1, 2]]) expect(parseVector(value)).toBeNull();
  });

  it("names what is wrong with a value", () => {
    expect(vectorIssue([1, 2], 2)).toBeNull();
    expect(vectorIssue(new Float32Array(2), 2)).toBeNull();
    expect(vectorIssue([1], 2)).toMatch(/2 dimensions, got 1/);
    expect(vectorIssue([1, NaN], 2)).toMatch(/dimension 1/);
    expect(vectorIssue([1, 1e300], 2)).toMatch(/dimension 1/);
    expect(vectorIssue("[1,2]", 2)).toMatch(/array/);
  });
});

describe("scores", () => {
  it("are higher for the closer vector, for every metric", () => {
    expect(vectorScore("cosine", [1, 0], [5, 0])).toBe(1);
    expect(vectorScore("cosine", [1, 0], [0, 3])).toBe(0);
    expect(vectorScore("dot", [1, 2], [3, 4])).toBe(11);
    expect(vectorScore("euclidean", [0, 0], [3, 4])).toBe(-5);
    expect(Object.is(vectorScore("euclidean", [1, 1], [1, 1]), 0)).toBe(true);
    expect(vectorScore("cosine", [0, 0], [1, 1])).toBeNull();
    expect(vectorScore("dot", [1], [1, 1])).toBeNull();
  });
});

describe("compact copies", () => {
  it("take one bit a dimension and are ranked by the signs' weighted sum", () => {
    const random = seededRandom(2);
    for (const size of [1, 5, 6, 7, 1536]) {
      const query = Array.from({ length: size }, () => random() - 0.5);
      const stored = Array.from({ length: size }, () => random() - 0.5);
      const copy = compactVector(stored);
      expect(copy).toHaveLength(Math.ceil(size / 6));
      const byHand = query.reduce((sum, value, i) => sum + (stored[i]! > 0 ? value : -value), 0);
      expect(compactScorer(query)(copy)).toBeCloseTo(byHand, 9);
    }
  });

  it("score nothing for a copy of another length or of other characters", () => {
    const rank = compactScorer(new Array(12).fill(1));
    expect(rank("A")).toBeNull();
    expect(rank("A!")).toBeNull();
    expect(rank("Aé")).toBeNull();
  });
});
