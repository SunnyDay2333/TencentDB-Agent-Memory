/**
 * Ten-repository acceptance test against the REAL wiki engine.
 *
 * No mocks below the service seam: ten actual wiki directories on disk, indexed by the
 * production `createWikiSourceManager` (FTS5 + BM25), queried through the production
 * `wikiMgr.search`. No LLM call, no network, no cloned repository — the fixture writes
 * markdown directly, which is exactly what `sync()` consumes.
 *
 * This is what proves the cross-repository layer works over the existing engine rather than
 * over a convenient stand-in.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createWikiSourceManager, type WikiSourceManager } from "../engines/wiki/index.js";
import { WorkspaceRetriever } from "./workspace-retriever.js";
import {
  createHarness,
  makeWiki,
  SERVICE_A,
  TEAM_A,
  type TestHarness,
} from "../store/__fixtures__/workspace.js";

/** Ten repositories with genuinely different chunking answers, so evidence is comparable. */
const PROJECTS: Array<{ name: string; chunking: string; retriever: string }> = [
  { name: "LightRAG", chunking: "fixed size token window chunking with overlap", retriever: "hybrid sparse dense retriever" },
  { name: "GraphRAG", chunking: "hierarchical community chunking over entity graph", retriever: "graph traversal retriever" },
  { name: "RAGFlow", chunking: "layout aware chunking driven by document parser", retriever: "dense vector retriever" },
  { name: "Haystack", chunking: "recursive character chunking by separator", retriever: "bm25 sparse retriever" },
  { name: "LlamaIndex", chunking: "sentence window chunking with metadata", retriever: "vector store retriever" },
  { name: "Verba", chunking: "semantic chunking using embedding similarity", retriever: "weaviate hybrid retriever" },
  { name: "Dify", chunking: "paragraph chunking with configurable delimiter", retriever: "keyword and vector retriever" },
  { name: "Quivr", chunking: "fixed chunking of 512 tokens", retriever: "supabase vector retriever" },
  { name: "Danswer", chunking: "section chunking preserving headings", retriever: "hybrid retriever with reranker" },
  { name: "PrivateGPT", chunking: "token chunking with sliding overlap", retriever: "local embedding retriever" },
];

let h: TestHarness;
let wikiMgr: WikiSourceManager;
let root: string;
let service: WorkspaceRetriever;
let workspaceId: string;
let repositoryIdByName: Map<string, string>;

/** Write a small but real wiki on disk, then register + index it through the engine. */
function buildWikiOnDisk(wikiId: string, spec: { name: string; chunking: string; retriever: string }): void {
  const dir = join(root, wikiId);
  mkdirSync(join(dir, "wiki", "concepts"), { recursive: true });
  writeFileSync(
    join(dir, "wiki", "concepts", "chunking.md"),
    `---\ntype: concept\ntitle: ${spec.name} Chunking\ndescription: how ${spec.name} splits documents\n---\n\n# Chunking\n\n${spec.name} uses ${spec.chunking}. Document chunking happens before indexing.\n`,
    "utf-8",
  );
  writeFileSync(
    join(dir, "wiki", "concepts", "retrieval.md"),
    `---\ntype: concept\ntitle: ${spec.name} Retrieval\ndescription: how ${spec.name} retrieves\n---\n\n# Retrieval\n\n${spec.name} retrieves with ${spec.retriever}.\n`,
    "utf-8",
  );
  const state = wikiMgr.init({ name: wikiId, path: dir });
  if (state.status !== "ready") throw new Error(`wiki fixture not ready: ${state.error}`);
}

beforeEach(() => {
  h = createHarness();
  root = mkdtempSync(join(tmpdir(), "ws-wiki-e2e-"));
  wikiMgr = createWikiSourceManager(join(root, "_engines"));
  service = new WorkspaceRetriever({
    workspaceService: h.service,
    assetStore: h.assetStore,
    searchWiki: (wikiId, query, limit) => wikiMgr.search(wikiId, query, limit),
  });

  const { row: workspace } = h.service.createWorkspace({
    service_id: SERVICE_A,
    team_id: TEAM_A,
    name: "RAG Related Work",
  });
  workspaceId = workspace.workspace_id;
  repositoryIdByName = new Map();

  PROJECTS.forEach((spec, index) => {
    const { row: repository } = h.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: spec.name,
    });
    repositoryIdByName.set(spec.name, repository.repository_id);
    h.service.bindRepository(SERVICE_A, workspaceId, repository.repository_id, TEAM_A, index);

    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, `${spec.name} Wiki`);
    h.service.bindAsset(SERVICE_A, repository.repository_id, "wiki", wiki.wiki_id, TEAM_A);
    buildWikiOnDisk(wiki.wiki_id, spec);
  });
});

