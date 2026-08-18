/**
 * WorkspaceRetriever — selective retrieval, failure isolation, evidence shape and stats.
 *
 * The behaviour that matters here is what the prototype got wrong:
 *   - it opened every wiki in the workspace on every query;
 *   - it ordered results by a "fusion score" that was not a relevance signal.
 *
 * So these tests assert that a routed search opens FEWER wikis than the workspace holds
 * while still reaching the relevant one, that ordering carries an explicit
 * `ranking_source`, and that `fusion_score` is gone from the response entirely.
 */

import { describe, it, expect, beforeEach } from "vitest";

import { WorkspaceRetriever, type WorkspaceSearchResponse } from "./workspace-retriever.js";
import { ExhaustiveRepositoryRetriever } from "./repository-retriever.js";
import {
  createMicroserviceWorkspace,
  type MicroserviceWorkspace,
} from "./__fixtures__/workspace-harness.js";
import { ROUTING_CASES } from "./__fixtures__/microservices.js";
import { SERVICE_A, TEAM_A, makeWiki } from "../store/__fixtures__/workspace.js";

let ws: MicroserviceWorkspace;
let retriever: WorkspaceRetriever;

/** Monotonic clock so latency fields are deterministic but still ordered. */
function fakeClock() {
  let t = 0;
  return () => (t += 1);
}

function build(overrides: Partial<ConstructorParameters<typeof WorkspaceRetriever>[0]> = {}) {
  return new WorkspaceRetriever({
    workspaceService: ws.h.service,
    assetStore: ws.h.assetStore,
    searchWiki: ws.searchWiki,
    repositoryRetriever: ws.router,
    config: ws.config,
    now: fakeClock(),
    ...overrides,
  });
}

async function search(params: Record<string, unknown> = {}): Promise<WorkspaceSearchResponse> {
  const outcome = await retriever.search({
    serviceId: SERVICE_A,
    workspaceId: ws.workspaceId,
    query: "JWT token validation",
    ...params,
  } as Parameters<WorkspaceRetriever["search"]>[0]);
  if (outcome.kind !== "ok") throw new Error(`expected ok, got ${outcome.kind}`);
  return outcome.response;
}

beforeEach(async () => {
  ws = await createMicroserviceWorkspace();
  retriever = build();
});

describe("selective retrieval", () => {
  it("opens far fewer wikis than the workspace holds", async () => {
    const res = await search();
    expect(res.stats.workspace_repository_count).toBe(10);
    expect(res.stats.selected_repository_count).toBeLessThan(10);
    expect(res.stats.searched_wiki_count).toBeLessThan(10);
    expect(res.stats.searched_wiki_count).toBeGreaterThan(0);
  });

  it("still reaches the repository that holds the answer", async () => {
    const res = await search();
    const repositories = new Set(res.results.map((r) => ws.keyByRepositoryId.get(r.repository_id)));
    expect(repositories.has("auth-service")).toBe(true);
  });

  it.each(ROUTING_CASES)(
    "returns the expected evidence for $query without a full fan-out",
    async ({ query, expected, expectedEvidenceTitle }) => {
      const res = await search({ query });
      expect(res.stats.selected_repository_count).toBeLessThan(res.stats.workspace_repository_count);

      const touched = res.results.map((r) => ws.keyByRepositoryId.get(r.repository_id)!);
      // At least one ground-truth repository actually produced evidence.
      expect(expected.some((e) => touched.includes(e)), `touched=${touched.join(",")}`).toBe(true);
      if (expectedEvidenceTitle) {
        expect(res.results.map((r) => r.title)).toContain(expectedEvidenceTitle);
      }
    },
  );

  it("uses the same code path for a small workspace — no silent fan-out shortcut", async () => {
    // Only two repositories in scope, but routing still runs and still narrows.
    const two = [ws.repositoryIdByKey.get("auth-service")!, ws.repositoryIdByKey.get("admin-web")!];
    const res = await search({ repositoryIds: two, repositoryLimit: 1 });
    expect(res.stats.retrieval_mode).toBe("routed");
    expect(res.stats.workspace_repository_count).toBe(2);
    expect(res.stats.selected_repository_count).toBe(1);
    expect(ws.keyByRepositoryId.get(res.results[0].repository_id)).toBe("auth-service");
  });

  it("honours the routing top-K", async () => {
    for (const k of [1, 2, 5]) {
      const res = await search({ repositoryLimit: k });
      expect(res.stats.selected_repository_count).toBeLessThanOrEqual(k);
    }
  });

  it("reports routing_fallback when nothing matched lexically", async () => {
    const matched = await search();
    expect(matched.stats.routing_fallback).toBe(false);

    const unmatched = await search({ query: "quokka telemetry marzipan" });
    expect(unmatched.stats.routing_fallback).toBe(true);
    // A fallback still returns something searchable rather than a bare empty result.
    expect(unmatched.stats.selected_repository_count).toBeGreaterThan(0);
  });
});

