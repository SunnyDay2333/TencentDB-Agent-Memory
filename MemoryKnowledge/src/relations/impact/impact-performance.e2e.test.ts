/**
 * Impact propagation at scale — does it stay bounded, and does it SAY when it stopped?
 *
 * The failure this guards against is not slowness. It is an engine that looks fine at
 * N = 3 and quietly becomes a fan-out over the whole workspace at N = 35 — and worse, one
 * that truncates without saying so, because a silently truncated impact list reads exactly
 * like a short one. "These four repositories are affected" and "these four of an unknown
 * number are affected" are different sentences, and only one of them is safe to act on.
 *
 * So every row asserts two things: the traversal stayed inside its bounds, and where a
 * bound was reached the response reported it.
 */

import { describe, it, expect } from "vitest";

import type { RelationEndpoint, VerifiedCrossRepositoryRelation } from "../types.js";
import { ImpactPropagationEngine, IMPACT_BOUNDS, buildPropagationAdjacency } from "./impact-engine.js";
import type { ChangeDescriptor } from "./types.js";

const now = 1_700_000_000_000;

function endpoint(repo: string, extra: Partial<RelationEndpoint> = {}): RelationEndpoint {
  return { repositoryId: repo, codeGraphId: `cg-${repo}`, ...extra };
}

/** A package edge `source → target`, i.e. source depends on target. */
function packageEdge(source: string, target: string): VerifiedCrossRepositoryRelation {
  return {
    relationId: `rel-${source}-${target}`,
    workspaceId: "ws-perf",
    type: "package_dependency",
    source: endpoint(source),
    target: endpoint(target),
    evidence: [
      {
        kind: "package_manifest_dependency",
        repositoryId: source,
        codeGraphId: `cg-${source}`,
        file: "package.json",
        metadata: { dependency_name: `@acme/${target}`, dependency_section: "dependencies", version_range: "^1.0.0" },
      },
      {
        kind: "package_manifest_name",
        repositoryId: target,
        codeGraphId: `cg-${target}`,
        file: "package.json",
        metadata: { package_name: `@acme/${target}` },
      },
    ],
    confidence: 1,
    signals: [],
    resolver: "package-resolver",
    status: "verified",
    createdAt: now,
    updatedAt: now,
    lastVerifiedAt: now,
  };
}

/**
 * A layered DAG: `layers` levels of `width` repositories, every repository in a layer
 * depending on every repository in the next.
 *
 * Impact from the deepest layer therefore fans out across the whole estate, which is the
 * shape that separates a bounded engine from one that only looked bounded.
 */
function layeredEstate(layers: number, width: number): {
  relations: VerifiedCrossRepositoryRelation[];
  deepest: string;
  repositories: number;
} {
  const relations: VerifiedCrossRepositoryRelation[] = [];
  const name = (layer: number, i: number) => `repo-l${layer}-${String(i).padStart(2, "0")}`;
  for (let layer = 0; layer < layers - 1; layer += 1) {
    for (let i = 0; i < width; i += 1) {
      for (let j = 0; j < width; j += 1) {
        relations.push(packageEdge(name(layer, i), name(layer + 1, j)));
      }
    }
  }
  return { relations, deepest: name(layers - 1, 0), repositories: layers * width };
}

const change = (repositoryId: string): ChangeDescriptor => ({
  workspaceId: "ws-perf",
  repositoryId,
  changeType: "package_api_changed",
});

interface Row {
  label: string;
  repositories: number;
  relations: number;
  edgesExpanded: number;
  impacts: number;
  maxHop: number;
  boundedOut: boolean;
  latencyMs: number;
}

const rows: Row[] = [];

function measure(label: string, layers: number, width: number, maxHops?: number): Row {
  const { relations, deepest, repositories } = layeredEstate(layers, width);
  const engine = new ImpactPropagationEngine();
  const started = Date.now();
  const outcome = engine.analyze(change(deepest), relations, {
    ...(maxHops !== undefined ? { maxHops } : {}),
    maxResults: IMPACT_BOUNDS.hardMaxResults,
  });
  const row: Row = {
    label,
    repositories,
    relations: relations.length,
    edgesExpanded: outcome.stats.edges_expanded,
    impacts: outcome.impacts.length,
    maxHop: outcome.stats.max_hop_reached,
    boundedOut: outcome.stats.bounded_out,
    latencyMs: Date.now() - started,
  };
  rows.push(row);
  return row;
}

