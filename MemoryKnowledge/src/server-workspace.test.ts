/**
 * Integration test through the REAL server assembly.
 *
 * Everything else mounts `createWorkspaceRoutes` on a bare Hono app, which
 * proves the handler but not the wiring. This drives `createApp()` — the same
 * factory `startServer()` uses — so a route that is implemented but never mounted,
 * or mounted without its search service / public base URL, fails here.
 *
 * No LLM, no network, no git: wikis are built on disk and indexed by the production
 * FTS5 path, exactly as the deployed service does after an ingest.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SERVICE_ID = "mem-server-it";
const TEAM_ID = "team-server-it";
const PUBLIC_BASE_URL = "http://127.0.0.1:8421/v3";

let root: string;
let app: { request: (path: string, init?: RequestInit) => Promise<Response> };
let knowledgeModule: any;
let workspaceId: string;
const repositoryIds: string[] = [];

const PROJECTS = [
  "LightRAG", "GraphRAG", "RAGFlow", "Haystack", "LlamaIndex",
  "Verba", "Dify", "Quivr", "Danswer", "PrivateGPT",
];

async function call(path: string, body: unknown, serviceId: string | null = SERVICE_ID) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (serviceId) headers["x-tdai-service-id"] = serviceId;
  const res = await app.request(`/v3${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as { code: number; message: string; data: any } };
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "ws-server-it-"));
  process.env.KNOWLEDGE_DATA_DIR = join(root, "data");
  process.env.KNOWLEDGE_DB_PATH = join(root, "data", "knowledge.db");
  process.env.KNOWLEDGE_PUBLIC_BASE_URL = PUBLIC_BASE_URL;
  process.env.LOG_LEVEL = "error";
  process.env.TMC_CALLBACK_URL = "";

  const { createApp } = await import("./server.js");
  const created = createApp();
  app = created.app;
  knowledgeModule = created.knowledgeModule;

  const col = await call("/workspace/create", { team_id: TEAM_ID, name: "RAG Server IT" });
  workspaceId = col.body.data.workspace_id;

  for (const name of PROJECTS) {
    const p = await call("/workspace/repository/create", { team_id: TEAM_ID, name });
    repositoryIds.push(p.body.data.repository_id);
    await call("/workspace/repository/bind", {
      team_id: TEAM_ID, workspace_id: workspaceId, repository_id: p.body.data.repository_id,
    });

    const w = await call("/wiki/create", { team_id: TEAM_ID, name: `${name} Wiki` });
    const wikiId = w.body.data.wiki_id;
    // Build + index a real wiki the way an ingest would leave it.
    const dir = join(process.env.KNOWLEDGE_DATA_DIR!, SERVICE_ID, TEAM_ID, wikiId);
    mkdirSync(join(dir, "wiki", "concepts"), { recursive: true });
    writeFileSync(
      join(dir, "wiki", "concepts", "chunking.md"),
      `---\ntype: concept\ntitle: ${name} Chunking\ndescription: how ${name} chunks documents\n---\n\n# Chunking\n\n${name} performs document chunking before indexing.\n`,
    );
    knowledgeModule.wikiMgr.init({ name: wikiId, path: dir });
    knowledgeModule.store.updateWikiStatus(SERVICE_ID, wikiId, { status: "ready", page_count: 1 });

    await call("/workspace/asset/bind", {
      team_id: TEAM_ID, repository_id: p.body.data.repository_id, asset_id: wikiId,
    });
  }

  // Binding fires the profile refresh asynchronously (best-effort by contract). Drive
  // the explicit refresh so the routing index is settled before the assertions run —
  // this is the same public entry point an operator uses to repair a drifted profile.
  for (const repositoryId of repositoryIds) {
    await knowledgeModule.repositoryProfileService.refresh(SERVICE_ID, repositoryId);
  }
}, 60_000);

afterAll(() => {
  try { knowledgeModule?.autoSyncScheduler?.stop?.(); } catch { /* ignore */ }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("createApp mounts the workspace routes under /v3", () => {
  it("serves workspace CRUD (no 404 from a missing mount)", async () => {
    const list = await call("/workspace/list", { team_id: TEAM_ID });
    expect(list.status).toBe(200);
    expect(list.body.data.total).toBe(1);

    const get = await call("/workspace/get", { workspace_id: workspaceId });
    expect(get.status).toBe(200);
    expect(get.body.data.repository_count).toBe(10);
  });

  it("persists service_url from KNOWLEDGE_PUBLIC_BASE_URL", async () => {
    const get = await call("/workspace/get", { workspace_id: workspaceId });
    expect(get.body.data.service_url).toBe(PUBLIC_BASE_URL);
    expect(get.body.data.type).toBe("workspace");
    expect(get.body.data.wiki_binding_count).toBe(10);
    expect(get.body.data.unique_wiki_count).toBe(10);
    expect(get.body.data.status).toBe("ready");
  });

  it("lists the workspace's repositories with their wiki bindings", async () => {
    const res = await call("/workspace/repository/list", { workspace_id: workspaceId });
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(10);

    const detail = await call("/workspace/repository/get", { repository_id: repositoryIds[0] });
    expect(detail.body.data.assets).toHaveLength(1);
    expect(detail.body.data.assets[0].asset_type).toBe("wiki");
  });
});

