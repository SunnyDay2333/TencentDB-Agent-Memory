import { describe, it, expect, beforeEach } from "vitest";

import { WorkspaceRetriever, RRF_K } from "../store/index.js";
import type { WorkspaceSearchResponse, WikiSearchFn } from "../store/index.js";
import {
  createHarness,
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

beforeEach(() => {
  h = createHarness();
});

function makeService(searchWiki: WikiSearchFn): WorkspaceRetriever {
  return new WorkspaceRetriever({
    workspaceService: h.service,
    assetStore: h.assetStore,
    searchWiki,
  });
}

/** Give every wiki in the fixture one hit, so each repository contributes evidence. */
function hitsForFixture(fixture: TenRepositoryFixture, per = 1): Record<string, FakeHit[]> {
  const hits: Record<string, FakeHit[]> = {};
  for (const [repositoryId, wikiIds] of fixture.wikiIdsByRepository) {
    for (const wikiId of wikiIds) {
      hits[wikiId] = Array.from({ length: per }, (_, i) => ({
        path: `wiki/concepts/chunking-${i}.md`,
        title: `Chunking ${i}`,
        snippet: `chunking strategy of ${repositoryId}`,
        score: 9 - i,
      }));
    }
  }
  return hits;
}

async function ok(
  service: WorkspaceRetriever,
  params: Parameters<WorkspaceRetriever["search"]>[0],
): Promise<WorkspaceSearchResponse> {
  const outcome = await service.search(params);
  if (outcome.kind !== "ok") throw new Error(`expected ok, got ${outcome.kind}`);
  return outcome.response;
}

describe("ten-repository acceptance", () => {
  it("searches ten repositories in a single request", async () => {
    const fixture = seedTenRepositories(h);
    const calls: Array<{ wikiId: string; query: string; limit: number }> = [];
    const service = makeService(makeFakeWikiSearch({ hits: hitsForFixture(fixture), calls }));

    const res = await ok(service, {
      serviceId: SERVICE_A,
      workspaceId: fixture.workspaceId,
      query: "比较这些项目的文档切分方法",
    });

    expect(res.stats.repository_count).toBe(10);
    expect(res.stats.wiki_binding_count).toBe(10);
    expect(res.stats.unique_wiki_count).toBe(10);
    expect(res.stats.searched_wiki_count).toBe(10);
    expect(res.stats.failed_wiki_count).toBe(0);
    expect(res.stats.partial).toBe(false);
    expect(res.results).toHaveLength(10);
    expect(res.groups).toHaveLength(10);
    // One engine call per wiki — no N× re-querying.
    expect(calls).toHaveLength(10);
    expect(new Set(calls.map((c) => c.wikiId)).size).toBe(10);
    // Every repository is represented.
    expect(new Set(res.results.map((r) => r.repository_id)).size).toBe(10);
  });

  it("returns full evidence fields on every result", async () => {
    const fixture = seedTenRepositories(h);
    const service = makeService(makeFakeWikiSearch({ hits: hitsForFixture(fixture) }));
    const res = await ok(service, {
      serviceId: SERVICE_A,
      workspaceId: fixture.workspaceId,
      query: "chunking",
    });

    for (const evidence of res.results) {
      expect(evidence.repository_id).toMatch(/^repo-/);
      expect(evidence.repository_name).toBeTruthy();
      expect(evidence.source_type).toBe("wiki");
      expect(evidence.asset_id).toMatch(/^wiki-/);
      expect(evidence.title).toBeTruthy();
      expect(evidence.location).toBe("wiki/concepts/chunking-0.md");
      expect(evidence.snippet).toContain("chunking strategy of");
      expect(evidence.local_rank).toBe(1);
      expect(evidence.raw_score).toBe(9);
      expect(evidence.fusion_score).toBeCloseTo(1 / (RRF_K + 1), 12);
      expect(evidence.metadata).toMatchObject({
        wiki_id: evidence.asset_id,
        page_ref: "wiki/concepts/chunking-0.md",
        page_type: "concept",
      });
    }
  });

  it("groups results by repository with indexes into the global list", async () => {
    const fixture = seedTenRepositories(h);
    const service = makeService(makeFakeWikiSearch({ hits: hitsForFixture(fixture, 2) }));
    const res = await ok(service, {
      serviceId: SERVICE_A,
      workspaceId: fixture.workspaceId,
      query: "chunking",
      limit: 20,
    });

    expect(res.results).toHaveLength(20);
    expect(res.groups).toHaveLength(10);
    const totalGrouped = res.groups.reduce((n, g) => n + g.result_count, 0);
    expect(totalGrouped).toBe(res.results.length);
    for (const group of res.groups) {
      expect(group.result_indexes).toHaveLength(group.result_count);
      for (const index of group.result_indexes) {
        expect(res.results[index].repository_id).toBe(group.repository_id);
      }
    }
  });
});

describe("multi-wiki repositories", () => {
  it("expands one repository into several wikis", async () => {
    const fixture = seedTenRepositories(h);
    const repositoryId = fixture.repositoryIds[0];
    const extra = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "LightRAG extra");
    h.service.bindAsset(SERVICE_A, repositoryId, "wiki", extra.wiki_id, TEAM_A);

    const hits = hitsForFixture(fixture);
    hits[extra.wiki_id] = [{ path: "wiki/sources/paper.md", title: "Paper", score: 8 }];
    const calls: Array<{ wikiId: string; query: string; limit: number }> = [];
    const service = makeService(makeFakeWikiSearch({ hits, calls }));

    const res = await ok(service, {
      serviceId: SERVICE_A,
      workspaceId: fixture.workspaceId,
      query: "chunking",
    });

    expect(res.stats.wiki_binding_count).toBe(11);
    expect(res.stats.unique_wiki_count).toBe(11);
    expect(res.stats.searched_wiki_count).toBe(11);
    expect(calls).toHaveLength(11);
    const projectResults = res.results.filter((r) => r.repository_id === repositoryId);
    expect(projectResults).toHaveLength(2);
    expect(new Set(projectResults.map((r) => r.asset_id)).size).toBe(2);
  });

  it("keeps one wiki shared by two repositories as two distinct pieces of evidence", async () => {
    const { row: workspace } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "C" });
    const shared = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "Shared Wiki");
    const repositoryIds: string[] = [];
    for (const name of ["Alpha", "Beta"]) {
      const { row } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name });
      h.service.bindRepository(SERVICE_A, workspace.workspace_id, row.repository_id, TEAM_A);
      h.service.bindAsset(SERVICE_A, row.repository_id, "wiki", shared.wiki_id, TEAM_A);
      repositoryIds.push(row.repository_id);
    }

    const calls: Array<{ wikiId: string; query: string; limit: number }> = [];
    const service = makeService(
      makeFakeWikiSearch({ hits: { [shared.wiki_id]: [{ path: "wiki/a.md", score: 5 }] }, calls }),
    );
    const res = await ok(service, {
      serviceId: SERVICE_A,
      workspaceId: workspace.workspace_id,
      query: "q",
    });

    // The index is queried once…
    expect(calls).toHaveLength(1);
    // …but repository attribution is preserved: two results, one per owning repository.
    expect(res.results).toHaveLength(2);
    expect(res.results.map((r) => r.repository_id).sort()).toEqual([...repositoryIds].sort());
    expect(res.groups).toHaveLength(2);
    // Two bindings, one underlying wiki, searched exactly once.
    expect(res.stats.wiki_binding_count).toBe(2);
    expect(res.stats.unique_wiki_count).toBe(1);
    expect(res.stats.searched_wiki_count).toBe(1);
  });
});