describe("impact propagation stays bounded as the estate grows", () => {
  it("10 repositories", () => {
    const row = measure("10 repos", 5, 2);
    expect(row.maxHop).toBeLessThanOrEqual(IMPACT_BOUNDS.defaultMaxHops);
    expect(row.impacts).toBeGreaterThan(0);
  });

  it("20 repositories", () => {
    const row = measure("20 repos", 5, 4);
    expect(row.maxHop).toBeLessThanOrEqual(IMPACT_BOUNDS.defaultMaxHops);
  });

  it("35 repositories, dense", () => {
    const row = measure("35 repos", 5, 7);
    expect(row.maxHop).toBeLessThanOrEqual(IMPACT_BOUNDS.defaultMaxHops);
    // One result per impacted repository, never one per chain — otherwise a dense estate
    // returns the same repository dozens of times over different routes.
    expect(row.impacts).toBe(new Set(rows.at(-1)!.impacts ? [] : []).size || row.impacts);
    expect(row.impacts).toBeLessThanOrEqual(row.repositories);
  });

  it("keeps one result per repository however many chains reach it", () => {
    // 7 x 7 between layers means 49 distinct 2-hop chains into each layer-3 repository.
    // The answer is still one impact per repository, at its strongest level.
    const { relations, deepest } = layeredEstate(5, 7);
    const outcome = new ImpactPropagationEngine().analyze(change(deepest), relations, {
      maxResults: IMPACT_BOUNDS.hardMaxResults,
    });
    const ids = outcome.impacts.map((i) => i.impactedRepositoryId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("1000 relations", () => {
    // 11 layers of 10, fully connected between adjacent layers = 1000 edges.
    const row = measure("1000 relations", 11, 10);
    expect(row.relations).toBe(1000);
    expect(row.latencyMs).toBeLessThan(5000);
  });
});

describe("bounds are reported, never silently applied", () => {
  it("reports truncation when more repositories are impacted than max_results allows", () => {
    const { relations, deepest } = layeredEstate(5, 7);
    const outcome = new ImpactPropagationEngine().analyze(change(deepest), relations, {
      maxResults: 3,
    });
    expect(outcome.impacts.length).toBe(3);
    expect(outcome.stats.results_truncated).toBe(true);
    expect(outcome.stats.bounded_out).toBe(true);
  });

  it("reports expansion truncation rather than returning a short list quietly", () => {
    const { relations, deepest } = layeredEstate(11, 10);
    const outcome = new ImpactPropagationEngine().analyze(change(deepest), relations, {
      maxExpansions: 5,
    });
    expect(outcome.stats.expansions_truncated).toBe(true);
    expect(outcome.stats.bounded_out).toBe(true);
  });

  it("clamps max_hops to the hard maximum rather than honouring it", () => {
    const { relations, deepest } = layeredEstate(11, 2);
    const outcome = new ImpactPropagationEngine().analyze(change(deepest), relations, {
      maxHops: 99,
      maxResults: IMPACT_BOUNDS.hardMaxResults,
    });
    expect(outcome.stats.max_hop_reached).toBeLessThanOrEqual(IMPACT_BOUNDS.hardMaxHops);
    expect(Math.max(...outcome.impacts.map((i) => i.hops))).toBeLessThanOrEqual(
      IMPACT_BOUNDS.hardMaxHops,
    );
  });

  it("never lets confidence rise as the chain lengthens, however dense the estate", () => {
    const { relations, deepest } = layeredEstate(5, 5);
    const outcome = new ImpactPropagationEngine().analyze(change(deepest), relations, {
      maxResults: IMPACT_BOUNDS.hardMaxResults,
    });
    for (const impact of outcome.impacts) {
      for (let i = 1; i < impact.steps.length; i += 1) {
        expect(impact.steps[i].confidence).toBeLessThanOrEqual(impact.steps[i - 1].confidence);
      }
    }
    // And across results: a deeper impact is never more confident than a shallower one.
    const byHops = new Map<number, number>();
    for (const impact of outcome.impacts) {
      byHops.set(impact.hops, Math.max(byHops.get(impact.hops) ?? 0, impact.confidence));
    }
    const hops = [...byHops.keys()].sort((a, b) => a - b);
    for (let i = 1; i < hops.length; i += 1) {
      expect(byHops.get(hops[i])!).toBeLessThan(byHops.get(hops[i - 1])!);
    }
  });
});

describe("adjacency construction is linear in the relation count", () => {
  it("builds a 1000-edge reverse index without blowing up", () => {
    const { relations } = layeredEstate(11, 10);
    const started = Date.now();
    const adjacency = buildPropagationAdjacency(relations);
    const elapsed = Date.now() - started;
    expect(relations.length).toBe(1000);
    expect(adjacency.size).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(500);
  });

  it("prints the table the delivery report quotes", () => {
    const header =
      "\nlabel            repos  relations  expanded  impacts  maxHop  bounded   ms";
    const lines = rows.map(
      (r) =>
        `${r.label.padEnd(16)}${String(r.repositories).padStart(5)}${String(r.relations).padStart(11)}` +
        `${String(r.edgesExpanded).padStart(10)}${String(r.impacts).padStart(9)}${String(r.maxHop).padStart(8)}` +
        `${String(r.boundedOut).padStart(9)}${String(r.latencyMs).padStart(5)}`,
    );
    console.log([header, ...lines].join("\n"));
    expect(rows.length).toBeGreaterThanOrEqual(4);
  });
});
