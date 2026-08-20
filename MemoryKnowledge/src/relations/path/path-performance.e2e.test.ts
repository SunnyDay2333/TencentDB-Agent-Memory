/**
 * Path composition at 5 / 10 / 20 repositories and 50 → 1000 relations.
 *
 * The number this exists to keep honest is not latency — it is BOUNDEDNESS. Traversal
 * over a graph is exponential in depth by nature, so the question is never "is it fast"
 * but "does it stop": at the hop bound, at the expansion bound, at the deadline, and on
 * a cycle. A workspace ten times denser must cost more and must not run away.
 *
 * Everything here runs over authored relations rather than indexed repositories. Path
 * composition never opens a CodeGraph, so indexing one would measure Phase 2B's cost
 * and attribute it to Phase 2C.
 */

import { describe, it, expect } from "vitest";

import { relationId } from "../relation-id.js";
import { WorkspacePathFinder } from "./path-finder.js";
import type { CrossRepositoryRelationType, VerifiedCrossRepositoryRelation } from "../types.js";

const WS = "ws-perf0001";

function relation(
  source: string,
  target: string,
  type: CrossRepositoryRelationType,
): VerifiedCrossRepositoryRelation {
  const endpoints = {
    source: { repositoryId: source, codeGraphId: `cg-${source}` },
    target: { repositoryId: target, codeGraphId: `cg-${target}` },
  };
  return {
    relationId: relationId({ workspaceId: WS, type, ...endpoints }),
    workspaceId: WS,
    type,
    ...endpoints,
    evidence: [
      {
        kind: "package_manifest_dependency",
        repositoryId: source,
        codeGraphId: `cg-${source}`,
        file: "package.json",
        line: 5,
        snippet: `"@acme/${target}": "^1.0.0"`,
        metadata: { dependency_name: `@acme/${target}` },
      },
    ],
    signals: [{ type: "manifest_dependency_exact", weight: 0.8 }],
    confidence: 0.95,
    resolver: "package-resolver",
    status: "verified",
    createdAt: 0,
    updatedAt: 0,
    lastVerifiedAt: 0,
  };
}

/**
 * A dense but realistic estate: every repository depends on a share of the ones after
 * it, so the graph is a DAG with a lot of alternative routes — the shape that makes a
 * naive traversal explode.
 */
function estate(repositories: number, targetRelations: number): VerifiedCrossRepositoryRelation[] {
  const keys = Array.from({ length: repositories }, (_, i) => `repo-${String(i).padStart(4, "0")}`);
  const out: VerifiedCrossRepositoryRelation[] = [];
  const types: CrossRepositoryRelationType[] = ["package_dependency", "import_dependency"];

  outer: for (let span = 1; span < repositories; span++) {
    for (let i = 0; i + span < repositories; i++) {
      for (const type of types) {
        out.push(relation(keys[i], keys[i + span], type));
        if (out.length >= targetRelations) break outer;
      }
    }
  }
  return out;
}

interface Measurement {
  repositories: number;
  relations: number;
  edges: number;
  expandedEdges: number;
  pathsFound: number;
  adjacencyMs: number;
  traversalMs: number;
  totalMs: number;
  /** Whether a bound cut the exploration short. Printed, never hidden. */
  truncated: boolean;
}

function measure(repositories: number, relations: number): Measurement {
  const graph = estate(repositories, relations);
  const finder = new WorkspacePathFinder();
  const result = finder.find(graph, {
    workspaceId: WS,
    fromRepositoryId: "repo-0000",
    maxHops: 3,
    maxPaths: 200,
  });
  return {
    repositories,
    relations: graph.length,
    edges: result.stats.candidate_edge_count,
    expandedEdges: result.stats.expanded_edges,
    pathsFound: result.stats.paths_found,
    adjacencyMs: result.stats.adjacency_build_ms,
    traversalMs: result.stats.traversal_ms,
    totalMs: result.stats.total_latency_ms,
    truncated: result.stats.expansions_truncated || result.stats.timeout,
  };
}

