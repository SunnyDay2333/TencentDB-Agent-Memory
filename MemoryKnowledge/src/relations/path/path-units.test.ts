/**
 * Unit tests for the rules that decide what a path MEANS.
 *
 * Separate from the acceptance run for the same reason Phase 2B split them: acceptance
 * proves the pipeline reaches the right answer on a designed system, and these prove
 * each rule is the rule we meant — especially the ones whose whole job is to refuse.
 */

import { describe, it, expect } from "vitest";

import {
  baseSemantic,
  composeRelations,
  compositionMatrix,
  meetSemantic,
  COMPOSITION_RULES,
} from "./composition.js";
import { evaluateEndpointCompatibility } from "./endpoint-compatibility.js";
import { buildAdjacency, PATH_BOUNDS, WorkspacePathFinder } from "./path-finder.js";
import { logicalEdgeKey, workspacePathId, isWorkspacePathId } from "./path-id.js";
import { comparePaths, semanticSpecificity } from "./path-ranking.js";
import { MULTI_HOP_REQUEST_FLOW_IMPLEMENTED, type VerifiedWorkspacePath } from "./types.js";
import type {
  CrossRepositoryRelationType,
  RelationEndpoint,
  RelationEvidence,
  VerifiedCrossRepositoryRelation,
} from "../types.js";

// ═══════════════════════════════════════════════════════════════════════
//  Builders
// ═══════════════════════════════════════════════════════════════════════

const WS = "ws-unit";

function endpoint(
  repositoryId: string,
  extra: Partial<RelationEndpoint> = {},
): RelationEndpoint {
  return { repositoryId, codeGraphId: `cg-${repositoryId}`, ...extra };
}

let seq = 0;

function relation(
  type: CrossRepositoryRelationType,
  source: RelationEndpoint,
  target: RelationEndpoint,
  opts: { confidence?: number; evidence?: RelationEvidence[]; relationId?: string } = {},
): VerifiedCrossRepositoryRelation {
  seq++;
  return {
    relationId: opts.relationId ?? `rel-${String(seq).padStart(16, "0")}`,
    workspaceId: WS,
    type,
    source,
    target,
    evidence: opts.evidence ?? [
      {
        kind: type === "package_dependency" ? "package_manifest_dependency" : "import_statement",
        repositoryId: source.repositoryId,
        codeGraphId: source.codeGraphId,
        file: source.file ?? "package.json",
        line: 3,
        snippet: "…",
        metadata: { dependency_name: "@acme/x", package_name: "@acme/x" },
      },
    ],
    confidence: opts.confidence ?? 0.95,
    signals: [],
    resolver: `${type}-resolver`,
    status: "verified",
    createdAt: 0,
    updatedAt: 0,
    lastVerifiedAt: 0,
  };
}

const pkgEdge = (from: string, to: string, confidence = 0.95) =>
  relation("package_dependency", endpoint(from), endpoint(to), { confidence });

const importEdge = (
  from: string,
  to: string,
  opts: { sourceFile?: string; targetFile?: string; targetSymbol?: string; confidence?: number } = {},
) =>
  relation(
    "import_dependency",
    endpoint(from, { file: opts.sourceFile ?? "src/index.js", line: 2 }),
    endpoint(to, {
      ...(opts.targetFile !== undefined ? { file: opts.targetFile } : {}),
      ...(opts.targetSymbol !== undefined ? { symbol: opts.targetSymbol } : {}),
    }),
    { confidence: opts.confidence ?? 0.9 },
  );

const httpEdge = (
  from: string,
  to: string,
  opts: { sourceFile?: string; sourceSymbol?: string; targetFile?: string; route?: string; confidence?: number } = {},
) =>
  relation(
    "http_call",
    endpoint(from, {
      file: opts.sourceFile ?? "src/client.js",
      line: 10,
      ...(opts.sourceSymbol !== undefined ? { symbol: opts.sourceSymbol } : {}),
    }),
    endpoint(to, {
      file: opts.targetFile ?? "src/routes.js",
      line: 4,
      symbol: opts.route ?? "GET /users/:id",
      qualifiedName: opts.route ?? "GET /users/:id",
    }),
    { confidence: opts.confidence ?? 0.9 },
  );