describe("exhaustive baseline mode", () => {
  it("opens every wiki when explicitly asked to", async () => {
    const res = await search({ retrievalMode: "exhaustive" });
    expect(res.stats.retrieval_mode).toBe("exhaustive");
    expect(res.stats.selected_repository_count).toBe(10);
    expect(res.stats.searched_wiki_count).toBe(10);
  });

  it("reports no repository score, because no routing ran", async () => {
    const res = await search({ retrievalMode: "exhaustive" });
    expect(res.results.length).toBeGreaterThan(0);
    for (const item of res.results) expect(item.repository_score).toBeNull();
    expect(res.stats.routing_fallback).toBe(false);
  });

  it("is never the default", async () => {
    expect((await search()).stats.retrieval_mode).toBe("routed");
  });

  it("can be driven by injecting the exhaustive router directly", async () => {
    retriever = build({ repositoryRetriever: new ExhaustiveRepositoryRetriever() });
    const res = await search({ repositoryLimit: 50 });
    expect(res.stats.selected_repository_count).toBe(10);
  });
});

describe("evidence shape", () => {
  it("carries repository provenance and a re-readable location on every item", async () => {
    const res = await search();
    expect(res.results.length).toBeGreaterThan(0);
    for (const item of res.results) {
      expect(item.repository_id).toMatch(/^repo-/);
      expect(item.repository_name).toBeTruthy();
      expect(item.source_type).toBe("wiki");
      expect(item.asset_id).toMatch(/^wiki-/);
      expect(item.location).toBeTruthy();
      expect(item.snippet).toBeTruthy();
      expect(item.metadata.wiki_id).toBe(item.asset_id);
      expect(item.metadata.page_ref).toBe(item.location);
    }
  });

  it("exposes the documented score fields and no fusion_score", async () => {
    const res = await search();
    const item = res.results[0];
    expect(Object.keys(item).sort()).toEqual(
      [
        "repository_id", "repository_name", "source_type", "asset_id", "title", "location",
        "snippet", "repository_score", "local_rank", "raw_score", "rerank_score",
        "ranking_score", "ranking_source", "metadata",
      ].sort(),
    );
    expect(item).not.toHaveProperty("fusion_score");
    expect(JSON.stringify(res)).not.toContain("fusion_score");
  });

  it("keeps raw_score as a local diagnostic and never orders by it", async () => {
    const res = await search({ query: "refund and order cancellation", limit: 20 });
    // Ordering is by ranking_score, which is allowed to disagree with raw_score.
    const rankingScores = res.results.map((r) => r.ranking_score);
    expect([...rankingScores].sort((a, b) => b - a)).toEqual(rankingScores);
    for (const item of res.results) expect(typeof item.raw_score === "number").toBe(true);
  });

  it("labels every item with the component that ranked it", async () => {
    const res = await search();
    for (const item of res.results) {
      expect(["llm", "fallback"]).toContain(item.ranking_source);
      // Without an LLM reranker wired, rerank_score must stay null rather than being
      // filled in with a heuristic pretending to be a semantic score.
      expect(item.ranking_source).toBe("fallback");
      expect(item.rerank_score).toBeNull();
    }
    expect(res.stats.ranking_source).toBe("fallback");
  });

  it("groups results by repository using indexes, not copies", async () => {
    const res = await search({ query: "refund and order cancellation", limit: 20 });
    const covered = res.groups.flatMap((g) => g.result_indexes).sort((a, b) => a - b);
    expect(covered).toEqual(res.results.map((_, i) => i).sort((a, b) => a - b));
    for (const group of res.groups) {
      expect(group.result_count).toBe(group.result_indexes.length);
      for (const index of group.result_indexes) {
        expect(res.results[index].repository_id).toBe(group.repository_id);
      }
    }
  });
});