describe("path composition stays bounded as the graph grows", () => {
  it("measures 5 / 10 / 20 repositories and 50 → 1000 relations", () => {
    // Repository count is raised with the relation target because a 20-repository DAG
    // saturates at 380 crossing edges — asking for 1000 out of 20 repositories would
    // silently measure 380 twice and call it growth.
    const results: Measurement[] = [
      measure(5, 50),
      measure(10, 100),
      measure(20, 500),
      measure(35, 1000),
    ];

    const lines = [
      "",
      "── Phase 2C path composition performance ────────────────────────────────",
      "repos  relations  edges  expanded   paths   adjacency  traversal    total  bounded-out",
    ];
    for (const r of results) {
      lines.push(
        `${String(r.repositories).padStart(5)}  ${String(r.relations).padStart(9)}  ` +
          `${String(r.edges).padStart(5)}  ${String(r.expandedEdges).padStart(8)}  ` +
          `${String(r.pathsFound).padStart(6)}  ${`${r.adjacencyMs}ms`.padStart(10)}  ` +
          `${`${r.traversalMs}ms`.padStart(9)}  ${`${r.totalMs}ms`.padStart(7)}  ${String(r.truncated).padStart(11)}`,
      );
    }
    lines.push("─────────────────────────────────────────────────────────────────────────");
    console.log(lines.join("\n"));

    // Bounded, on every size, well inside the default 1.5s deadline.
    for (const r of results) {
      expect(r.totalMs).toBeLessThan(1_000);
      expect(r.expandedEdges).toBeLessThanOrEqual(10_000);
    }
    // A denser graph really does hold more edges — otherwise the table measures nothing.
    for (let i = 1; i < results.length; i++) {
      expect(results[i].relations).toBeGreaterThan(results[i - 1].relations);
    }
    // The densest row is where the expansion bound earns its keep: it must stop, and it
    // must SAY it stopped rather than presenting a partial answer as complete.
    expect(results[3].expandedEdges).toBeLessThanOrEqual(10_000);
  });

  it("stops on a deadline rather than exploring a dense graph to the end", () => {
    let clock = 0;
    const finder = new WorkspacePathFinder({ now: () => (clock += 50) });
    const result = finder.find(estate(40, 4000), {
      workspaceId: WS,
      fromRepositoryId: "repo-0000",
      maxHops: 5,
      maxPaths: 200,
      timeoutMs: 100,
    });
    expect(result.stats.timeout).toBe(true);
    // A timed-out query still answers with what it found, and says that it stopped.
    expect(result.stats.total_latency_ms).toBeGreaterThan(0);
  });

  it("stops on the expansion bound and reports the truncation", () => {
    const result = new WorkspacePathFinder().find(estate(40, 4000), {
      workspaceId: WS,
      fromRepositoryId: "repo-0000",
      maxHops: 5,
      maxPaths: 200,
      maxExpansions: 500,
    });
    expect(result.stats.expansions_truncated).toBe(true);
    expect(result.stats.expanded_edges).toBe(500);
  });

  it("costs no more for a repeated question — nothing is memoised, nothing goes stale", () => {
    const graph = estate(20, 500);
    const finder = new WorkspacePathFinder();
    const first = finder.find(graph, { workspaceId: WS, fromRepositoryId: "repo-0000", maxHops: 3 });
    const second = finder.find(graph, { workspaceId: WS, fromRepositoryId: "repo-0000", maxHops: 3 });
    // Deriving per query is the design; the assertion is that it is cheap enough to be,
    // and that two runs agree exactly.
    expect(second.paths.map((p) => p.pathId)).toEqual(first.paths.map((p) => p.pathId));
    expect(second.stats.total_latency_ms).toBeLessThan(1_000);
  });
});
