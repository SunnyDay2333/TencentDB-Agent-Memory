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
  "/workspace/repository/bind",
  "/workspace/repository/unbind",
  "/workspace/asset/bind",
  "/workspace/asset/unbind",
  "/workspace/wiki/search",
];

describe("openapi.yaml documents the cross-repository surface", () => {
  it("is parseable and keeps the pre-existing wiki/code-graph paths", () => {
    expect(doc.paths["/wiki/search"]).toBeDefined();
    expect(doc.paths["/wiki/create"]).toBeDefined();
    expect(doc.paths["/code-graph/search"]).toBeDefined();
  });

  it("documents all 15 workspace endpoints as POST", () => {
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
      "location", "snippet", "local_rank", "raw_score", "fusion_score", "metadata",
    ]) {
      expect(s.KnowledgeEvidence.properties[field], `evidence.${field}`).toBeDefined();
    }
  });

  it("documents the disambiguated statistics fields", () => {
    const props = doc.components.schemas.WorkspaceSearchStats.properties;
    for (const field of [
      "repository_count", "wiki_binding_count", "unique_wiki_count",
      "searched_wiki_count", "failed_wiki_count", "attribution_failure_count",
      "candidate_count", "returned_count", "partial",
    ]) {
      expect(props[field], `stats.${field}`).toBeDefined();
      expect(props[field].description ?? "", `stats.${field} needs a description`).not.toBe("");
    }
    // The ambiguous legacy name stays, but marked deprecated.
    expect(props.wiki_count.deprecated).toBe(true);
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

  it("explains RRF and the id namespaces in the description", () => {
    expect(doc.info.description).toContain("Reciprocal Rank Fusion");
    expect(doc.info.description).toContain("k = 60");
    expect(doc.info.description).toContain("`ws-`");
    expect(doc.info.description).toContain("`repo-`");
  });
});
