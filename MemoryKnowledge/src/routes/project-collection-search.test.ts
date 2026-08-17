import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";

import { createProjectCollectionRoutes } from "./project-collection.js";
import { ProjectCollectionSearchService } from "../store/index.js";
import type { WikiSearchFn } from "../store/index.js";
import {
  createHarness,
  makeWiki,
  seedTenProjects,
  SERVICE_A,
  SERVICE_B,
  TEAM_A,
  type TestHarness,
  type TenProjectFixture,
} from "../store/__fixtures__/project-collection.js";
import { makeFakeWikiSearch, type FakeHit } from "../store/__fixtures__/wiki-search.js";

let h: TestHarness;
let fixture: TenProjectFixture;
let calls: Array<{ wikiId: string; query: string; limit: number }>;

function buildApp(searchWiki: WikiSearchFn, withSearch = true): Hono {
  const app = new Hono();
  const api = new Hono();
  api.route(
    "/project-collection",
    createProjectCollectionRoutes({
      collectionService: h.service,
      collectionSearchService: withSearch
        ? new ProjectCollectionSearchService({
            collectionService: h.service,
            assetStore: h.assetStore,
            searchWiki,
          })
        : undefined,
    }),
  );
  app.route("/v3", api);
  return app;
}

function hitsForFixture(f: TenProjectFixture, per = 1): Record<string, FakeHit[]> {
  const hits: Record<string, FakeHit[]> = {};
  for (const wikiIds of f.wikiIdByProject.values()) {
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
  return app.request("/v3/project-collection/wiki/search", {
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
  fixture = seedTenProjects(h);
  calls = [];
  app = buildApp(makeFakeWikiSearch({ hits: hitsForFixture(fixture), calls }));
});

describe("POST /v3/project-collection/wiki/search — validation", () => {
  it("requires the service-id header", async () => {
    expect((await search({ collection_id: fixture.collectionId, query: "q" }, null)).status).toBe(400);
  });

  it("requires collection_id and a non-empty query", async () => {
    expect((await search({ query: "q" })).status).toBe(400);
    expect((await search({ collection_id: fixture.collectionId })).status).toBe(400);
    expect((await search({ collection_id: fixture.collectionId, query: "   " })).status).toBe(400);
    expect((await search({ collection_id: fixture.collectionId, query: "x".repeat(2001) })).status).toBe(400);
  });

  it("rejects a malformed project_ids payload", async () => {
    expect((await search({ collection_id: fixture.collectionId, query: "q", project_ids: "proj-1" })).status).toBe(400);
    expect((await search({ collection_id: fixture.collectionId, query: "q", project_ids: [1, 2] })).status).toBe(400);
    expect((await search({ collection_id: fixture.collectionId, query: "q", project_ids: ["../x"] })).status).toBe(400);
  });

  it("400s project_ids that are not members of the collection", async () => {
    const { row: outsider } = h.service.createProject({ service_id: SERVICE_A, team_id: TEAM_A, name: "Outsider" });
    const res = await search({
      collection_id: fixture.collectionId,
      query: "q",
      project_ids: [outsider.project_id],
    });
    expect(res.status).toBe(400);
    expect((await json(res)).message).toContain(outsider.project_id);
  });

  it("404s a collection from another tenant", async () => {
    expect((await search({ collection_id: fixture.collectionId, query: "q" }, SERVICE_B)).status).toBe(404);
  });

  it("503s when the search engine is not wired", async () => {
    app = buildApp(makeFakeWikiSearch({ hits: {} }), false);
    expect((await search({ collection_id: fixture.collectionId, query: "q" })).status).toBe(503);
  });
});

describe("POST /v3/project-collection/wiki/search — results", () => {
  it("returns the documented response shape for ten projects", async () => {
    const res = await search({ collection_id: fixture.collectionId, query: "比较这些项目的文档切分方法" });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.code).toBe(0);

    expect(body.data.collection).toEqual({ collection_id: fixture.collectionId, name: "RAG Related Work" });
    expect(body.data.query).toBe("比较这些项目的文档切分方法");
    expect(body.data.results).toHaveLength(10);
    expect(body.data.groups).toHaveLength(10);
    expect(body.data.failures).toEqual([]);
    expect(body.data.stats).toEqual({
      project_count: 10,
      wiki_binding_count: 10,
      unique_wiki_count: 10,
      wiki_count: 10,
      searched_wiki_count: 10,
      failed_wiki_count: 0,
      attribution_failure_count: 0,
      candidate_count: 10,
      returned_count: 10,
      partial: false,
    });

    const first = body.data.results[0];
    for (const field of [
      "project_id",
      "project_name",
      "source_type",
      "asset_id",
      "title",
      "location",
      "snippet",
      "local_rank",
      "raw_score",
      "fusion_score",
      "metadata",
    ]) {
      expect(first, `missing ${field}`).toHaveProperty(field);
    }
    expect(first.metadata.page_ref).toBe(first.location);
  });

  it("honours a project subset", async () => {
    const subset = [fixture.projectIds[1], fixture.projectIds[6]];
    const body = await json(await search({ collection_id: fixture.collectionId, query: "q", project_ids: subset }));
    expect(body.data.stats.project_count).toBe(2);
    expect(new Set(body.data.results.map((r: any) => r.project_id))).toEqual(new Set(subset));
  });

  it("honours limit and per_wiki_limit", async () => {
    app = buildApp(makeFakeWikiSearch({ hits: hitsForFixture(fixture, 5), calls }));
    const body = await json(
      await search({ collection_id: fixture.collectionId, query: "q", limit: 7, per_wiki_limit: 3 }),
    );
    expect(calls.every((c) => c.limit === 3)).toBe(true);
    expect(body.data.results).toHaveLength(7);
    expect(body.data.stats.candidate_count).toBe(30);
    expect(body.data.stats.returned_count).toBe(7);
  });

  it("returns a structurally valid empty result for an empty collection", async () => {
    const { row } = h.service.createCollection({ service_id: SERVICE_A, team_id: TEAM_A, name: "Empty" });
    const res = await search({ collection_id: row.collection_id, query: "q" });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.data.results).toEqual([]);
    expect(body.data.groups).toEqual([]);
    expect(body.data.stats.partial).toBe(false);
    expect(body.data.stats.project_count).toBe(0);
  });

  it("reports partial failure but still returns the healthy projects", async () => {
    const brokenProject = fixture.projectIds[2];
    const brokenWiki = fixture.wikiIdByProject.get(brokenProject)![0];
    const notReadyProject = fixture.projectIds[5];
    const notReadyWiki = fixture.wikiIdByProject.get(notReadyProject)![0];
    h.assetStore.updateWikiStatus(SERVICE_A, notReadyWiki, { status: "failed" });

    app = buildApp(
      makeFakeWikiSearch({ hits: hitsForFixture(fixture), errors: { [brokenWiki]: "index corrupt" } }),
    );

    const res = await search({ collection_id: fixture.collectionId, query: "q" });
    expect(res.status).toBe(200);
    const body = await json(res);

    expect(body.data.results).toHaveLength(8);
    expect(body.data.stats.partial).toBe(true);
    expect(body.data.stats.failed_wiki_count).toBe(2);
    const reasons = body.data.failures.map((f: any) => f.reason).sort();
    expect(reasons).toEqual(["error", "not_ready"]);
    // Failures name the project, not just the asset — the Harness needs to know what is missing.
    expect(body.data.failures.every((f: any) => f.project_id && f.project_name)).toBe(true);
  });

  it("includes an unready-wiki project in stats but not in results", async () => {
    const projectId = fixture.projectIds[0];
    const wikiId = fixture.wikiIdByProject.get(projectId)![0];
    h.assetStore.updateWikiStatus(SERVICE_A, wikiId, { status: "pending" });

    const body = await json(await search({ collection_id: fixture.collectionId, query: "q" }));
    expect(body.data.stats.project_count).toBe(10);
    expect(body.data.stats.wiki_binding_count).toBe(10);
    expect(body.data.stats.searched_wiki_count).toBe(9);
    expect(body.data.results.some((r: any) => r.project_id === projectId)).toBe(false);
  });

  it("expands a project bound to several wikis", async () => {
    const projectId = fixture.projectIds[0];
    const extra = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "Extra");
    h.service.bindAsset(SERVICE_A, projectId, "wiki", extra.wiki_id, TEAM_A);
    const hits = hitsForFixture(fixture);
    hits[extra.wiki_id] = [{ path: "wiki/sources/paper.md", title: "Paper", score: 7 }];
    app = buildApp(makeFakeWikiSearch({ hits, calls }));

    const body = await json(await search({ collection_id: fixture.collectionId, query: "q" }));
    expect(body.data.stats.wiki_binding_count).toBe(11);
    const forProject = body.data.results.filter((r: any) => r.project_id === projectId);
    expect(forProject).toHaveLength(2);
  });
});