describe("cross-repository search through the real server", () => {
  it("routes to a subset by default instead of opening all ten indexes", async () => {
    const res = await call("/workspace/wiki/search", {
      workspace_id: workspaceId, query: "GraphRAG community chunking", limit: 50,
    });
    expect(res.status).toBe(200);
    expect(res.body.code).toBe(0);
    expect(res.body.data.stats.retrieval_mode).toBe("routed");
    expect(res.body.data.stats.workspace_repository_count).toBe(10);
    expect(res.body.data.stats.selected_repository_count).toBeLessThan(10);
    expect(res.body.data.stats.searched_wiki_count).toBeLessThan(10);
    expect(res.body.data.stats.partial).toBe(false);
    // The repository the query names is the one that gets opened.
    expect(res.body.data.results.some((r: any) => r.repository_name === "GraphRAG")).toBe(true);

    const first = res.body.data.results[0];
    expect(first.location).toMatch(/^wiki\/concepts\//);
    expect(typeof first.raw_score).toBe("number");
    expect(typeof first.ranking_score).toBe("number");
    expect(["llm", "fallback"]).toContain(first.ranking_source);
    expect(JSON.stringify(res.body)).not.toContain("fusion_score");
  });

  it("still supports the exhaustive baseline over real BM25 indexes", async () => {
    const res = await call("/workspace/wiki/search", {
      workspace_id: workspaceId, query: "chunking", limit: 50, retrieval_mode: "exhaustive",
    });
    expect(res.status).toBe(200);
    expect(res.body.data.stats.retrieval_mode).toBe("exhaustive");
    expect(res.body.data.stats.unique_wiki_count).toBe(10);
    expect(res.body.data.stats.searched_wiki_count).toBe(10);
    expect(res.body.data.stats.partial).toBe(false);
    expect(new Set(res.body.data.results.map((r: any) => r.repository_id)).size).toBe(10);
  });

  it("honours a repository subset", async () => {
    const subset = repositoryIds.slice(0, 3);
    const res = await call("/workspace/wiki/search", {
      workspace_id: workspaceId,
      query: "chunking",
      repository_ids: subset,
      retrieval_mode: "exhaustive",
    });
    expect(res.body.data.stats.workspace_repository_count).toBe(3);
    expect(new Set(res.body.data.results.map((r: any) => r.repository_id))).toEqual(new Set(subset));
  });

  it("reports routing diagnostics under debug", async () => {
    const res = await call("/workspace/wiki/search", {
      workspace_id: workspaceId, query: "GraphRAG community chunking", debug: true,
    });
    const selected = res.body.data.debug.selected_repositories;
    expect(selected.length).toBe(res.body.data.stats.selected_repository_count);
    expect(selected[0].repository_name).toBe("GraphRAG");
    expect(selected[0].routing_score).toBeGreaterThan(0);
  });

  it("400s a wrong-prefix workspace_id rather than 404", async () => {
    const res = await call("/workspace/wiki/search", { workspace_id: "wiki-12345678", query: "x" });
    expect(res.status).toBe(400);
  });
});

describe("Agent self-discovery through the real server", () => {
  it("tools/list resolves a ws- id to the read-only workspace tools", async () => {
    const res = await call("/tools/list", { knowledge_id: workspaceId });
    expect(res.status).toBe(200);
    expect(res.body.data.type).toBe("workspace");
    // Read-only, and no management verb. `find_cross_repository_relations` READS the
    // relation graph; rebuilding it is control-plane and deliberately absent.
    // `analyze_cross_repository_impact` (Phase 2D) is read-only in the same sense: it
    // derives an answer per call and stores nothing.
    expect(res.body.data.tools.map((t: any) => t.name).sort()).toEqual([
      "analyze_cross_repository_impact",
      "code_callees",
      "code_callers",
      "find_cross_repository_paths",
      "find_cross_repository_relations",
      "list_repositories",
      "search_code",
      "search_wikis",
    ]);
  });

  it("tools/call runs ONE routed search_wikis — the Agent never loops repositories", async () => {
    const res = await call("/tools/call", {
      knowledge_id: workspaceId,
      tool_name: "search_wikis",
      params: { query: "GraphRAG community chunking", limit: 50 },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.stats.workspace_repository_count).toBe(10);
    expect(res.body.data.stats.selected_repository_count).toBeLessThan(10);
    expect(res.body.data.results.some((r: any) => r.repository_name === "GraphRAG")).toBe(true);
    // Every item carries repository provenance so the Agent can cite it.
    for (const item of res.body.data.results) {
      expect(item.repository_id).toMatch(/^repo-/);
      expect(item.location).toBeTruthy();
    }
  });

  it("tools/list exposes only read-only workspace tools, and no cross-repo reasoning", async () => {
    const res = await call("/tools/list", { knowledge_id: workspaceId });
    const tools: Array<{ name: string; description: string }> = res.body.data.tools;

    // Read-only surface: no management verb is reachable from a tool call.
    for (const t of tools) {
      expect(t.name).not.toMatch(/create|update|delete|bind|unbind|ingest|sync/i);
    }

    // Code tools exist in this phase, but must not claim cross-repository reasoning.
    const code = tools.filter((t) => /^(search_code|code_call(ers|ees))$/.test(t.name));
    expect(code).toHaveLength(3);

    // The relation tools must actively DENY cross-repository chains, not merely omit the
    // claim — an Agent reading "find callers across repositories" would reasonably infer
    // a capability that does not exist.
    for (const name of ["code_callers", "code_callees"]) {
      const description = code.find((t) => t.name === name)!.description;
      expect(description, name).toContain("逐仓库独立解析");
      expect(description, name).toContain("不构成跨仓调用链");
      expect(description, name).toContain('scope 恒为 "repository"');
    }
    // search_code must say it does not do call chains / impact.
    expect(code.find((t) => t.name === "search_code")!.description).toContain("不提供跨仓库的调用链");

    // And impact is not offered at all this phase.
    expect(tools.map((t) => t.name)).not.toContain("code_impact");
  });

  it("tools/call rejects a non-whitelisted tool with 403", async () => {
    for (const toolName of ["delete", "create", "asset_bind"]) {
      const res = await call("/tools/call", { knowledge_id: workspaceId, tool_name: toolName, params: {} });
      expect(res.status, toolName).toBe(403);
    }
  });

  it("leaves the existing single-wiki tools working", async () => {
    const detail = await call("/workspace/repository/get", { repository_id: repositoryIds[0] });
    const wikiId = detail.body.data.assets[0].asset_id;

    const list = await call("/tools/list", { knowledge_id: wikiId });
    expect(list.body.data.type).toBe("wiki");

    const search = await call("/tools/call", {
      knowledge_id: wikiId, tool_name: "search", params: { query: "chunking" },
    });
    expect(search.status).toBe(200);
    expect(search.body.data.count).toBeGreaterThan(0);
  });

  it("isolates another tenant on every workspace entry point", async () => {
    const other = "mem-other";
    expect((await call("/workspace/get", { workspace_id: workspaceId }, other)).status).toBe(404);
    expect((await call("/workspace/wiki/search", { workspace_id: workspaceId, query: "x" }, other)).status).toBe(404);
    expect((await call("/tools/list", { knowledge_id: workspaceId }, other)).status).toBe(404);
  });
});
