/** Vectors as text, their scores, and the compact copy a `portable` vector index keeps. */
import { describe, expect, it } from "vitest";
import { canonicalVector, compactScorer, compactVector, formatVector, isFlatCopy, parseVector, vectorIssue, vectorScore } from "./vector.js";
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

  it("cuts off a half to the even digit, as Postgres does", () => {
    expect(formatVector([1.00390625, 1.01171875, -100.00390625, 0.5, 4194304.5, 2 ** -24])).toBe("[1.0039062,1.0117188,-100.00391,0.5,4194304.5,5.9604645e-8]");
  });

  it("is what a native column's print is brought to", () => {
    expect(canonicalVector("[1e-07,5e-05,1.5e+20,-1.234567e+06,-0,1.0039062]")).toBe("[1e-7,0.00005,150000000000000000000,-1234567,0,1.0039062]");
    for (const text of ["[1]", "[-0]", "[1e+06]", "[0.1,-0]", "[]", "[-0.5,10,-0.25]"]) expect(canonicalVector(text)).toBe(formatVector(JSON.parse(text) as number[]));
    const vector = Array.from({ length: 500 }, (_, i) => (i - 250) ** 5 / 2 ** (i % 60));
    expect(canonicalVector(formatVector(vector))).toBe(formatVector(vector)); // changes nothing that is in the stored form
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
  const random = seededRandom(2);
  const make = (size: number, value = () => random() - 0.5) => Array.from({ length: size }, value);
  const spread = (vector: number[]) => {
    const mean = vector.reduce((sum, value) => sum + value, 0) / vector.length;
    return { mean, offsets: vector.map((value) => value - mean) };
  };

  it("hold the signs of the values around their mean, and estimate the dot product from them", () => {
    for (const size of [2, 5, 6, 7, 1536]) {
      const [query, stored] = [make(size), make(size, () => 3 + random())];
      const copy = compactVector(stored);
      expect(copy).toHaveLength(12 + Math.ceil(size / 6));
      const [q, s] = [spread(query), spread(stored)];
      const step = s.offsets.reduce((sum, value) => sum + value * value, 0) / s.offsets.reduce((sum, value) => sum + Math.abs(value), 0);
      const byHand = size * q.mean * s.mean + q.offsets.reduce((sum, value, i) => sum + (s.offsets[i]! > 0 ? value : -value) * step, 0);
      const estimate = compactScorer("dot", query)(copy)!;
      expect(Math.abs(estimate - byHand)).toBeLessThan(1e-3 * (1 + Math.abs(byHand))); // the three numbers keep 4 digits
    }
  });

  it("give a vector without any spread its exact place, by every metric", () => {
    const query = make(30);
    const stored = [new Array(30).fill(0), new Array(30).fill(0.7), new Array(30).fill(-2), new Array(1).fill(5)] as number[][];
    for (const metric of ["cosine", "dot", "euclidean"] as const) {
      const rank = compactScorer(metric, query);
      const [zero, up, down, other] = stored.map((vector) => rank(compactVector(vector)));
      const exact = stored.map((vector) => vectorScore(metric, query, vector));
      expect(other).toBeNull();
      expect(stored.map((vector) => isFlatCopy(compactVector(vector)))).toEqual([true, true, true, true]);
      expect(up! > down!).toBe(exact[1]! > exact[2]!);
      if (metric === "cosine") expect(zero).toBeNaN(); // it has no direction, so no score
      else expect(zero! > up!).toBe(exact[0]! > exact[1]!);
    }
  });

  it("stay in range for the largest and the smallest values", () => {
    for (const scale of [3.4e38, 1, 1e-44]) {
      const near = make(60, () => (random() > 0.5 ? scale : -scale));
      const far = near.map((value) => -value);
      const rank = compactScorer("cosine", near.map((value) => value / scale));
      expect(rank(compactVector(near))!).toBeGreaterThan(rank(compactVector(far))!);
      expect(isFlatCopy(compactVector(near))).toBe(false);
    }
  });

  it("score nothing for a copy of another length or of other characters", () => {
    const query = make(12);
    const rank = compactScorer("cosine", query);
    const copy = compactVector(query);
    expect(rank(copy)).not.toBeNull();
    for (const other of [copy.slice(1), `${copy}A`, `${copy.slice(0, -1)}!`, `é${copy.slice(1)}`, `!${copy.slice(1)}`]) expect(rank(other)).toBeNull();
  });
});