function find(relations: VerifiedCrossRepositoryRelation[], query: Record<string, unknown>) {
  return new WorkspacePathFinder().find(relations, {
    workspaceId: WS,
    fromRepositoryId: "A",
    ...query,
  } as never);
}

// ═══════════════════════════════════════════════════════════════════════
//  The lattice
// ═══════════════════════════════════════════════════════════════════════

describe("semantic lattice", () => {
  it("gives each relation type the meaning its own evidence supports", () => {
    expect(baseSemantic("package_dependency")).toBe("static_dependency");
    expect(baseSemantic("import_dependency")).toBe("static_dependency");
    // The ONLY type that means a request. One edge, not two — see the composition tests.
    expect(baseSemantic("http_call")).toBe("request_flow");
    // Modelled but not discovered: nothing is claimed for it.
    expect(baseSemantic("rpc_call")).toBe("graph_connectivity");
  });

  it("meets two different meanings down to connectivity, never up", () => {
    expect(meetSemantic("static_dependency", "static_dependency")).toBe("static_dependency");
    expect(meetSemantic("request_flow", "request_flow")).toBe("request_flow");
    expect(meetSemantic("static_dependency", "request_flow")).toBe("graph_connectivity");
    expect(meetSemantic("static_dependency", "graph_connectivity")).toBe("graph_connectivity");
  });

  it("is commutative, so the fold cannot depend on traversal order", () => {
    const all = ["graph_connectivity", "static_dependency", "request_flow"] as const;
    for (const a of all) {
      for (const b of all) {
        expect(meetSemantic(a, b)).toBe(meetSemantic(b, a));
      }
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  The composition matrix
// ═══════════════════════════════════════════════════════════════════════

describe("composition matrix", () => {
  it("states every ordered pair of the three discovered types", () => {
    const matrix = compositionMatrix();
    expect(matrix).toHaveLength(9);
    const keys = matrix.map((m) => `${m.left}>${m.right}`);
    expect(new Set(keys).size).toBe(9);
  });

  it("allows static ∘ static as a static dependency and nothing else as one", () => {
    const matrix = compositionMatrix();
    const staticPairs = matrix.filter((m) => m.semantic === "static_dependency");
    expect(staticPairs.map((m) => `${m.left}>${m.right}`).sort()).toEqual([
      "import_dependency>import_dependency",
      "import_dependency>package_dependency",
      "package_dependency>import_dependency",
      "package_dependency>package_dependency",
    ]);
  });

  it("never produces request_flow from a composition, at any endpoint strength", () => {
    expect(MULTI_HOP_REQUEST_FLOW_IMPLEMENTED).toBe(false);
    for (const entry of compositionMatrix()) {
      expect(entry.semantic).not.toBe("request_flow");
    }
  });

  it("prices package ∘ package at 1.0 and every mixed join below it", () => {
    const by = new Map(compositionMatrix().map((m) => [`${m.left}>${m.right}`, m]));
    expect(by.get("package_dependency>package_dependency")!.baseFactor).toBe(1);
    expect(by.get("import_dependency>import_dependency")!.baseFactor).toBe(0.95);
    expect(by.get("package_dependency>http_call")!.baseFactor).toBe(0.7);
    expect(by.get("http_call>package_dependency")!.baseFactor).toBe(0.7);
    expect(by.get("http_call>http_call")!.baseFactor).toBe(0.6);
  });

  it("ends with a rule that matches everything, so no pair falls through", () => {
    const last = COMPOSITION_RULES[COMPOSITION_RULES.length - 1];
    expect(last.matches(pkgEdge("A", "B"), httpEdge("B", "C"))).toBe(true);
  });
});

describe("the forbidden joins", () => {
  it("refuses to call package ∘ http a request flow OR a static dependency", () => {
    const result = composeRelations(pkgEdge("A", "B"), httpEdge("B", "C"));
    expect(result.allowed).toBe(true);
    expect(result.semantic).toBe("graph_connectivity");
    expect(result.warnings).toContain("mixed_static_and_runtime");
  });

  it("refuses to call http ∘ http a request flow even when both ends name one file", () => {
    const left = httpEdge("A", "B", { targetFile: "src/server.js" });
    const right = httpEdge("B", "C", { sourceFile: "src/server.js" });
    const result = composeRelations(left, right);
    // Co-location in one module is not control flow: a module can serve GET /a and,
    // from an unrelated function, call C.
    expect(result.compatibility.strength).toBe("file");
    expect(result.semantic).toBe("graph_connectivity");
  });

  it("refuses a join between edges that do not even meet at a repository", () => {
    const result = composeRelations(pkgEdge("A", "B"), pkgEdge("X", "C"));
    expect(result.allowed).toBe(false);
    expect(result.confidenceMultiplier).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  Endpoint compatibility
// ═══════════════════════════════════════════════════════════════════════

describe("endpoint compatibility", () => {
  it("treats repository identity as necessary, not sufficient", () => {
    const c = evaluateEndpointCompatibility(pkgEdge("A", "B"), pkgEdge("B", "C"));
    expect(c.compatible).toBe(true);
    // package_dependency can never name a file, so nothing finer was checkable — and
    // that is not held against it.
    expect(c.strength).toBe("repository");
    expect(c.finerCheckUnavailable).toBe(true);
    expect(c.filesDiffered).toBe(false);
  });

  it("reports a file-level link when both edges meet in one module", () => {
    const left = importEdge("A", "B", { targetFile: "src/api.js", targetSymbol: "callC" });
    const right = importEdge("B", "C", { sourceFile: "src/api.js" });
    const c = evaluateEndpointCompatibility(left, right);
    expect(c.strength).toBe("file");
    expect(c.reason).toContain("src/api.js");
  });

  it("records that the files DIFFERED — the same-repository bridge trap", () => {
    const left = importEdge("A", "B", { targetFile: "src/symbolX.js", targetSymbol: "symbolX" });
    const right = importEdge("B", "C", { sourceFile: "src/file2.js" });
    const c = evaluateEndpointCompatibility(left, right);
    expect(c.strength).toBe("repository");
    expect(c.filesDiffered).toBe(true);
    expect(c.finerCheckUnavailable).toBe(false);
    expect(c.reason).toContain("src/symbolX.js");
    expect(c.reason).toContain("src/file2.js");
  });

  it("never compares a route label against a code symbol", () => {
    // http_call's TARGET symbol is `GET /users/:id`, a route label. If a client call in
    // C happened to sit in a function the graph also called `GET /users/:id`, a generic
    // symbol comparison would return a symbol-level link for no reason at all.
    const left = httpEdge("A", "B", { route: "GET /users/:id", targetFile: "src/routes.js" });
    const right = httpEdge("B", "C", { sourceSymbol: "GET /users/:id", sourceFile: "src/other.js" });
    const c = evaluateEndpointCompatibility(left, right);
    expect(c.strength).not.toBe("symbol");
  });

  it("finds the one symbol-level link that IS real: import → http", () => {
    const left = importEdge("A", "B", { targetFile: "src/api.js", targetSymbol: "fetchOrders" });
    const right = httpEdge("B", "C", { sourceFile: "src/api.js", sourceSymbol: "fetchOrders" });
    const c = evaluateEndpointCompatibility(left, right);
    expect(c.strength).toBe("symbol");
    // …and it STILL does not license a request flow.
    expect(composeRelations(left, right).semantic).toBe("graph_connectivity");
  });

  it("will not compare files across two code graphs of one repository", () => {
    const left = relation(
      "import_dependency",
      endpoint("A", { file: "a.js" }),
      { repositoryId: "B", codeGraphId: "cg-B-one", file: "src/api.js" },
    );
    const right = relation(
      "import_dependency",
      { repositoryId: "B", codeGraphId: "cg-B-two", file: "src/api.js" },
      endpoint("C"),
    );
    const c = evaluateEndpointCompatibility(left, right);
    expect(c.compatible).toBe(true);
    expect(c.strength).toBe("repository");
    expect(c.reason).toContain("different code graphs");
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  Adjacency
// ═══════════════════════════════════════════════════════════════════════

describe("adjacency", () => {
  it("collapses parallel relations into one edge and keeps every id", () => {
    const relations = [
      importEdge("A", "B", { sourceFile: "src/one.js", confidence: 0.75 }),
      importEdge("A", "B", { sourceFile: "src/two.js", confidence: 0.9 }),
      importEdge("A", "B", { sourceFile: "src/three.js", confidence: 0.85 }),
    ];
    const adjacency = buildAdjacency(relations);
    expect(adjacency.edgeCount).toBe(1);
    expect(adjacency.collapsed).toBe(2);
    const edge = adjacency.bySource.get("A")![0];
    // Highest confidence represents the group.
    expect(edge.representative.confidence).toBe(0.9);
    expect(edge.relationIds).toHaveLength(3);
  });

  it("keeps two types between the same pair as two separate edges", () => {
    const adjacency = buildAdjacency([pkgEdge("A", "B"), importEdge("A", "B")]);
    expect(adjacency.edgeCount).toBe(2);
  });

  it("drops a self-edge rather than admitting a zero-length cycle", () => {
    const adjacency = buildAdjacency([pkgEdge("A", "A")]);
    expect(adjacency.edgeCount).toBe(0);
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  Traversal
// ═══════════════════════════════════════════════════════════════════════

describe("traversal", () => {
  it("composes a two-hop package chain into a static dependency path", () => {
    const result = find([pkgEdge("A", "B"), pkgEdge("B", "C")], { toRepositoryId: "C" });
    expect(result.found).toBe(true);
    expect(result.paths).toHaveLength(1);
    const [path] = result.paths;
    expect(path.hops).toBe(2);
    expect(path.semantic).toBe("static_dependency");
    expect(path.granularity).toBe("repository");
    expect(path.warnings).toContain("repository_granularity");
    expect(path.joins).toHaveLength(1);
    expect(path.joins[0].rule).toBe("static∘static");
  });

  it("composes a three-hop static chain and keeps every edge's evidence", () => {
    const result = find([pkgEdge("A", "B"), importEdge("B", "C"), pkgEdge("C", "D")], {
      toRepositoryId: "D",
    });
    const [path] = result.paths;
    expect(path.hops).toBe(3);
    expect(path.semantic).toBe("static_dependency");
    expect(path.edges).toHaveLength(3);
    expect(path.evidenceCount).toBe(3);
    for (const edge of path.edges) expect(edge.evidence.length).toBeGreaterThan(0);
    expect(path.explanation).toHaveLength(4);
  });

  it("downgrades a mixed static/http chain to connectivity", () => {
    const result = find([pkgEdge("A", "B"), httpEdge("B", "C")], { toRepositoryId: "C" });
    const [path] = result.paths;
    expect(path.semantic).toBe("graph_connectivity");
    expect(path.warnings).toContain("graph_connectivity_only");
    expect(path.warnings).toContain("mixed_static_and_runtime");
    expect(path.warnings).toContain("http_edge_partial_coverage");
    expect(path.explanation[path.explanation.length - 1]).toContain("No stronger meaning is claimed");
  });

  it("labels a single http edge request_flow and a chain of two connectivity", () => {
    const one = find([httpEdge("A", "B")], { toRepositoryId: "B" });
    expect(one.paths[0].semantic).toBe("request_flow");
    expect(one.paths[0].hops).toBe(1);

    const two = find([httpEdge("A", "B"), httpEdge("B", "C")], { toRepositoryId: "C" });
    expect(two.paths[0].semantic).toBe("graph_connectivity");
  });

  it("returns found:false rather than an empty claim when nothing connects", () => {
    const result = find([pkgEdge("A", "B"), pkgEdge("X", "Y")], { toRepositoryId: "Y" });
    expect(result.found).toBe(false);
    expect(result.paths).toEqual([]);
    // The traversal ran — this is "no path", not "no graph".
    expect(result.stats.candidate_edge_count).toBe(2);
  });

  it("expands from a source when no target is named", () => {
    const result = find([pkgEdge("A", "B"), pkgEdge("B", "C"), pkgEdge("C", "D")], {
      maxHops: 3,
    });
    expect(result.paths.map((p) => p.target.repositoryId).sort()).toEqual(["B", "C", "D"]);
    expect(result.stats.max_hops_used).toBe(3);
  });

  it("filters by relation type before it builds the graph", () => {
    const relations = [pkgEdge("A", "B"), importEdge("B", "C"), pkgEdge("B", "C")];
    const result = find(relations, {
      toRepositoryId: "C",
      relationTypes: ["package_dependency"],
    });
    expect(result.stats.filtered_relation_count).toBe(2);
    expect(result.paths).toHaveLength(1);
    expect(result.paths[0].edges.every((e) => e.relationType === "package_dependency")).toBe(true);
  });
});

describe("cycles", () => {
  const CYCLE = [pkgEdge("A", "B"), pkgEdge("B", "C"), pkgEdge("C", "A")];

  it("terminates on a cycle and still answers the question", () => {
    const result = find(CYCLE, { toRepositoryId: "C", maxHops: 5 });
    expect(result.found).toBe(true);
    expect(result.paths).toHaveLength(1);
    expect(result.paths[0].hops).toBe(2);
    expect(result.stats.cycles_skipped).toBeGreaterThan(0);
    expect(result.stats.timeout).toBe(false);
  });

  it("never revisits a repository, so A→B→A→B cannot be built", () => {
    const result = find(CYCLE, { maxHops: 5 });
    for (const path of result.paths) {
      const repositories = [
        path.edges[0].source.repositoryId,
        ...path.edges.map((e) => e.target.repositoryId),
      ];
      expect(new Set(repositories).size).toBe(repositories.length);
    }
  });

  it("bounds an expansion over a cycle to the reachable set", () => {
    const result = find(CYCLE, { maxHops: 5 });
    expect(result.paths.map((p) => p.target.repositoryId).sort()).toEqual(["B", "C"]);
  });
});

describe("bounds", () => {
  it("clamps max_hops to the server-side hard maximum", () => {
    const result = find([pkgEdge("A", "B")], { maxHops: 99 });
    expect(result.stats.max_hops_requested).toBe(PATH_BOUNDS.hardMaxHops);
  });

  it("defaults to three hops, so a four-hop chain is not returned unasked", () => {
    const chain = [pkgEdge("A", "B"), pkgEdge("B", "C"), pkgEdge("C", "D"), pkgEdge("D", "E")];
    const capped = find(chain, { toRepositoryId: "E" });
    expect(capped.found).toBe(false);
    const asked = find(chain, { toRepositoryId: "E", maxHops: 4 });
    expect(asked.found).toBe(true);
  });

  it("returns the BEST max_paths, not the first ones the walk happened to build", () => {
    // One hub with 40 leaves, all one hop away. The strongest three are deliberately
    // last in traversal order (adjacency sorts by target id), so a first-N
    // implementation would miss every one of them.
    const relations = Array.from({ length: 40 }, (_, i) =>
      pkgEdge("A", `L${String(i).padStart(2, "0")}`, i >= 37 ? 1.0 : 0.8),
    );
    const result = find(relations, { maxPaths: 5 });
    expect(result.paths).toHaveLength(5);
    expect(result.stats.paths_found).toBe(40);
    expect(result.stats.paths_truncated).toBe(true);
    expect(result.paths.slice(0, 3).map((p) => p.target.repositoryId).sort()).toEqual([
      "L37",
      "L38",
      "L39",
    ]);
  });

  it("stops at max_expansions rather than walking a wide graph forever", () => {
    const relations: VerifiedCrossRepositoryRelation[] = [];
    for (let i = 0; i < 30; i++) {
      relations.push(pkgEdge("A", `B${i}`));
      for (let j = 0; j < 30; j++) relations.push(pkgEdge(`B${i}`, `C${j}`));
    }
    const result = find(relations, { maxExpansions: 50, maxPaths: 200 });
    expect(result.stats.expansions_truncated).toBe(true);
    expect(result.stats.expanded_edges).toBe(50);
  });

  it("reports a timeout instead of running past its deadline", () => {
    let clock = 0;
    // Every consultation of the clock jumps a second, so the deadline is crossed as
    // soon as the traversal checks.
    const finder = new WorkspacePathFinder({ now: () => (clock += 1000) });
    const relations: VerifiedCrossRepositoryRelation[] = [];
    for (let i = 0; i < 60; i++) {
      relations.push(pkgEdge("A", `B${i}`));
      for (let j = 0; j < 60; j++) relations.push(pkgEdge(`B${i}`, `C${j}`));
    }
    const result = finder.find(relations, {
      workspaceId: WS,
      fromRepositoryId: "A",
      maxPaths: 200,
      timeoutMs: 1,
    });
    expect(result.stats.timeout).toBe(true);
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  Confidence
// ═══════════════════════════════════════════════════════════════════════

describe("path confidence", () => {
  it("never exceeds the weakest edge", () => {
    const result = find([pkgEdge("A", "B", 1.0), pkgEdge("B", "C", 0.8)], { toRepositoryId: "C" });
    const [path] = result.paths;
    expect(path.confidence).toBeLessThanOrEqual(0.8);
    expect(path.confidenceBasis.minEdgeConfidence).toBe(0.8);
  });

  it("falls, never rises, as hops are added", () => {
    const chain = [pkgEdge("A", "B", 0.9), importEdge("B", "C", { confidence: 0.9 }), importEdge("C", "D", { confidence: 0.9 })];
    const result = find(chain, { maxHops: 3 });
    const byTarget = new Map(result.paths.map((p) => [p.target.repositoryId, p]));
    const one = byTarget.get("B")!.confidence;
    const two = byTarget.get("C")!.confidence;
    const three = byTarget.get("D")!.confidence;
    expect(two).toBeLessThanOrEqual(one);
    expect(three).toBeLessThanOrEqual(two);
  });

  it("is reproducible by hand from the basis it publishes", () => {
    const result = find([pkgEdge("A", "B", 0.9), httpEdge("B", "C", { confidence: 0.95 })], {
      toRepositoryId: "C",
    });
    const [path] = result.paths;
    const { minEdgeConfidence, compositionFactor } = path.confidenceBasis;
    expect(minEdgeConfidence).toBe(0.9);
    expect(compositionFactor).toBe(0.7);
    expect(path.confidence).toBe(Math.round(0.9 * 0.7 * 100) / 100);
  });

  it("charges the same-repository bridge but not an unresolvable endpoint", () => {
    const bridged = find(
      [
        importEdge("A", "B", { targetFile: "src/x.js", targetSymbol: "x" }),
        importEdge("B", "C", { sourceFile: "src/y.js" }),
      ],
      { toRepositoryId: "C" },
    ).paths[0];
    const unknown = find(
      [importEdge("A", "B"), importEdge("B", "C")],
      { toRepositoryId: "C" },
    ).paths[0];
    expect(bridged.confidenceBasis.compositionFactor).toBeLessThan(
      unknown.confidenceBasis.compositionFactor,
    );
    expect(bridged.warnings).toContain("join_files_differ");
    expect(unknown.warnings).toContain("join_repository_level_only");
  });

  it("prunes a branch that has already fallen below the floor", () => {
    const result = find([pkgEdge("A", "B", 0.8), httpEdge("B", "C"), pkgEdge("C", "D")], {
      minConfidence: 0.7,
      maxHops: 3,
    });
    expect(result.stats.min_confidence_prunes).toBeGreaterThan(0);
    for (const path of result.paths) expect(path.confidence).toBeGreaterThanOrEqual(0.7);
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  Granularity, identity, ranking
// ═══════════════════════════════════════════════════════════════════════

describe("granularity", () => {
  it("is repository for every composed path, whatever the edges knew", () => {
    const result = find(
      [
        importEdge("A", "B", { targetFile: "src/api.js", targetSymbol: "callC" }),
        importEdge("B", "C", { sourceFile: "src/api.js" }),
      ],
      { toRepositoryId: "C" },
    );
    const [path] = result.paths;
    expect(path.granularity).toBe("repository");
    // …and the path's own endpoints carry no symbol or file, so nothing in the payload
    // reads as a symbol-level claim.
    expect(path.source.symbol).toBeUndefined();
    expect(path.source.file).toBeUndefined();
    expect(path.target.symbol).toBeUndefined();
  });

  it("keeps a single edge's own granularity, and never calls a route label a symbol", () => {
    expect(find([importEdge("A", "B", { targetSymbol: "verify" })], { toRepositoryId: "B" }).paths[0].granularity).toBe("symbol");
    expect(find([importEdge("A", "B")], { toRepositoryId: "B" }).paths[0].granularity).toBe("file");
    expect(find([pkgEdge("A", "B")], { toRepositoryId: "B" }).paths[0].granularity).toBe("repository");
    expect(find([httpEdge("A", "B")], { toRepositoryId: "B" }).paths[0].granularity).toBe("file");
  });
});

describe("path identity", () => {
  it("survives relation ids churning under it", () => {
    const before = find([pkgEdge("A", "B"), pkgEdge("B", "C")], { toRepositoryId: "C" }).paths[0];
    // Same dependencies, brand-new relation ids — what happens when a CodeGraph asset is
    // recreated rather than synced.
    const after = find(
      [
        relation("package_dependency", endpoint("A"), endpoint("B"), { relationId: "rel-ffffffffffffffff" }),
        relation("package_dependency", endpoint("B"), endpoint("C"), { relationId: "rel-eeeeeeeeeeeeeeee" }),
      ],
      { toRepositoryId: "C" },
    ).paths[0];
    expect(after.pathId).toBe(before.pathId);
    expect(isWorkspacePathId(after.pathId)).toBe(true);
  });

  it("changes when the chain, the type or the meaning changes", () => {
    const viaPackage = find([pkgEdge("A", "B"), pkgEdge("B", "C")], { toRepositoryId: "C" }).paths[0];
    const viaImport = find([importEdge("A", "B"), importEdge("B", "C")], { toRepositoryId: "C" }).paths[0];
    const viaOther = find([pkgEdge("A", "X"), pkgEdge("X", "C")], { toRepositoryId: "C" }).paths[0];
    expect(new Set([viaPackage.pathId, viaImport.pathId, viaOther.pathId]).size).toBe(3);

    expect(
      workspacePathId({ workspaceId: WS, semantic: "static_dependency", edges: [] }),
    ).not.toBe(workspacePathId({ workspaceId: WS, semantic: "graph_connectivity", edges: [] }));
  });

  it("is workspace-scoped, so two workspaces never share a path id", () => {
    const edges = [{ sourceRepositoryId: "A", targetRepositoryId: "B", relationType: "package_dependency" as const }];
    expect(workspacePathId({ workspaceId: "ws-1", semantic: "static_dependency", edges })).not.toBe(
      workspacePathId({ workspaceId: "ws-2", semantic: "static_dependency", edges }),
    );
  });

  it("names an edge at the granularity a path speaks at", () => {
    expect(
      logicalEdgeKey({ sourceRepositoryId: "A", targetRepositoryId: "B", relationType: "http_call" }),
    ).toBe("A>B:http_call");
  });
});

describe("ranking", () => {
  it("puts a meaning above a mere connection", () => {
    expect(semanticSpecificity("static_dependency")).toBe(1);
    expect(semanticSpecificity("request_flow")).toBe(1);
    expect(semanticSpecificity("graph_connectivity")).toBe(0);
  });

  it("orders semantic first, then confidence, then hops", () => {
    const path = (over: Partial<VerifiedWorkspacePath>): VerifiedWorkspacePath =>
      ({
        pathId: "wpath-0000000000000000",
        semantic: "static_dependency",
        confidence: 0.9,
        hops: 2,
        evidenceCount: 2,
        ...over,
      }) as VerifiedWorkspacePath;

    expect(comparePaths(path({}), path({ semantic: "graph_connectivity" }))).toBeLessThan(0);
    expect(comparePaths(path({ confidence: 0.95 }), path({}))).toBeLessThan(0);
    expect(comparePaths(path({ hops: 1 }), path({}))).toBeLessThan(0);
    expect(comparePaths(path({ evidenceCount: 5 }), path({}))).toBeLessThan(0);
  });

  it("ranks the strongest chain first on a real graph", () => {
    const result = find(
      [pkgEdge("A", "B"), pkgEdge("B", "C"), httpEdge("A", "X"), httpEdge("X", "C")],
      { toRepositoryId: "C", maxHops: 3 },
    );
    expect(result.paths[0].semantic).toBe("static_dependency");
    expect(result.paths[result.paths.length - 1].semantic).toBe("graph_connectivity");
  });
});
