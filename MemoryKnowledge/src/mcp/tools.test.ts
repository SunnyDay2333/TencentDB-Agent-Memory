/**
 * MCP tool-definition contract.
 *
 * The stdio server forwards `tool.endpoint` verbatim to the HTTP API, so a wrong or
 * stale endpoint fails only at runtime against a live server. These tests pin the
 * endpoints against the routes that actually exist, and guard the existing single-asset
 * tools against accidental drift.
 */

import { describe, it, expect } from "vitest";
import { Hono } from "hono";

import { MCP_TOOLS } from "./tools.js";
import { createProjectCollectionRoutes } from "../routes/project-collection.js";
import { ProjectCollectionSearchService } from "../store/index.js";
import { createHarness, seedTenProjects, SERVICE_A } from "../store/__fixtures__/project-collection.js";
import { makeFakeWikiSearch } from "../store/__fixtures__/wiki-search.js";

function tool(name: string) {
  const found = MCP_TOOLS.find((t) => t.name === name);
  if (!found) throw new Error(`MCP tool not registered: ${name}`);
  return found;
}

describe("MCP tool registry", () => {
  it("registers the two cross-project tools required by the design", () => {
    const names = MCP_TOOLS.map((t) => t.name);
    expect(names).toContain("project_collection_list_projects");
    expect(names).toContain("project_collection_wiki_search");
  });

  it("keeps every tool name unique", () => {
    const names = MCP_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it("exposes no management operation", () => {
    for (const t of MCP_TOOLS) {
      expect(t.endpoint).not.toMatch(/\/(create|delete|update|ingest|sync|bind|unbind)$/);
    }
  });

  it("points the cross-project tools at the right endpoints", () => {
    expect(tool("project_collection_list_projects").endpoint).toBe("/project-collection/project/list");
    expect(tool("project_collection_wiki_search").endpoint).toBe("/project-collection/wiki/search");
  });

  it("declares the required inputs for the cross-project tools", () => {
    const list = tool("project_collection_list_projects");
    expect(list.inputSchema.required).toEqual(["collection_id"]);

    const search = tool("project_collection_wiki_search");
    expect(search.inputSchema.required).toEqual(["collection_id", "query"]);
    expect(Object.keys(search.inputSchema.properties).sort()).toEqual(
      ["collection_id", "limit", "per_wiki_limit", "project_ids", "query"],
    );
    // `concurrency` is a server-side safety knob, deliberately not offered to agents.
    expect(search.inputSchema.properties).not.toHaveProperty("concurrency");
  });

  it("leaves the existing single-asset tools untouched", () => {
    expect(tool("wiki_search").endpoint).toBe("/wiki/search");
    expect(tool("wiki_read").endpoint).toBe("/wiki/page/read");
    expect(tool("wiki_list").endpoint).toBe("/wiki/page/ls");
    expect(tool("wiki_graph").endpoint).toBe("/wiki/graph");
    expect(tool("wiki_search").inputSchema.required).toEqual(["wiki_id", "query"]);
    expect(tool("code_search").endpoint).toBe("/code-graph/search");
    expect(tool("code_explore").endpoint).toBe("/code-graph/explore");
    expect(MCP_TOOLS.filter((t) => t.name.startsWith("code_"))).toHaveLength(8);
    expect(MCP_TOOLS.filter((t) => t.name.startsWith("wiki_"))).toHaveLength(4);
  });
});

describe("MCP endpoints resolve against the real routes", () => {
  it("reaches a live handler with the declared body shape", async () => {
    const h = createHarness();
    const fixture = seedTenProjects(h);
    const hits: Record<string, Array<{ path: string; score: number }>> = {};
    for (const wikiIds of fixture.wikiIdByProject.values()) {
      for (const wikiId of wikiIds) hits[wikiId] = [{ path: "wiki/a.md", score: 5 }];
    }

    const app = new Hono();
    const api = new Hono();
    api.route(
      "/project-collection",
      createProjectCollectionRoutes({
        collectionService: h.service,
        collectionSearchService: new ProjectCollectionSearchService({
          collectionService: h.service,
          assetStore: h.assetStore,
          searchWiki: makeFakeWikiSearch({ hits }),
        }),
      }),
    );
    app.route("/v3", api);

    const call = (endpoint: string, body: unknown) =>
      app.request(`/v3${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-tdai-service-id": SERVICE_A },
        body: JSON.stringify(body),
      });

    // Exactly the payload the MCP tool declares it will send.
    const listRes = await call(tool("project_collection_list_projects").endpoint, {
      collection_id: fixture.collectionId,
    });
    expect(listRes.status).toBe(200);
    expect((await listRes.json() as any).data.total).toBe(10);

    const searchRes = await call(tool("project_collection_wiki_search").endpoint, {
      collection_id: fixture.collectionId,
      query: "chunking",
    });
    expect(searchRes.status).toBe(200);
    expect((await searchRes.json() as any).data.results).toHaveLength(10);
  });
});
