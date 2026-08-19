/**
 * Agent self-discovery (`/v3/tools/list` + `/v3/tools/call`) for repository workspaces,
 * plus regression coverage that the existing single-wiki tools are unchanged.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createToolsRoutes } from "./tools.js";
import { WikiService, CodeGraphService } from "../store/index.js";
import type { WikiSearchFn } from "../retrieval/index.js";
import type { WikiSourceManager } from "../engines/wiki/index.js";
import type { CodeGraphInstancePool } from "../module.js";
import type { SearchResponse } from "../engines/wiki/types.js";
import {
  createHarness,
  createTestWorkspaceRetriever,
  seedTenRepositories,
  SERVICE_A,
  SERVICE_B,
  type TestHarness,
  type TenRepositoryFixture,
} from "../store/__fixtures__/workspace.js";
import { makeFakeWikiSearch, type FakeHit } from "../store/__fixtures__/wiki-search.js";

let h: TestHarness;
let fixture: TenRepositoryFixture;
let app: Hono;
let dataRoot: string;
let wikiSearchCalls: Array<{ wikiId: string; query: string; limit: number }>;

function hitsForFixture(f: TenRepositoryFixture): Record<string, FakeHit[]> {
  const hits: Record<string, FakeHit[]> = {};
  for (const wikiIds of f.wikiIdsByRepository.values()) {
    for (const wikiId of wikiIds) {
      hits[wikiId] = [{ path: "wiki/concepts/chunking.md", title: "Chunking", score: 9 }];
    }
  }
  return hits;
}

/** Minimal wiki-engine stand-in: only what the tool routes actually touch. */
function makeStubWikiMgr(searchWiki: WikiSearchFn): WikiSourceManager {
  return {
    register: () => ({ name: "", path: "", status: "ready" }),
    sync: () => ({ name: "", path: "", status: "ready" }),
    get: () => undefined,
    list: () => [],
    remove: () => {},
    search: (name, query, limit) => searchWiki(name, query, limit ?? 20) as SearchResponse,
    graph: () => ({ nodes: [], edges: [], communities: [] }),
    readPage: () => null,
    getPages: () => [],
    init: () => ({ name: "", path: "", status: "ready" }),
    ingest: async () => [],
  };
}

function buildApp(opts: { withCollection?: boolean } = {}): Hono {
  const withCollection = opts.withCollection !== false;
  const searchWiki = makeFakeWikiSearch({ hits: hitsForFixture(fixture), calls: wikiSearchCalls });
  const wikiMgr = makeStubWikiMgr(searchWiki);

  const wikiService = new WikiService({
    store: h.assetStore,
    dataRoot,
    worker: async () => ({ pageCount: 0 }),
  });
  const cgService = new CodeGraphService({
    store: h.assetStore,
    dataRoot,
    worker: async () => ({}),
  });
  const instancePool: CodeGraphInstancePool = {
    get: () => undefined,
    set: () => {},
    delete: () => {},
  };

  const app = new Hono();
  const api = new Hono();
  api.route(
    "/tools",
    createToolsRoutes({
      wikiService,
      wikiMgr,
      cgService,
      instancePool,
      ...(withCollection
        ? {
            workspaceService: h.service,
            workspaceRetriever: createTestWorkspaceRetriever(h, searchWiki),
          }
        : {}),
    }),
  );
  app.route("/v3", api);
  return app;
}