describe("partial failure isolation", () => {
  it("one failing wiki does not lose the others' results", async () => {
    const brokenKey = "auth-service";
    const brokenWiki = ws.wikiIdByKey.get(brokenKey)!;
    retriever = build({
      searchWiki: (wikiId, query, limit) => {
        if (wikiId === brokenWiki) throw new Error("index corrupted");
        return ws.searchWiki(wikiId, query, limit);
      },
      // Force a wide selection so there is definitely a healthy neighbour.
      repositoryRetriever: new ExhaustiveRepositoryRetriever(),
    });

    const res = await search({ query: "JWT token validation", repositoryLimit: 50 });
    expect(res.stats.partial).toBe(true);
    expect(res.failures.some((f) => f.asset_id === brokenWiki && f.reason === "error")).toBe(true);
    // The gateway's JWT page is still returned.
    const titles = res.results.map((r) => r.title);
    expect(titles).toContain("Edge JWT verification and token validation");
    expect(res.results.every((r) => r.asset_id !== brokenWiki)).toBe(true);
  });

  it("reports a slow wiki as a timeout instead of hanging", async () => {
    const slowWiki = ws.wikiIdByKey.get("auth-service")!;
    // A wide margin on both sides: the healthy wikis are synchronous fixture calls and
    // must never be at risk of tripping the budget, and the slow one must never finish
    // inside it, however loaded the machine is.
    ws.config.wiki.timeoutMs = 100;
    retriever = build({
      searchWiki: async (wikiId, query, limit) => {
        if (wikiId === slowWiki) await new Promise((r) => setTimeout(r, 5_000));
        return ws.searchWiki(wikiId, query, limit);
      },
      now: () => Date.now(),
    });

    const res = await search();
    const failure = res.failures.find((f) => f.asset_id === slowWiki);
    expect(failure?.reason).toBe("timeout");
    expect(res.stats.partial).toBe(true);
  });

  it("reports a not-ready wiki without treating it as an error", async () => {
    const key = "gateway";
    const wikiId = ws.wikiIdByKey.get(key)!;
    ws.h.assetStore.updateWikiStatus(SERVICE_A, wikiId, { status: "pending" });

    const res = await search({ retrievalMode: "exhaustive" });
    const failure = res.failures.find((f) => f.asset_id === wikiId);
    expect(failure?.reason).toBe("not_ready");
    expect(failure?.status).toBe("pending");
    expect(res.results.length).toBeGreaterThan(0);
  });

  it("reports a deleted wiki as not_found and keeps searching", async () => {
    const key = "gateway";
    const wikiId = ws.wikiIdByKey.get(key)!;
    ws.h.assetStore.deleteWiki(SERVICE_A, TEAM_A, wikiId);

    const res = await search({ retrievalMode: "exhaustive" });
    expect(res.failures.some((f) => f.asset_id === wikiId && f.reason === "not_found")).toBe(true);
    expect(res.results.length).toBeGreaterThan(0);
  });

  it("counts distinct wikis, not bindings, when one wiki is shared", async () => {
    const shared = makeWiki(ws.h.assetStore, SERVICE_A, TEAM_A, "Shared Platform Notes");
    for (const key of ["user-service", "admin-web"]) {
      ws.h.service.bindAsset(SERVICE_A, ws.repositoryIdByKey.get(key)!, "wiki", shared.wiki_id, TEAM_A);
    }
    const res = await search({ retrievalMode: "exhaustive" });
    // 10 own wikis + 2 bindings of the shared one = 12 bindings, 11 distinct wikis.
    expect(res.stats.wiki_binding_count).toBe(12);
    expect(res.stats.unique_wiki_count).toBe(11);
    expect(res.stats.searched_wiki_count).toBe(11);
  });
});

