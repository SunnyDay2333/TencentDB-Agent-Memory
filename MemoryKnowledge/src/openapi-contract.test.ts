/**
 * The OpenAPI spec is served at `/openapi.json` and rendered by Swagger UI, so it is
 * the contract operators and integrators read. These tests keep it from drifting away
 * from the routes that actually exist.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { load } from "js-yaml";

interface OpenApiDoc {
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, any> };
  tags: Array<{ name: string }>;
  info: { description: string };
}

let doc: OpenApiDoc;

beforeAll(() => {
  const specPath = join(dirname(fileURLToPath(import.meta.url)), "..", "openapi.yaml");
  doc = load(readFileSync(specPath, "utf-8")) as OpenApiDoc;
});

const WORKSPACE_PATHS = [
  "/workspace/create",
  "/workspace/get",
  "/workspace/list",
  "/workspace/update",
  "/workspace/delete",
  "/workspace/repository/create",
  "/workspace/repository/get",
  "/workspace/repository/list",
  "/workspace/repository/update",
  "/workspace/repository/delete",
  "/workspace/repository/profile/refresh",
  "/workspace/repository/bind",
  "/workspace/repository/unbind",
  "/workspace/asset/bind",
  "/workspace/asset/unbind",
  "/workspace/wiki/search",
  "/workspace/code/search",
  "/workspace/code/callers",
  "/workspace/code/callees",
  "/workspace/relations/rebuild",
  "/workspace/relations/search",
  "/workspace/relations/graph",
  "/workspace/relations/paths",
  "/workspace/relations/paths/bounds",
  "/workspace/impact/analyze",
  "/workspace/impact/bounds",
];

describe("openapi.yaml documents the cross-repository surface", () => {
  it("is parseable and keeps the pre-existing wiki/code-graph paths", () => {
    expect(doc.paths["/wiki/search"]).toBeDefined();
    expect(doc.paths["/wiki/create"]).toBeDefined();
    expect(doc.paths["/code-graph/search"]).toBeDefined();
  });

  it("documents all 26 workspace endpoints as POST", () => {
    for (const path of WORKSPACE_PATHS) {
      expect(doc.paths[path], `missing ${path}`).toBeDefined();
      expect(doc.paths[path].post, `${path} should be POST`).toBeDefined();
    }
    const documented = Object.keys(doc.paths).filter((p) => p.startsWith("/workspace"));
    expect(documented.sort()).toEqual([...WORKSPACE_PATHS].sort());
  });

  it("documents the Agent self-discovery endpoints with a ws- example", () => {
    expect(doc.paths["/tools/list"]?.post).toBeDefined();
    expect(doc.paths["/tools/call"]?.post).toBeDefined();

    const spec = JSON.stringify(doc.paths["/tools/call"]);
    expect(spec).toContain("search_wikis");
    expect(spec).toContain("list_repositories");
    expect(spec).toContain("ws-");
  });

  it("registers the new tags", () => {
    const names = doc.tags.map((t) => t.name);
    expect(names).toContain("Workspace");
    expect(names).toContain("Tools");
  });

  it("defines the evidence and stats schemas the search returns", () => {
    const s = doc.components.schemas;
    expect(s.KnowledgeEvidence).toBeDefined();
    expect(s.WorkspaceSearchResponse).toBeDefined();
    expect(s.WorkspaceSearchStats).toBeDefined();
    expect(s.WorkspaceDetail).toBeDefined();
    expect(s.WorkspaceRepositoryDetail).toBeDefined();

    // Every evidence field the design mandates must be described.
    for (const field of [
      "repository_id", "repository_name", "source_type", "asset_id", "title",
      "location", "snippet", "repository_score", "local_rank", "raw_score",
      "rerank_score", "ranking_score", "ranking_source", "metadata",
    ]) {
      expect(s.KnowledgeEvidence.properties[field], `evidence.${field}`).toBeDefined();
    }
    // The retired RRF field must not be documented anywhere in the spec.
    expect(s.KnowledgeEvidence.properties.fusion_score).toBeUndefined();
    expect(s.KnowledgeEvidence.properties.source_type.enum).toEqual(["wiki", "code_graph"]);
    expect(s.KnowledgeEvidence.properties.ranking_source.enum).toEqual(["llm", "fallback"]);
  });

  it("documents the disambiguated statistics fields", () => {
    const props = doc.components.schemas.WorkspaceSearchStats.properties;
    for (const field of [
      "workspace_repository_count", "repository_candidate_count", "selected_repository_count",
      "wiki_binding_count", "unique_wiki_count", "searched_wiki_count", "failed_wiki_count",
      "attribution_failure_count", "candidate_count", "reranked_candidate_count",
      "returned_count", "partial", "routing_fallback", "retrieval_mode", "ranking_source",
    ]) {
      expect(props[field], `stats.${field}`).toBeDefined();
      expect(props[field].description ?? "", `stats.${field} needs a description`).not.toBe("");
    }
    // Latency fields are self-describing but must all be present.
    for (const field of [
      "routing_latency_ms", "retrieval_latency_ms", "rerank_latency_ms", "total_latency_ms",
    ]) {
      expect(props[field], `stats.${field}`).toBeDefined();
    }
    // The ambiguous prototype alias is gone, not deprecated-but-kept.
    expect(props.wiki_count).toBeUndefined();
    expect(props.repository_count).toBeUndefined();
  });

  it("documents the debug block as opt-in", () => {
    const debug = doc.components.schemas.WorkspaceSearchDebug;
    expect(debug).toBeDefined();
    expect(debug.properties.selected_repositories).toBeDefined();
    expect(doc.components.schemas.WorkspaceSearchResponse.properties.debug).toBeDefined();
    expect(doc.components.schemas.WorkspaceSearchRequest.properties.debug).toBeDefined();
  });

  it("keeps retrieval infrastructure knobs marked internal", () => {
    const props = doc.components.schemas.WorkspaceSearchRequest.properties;
    for (const field of ["repository_limit", "per_wiki_limit", "retrieval_mode"]) {
      expect(props[field].description, field).toMatch(/INTERNAL/);
    }
    // `concurrency` is server configuration and must not be a request field at all.
    expect(props.concurrency).toBeUndefined();
  });

  it("pins visibility to the closed enum", () => {
    expect(doc.components.schemas.AssetVisibility.enum).toEqual(
      ["private", "team", "restricted", "agent", "task"],
    );
  });

  it("documents the Workspace service_url / status / type asset fields", () => {
    const props = doc.components.schemas.WorkspaceDetail.properties;
    expect(props.service_url).toBeDefined();
    expect(props.status.enum).toEqual(["ready"]);
    expect(props.type.enum).toEqual(["workspace"]);
    expect(props.summary).toBeDefined();
  });

  it("explains routing, the score fields and the id namespaces in the description", () => {
    const description = doc.info.description;
    expect(description).toContain("RepositoryRetriever");
    expect(description).toContain("routing_fallback");
    expect(description).toContain("ranking_source");
    expect(description).toContain("`ws-`");
    expect(description).toContain("`repo-`");
    // The retired scheme is called out as removed, and never presented as current.
    expect(description).toContain("There is no `fusion_score`");
  });

  it("describes the search operation as routed, with no trace of the retired fusion", () => {
    // `info.description` being right is not enough: the operation a reader actually
    // lands on carries its own summary and description, and those drifted once already.
    const op = doc.paths["/workspace/wiki/search"].post as { summary: string; description: string };
    const text = `${op.summary}\n${op.description}`;
    expect(text).toMatch(/RepositoryRetriever|routing|routed/i);
    expect(text).toContain("retrieval_mode");
    expect(text).toContain("ranking_source");
    expect(text).toContain("routing_fallback");
    // The deleted algorithm must not be presented as how this endpoint works.
    expect(text).not.toMatch(/RRF/);
    expect(text).not.toMatch(/Reciprocal Rank/i);
    expect(text).not.toMatch(/fuse|fused|fusion/i);
    expect(text).not.toMatch(/k = 60/);
  });

  it("no operation anywhere still advertises the retired fusion", () => {
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(item as Record<string, unknown>)) {
        if (!op || typeof op !== "object") continue;
        const { summary = "", description = "" } = op as { summary?: string; description?: string };
        expect(`${summary} ${description}`, `${method.toUpperCase()} ${path}`).not.toMatch(/RRF|fusion_score/);
      }
    }
  });

  it("never presents cross-repository CodeGraph reasoning as available", () => {
    // A naive substring test would flag the DENIALS as claims, so check for affirmative
    // phrasing instead: the spec may say a capability does not exist, never that it does.
    const spec = JSON.stringify(doc);
    for (const claim of [
      "supports cross-repository call",
      "performs cross-repository",
      "cross-repository impact analysis",
      "cross-repository dependency",
      "GraphRAG",
    ]) {
      expect(spec.toLowerCase(), claim).not.toContain(claim.toLowerCase());
    }
  });

  it("documents path composition without ever promising impact analysis", () => {
    const op = doc.paths["/workspace/relations/paths"].post as {
      summary: string;
      description: string;
    };
    const text = `${op.summary}\n${op.description}`;

    // The three semantics, and the fact that the weakest one is a real answer.
    expect(text).toContain("static_dependency");
    expect(text).toContain("request_flow");
    expect(text).toContain("graph_connectivity");

    // The refusals, which matter more than the capabilities.
    expect(text).toContain("NOT IMPLEMENTED");
    expect(text).toMatch(/no change-impact analysis/i);
    expect(text).toMatch(/no blast-radius/i);
    expect(text).toMatch(/never proves that any code ran/i);

    // "no path" must never be presented as "no dependency".
    expect(text).toMatch(/incomplete/i);
    expect(text).toContain("0.338");
    expect(text.replace(/\s+/g, " ")).toMatch(/NOT evidence that no dependency exists/i);
  });

  it("pins the path semantic enum and keeps traversal knobs internal", () => {
    expect(doc.components.schemas.WorkspacePathSemantic.enum).toEqual([
      "graph_connectivity",
      "static_dependency",
      "request_flow",
    ]);
    const props = doc.components.schemas.WorkspaceRelationPathRequest.properties;
    for (const field of ["min_confidence", "max_expansions", "timeout_ms"]) {
      expect(props[field].description, field).toMatch(/INTERNAL/);
    }
    expect(props.debug.description).toMatch(/OPERATOR ONLY/);
    // The hop bound is a server maximum, not a suggestion a caller can exceed.
    expect(props.max_hops.maximum).toBe(5);
    expect(props.max_paths.maximum).toBe(200);
  });

  it("stops pointing at the relation graph for multi-hop questions", () => {
    const graph = doc.paths["/workspace/relations/graph"].post as { description: string };
    // Phase 2B said no rule existed. It does now, and the spec must send a reader to it
    // rather than leaving a stale "not defined" behind.
    expect(graph.description).toContain("/workspace/relations/paths");
  });

  it("states the repository-local boundary on every code endpoint", () => {
    for (const path of ["/workspace/code/search", "/workspace/code/callers", "/workspace/code/callees"]) {
      const op = doc.paths[path].post as { description: string };
      expect(op.description, path).toMatch(/repository-local|does not perform cross-repository|never (form|stitched)/i);
    }
    // And the guarantee is a payload field, not only prose.
    const scope = doc.components.schemas.CodeEvidenceMetadata.properties.scope;
    expect(scope.enum).toEqual(["repository"]);
    expect(scope.description).toMatch(/never joins graphs/i);
  });
});