describe("repository subset filtering", () => {
  it("searches only the requested repositories", async () => {
    const fixture = seedTenRepositories(h);
    const subset = [fixture.repositoryIds[2], fixture.repositoryIds[7]];
    const calls: Array<{ wikiId: string; query: string; limit: number }> = [];
    const service = makeService(makeFakeWikiSearch({ hits: hitsForFixture(fixture), calls }));

    const res = await ok(service, {
      serviceId: SERVICE_A,
      workspaceId: fixture.workspaceId,
      query: "chunking",
      repositoryIds: subset,
    });

    expect(res.stats.repository_count).toBe(2);
    expect(res.stats.wiki_binding_count).toBe(2);
    expect(calls).toHaveLength(2);
    expect(new Set(res.results.map((r) => r.repository_id))).toEqual(new Set(subset));
  });

  it("rejects repository_ids outside the workspace instead of quietly narrowing", async () => {
    const fixture = seedTenRepositories(h);
    const { row: outsider } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "Outsider" });
    const service = makeService(makeFakeWikiSearch({ hits: hitsForFixture(fixture) }));

    const outcome = await service.search({
      serviceId: SERVICE_A,
      workspaceId: fixture.workspaceId,
      query: "chunking",
      repositoryIds: [fixture.repositoryIds[0], outsider.repository_id],
    });
    expect(outcome).toEqual({ kind: "invalid_repository_ids", repositoryIds: [outsider.repository_id] });
  });

  it("deduplicates repeated repository_ids", async () => {
    const fixture = seedTenRepositories(h);
    const calls: Array<{ wikiId: string; query: string; limit: number }> = [];
    const service = makeService(makeFakeWikiSearch({ hits: hitsForFixture(fixture), calls }));
    const res = await ok(service, {
      serviceId: SERVICE_A,
      workspaceId: fixture.workspaceId,
      query: "chunking",
      repositoryIds: [fixture.repositoryIds[0], fixture.repositoryIds[0]],
    });
    expect(res.stats.repository_count).toBe(1);
    expect(calls).toHaveLength(1);
    expect(res.results).toHaveLength(1);
  });
});

