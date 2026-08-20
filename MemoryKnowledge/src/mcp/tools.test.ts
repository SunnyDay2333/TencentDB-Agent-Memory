/**
 * MCP tool-definition contract.
 *
 * The stdio server forwards `tool.endpoint` verbatim to the HTTP API, so a wrong or
 * stale endpoint fails only at runtime against a live server. These tests pin the
 * endpoints against the routes that actually exist, and guard the existing single-asset
 * tools against accidental drift.
 */

import { describe, it, expect, vi, afterEach } from "vitest";
import { Hono } from "hono";

import { MCP_TOOLS } from "./tools.js";
import { callApi } from "./http-client.js";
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
  it("registers every cross-repository tool the HTTP agent surface offers", () => {
    const names = MCP_TOOLS.map((t) => t.name);
    expect(names).toContain("workspace_list_repositories");
    expect(names).toContain("workspace_wiki_search");
    // Phase 2A retrieval and Phase 2B relations, reachable over stdio as well as over
    // /v3/tools/call. The two surfaces are kept at parity deliberately; see tools.ts.
    expect(names).toContain("workspace_code_search");
    expect(names).toContain("workspace_code_callers");
    expect(names).toContain("workspace_code_callees");
    expect(names).toContain("workspace_find_cross_repository_relations");
  });

  it("keeps the workspace tools distinct from the single-graph ones", () => {
    // `code_callers` is one code graph; `workspace_code_callers` is every repository in
    // a Workspace, answered per repository. Collapsing the names would hide that.
    expect(tool("code_callers").endpoint).toBe("/code-graph/callers");
    expect(tool("workspace_code_callers").endpoint).toBe("/workspace/code/callers");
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
    expect(tool("workspace_code_search").endpoint).toBe("/workspace/code/search");
    expect(tool("workspace_code_callers").endpoint).toBe("/workspace/code/callers");
    expect(tool("workspace_code_callees").endpoint).toBe("/workspace/code/callees");
    expect(tool("workspace_find_cross_repository_relations").endpoint).toBe(
      "/workspace/relations/search",
    );
  });

  it("describes the relation tool as verified static edges and nothing more", () => {
    const description = tool("workspace_find_cross_repository_relations").description;
    expect(description).toMatch(/VERIFIED/);
    expect(description).toMatch(/scope.*workspace/);
    // The three claims this layer must never make.
    expect(description).toMatch(/multi-hop/i);
    expect(description).toMatch(/impact analysis/i);
    expect(description).not.toMatch(/full call graph|complete dependency graph/i);
  });

  it("offers only the relation types Phase 2B actually produces", () => {
    const relationType = tool("workspace_find_cross_repository_relations").inputSchema.properties
      .relation_type as { enum: string[] };
    expect(relationType.enum).toEqual(["package_dependency", "import_dependency", "http_call"]);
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
    expect(MCP_TOOLS.filter((t) => t.name.startsWith("workspace_"))).toHaveLength(6);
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

describe("MCP workspace endpoints exist on the real router", () => {
  it("routes every declared workspace endpoint (never 404)", async () => {
    const h = createHarness();
    const fixture = seedTenRepositories(h);

    const app = new Hono();
    const api = new Hono();
    // Deliberately wired WITHOUT the code-search and relation services: a route that is
    // present but unwired answers 503, and a path that does not exist answers 404. This
    // test is about the second, so it can pin the paths without standing up two more
    // subsystems.
    api.route(
      "/workspace",
      createWorkspaceRoutes({
        workspaceService: h.service,
        workspaceRetriever: createTestWorkspaceRetriever(h, makeFakeWikiSearch({ hits: {} })),
      }),
    );
    app.route("/v3", api);

    const bodies: Record<string, unknown> = {
      workspace_code_search: { workspace_id: fixture.workspaceId, query: "cache" },
      workspace_code_callers: { workspace_id: fixture.workspaceId, symbol: "loadConfig" },
      workspace_code_callees: { workspace_id: fixture.workspaceId, symbol: "loadConfig" },
      workspace_find_cross_repository_relations: { workspace_id: fixture.workspaceId },
    };

    for (const [name, body] of Object.entries(bodies)) {
      const res = await app.request(`/v3${tool(name).endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-tdai-service-id": SERVICE_A },
        body: JSON.stringify(body),
      });
      expect({ name, status: res.status }).toEqual({ name, status: 503 });
    }
  });
});

describe("MCP http client tenancy", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sends the tenant header the workspace routes require", async () => {
    let seen: Record<string, string> | null = null;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen = init.headers as Record<string, string>;
      return new Response(JSON.stringify({ code: 0, message: "ok", data: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await callApi({ baseUrl: "http://ks.test", serviceId: "svc-1" }, "/workspace/relations/search", {
      workspace_id: "ws-abc",
    });
    expect(seen!["x-tdai-service-id"]).toBe("svc-1");
  });

  it("omits the header when no tenant is configured, rather than inventing one", async () => {
    let seen: Record<string, string> | null = null;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      seen = init.headers as Record<string, string>;
      return new Response(JSON.stringify({ code: 0, message: "ok", data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await callApi({ baseUrl: "http://ks.test" }, "/wiki/search", { wiki_id: "wiki-1", query: "x" });
    expect(seen!).not.toHaveProperty("x-tdai-service-id");
  });
});
