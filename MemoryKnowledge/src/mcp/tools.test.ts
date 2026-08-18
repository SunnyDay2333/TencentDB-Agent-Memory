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
import { createWorkspaceRoutes } from "../routes/workspace.js";
import {
  createHarness,
  createTestWorkspaceRetriever,
  seedTenRepositories,
  SERVICE_A,
} from "../store/__fixtures__/workspace.js";
import { makeFakeWikiSearch } from "../store/__fixtures__/wiki-search.js";

function tool(name: string) {
  const found = MCP_TOOLS.find((t) => t.name === name);
  if (!found) throw new Error(`MCP tool not registered: ${name}`);
  return found;
}

describe("MCP tool registry", () => {
  it("registers the two cross-repository tools required by the design", () => {
    const names = MCP_TOOLS.map((t) => t.name);
    expect(names).toContain("workspace_list_repositories");
    expect(names).toContain("workspace_wiki_search");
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

  it("points the cross-repository tools at the right endpoints", () => {
    expect(tool("workspace_list_repositories").endpoint).toBe("/workspace/repository/list");
    expect(tool("workspace_wiki_search").endpoint).toBe("/workspace/wiki/search");
  });

  it("declares the required inputs for the cross-repository tools", () => {
    const list = tool("workspace_list_repositories");
    expect(list.inputSchema.required).toEqual(["workspace_id"]);

    const search = tool("workspace_wiki_search");
    expect(search.inputSchema.required).toEqual(["workspace_id", "query"]);
    expect(Object.keys(search.inputSchema.properties).sort()).toEqual(
      ["workspace_id", "limit", "repository_ids", "query"].sort(),
    );
    // Retrieval infrastructure knobs are server config, deliberately not offered to
    // agents: they would let a caller silently reshape ranking between calls.
    for (const internal of ["concurrency", "per_wiki_limit", "repository_limit", "retrieval_mode"]) {
      expect(search.inputSchema.properties).not.toHaveProperty(internal);
    }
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
    const fixture = seedTenRepositories(h);
    const hits: Record<string, Array<{ path: string; score: number }>> = {};
    for (const wikiIds of fixture.wikiIdsByRepository.values()) {
      for (const wikiId of wikiIds) hits[wikiId] = [{ path: "wiki/a.md", score: 5 }];
    }

    const app = new Hono();
    const api = new Hono();
    api.route(
      "/workspace",
      createWorkspaceRoutes({
        workspaceService: h.service,
        workspaceRetriever: createTestWorkspaceRetriever(h, makeFakeWikiSearch({ hits })),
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
    const listRes = await call(tool("workspace_list_repositories").endpoint, {
      workspace_id: fixture.workspaceId,
    });
    expect(listRes.status).toBe(200);
    expect((await listRes.json() as any).data.total).toBe(10);

    const searchRes = await call(tool("workspace_wiki_search").endpoint, {
      workspace_id: fixture.workspaceId,
      query: "chunking",
    });
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as any;
    // The server routes: it opens a subset, not all ten wikis.
    expect(searchBody.data.stats.workspace_repository_count).toBe(10);
    expect(searchBody.data.stats.selected_repository_count).toBeLessThan(10);
    expect(searchBody.data.results.length).toBeGreaterThan(0);
  });
});
