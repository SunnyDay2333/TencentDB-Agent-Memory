import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";

import { createWorkspaceRoutes } from "./workspace.js";
import type { WikiSearchFn } from "../retrieval/index.js";
import {
  createHarness,
  createTestWorkspaceRetriever,
  makeWiki,
  seedTenRepositories,
  SERVICE_A,
  SERVICE_B,
  TEAM_A,
  type TestHarness,
  type TenRepositoryFixture,
} from "../store/__fixtures__/workspace.js";
import { makeFakeWikiSearch, type FakeHit } from "../store/__fixtures__/wiki-search.js";

let h: TestHarness;
let fixture: TenRepositoryFixture;
let calls: Array<{ wikiId: string; query: string; limit: number }>;

function buildApp(searchWiki: WikiSearchFn, withSearch = true): Hono {
  const app = new Hono();
  const api = new Hono();
  api.route(
    "/workspace",
    createWorkspaceRoutes({
      workspaceService: h.service,
      workspaceRetriever: withSearch
        ? createTestWorkspaceRetriever(h, searchWiki)
        : undefined,
    }),
  );
  app.route("/v3", api);
  return app;
}

function hitsForFixture(f: TenRepositoryFixture, per = 1): Record<string, FakeHit[]> {
  const hits: Record<string, FakeHit[]> = {};
  for (const wikiIds of f.wikiIdsByRepository.values()) {
    for (const wikiId of wikiIds) {
      hits[wikiId] = Array.from({ length: per }, (_, i) => ({
        path: `wiki/concepts/chunking-${i}.md`,
        title: `Chunking ${i}`,
        score: 9 - i,
      }));
    }
  }
  return hits;
}

let app: Hono;

function search(body: unknown, serviceId: string | null = SERVICE_A) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (serviceId) headers["x-tdai-service-id"] = serviceId;
  return app.request("/v3/workspace/wiki/search", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function json(res: Response): Promise<{ code: number; message: string; data: any }> {
  return (await res.json()) as { code: number; message: string; data: any };
}

beforeEach(() => {
  h = createHarness();
  fixture = seedTenRepositories(h);
  calls = [];
  app = buildApp(makeFakeWikiSearch({ hits: hitsForFixture(fixture), calls }));
});

describe("POST /v3/workspace/wiki/search — validation", () => {
  it("requires the service-id header", async () => {
    expect((await search({ workspace_id: fixture.workspaceId, query: "q" }, null)).status).toBe(400);
  });

  it("requires workspace_id and a non-empty query", async () => {
    expect((await search({ query: "q" })).status).toBe(400);
    expect((await search({ workspace_id: fixture.workspaceId })).status).toBe(400);
    expect((await search({ workspace_id: fixture.workspaceId, query: "   " })).status).toBe(400);
    expect((await search({ workspace_id: fixture.workspaceId, query: "x".repeat(2001) })).status).toBe(400);
  });

  it("rejects a malformed repository_ids payload", async () => {
    expect((await search({ workspace_id: fixture.workspaceId, query: "q", repository_ids: "repo-1" })).status).toBe(400);
    expect((await search({ workspace_id: fixture.workspaceId, query: "q", repository_ids: [1, 2] })).status).toBe(400);
    expect((await search({ workspace_id: fixture.workspaceId, query: "q", repository_ids: ["../x"] })).status).toBe(400);
  });

  it("400s repository_ids that are not members of the workspace", async () => {
    const { row: outsider } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "Outsider" });
    const res = await search({
      workspace_id: fixture.workspaceId,
      query: "q",
      repository_ids: [outsider.repository_id],
    });
    expect(res.status).toBe(400);
    expect((await json(res)).message).toContain(outsider.repository_id);
  });

  it("404s a workspace from another tenant", async () => {
    expect((await search({ workspace_id: fixture.workspaceId, query: "q" }, SERVICE_B)).status).toBe(404);
  });

  it("503s when the search engine is not wired", async () => {
    app = buildApp(makeFakeWikiSearch({ hits: {} }), false);
    expect((await search({ workspace_id: fixture.workspaceId, query: "q" })).status).toBe(503);
  });
});

