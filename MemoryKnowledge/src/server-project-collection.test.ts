/**
 * Integration test through the REAL server assembly.
 *
 * Everything else mounts `createProjectCollectionRoutes` on a bare Hono app, which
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
let collectionId: string;
const projectIds: string[] = [];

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
  root = mkdtempSync(join(tmpdir(), "pc-server-it-"));
  process.env.KNOWLEDGE_DATA_DIR = join(root, "data");
  process.env.KNOWLEDGE_DB_PATH = join(root, "data", "knowledge.db");
  process.env.KNOWLEDGE_PUBLIC_BASE_URL = PUBLIC_BASE_URL;
  process.env.LOG_LEVEL = "error";
  process.env.TMC_CALLBACK_URL = "";

  const { createApp } = await import("./server.js");
  const created = createApp();
  app = created.app;
  knowledgeModule = created.knowledgeModule;

  const col = await call("/project-collection/create", { team_id: TEAM_ID, name: "RAG Server IT" });
  collectionId = col.body.data.collection_id;

  for (const name of PROJECTS) {
    const p = await call("/project-collection/project/create", { team_id: TEAM_ID, name });
    projectIds.push(p.body.data.project_id);
    await call("/project-collection/project/bind", {
      team_id: TEAM_ID, collection_id: collectionId, project_id: p.body.data.project_id,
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

    await call("/project-collection/asset/bind", {
      team_id: TEAM_ID, project_id: p.body.data.project_id, asset_id: wikiId,
    });
  }
}, 60_000);

afterAll(() => {
  try { knowledgeModule?.autoSyncScheduler?.stop?.(); } catch { /* ignore */ }
  try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe("createApp mounts the project-collection routes under /v3", () => {
  it("serves collection CRUD (no 404 from a missing mount)", async () => {
    const list = await call("/project-collection/list", { team_id: TEAM_ID });
    expect(list.status).toBe(200);
    expect(list.body.data.total).toBe(1);

    const get = await call("/project-collection/get", { collection_id: collectionId });
    expect(get.status).toBe(200);
    expect(get.body.data.project_count).toBe(10);
  });

  it("persists service_url from KNOWLEDGE_PUBLIC_BASE_URL", async () => {
    const get = await call("/project-collection/get", { collection_id: collectionId });
    expect(get.body.data.service_url).toBe(PUBLIC_BASE_URL);
    expect(get.body.data.type).toBe("project-collection");
    expect(get.body.data.wiki_binding_count).toBe(10);
    expect(get.body.data.unique_wiki_count).toBe(10);
    expect(get.body.data.status).toBe("ready");
  });

  it("lists the collection's projects with their wiki bindings", async () => {
    const res = await call("/project-collection/project/list", { collection_id: collectionId });
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(10);

    const detail = await call("/project-collection/project/get", { project_id: projectIds[0] });
    expect(detail.body.data.assets).toHaveLength(1);
    expect(detail.body.data.assets[0].asset_type).toBe("wiki");
  });
});

describe("cross-project search through the real server", () => {
  it("searches all ten projects in one request over real BM25 indexes", async () => {
    const res = await call("/project-collection/wiki/search", {
      collection_id: collectionId, query: "chunking", limit: 50,
    });
    expect(res.status).toBe(200);
    expect(res.body.code).toBe(0);
    expect(res.body.data.stats.project_count).toBe(10);
    expect(res.body.data.stats.unique_wiki_count).toBe(10);
    expect(res.body.data.stats.searched_wiki_count).toBe(10);
    expect(res.body.data.stats.partial).toBe(false);
    expect(new Set(res.body.data.results.map((r: any) => r.project_id)).size).toBe(10);

    const first = res.body.data.results[0];
    expect(first.location).toMatch(/^wiki\/concepts\//);
    expect(typeof first.raw_score).toBe("number");
    expect(first.fusion_score).toBeGreaterThan(0);
  });

  it("honours a project subset", async () => {
    const subset = projectIds.slice(0, 3);
    const res = await call("/project-collection/wiki/search", {
      collection_id: collectionId, query: "chunking", project_ids: subset,
    });
    expect(res.body.data.stats.project_count).toBe(3);
    expect(new Set(res.body.data.results.map((r: any) => r.project_id))).toEqual(new Set(subset));
  });

  it("400s a wrong-prefix collection_id rather than 404", async () => {
    const res = await call("/project-collection/wiki/search", { collection_id: "wiki-12345678", query: "x" });
    expect(res.status).toBe(400);
  });
});

describe("Agent self-discovery through the real server", () => {
  it("tools/list resolves a pc- id to the read-only collection tools", async () => {
    const res = await call("/tools/list", { knowledge_id: collectionId });
    expect(res.status).toBe(200);
    expect(res.body.data.type).toBe("project-collection");
    expect(res.body.data.tools.map((t: any) => t.name).sort()).toEqual(["list_projects", "search_wikis"]);
  });

  it("tools/call runs search_wikis across ten projects", async () => {
    const res = await call("/tools/call", {
      knowledge_id: collectionId, tool_name: "search_wikis", params: { query: "chunking", limit: 50 },
    });
    expect(res.status).toBe(200);
    expect(res.body.data.stats.project_count).toBe(10);
    expect(new Set(res.body.data.results.map((r: any) => r.project_id)).size).toBe(10);
  });

  it("tools/call rejects a non-whitelisted tool with 403", async () => {
    for (const toolName of ["delete", "create", "asset_bind"]) {
      const res = await call("/tools/call", { knowledge_id: collectionId, tool_name: toolName, params: {} });
      expect(res.status, toolName).toBe(403);
    }
  });

  it("leaves the existing single-wiki tools working", async () => {
    const detail = await call("/project-collection/project/get", { project_id: projectIds[0] });
    const wikiId = detail.body.data.assets[0].asset_id;

    const list = await call("/tools/list", { knowledge_id: wikiId });
    expect(list.body.data.type).toBe("wiki");

    const search = await call("/tools/call", {
      knowledge_id: wikiId, tool_name: "search", params: { query: "chunking" },
    });
    expect(search.status).toBe(200);
    expect(search.body.data.count).toBeGreaterThan(0);
  });

  it("isolates another tenant on every project-collection entry point", async () => {
    const other = "mem-other";
    expect((await call("/project-collection/get", { collection_id: collectionId }, other)).status).toBe(404);
    expect((await call("/project-collection/wiki/search", { collection_id: collectionId, query: "x" }, other)).status).toBe(404);
    expect((await call("/tools/list", { knowledge_id: collectionId }, other)).status).toBe(404);
  });
});