describe("empty and unavailable workspaces", () => {
  it("returns a well-formed empty result for an empty workspace", async () => {
    const { row } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "Empty" });
    const service = makeService(makeFakeWikiSearch({ hits: {} }));

    const res = await ok(service, { serviceId: SERVICE_A, workspaceId: row.workspace_id, query: "q" });
    expect(res.results).toEqual([]);
    expect(res.groups).toEqual([]);
    expect(res.failures).toEqual([]);
    expect(res.stats).toEqual({
      repository_count: 0,
      wiki_binding_count: 0,
      unique_wiki_count: 0,
      wiki_count: 0,
      searched_wiki_count: 0,
      failed_wiki_count: 0,
      attribution_failure_count: 0,
      candidate_count: 0,
      returned_count: 0,
      partial: false,
    });
    expect(res.workspace).toEqual({ workspace_id: row.workspace_id, name: "Empty" });
  });

  it("returns an empty result — not an error — when no wiki is ready", async () => {
    const { row: workspace } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "C" });
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    h.service.bindRepository(SERVICE_A, workspace.workspace_id, repository.repository_id, TEAM_A);
    const draft = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "Draft", { ready: false });
    h.service.bindAsset(SERVICE_A, repository.repository_id, "wiki", draft.wiki_id, TEAM_A);

    const service = makeService(makeFakeWikiSearch({ hits: {} }));
    const res = await ok(service, { serviceId: SERVICE_A, workspaceId: workspace.workspace_id, query: "q" });

    expect(res.results).toEqual([]);
    expect(res.failures).toEqual([
      { repository_id: repository.repository_id, repository_name: "P", asset_id: draft.wiki_id, reason: "not_ready", status: "draft" },
    ]);
    expect(res.stats.partial).toBe(true);
    expect(res.stats.searched_wiki_count).toBe(0);
  });

  it("hides a workspace belonging to another tenant", async () => {
    const fixture = seedTenRepositories(h);
    const service = makeService(makeFakeWikiSearch({ hits: hitsForFixture(fixture) }));
    expect(await service.search({ serviceId: SERVICE_B, workspaceId: fixture.workspaceId, query: "q" }))
      .toEqual({ kind: "workspace_not_found" });
  });
});