function post(path: string, body: unknown, serviceId: string | null = SERVICE_A) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (serviceId) headers["x-tdai-service-id"] = serviceId;
  return app.request(`/v3/tools${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}

async function json(res: Response): Promise<{ code: number; message: string; data: any }> {
  return (await res.json()) as { code: number; message: string; data: any };
}

beforeEach(() => {
  h = createHarness();
  fixture = seedTenRepositories(h);
  dataRoot = mkdtempSync(join(tmpdir(), "ws-tools-"));
  wikiSearchCalls = [];
  app = buildApp();
});

describe("/tools/list discovers repository workspaces", () => {
  it("recognises a ws- id and exposes only read-only tools", async () => {
    const res = await post("/list", { knowledge_id: fixture.workspaceId });
    expect(res.status).toBe(200);
    const body = await json(res);

    expect(body.data.type).toBe("workspace");
    expect(body.data.knowledge_id).toBe(fixture.workspaceId);
    expect(body.data.name).toBe("RAG Related Work");

    const toolNames = body.data.tools.map((t: any) => t.name).sort();
    expect(toolNames).toEqual(["list_repositories", "search_wikis"]);
    // No management operation is discoverable.
    for (const forbidden of ["create", "delete", "update", "bind", "unbind", "ingest", "sync"]) {
      expect(toolNames).not.toContain(forbidden);
    }
    const search = body.data.tools.find((t: any) => t.name === "search_wikis");
    expect(search.params.query.required).toBe(true);
    expect(search.params.repository_ids.required).toBe(false);
  });

  it("404s a workspace from another tenant", async () => {
    expect((await post("/list", { knowledge_id: fixture.workspaceId }, SERVICE_B)).status).toBe(404);
  });

  it("404s a ws- id when composite assets are not wired", async () => {
    app = buildApp({ withCollection: false });
    expect((await post("/list", { knowledge_id: fixture.workspaceId })).status).toBe(404);
  });

  it("still rejects an unknown id namespace", async () => {
    const res = await post("/list", { knowledge_id: "xyz-12345678" });
    expect(res.status).toBe(400);
    expect((await json(res)).message).toMatch(/invalid knowledge_id/);
  });
});

describe("/tools/call on a repository workspace", () => {
  it("list_repositories returns every repository with its bound wikis", async () => {
    const body = await json(
      await post("/call", { knowledge_id: fixture.workspaceId, tool_name: "list_repositories", params: {} }),
    );
    expect(body.data.total).toBe(10);
    expect(body.data.items).toHaveLength(10);
    expect(body.data.items[0].repository_id).toMatch(/^repo-/);
    expect(body.data.items[0].assets[0]).toMatchObject({ asset_type: "wiki" });
  });

  it("search_wikis runs ONE routed search and returns sourced evidence", async () => {
    const res = await post("/call", {
      knowledge_id: fixture.workspaceId,
      tool_name: "search_wikis",
      params: { query: "chunking" },
    });
    expect(res.status).toBe(200);
    const body = await json(res);

    // The Agent made one call; the server decided how many wikis to open, and it is
    // fewer than the workspace holds. This is the whole point of the tool.
    expect(body.data.stats.workspace_repository_count).toBe(10);
    expect(body.data.stats.selected_repository_count).toBeLessThan(10);
    expect(wikiSearchCalls.length).toBe(body.data.stats.searched_wiki_count);
    expect(body.data.results.length).toBeGreaterThan(0);
    expect(body.data.groups.length).toBeGreaterThan(0);

    for (const evidence of body.data.results) {
      expect(evidence.repository_id).toMatch(/^repo-/);
      expect(evidence.repository_name).toBeTruthy();
      expect(evidence.asset_id).toMatch(/^wiki-/);
      expect(evidence.location).toBeTruthy();
      expect(["llm", "fallback"]).toContain(evidence.ranking_source);
      expect(typeof evidence.ranking_score).toBe("number");
    }
    // The retired RRF score must not reach an Agent.
    expect(JSON.stringify(body)).not.toContain("fusion_score");
  });

  it("search_wikis honours repository_ids and limits", async () => {
    const subset = [fixture.repositoryIds[0], fixture.repositoryIds[4]];
    const body = await json(
      await post("/call", {
        knowledge_id: fixture.workspaceId,
        tool_name: "search_wikis",
        params: { query: "chunking", repository_ids: subset, limit: 1 },
      }),
    );
    expect(body.data.stats.workspace_repository_count).toBe(2);
    expect(body.data.results).toHaveLength(1);
    expect(subset).toContain(body.data.results[0].repository_id);
  });

  it("does not expose retrieval infrastructure knobs to an Agent", async () => {
    // An Agent passing these must not be able to reshape ranking; they are ignored.
    const body = await json(
      await post("/call", {
        knowledge_id: fixture.workspaceId,
        tool_name: "search_wikis",
        params: {
          query: "chunking",
          retrieval_mode: "exhaustive",
          repository_limit: 10,
          per_wiki_limit: 50,
          concurrency: 32,
        },
      }),
    );
    expect(body.data.stats.retrieval_mode).toBe("routed");
    expect(body.data.stats.selected_repository_count).toBeLessThan(10);
  });

  it("400s a repository_ids entry from the wrong id namespace", async () => {
    const res = await post("/call", {
      knowledge_id: fixture.workspaceId,
      tool_name: "search_wikis",
      params: { query: "chunking", repository_ids: ["wiki-11111111"] },
    });
    expect(res.status).toBe(400);
    expect((await json(res)).message).toMatch(/repo-/);
  });

  it("400s a search without a query and a bad repository_ids payload", async () => {
    expect(
      (await post("/call", { knowledge_id: fixture.workspaceId, tool_name: "search_wikis", params: {} })).status,
    ).toBe(400);
    expect(
      (await post("/call", {
        knowledge_id: fixture.workspaceId,
        tool_name: "search_wikis",
        params: { query: "q", repository_ids: "nope" },
      })).status,
    ).toBe(400);
  });

  it("403s every tool outside the whitelist, including management verbs", async () => {
    for (const toolName of ["create", "delete", "project_bind", "asset_bind", "update", "search"]) {
      const res = await post("/call", {
        knowledge_id: fixture.workspaceId,
        tool_name: toolName,
        params: { query: "q" },
      });
      expect(res.status, toolName).toBe(403);
      expect((await json(res)).message).toMatch(/unknown tool/);
    }
  });

  it("404s a workspace from another tenant", async () => {
    expect(
      (await post(
        "/call",
        { knowledge_id: fixture.workspaceId, tool_name: "list_repositories", params: {} },
        SERVICE_B,
      )).status,
    ).toBe(404);
  });
});

describe("existing single-asset tools are unchanged", () => {
  it("/tools/list on a wiki still returns the same seven tools", async () => {
    const wikiId = fixture.wikiIdsByRepository.get(fixture.repositoryIds[0])![0];
    const body = await json(await post("/list", { knowledge_id: wikiId }));
    expect(body.data.type).toBe("wiki");
    expect(body.data.tools.map((t: any) => t.name).sort()).toEqual(
      ["get_graph", "get_info", "list_pages", "list_raw", "read_page", "read_raw", "search"],
    );
  });

  it("/tools/call wiki search still works and still 403s unknown tools", async () => {
    const wikiId = fixture.wikiIdsByRepository.get(fixture.repositoryIds[0])![0];
    const body = await json(
      await post("/call", { knowledge_id: wikiId, tool_name: "search", params: { query: "chunking" } }),
    );
    expect(body.data.results).toHaveLength(1);
    expect(body.data.results[0].path).toBe("wiki/concepts/chunking.md");

    expect(
      (await post("/call", { knowledge_id: wikiId, tool_name: "search_wikis", params: { query: "q" } })).status,
    ).toBe(403);
  });

  it("wiki tools are not offered a workspace tool and vice versa", async () => {
    const wikiId = fixture.wikiIdsByRepository.get(fixture.repositoryIds[0])![0];
    const wikiTools = (await json(await post("/list", { knowledge_id: wikiId }))).data.tools.map((t: any) => t.name);
    expect(wikiTools).not.toContain("search_wikis");
    expect(wikiTools).not.toContain("list_repositories");

    const pcTools = (await json(await post("/list", { knowledge_id: fixture.workspaceId }))).data.tools.map(
      (t: any) => t.name,
    );
    expect(pcTools).not.toContain("read_page");
    expect(pcTools).not.toContain("get_graph");
  });
});

// Best-effort cleanup of the per-test data root.
afterEach(() => {
  try {
    rmSync(dataRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});
