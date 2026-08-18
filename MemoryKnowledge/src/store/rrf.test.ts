import { describe, it, expect } from "vitest";

import { fuseByRrf, rrfContribution, RRF_K, type RankedCandidate } from "./rrf.js";

function candidate(
  key: string,
  localRank: number,
  opts: { repositoryOrder?: number; wikiId?: string; pageRef?: string } = {},
): RankedCandidate<string> {
  return {
    key,
    repositoryOrder: opts.repositoryOrder ?? 0,
    wikiId: opts.wikiId ?? "wiki-aaaaaaaa",
    pageRef: opts.pageRef ?? key,
    localRank,
    payload: key,
  };
}

describe("RRF constant", () => {
  it("is fixed at 60", () => {
    expect(RRF_K).toBe(60);
  });

  it("computes 1 / (k + rank)", () => {
    expect(rrfContribution(1)).toBeCloseTo(1 / 61, 12);
    expect(rrfContribution(2)).toBeCloseTo(1 / 62, 12);
    expect(rrfContribution(10)).toBeCloseTo(1 / 70, 12);
    // The example score in the design doc: rank 1 → ~0.016393
    expect(Number(rrfContribution(1).toFixed(6))).toBe(0.016393);
  });
});

describe("fuseByRrf", () => {
  it("orders by rank, not by raw score magnitude", () => {
    // Two wikis, ranks interleaved. A rank-1 hit always beats a rank-2 hit regardless
    // of what BM25 numbers each index produced.
    const fused = fuseByRrf([
      candidate("a", 2, { wikiId: "wiki-a" }),
      candidate("b", 1, { wikiId: "wiki-b" }),
      candidate("c", 3, { wikiId: "wiki-a" }),
    ]);
    expect(fused.map((f) => f.payload)).toEqual(["b", "a", "c"]);
    expect(fused[0].fusionScore).toBeCloseTo(1 / 61, 12);
    expect(fused[1].fusionScore).toBeCloseTo(1 / 62, 12);
  });

  it("sums contributions when one key appears in several lists", () => {
    const fused = fuseByRrf([
      candidate("shared", 5, { wikiId: "wiki-a" }),
      candidate("shared", 3, { wikiId: "wiki-b" }),
      candidate("solo", 1, { wikiId: "wiki-c" }),
    ]);
    const shared = fused.find((f) => f.payload === "shared")!;
    expect(shared.occurrences).toBe(2);
    expect(shared.fusionScore).toBeCloseTo(1 / 65 + 1 / 63, 12);
    // Two mid-ranked appearances outrank a single rank-1 hit here.
    expect(fused[0].payload).toBe("shared");
  });

  it("keeps the best-ranked occurrence as the representative", () => {
    const fused = fuseByRrf([
      { ...candidate("k", 9, { wikiId: "wiki-z" }), payload: "worse" },
      { ...candidate("k", 2, { wikiId: "wiki-a" }), payload: "better" },
    ]);
    expect(fused).toHaveLength(1);
    expect(fused[0].payload).toBe("better");
  });

  it("breaks score ties by repository order, then wiki id, then page ref", () => {
    // All rank 1 → identical fusion scores; only the tie-break chain decides.
    const fused = fuseByRrf([
      candidate("p1-wb-z", 1, { repositoryOrder: 1, wikiId: "wiki-b", pageRef: "z" }),
      candidate("p0-wb-b", 1, { repositoryOrder: 0, wikiId: "wiki-b", pageRef: "b" }),
      candidate("p0-wa-y", 1, { repositoryOrder: 0, wikiId: "wiki-a", pageRef: "y" }),
      candidate("p0-wb-a", 1, { repositoryOrder: 0, wikiId: "wiki-b", pageRef: "a" }),
    ]);
    expect(fused.map((f) => f.payload)).toEqual(["p0-wa-y", "p0-wb-a", "p0-wb-b", "p1-wb-z"]);
    const scores = new Set(fused.map((f) => f.fusionScore));
    expect(scores.size).toBe(1);
  });

  it("is a stable, repeatable ordering for the same input", () => {
    const input = [
      candidate("a", 1, { repositoryOrder: 2, wikiId: "wiki-c", pageRef: "p" }),
      candidate("b", 1, { repositoryOrder: 1, wikiId: "wiki-b", pageRef: "q" }),
      candidate("c", 1, { repositoryOrder: 0, wikiId: "wiki-a", pageRef: "r" }),
    ];
    const first = fuseByRrf(input).map((f) => f.payload);
    for (let i = 0; i < 20; i++) {
      expect(fuseByRrf(input).map((f) => f.payload)).toEqual(first);
    }
    expect(first).toEqual(["c", "b", "a"]);
  });

  it("handles an empty candidate list", () => {
    expect(fuseByRrf([])).toEqual([]);
  });

  it("accepts a custom k for analysis without changing the default", () => {
    expect(fuseByRrf([candidate("a", 1)], 10)[0].fusionScore).toBeCloseTo(1 / 11, 12);
    expect(fuseByRrf([candidate("a", 1)])[0].fusionScore).toBeCloseTo(1 / 61, 12);
  });
});