describe("partial failure", () => {
  it("keeps other repositories' results when one wiki throws", async () => {
    const fixture = seedTenRepositories(h);
    const brokenRepository = fixture.repositoryIds[3];
    const brokenWiki = fixture.wikiIdsByRepository.get(brokenRepository)![0];
    const service = makeService(
      makeFakeWikiSearch({
        hits: hitsForFixture(fixture),
        errors: { [brokenWiki]: "index.db is corrupt" },
      }),
    );

    const res = await ok(service, { serviceId: SERVICE_A, workspaceId: fixture.workspaceId, query: "chunking" });

    expect(res.results).toHaveLength(9);
    expect(res.results.some((r) => r.repository_id === brokenRepository)).toBe(false);
    expect(res.failures).toEqual([
      expect.objectContaining({ repository_id: brokenRepository, asset_id: brokenWiki, reason: "error", message: "index.db is corrupt" }),
    ]);
    expect(res.stats).toMatchObject({
      wiki_binding_count: 10,
      unique_wiki_count: 10,
      searched_wiki_count: 9,
      failed_wiki_count: 1,
      attribution_failure_count: 1,
      returned_count: 9,
      partial: true,
    });
  });

  it("reports a wiki that was deleted after binding as not_found", async () => {
    const fixture = seedTenRepositories(h);
    const repositoryId = fixture.repositoryIds[0];
    const wikiId = fixture.wikiIdsByRepository.get(repositoryId)![0];
    h.assetStore.deleteWiki(SERVICE_A, TEAM_A, wikiId);

    const service = makeService(makeFakeWikiSearch({ hits: hitsForFixture(fixture) }));
    const res = await ok(service, { serviceId: SERVICE_A, workspaceId: fixture.workspaceId, query: "chunking" });

    expect(res.failures).toEqual([
      expect.objectContaining({ repository_id: repositoryId, asset_id: wikiId, reason: "not_found" }),
    ]);
    expect(res.results).toHaveLength(9);
    expect(res.stats.partial).toBe(true);
  });

  it("reports a shared broken wiki once per owning repository", async () => {
    const { row: workspace } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "C" });
    const shared = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "Shared");
    for (const name of ["Alpha", "Beta"]) {
      const { row } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name });
      h.service.bindRepository(SERVICE_A, workspace.workspace_id, row.repository_id, TEAM_A);
      h.service.bindAsset(SERVICE_A, row.repository_id, "wiki", shared.wiki_id, TEAM_A);
    }

    const service = makeService(makeFakeWikiSearch({ hits: {}, errors: { [shared.wiki_id]: "boom" } }));
    const res = await ok(service, { serviceId: SERVICE_A, workspaceId: workspace.workspace_id, query: "q" });

    // Attribution is per (repository, wiki) so both repositories know they lost evidence…
    expect(res.failures).toHaveLength(2);
    expect(res.failures.every((f) => f.reason === "error")).toBe(true);
    expect(res.stats.attribution_failure_count).toBe(2);
    // …but the wiki itself failed once, and is counted once.
    expect(res.stats.failed_wiki_count).toBe(1);
    expect(res.stats.unique_wiki_count).toBe(1);
    expect(res.stats.wiki_binding_count).toBe(2);
  });

  it("truncates a very long engine error message", async () => {
    const fixture = seedTenRepositories(h);
    const wikiId = fixture.wikiIdsByRepository.get(fixture.repositoryIds[0])![0];
    const service = makeService(makeFakeWikiSearch({ hits: {}, errors: { [wikiId]: "x".repeat(2000) } }));
    const res = await ok(service, { serviceId: SERVICE_A, workspaceId: fixture.workspaceId, query: "q" });
    expect(res.failures[0].message!.length).toBe(500);
  });
});

