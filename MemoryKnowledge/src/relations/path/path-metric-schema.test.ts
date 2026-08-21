/**
 * The metric schema — what an acceptance number is allowed to say.
 *
 * This file guards one rule, and it exists because the rule was broken:
 *
 *     an empty dataset is not a perfect measured result.
 *
 * `phase2c-live-result.json` recorded `precision: 1, recall: 1, f1: 1` for `request_flow`
 * and for `graph_connectivity` on a live workspace that contains no instance of either.
 * Nothing was wrong with the composition rules — the arithmetic simply defaulted an
 * undefined ratio to 1, and the artifact then read as though the hardest semantic in the
 * phase had been measured and found flawless. That is a claim the run never made.
 *
 * So two guards. The first pins the arithmetic; the second pins the checked-in artifact,
 * which catches a regression in the `.mjs` generators as well as a hand-edited JSON.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

import { derivePathRatios, scorePaths, type PathScore } from "./__fixtures__/path-system.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

describe("derivePathRatios — an undefined ratio is null, never 1", () => {
  it("reports nothing at all as unmeasurable", () => {
    expect(derivePathRatios({ tp: 0, fp: 0, fn: 0 })).toEqual({
      measurable: false,
      precision: null,
      recall: null,
      f1: null,
    });
  });

  it("leaves precision undefined when nothing was predicted, and still measures recall", () => {
    // Ground truth exists and the system returned none of it. Recall is 0 — a real,
    // terrible number. Precision has no denominator, so it stays null instead of
    // becoming a 1 that would drag F1 up to 0.
    const s = derivePathRatios({ tp: 0, fp: 0, fn: 7 });
    expect(s.measurable).toBe(true);
    expect(s.precision).toBeNull();
    expect(s.recall).toBe(0);
    expect(s.f1).toBeNull();
  });

  it("leaves recall undefined when there is no ground truth, and still measures precision", () => {
    // Nothing was expected and four paths came back. Every one is a false positive, so
    // precision is 0 — the failure is visible rather than hidden behind a 1.
    const s = derivePathRatios({ tp: 0, fp: 4, fn: 0 });
    expect(s.measurable).toBe(true);
    expect(s.precision).toBe(0);
    expect(s.recall).toBeNull();
    expect(s.f1).toBeNull();
  });

  it("still scores a category that really does have ground truth", () => {
    expect(derivePathRatios({ tp: 8, fp: 2, fn: 2 })).toEqual({
      measurable: true,
      precision: 0.8,
      recall: 0.8,
      f1: 0.8000000000000002,
    });
    expect(derivePathRatios({ tp: 19, fp: 0, fn: 0 })).toEqual({
      measurable: true,
      precision: 1,
      recall: 1,
      f1: 1,
    });
  });
});

describe("scorePaths — the same rule, through the scorer the suites actually call", () => {
  it("scores an empty expected set against an empty prediction set as unmeasurable", () => {
    const s = scorePaths([], []);
    expect(s.measurable).toBe(false);
    expect(s.precision).toBeNull();
    expect(s.recall).toBeNull();
    expect(s.f1).toBeNull();
    expect([s.tp, s.fp, s.fn]).toEqual([0, 0, 0]);
  });

  it("scores a real expected set normally", () => {
    const s = scorePaths(
      [
        { chain: ["a>b:package_dependency"], semantic: "static_dependency", hops: 1, granularity: "repository", why: "declared" },
        { chain: ["b>c:package_dependency"], semantic: "static_dependency", hops: 1, granularity: "repository", why: "declared" },
      ],
      [{ chain: ["a>b:package_dependency"], semantic: "static_dependency" }],
    );
    expect(s.measurable).toBe(true);
    expect(s.precision).toBe(1);
    expect(s.recall).toBe(0.5);
    expect(s.f1).toBeCloseTo(2 / 3, 10);
  });
});

describe("the checked-in Phase 2C artifact makes no unmeasurable claim", () => {
  const artifact = JSON.parse(
    readFileSync(resolve(REPO_ROOT, "scripts/acceptance/phase2c-live-result.json"), "utf-8"),
  ) as Record<string, Record<string, PathScore & { reason?: string }>>;

  const scored = (block: string) =>
    (["overall", "static_dependency", "request_flow", "graph_connectivity"] as const)
      .filter((k) => artifact[block]?.[k])
      .map((k) => [`${block}.${k}`, artifact[block][k]] as const);

  const everyScore = [...scored("path_metrics"), ...scored("authored_metrics")];

  it("carries both the live and the authored metric blocks", () => {
    expect(scored("path_metrics")).toHaveLength(4);
    expect(scored("authored_metrics")).toHaveLength(4);
  });

  it.each(everyScore)("%s reports honestly", (_name, score) => {
    const empty = score.tp + score.fp + score.fn === 0;
    expect(score.measurable).toBe(!empty);

    if (empty) {
      // The whole point: no number, and a sentence saying why there is no number.
      expect(score.precision).toBeNull();
      expect(score.recall).toBeNull();
      expect(score.f1).toBeNull();
      expect(typeof score.reason).toBe("string");
      expect(score.reason!.length).toBeGreaterThan(20);
      return;
    }

    // A measured category must agree with its own counts — the artifact may not carry a
    // ratio that its TP / FP / FN cannot produce.
    const expected = derivePathRatios(score);
    expect(score.precision).toEqual(expected.precision);
    expect(score.recall).toEqual(expected.recall);
    expect(score.f1).toEqual(expected.f1);
  });

  it("names the three commits separately rather than one ambiguous `commit`", () => {
    const provenance = (artifact as unknown as { provenance?: Record<string, unknown> }).provenance;
    expect(provenance, "provenance block").toBeDefined();
    expect(provenance!.code_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(provenance!.validated_source_commit).toMatch(/^[0-9a-f]{40}$/);
    expect(provenance!.branch).toBeTruthy();
    // The artifact cannot know the commit that will contain it, and says so rather than
    // guessing.
    expect(provenance!.artifact_commit).toBeNull();
    expect((artifact as unknown as { commit?: string }).commit).toBeUndefined();
  });
});