describe("empty and unavailable workspaces", () => {
  it("returns a well-formed empty result for a workspace with no repositories", async () => {
    const { row: empty } = ws.h.service.createWorkspace({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "Empty Workspace",
    });
    const outcome = await retriever.search({
      serviceId: SERVICE_A,
      workspaceId: empty.workspace_id,
      query: "anything",
    });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    expect(outcome.response.workspace).toEqual({
      workspace_id: empty.workspace_id,
      name: "Empty Workspace",
    });
    expect(outcome.response.results).toEqual([]);
    expect(outcome.response.failures).toEqual([]);
    expect(outcome.response.stats.workspace_repository_count).toBe(0);
    expect(outcome.response.stats.partial).toBe(false);
  });

  it("404s an unknown workspace, and a workspace from another tenant identically", async () => {
    expect(
      (await retriever.search({ serviceId: SERVICE_A, workspaceId: "ws-00000000", query: "x" })).kind,
    ).toBe("workspace_not_found");
    expect(
      (await retriever.search({ serviceId: "mem-other", workspaceId: ws.workspaceId, query: "x" })).kind,
    ).toBe("workspace_not_found");
  });

  it("rejects repository_ids that are not members instead of silently searching fewer", async () => {
    const outcome = await retriever.search({
      serviceId: SERVICE_A,
      workspaceId: ws.workspaceId,
      query: "x",
      repositoryIds: [ws.repositoryIdByKey.get("gateway")!, "repo-00000000"],
    });
    expect(outcome).toEqual({ kind: "invalid_repository_ids", repositoryIds: ["repo-00000000"] });
  });
});

describe("stats and diagnostics", () => {
  it("reports every documented counter", async () => {
    const res = await search();
    expect(Object.keys(res.stats).sort()).toEqual(
      [
        "workspace_repository_count", "repository_candidate_count", "selected_repository_count",
        "wiki_binding_count", "unique_wiki_count", "searched_wiki_count", "failed_wiki_count",
        "attribution_failure_count", "candidate_count", "reranked_candidate_count",
        "returned_count", "partial", "routing_fallback", "retrieval_mode", "ranking_source",
        "routing_latency_ms", "retrieval_latency_ms", "rerank_latency_ms", "total_latency_ms",
      ].sort(),
    );
  });

  it("reports latencies for each stage", async () => {
    const res = await search();
    for (const key of [
      "routing_latency_ms",
      "retrieval_latency_ms",
      "rerank_latency_ms",
      "total_latency_ms",
    ] as const) {
      expect(typeof res.stats[key]).toBe("number");
      expect(res.stats[key]).toBeGreaterThanOrEqual(0);
    }
  });

  it("omits debug detail unless it is asked for", async () => {
    expect((await search()).debug).toBeUndefined();

    const withDebug = await search({ debug: true });
    expect(withDebug.debug?.selected_repositories.length).toBe(
      withDebug.stats.selected_repository_count,
    );
    const first = withDebug.debug!.selected_repositories[0];
    expect(first.repository_id).toMatch(/^repo-/);
    expect(first.routing_score).toBeGreaterThan(0);
    expect(first.matched_fields?.length).toBeGreaterThan(0);
  });

  it("clamps a caller's limit to the server ceiling", async () => {
    const res = await search({ query: "refund and order cancellation", limit: 100_000 });
    expect(res.results.length).toBeLessThanOrEqual(ws.config.wiki.maxLimit);
    expect(res.stats.returned_count).toBe(res.results.length);
  });

  it("caps returned evidence at the requested limit", async () => {
    const res = await search({ query: "refund and order cancellation", limit: 2 });
    expect(res.results).toHaveLength(2);
    expect(res.stats.returned_count).toBe(2);
    expect(res.stats.candidate_count).toBeGreaterThanOrEqual(2);
  });
});

describe("reranker integration", () => {
  it("delegates the final ordering to the injected reranker", async () => {
    let seen = 0;
    retriever = build({
      rerankerFor: () => ({
        rerank: async ({ candidates, limit }) => {
          seen = candidates.length;
          // Reverse the incoming order so the delegation is observable in the output.
          return [...candidates]
            .reverse()
            .slice(0, limit)
            .map((c) => ({ ...c, ranking_score: 1, ranking_source: "fallback" as const }));
        },
      }),
    });
    const res = await search({ query: "refund and order cancellation", limit: 20 });
    expect(seen).toBe(res.stats.candidate_count);
    expect(res.results.length).toBeGreaterThan(0);
  });

  it("does not call the reranker when there are no candidates", async () => {
    let called = false;
    retriever = build({
      rerankerFor: () => ({
        rerank: async () => {
          called = true;
          return [];
        },
      }),
    });
    const res = await search({ query: "quokka telemetry marzipan" });
    expect(res.results).toEqual([]);
    expect(called).toBe(false);
  });
});