describe("ranking and determinism", () => {
  it("orders by RRF rank, never by raw BM25 magnitude", async () => {
    const { row: workspace } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "C" });
    const wikis: string[] = [];
    for (const name of ["Alpha", "Beta"]) {
      const { row } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name });
      h.service.bindRepository(SERVICE_A, workspace.workspace_id, row.repository_id, TEAM_A);
      const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, `${name} wiki`);
      h.service.bindAsset(SERVICE_A, row.repository_id, "wiki", wiki.wiki_id, TEAM_A);
      wikis.push(wiki.wiki_id);
    }

    // Beta's rank-1 hit has a far SMALLER raw score than Alpha's rank-2 hit.
    // Rank fusion must still place both rank-1 hits above both rank-2 hits.
    const service = makeService(
      makeFakeWikiSearch({
        hits: {
          [wikis[0]]: [
            { path: "a1.md", score: 900 },
            { path: "a2.md", score: 800 },
          ],
          [wikis[1]]: [
            { path: "b1.md", score: 0.4 },
            { path: "b2.md", score: 0.2 },
          ],
        },
      }),
    );
    const res = await ok(service, { serviceId: SERVICE_A, workspaceId: workspace.workspace_id, query: "q" });

    expect(res.results.map((r) => r.location)).toEqual(["a1.md", "b1.md", "a2.md", "b2.md"]);
    expect(res.results[0].raw_score).toBe(900);
    expect(res.results[1].raw_score).toBe(0.4);
    expect(res.results[0].fusion_score).toBe(res.results[1].fusion_score);
    expect(res.results[0].local_rank).toBe(1);
    expect(res.results[1].local_rank).toBe(1);
  });

  it("produces the same ordering across repeated identical requests", async () => {
    const fixture = seedTenRepositories(h);
    const service = makeService(makeFakeWikiSearch({ hits: hitsForFixture(fixture, 3), async: true }));
    const params = { serviceId: SERVICE_A, workspaceId: fixture.workspaceId, query: "chunking", limit: 30 };

    const first = (await ok(service, params)).results.map((r) => `${r.repository_id}|${r.asset_id}|${r.location}`);
    for (let i = 0; i < 5; i++) {
      const again = (await ok(service, params)).results.map((r) => `${r.repository_id}|${r.asset_id}|${r.location}`);
      expect(again).toEqual(first);
    }
  });

  it("deduplicates a duplicate candidate emitted by one engine", async () => {
    const { row: workspace } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "C" });
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    h.service.bindRepository(SERVICE_A, workspace.workspace_id, repository.repository_id, TEAM_A);
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");
    h.service.bindAsset(SERVICE_A, repository.repository_id, "wiki", wiki.wiki_id, TEAM_A);

    const service = makeService(
      makeFakeWikiSearch({
        hits: {
          [wiki.wiki_id]: [
            { path: "dup.md", score: 5 },
            { path: "dup.md", score: 4 },
            { path: "other.md", score: 3 },
          ],
        },
      }),
    );
    const res = await ok(service, { serviceId: SERVICE_A, workspaceId: workspace.workspace_id, query: "q" });

    expect(res.results.map((r) => r.location)).toEqual(["dup.md", "other.md"]);
    // Representative keeps the better rank; the duplicate still contributes to the score.
    expect(res.results[0].local_rank).toBe(1);
    expect(res.results[0].fusion_score).toBeCloseTo(1 / (RRF_K + 1) + 1 / (RRF_K + 2), 12);
  });
});

describe("server-side limits", () => {
  it("clamps limit, per_wiki_limit and concurrency to safe bounds", async () => {
    const fixture = seedTenRepositories(h);
    const calls: Array<{ wikiId: string; query: string; limit: number }> = [];
    const service = makeService(makeFakeWikiSearch({ hits: hitsForFixture(fixture, 5), calls }));

    const res = await ok(service, {
      serviceId: SERVICE_A,
      workspaceId: fixture.workspaceId,
      query: "chunking",
      limit: 100000,
      perWikiLimit: 99999,
      concurrency: 9999,
    });
    // per_wiki_limit clamped to 50 (fixture only has 5 hits each).
    expect(calls.every((c) => c.limit === 50)).toBe(true);
    // Global limit clamped to 200; only 50 candidates exist.
    expect(res.results).toHaveLength(50);
  });

  it("applies the default global limit and truncates the fused list", async () => {
    const fixture = seedTenRepositories(h);
    const service = makeService(makeFakeWikiSearch({ hits: hitsForFixture(fixture, 5) }));
    const res = await ok(service, { serviceId: SERVICE_A, workspaceId: fixture.workspaceId, query: "chunking" });

    expect(res.stats.candidate_count).toBe(50);
    expect(res.stats.returned_count).toBe(20);
    expect(res.results).toHaveLength(20);
  });

  it("never runs more wiki queries at once than the concurrency bound", async () => {
    const fixture = seedTenRepositories(h);
    let inFlight = 0;
    let peak = 0;
    const service = makeService(
      makeFakeWikiSearch({
        hits: hitsForFixture(fixture),
        async: true,
        onEnter: () => {
          inFlight++;
          peak = Math.max(peak, inFlight);
        },
        onExit: () => {
          inFlight--;
        },
      }),
    );

    await ok(service, {
      serviceId: SERVICE_A,
      workspaceId: fixture.workspaceId,
      query: "chunking",
      concurrency: 3,
    });
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThan(1);
  });
});