describe("POST /v3/workspace/wiki/search — results", () => {
  /**
   * The seeded fixture is deliberately featureless (`Repository 01`..`Repository 10`
   * with no descriptions), so a topical query has nothing to route on. That makes it the
   * right fixture for the pipeline-shape assertions below, and it exercises the
   * deterministic fallback path at the same time. Routing QUALITY is measured against
   * the microservice fixture in `retrieval/repository-retriever.test.ts`.
   */
  it("returns the documented response shape", async () => {
    const res = await search({
      workspace_id: fixture.workspaceId,
      query: "比较这些仓库的文档切分方法",
      retrieval_mode: "exhaustive",
    });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.code).toBe(0);

    expect(body.data.workspace).toEqual({ workspace_id: fixture.workspaceId, name: "RAG Related Work" });
    expect(body.data.query).toBe("比较这些仓库的文档切分方法");
    expect(body.data.results).toHaveLength(10);
    expect(body.data.groups).toHaveLength(10);
    expect(body.data.failures).toEqual([]);
    expect(body.data.stats).toEqual({
      workspace_repository_count: 10,
      repository_candidate_count: 10,
      selected_repository_count: 10,
      wiki_binding_count: 10,
      unique_wiki_count: 10,
      searched_wiki_count: 10,
      failed_wiki_count: 0,
      attribution_failure_count: 0,
      candidate_count: 10,
      reranked_candidate_count: 10,
      returned_count: 10,
      partial: false,
      routing_fallback: false,
      retrieval_mode: "exhaustive",
      ranking_source: "fallback",
      routing_latency_ms: expect.any(Number),
      retrieval_latency_ms: expect.any(Number),
      rerank_latency_ms: expect.any(Number),
      total_latency_ms: expect.any(Number),
    });

    const first = body.data.results[0];
    for (const field of [
      "repository_id",
      "repository_name",
      "source_type",
      "asset_id",
      "title",
      "location",
      "snippet",
      "repository_score",
      "local_rank",
      "raw_score",
      "rerank_score",
      "ranking_score",
      "ranking_source",
      "metadata",
    ]) {
      expect(first, `missing ${field}`).toHaveProperty(field);
    }
    expect(first.metadata.page_ref).toBe(first.location);
    // The retired RRF field must not be anywhere in the payload.
    expect(JSON.stringify(body)).not.toContain("fusion_score");
  });

  it("routes by default instead of opening every wiki", async () => {
    const body = await json(await search({ workspace_id: fixture.workspaceId, query: "chunking" }));
    expect(body.data.stats.retrieval_mode).toBe("routed");
    expect(body.data.stats.workspace_repository_count).toBe(10);
    expect(body.data.stats.selected_repository_count).toBeLessThan(10);
    expect(body.data.stats.searched_wiki_count).toBeLessThan(10);
    // Only the selected wikis are actually queried — the rest are never touched.
    expect(calls.length).toBe(body.data.stats.searched_wiki_count);
  });

  it("marks a routing fallback when the query matches no repository profile", async () => {
    const body = await json(await search({ workspace_id: fixture.workspaceId, query: "chunking" }));
    // The featureless fixture cannot match lexically, so this is the fallback path.
    expect(body.data.stats.routing_fallback).toBe(true);
    expect(body.data.stats.selected_repository_count).toBeGreaterThan(0);
  });

  it("honours a repository subset", async () => {
    const subset = [fixture.repositoryIds[1], fixture.repositoryIds[6]];
    const body = await json(
      await search({
        workspace_id: fixture.workspaceId,
        query: "q",
        repository_ids: subset,
        retrieval_mode: "exhaustive",
      }),
    );
    expect(body.data.stats.workspace_repository_count).toBe(2);
    expect(new Set(body.data.results.map((r: any) => r.repository_id))).toEqual(new Set(subset));
  });

  it("honours limit and the internal per_wiki_limit", async () => {
    app = buildApp(makeFakeWikiSearch({ hits: hitsForFixture(fixture, 5), calls }));
    const body = await json(
      await search({
        workspace_id: fixture.workspaceId,
        query: "q",
        limit: 7,
        per_wiki_limit: 3,
        retrieval_mode: "exhaustive",
      }),
    );
    expect(calls.every((c) => c.limit === 3)).toBe(true);
    expect(body.data.results).toHaveLength(7);
    expect(body.data.stats.candidate_count).toBe(30);
    expect(body.data.stats.returned_count).toBe(7);
  });

  it("rejects an unknown retrieval_mode rather than silently defaulting", async () => {
    const res = await search({ workspace_id: fixture.workspaceId, query: "q", retrieval_mode: "magic" });
    expect(res.status).toBe(400);
    expect((await json(res)).message).toContain("retrieval_mode");
  });

  it("returns debug detail only when asked", async () => {
    const plain = await json(await search({ workspace_id: fixture.workspaceId, query: "q" }));
    expect(plain.data.debug).toBeUndefined();

    const debug = await json(await search({ workspace_id: fixture.workspaceId, query: "q", debug: true }));
    expect(debug.data.debug.selected_repositories).toHaveLength(
      debug.data.stats.selected_repository_count,
    );
  });

  it("returns a structurally valid empty result for an empty workspace", async () => {
    const { row } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "Empty" });
    const res = await search({ workspace_id: row.workspace_id, query: "q" });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.data.results).toEqual([]);
    expect(body.data.groups).toEqual([]);
    expect(body.data.stats.partial).toBe(false);
    expect(body.data.stats.workspace_repository_count).toBe(0);
  });

  it("reports partial failure but still returns the healthy repositories", async () => {
    const brokenRepository = fixture.repositoryIds[2];
    const brokenWiki = fixture.wikiIdsByRepository.get(brokenRepository)![0];
    const notReadyRepository = fixture.repositoryIds[5];
    const notReadyWiki = fixture.wikiIdsByRepository.get(notReadyRepository)![0];
    h.assetStore.updateWikiStatus(SERVICE_A, notReadyWiki, { status: "failed" });

    app = buildApp(
      makeFakeWikiSearch({ hits: hitsForFixture(fixture), errors: { [brokenWiki]: "index corrupt" } }),
    );

    const res = await search({
      workspace_id: fixture.workspaceId,
      query: "q",
      retrieval_mode: "exhaustive",
    });
    expect(res.status).toBe(200);
    const body = await json(res);

    expect(body.data.results).toHaveLength(8);
    expect(body.data.stats.partial).toBe(true);
    expect(body.data.stats.failed_wiki_count).toBe(2);
    const reasons = body.data.failures.map((f: any) => f.reason).sort();
    expect(reasons).toEqual(["error", "not_ready"]);
    // Failures name the repository, not just the asset — an Agent needs to know what is missing.
    expect(body.data.failures.every((f: any) => f.repository_id && f.repository_name)).toBe(true);
  });

  it("includes an unready-wiki repository in stats but not in results", async () => {
    const repositoryId = fixture.repositoryIds[0];
    const wikiId = fixture.wikiIdsByRepository.get(repositoryId)![0];
    h.assetStore.updateWikiStatus(SERVICE_A, wikiId, { status: "pending" });

    const body = await json(
      await search({ workspace_id: fixture.workspaceId, query: "q", retrieval_mode: "exhaustive" }),
    );
    expect(body.data.stats.workspace_repository_count).toBe(10);
    expect(body.data.stats.wiki_binding_count).toBe(10);
    expect(body.data.stats.searched_wiki_count).toBe(9);
    expect(body.data.results.some((r: any) => r.repository_id === repositoryId)).toBe(false);
  });

  it("expands a repository bound to several wikis", async () => {
    const repositoryId = fixture.repositoryIds[0];
    const extra = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "Extra");
    h.service.bindAsset(SERVICE_A, repositoryId, "wiki", extra.wiki_id, TEAM_A);
    const hits = hitsForFixture(fixture);
    hits[extra.wiki_id] = [{ path: "wiki/sources/paper.md", title: "Paper", score: 7 }];
    app = buildApp(makeFakeWikiSearch({ hits, calls }));

    const body = await json(
      await search({ workspace_id: fixture.workspaceId, query: "q", retrieval_mode: "exhaustive" }),
    );
    expect(body.data.stats.wiki_binding_count).toBe(11);
    const forRepository = body.data.results.filter((r: any) => r.repository_id === repositoryId);
    expect(forRepository).toHaveLength(2);
  });
});