afterEach(() => {
  for (const state of wikiMgr.list()) {
    try {
      wikiMgr.remove(state.name);
    } catch {
      /* best effort */
    }
  }
  try {
    rmSync(root, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});

describe("ten real wiki indexes, one query", () => {
  it("returns evidence from all ten repositories in a single call", async () => {
    const outcome = await service.search({
      serviceId: SERVICE_A,
      workspaceId,
      query: "chunking",
      limit: 50,
    });
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") return;
    const res = outcome.response;

    expect(res.stats.repository_count).toBe(10);
    expect(res.stats.wiki_count).toBe(10);
    expect(res.stats.searched_wiki_count).toBe(10);
    expect(res.stats.failed_wiki_count).toBe(0);
    expect(res.stats.partial).toBe(false);
    expect(res.failures).toEqual([]);

    // Every repository produced at least one real BM25 hit.
    expect(new Set(res.results.map((r) => r.repository_id)).size).toBe(10);
    expect(res.groups).toHaveLength(10);

    // Evidence is traceable: real page path, real snippet from the indexed page.
    const light = res.results.find((r) => r.repository_name === "LightRAG")!;
    expect(light.location).toMatch(/^wiki\/concepts\//);
    expect(light.snippet.length).toBeGreaterThan(0);
    expect(light.raw_score).toBeTypeOf("number");
    expect(light.fusion_score).toBeGreaterThan(0);
    expect(light.metadata.wiki_id).toBe(light.asset_id);
  });

  it("surfaces repository-distinguishing content that a Harness can compare", async () => {
    const outcome = await service.search({
      serviceId: SERVICE_A,
      workspaceId,
      query: "semantic chunking embedding similarity",
      limit: 30,
    });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);

    // Verba is the only repository using semantic chunking — it must be found, and its
    // page must be readable back from the reported location.
    const verba = outcome.response.results.find((r) => r.repository_name === "Verba");
    expect(verba).toBeDefined();
    const page = wikiMgr.readPage(verba!.asset_id, verba!.location);
    expect(page).toContain("semantic chunking");
  });

  it("filters to a repository subset over the real engine", async () => {
    const subset = [repositoryIdByName.get("GraphRAG")!, repositoryIdByName.get("Haystack")!];
    const outcome = await service.search({
      serviceId: SERVICE_A,
      workspaceId,
      query: "chunking",
      repositoryIds: subset,
      limit: 50,
    });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);

    expect(outcome.response.stats.repository_count).toBe(2);
    expect(new Set(outcome.response.results.map((r) => r.repository_id))).toEqual(new Set(subset));
  });

  it("keeps nine repositories alive when one wiki is not ready", async () => {
    const repositoryId = repositoryIdByName.get("Dify")!;
    const binding = h.service.listRepositoryAssets(SERVICE_A, repositoryId)![0];
    h.assetStore.updateWikiStatus(SERVICE_A, binding.asset_id, { status: "processing" });

    const outcome = await service.search({ serviceId: SERVICE_A, workspaceId, query: "chunking", limit: 50 });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);

    expect(outcome.response.stats.searched_wiki_count).toBe(9);
    expect(outcome.response.failures).toEqual([
      expect.objectContaining({ repository_id: repositoryId, reason: "not_ready", status: "processing" }),
    ]);
    expect(outcome.response.stats.partial).toBe(true);
    expect(new Set(outcome.response.results.map((r) => r.repository_id)).size).toBe(9);
  });

  it("adds a second wiki to one repository and expands both", async () => {
    const repositoryId = repositoryIdByName.get("LightRAG")!;
    const extra = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "LightRAG Paper Wiki");
    h.service.bindAsset(SERVICE_A, repositoryId, "wiki", extra.wiki_id, TEAM_A);
    buildWikiOnDisk(extra.wiki_id, {
      name: "LightRAG Paper",
      chunking: "chunking ablation study across window sizes",
      retriever: "dual level retriever",
    });

    const outcome = await service.search({ serviceId: SERVICE_A, workspaceId, query: "chunking", limit: 50 });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);

    expect(outcome.response.stats.wiki_count).toBe(11);
    expect(outcome.response.stats.searched_wiki_count).toBe(11);
    const lightResults = outcome.response.results.filter((r) => r.repository_id === repositoryId);
    expect(new Set(lightResults.map((r) => r.asset_id)).size).toBe(2);
  });

  it("does not merge the ten indexes — each wiki is queried on its own index", async () => {
    // A term that only exists in one repository's wiki must not surface other repositories.
    const outcome = await service.search({
      serviceId: SERVICE_A,
      workspaceId,
      query: "weaviate",
      limit: 50,
    });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    const names = new Set(outcome.response.results.map((r) => r.repository_name));
    expect(names.has("Verba")).toBe(true);
    expect(names.size).toBe(1);
  });

  it("is deterministic across repeated identical queries", async () => {
    const run = async () => {
      const outcome = await service.search({ serviceId: SERVICE_A, workspaceId, query: "chunking", limit: 50 });
      if (outcome.kind !== "ok") throw new Error(outcome.kind);
      return outcome.response.results.map((r) => `${r.repository_id}|${r.asset_id}|${r.location}`);
    };
    const first = await run();
    expect(await run()).toEqual(first);
    expect(await run()).toEqual(first);
  });
});
