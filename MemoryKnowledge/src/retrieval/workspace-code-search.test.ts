/**
 * Cross-repository code retrieval: routing reuse, aggregation, provenance and the one
 * property that matters most — that no result ever implies a cross-repository call edge.
 */

import { describe, it, expect, beforeEach } from "vitest";

import { WorkspaceCodeSearchService, looksLikeIdentifier, identifierToRoutingQuery } from "./workspace-code-search.js";
import { LexicalRepositoryRetriever } from "./repository-retriever.js";
import { SqliteRepositoryProfileStore } from "./repository-profile-store.js";
import { RepositoryProfileService } from "./repository-profile-service.js";
import { resolveWorkspaceRetrievalConfig } from "./config.js";
import type { CodeEvidenceMetadata } from "./evidence.js";
import { codeHitTier, isTestPath, type LoadCodeGraphFn } from "./code-retriever.js";
import {
  makeFakeCodeGraph,
  makeBrokenCodeGraph,
  makeHangingCodeGraph,
  type FakeSymbol,
} from "./__fixtures__/code-graphs.js";
import {
  createHarness,
  makeCodeGraph,
  makeWiki,
  SERVICE_A,
  SERVICE_B,
  TEAM_A,
  TEAM_B,
  type TestHarness,
} from "../store/__fixtures__/workspace.js";
import type { CodeGraphInstance } from "../engines/code/index.js";

const CONFIG = resolveWorkspaceRetrievalConfig({});

/** Three repositories with genuinely different code, so routing is observable. */
const REPOS: Array<{ name: string; description: string; tags: string[]; symbols: FakeSymbol[] }> = [
  {
    name: "auth-service",
    description: "issues and validates JWT access tokens",
    tags: ["auth", "jwt"],
    symbols: [
      {
        name: "validateJwtToken",
        file: "src/auth.ts",
        line: 4,
        endLine: 8,
        signature: "(raw: string): Token | null",
        docstring: "Validates a JWT access token.",
        callers: ["login"],
        callees: ["decodeToken"],
      },
      { name: "login", kind: "method", qualifiedName: "AuthService::login", file: "src/auth.ts", line: 19 },
      { name: "decodeToken", file: "src/auth.ts", line: 10 },
    ],
  },
  {
    name: "gateway",
    description: "edge gateway performing JWT verification and routing",
    tags: ["gateway", "jwt"],
    symbols: [
      {
        name: "verifyJwtAtEdge",
        file: "src/edge.ts",
        line: 12,
        docstring: "Verifies the JWT signature before routing.",
        callers: ["handleRequest"],
      },
      { name: "handleRequest", file: "src/edge.ts", line: 30 },
      // Same symbol NAME as auth-service's — the cross-repo stitching trap.
      { name: "login", kind: "function", file: "src/proxy.ts", line: 40, callees: ["verifyJwtAtEdge"] },
    ],
  },
  {
    name: "payment-service",
    description: "refund processing and settlement reconciliation",
    tags: ["payment", "refund"],
    symbols: [
      { name: "processRefund", file: "src/refund.ts", line: 7, docstring: "Submits a refund." },
    ],
  },
];

let h: TestHarness;
let workspaceId: string;
let repositoryIdByName: Map<string, string>;
let nameByRepositoryId: Map<string, string>;
let graphByCodeGraphId: Map<string, CodeGraphInstance>;
let codeGraphIdByRepo: Map<string, string>;
let service: WorkspaceCodeSearchService;

function fakeClock() {
  let t = 0;
  return () => (t += 1);
}

async function build(
  overrides: Partial<ConstructorParameters<typeof WorkspaceCodeSearchService>[0]> = {},
  loadOverride?: LoadCodeGraphFn,
): Promise<WorkspaceCodeSearchService> {
  const profileStore = new SqliteRepositoryProfileStore(h.db);
  const profileService = new RepositoryProfileService({
    workspaceStore: h.workspaceStore,
    assetStore: h.assetStore,
    profileStore,
    config: CONFIG.profile,
  });
  for (const id of repositoryIdByName.values()) await profileService.refresh(SERVICE_A, id);

  return new WorkspaceCodeSearchService({
    workspaceService: h.service,
    assetStore: h.assetStore,
    repositoryRetriever: new LexicalRepositoryRetriever({ profileStore, config: CONFIG.routing }),
    loadCodeGraph: loadOverride ?? (async (row) => graphByCodeGraphId.get(row.code_graph_id) ?? null),
    config: CONFIG,
    now: fakeClock(),
    ...overrides,
  });
}

beforeEach(async () => {
  h = createHarness();
  repositoryIdByName = new Map();
  nameByRepositoryId = new Map();
  graphByCodeGraphId = new Map();
  codeGraphIdByRepo = new Map();

  const { row: workspace } = h.service.createWorkspace({
    service_id: SERVICE_A,
    team_id: TEAM_A,
    name: "Platform",
  });
  workspaceId = workspace.workspace_id;

  REPOS.forEach((spec, index) => {
    const { row: repo } = h.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: spec.name,
      description: spec.description,
      tags: spec.tags,
    });
    repositoryIdByName.set(spec.name, repo.repository_id);
    nameByRepositoryId.set(repo.repository_id, spec.name);
    h.service.bindRepository(SERVICE_A, workspaceId, repo.repository_id, TEAM_A, index);

    const cg = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_A, spec.name);
    h.service.bindAsset(SERVICE_A, repo.repository_id, "code_graph", cg.code_graph_id, TEAM_A);
    graphByCodeGraphId.set(cg.code_graph_id, makeFakeCodeGraph(spec.symbols));
    codeGraphIdByRepo.set(spec.name, cg.code_graph_id);
  });

  service = await build();
});

async function search(params: Record<string, unknown> = {}) {
  const outcome = await service.search({
    serviceId: SERVICE_A,
    workspaceId,
    query: "jwt",
    ...params,
  } as Parameters<WorkspaceCodeSearchService["search"]>[0]);
  if (outcome.kind !== "ok") throw new Error(`expected ok, got ${outcome.kind}`);
  return outcome.response;
}

const repoNames = (res: Awaited<ReturnType<typeof search>>) =>
  [...new Set(res.results.map((r) => nameByRepositoryId.get(r.repository_id)!))];

describe("routing reuse", () => {
  it("routes code queries through the same retriever as wiki queries", async () => {
    const res = await search({ query: "jwt", debug: true });
    // auth-service and gateway both describe JWT; payment-service does not.
    expect(res.stats.selected_repository_count).toBeLessThan(res.stats.workspace_repository_count);
    expect(repoNames(res)).not.toContain("payment-service");
    expect(res.debug!.selected_repositories[0].routing_score).toBeGreaterThan(0);
  });

  it("opens only the selected repositories' graphs", async () => {
    const res = await search({ query: "refund" });
    expect(repoNames(res)).toEqual(["payment-service"]);
    expect(res.stats.searched_code_graph_count).toBe(1);
    expect(res.stats.workspace_repository_count).toBe(3);
  });

  it("reports the code graph ids behind each selected repository under debug", async () => {
    const res = await search({ query: "refund", debug: true });
    const selected = res.debug!.selected_repositories[0];
    expect(selected.code_graph_ids).toEqual([codeGraphIdByRepo.get("payment-service")]);
  });

  it("still routes for a caller-pinned subset", async () => {
    const only = [repositoryIdByName.get("auth-service")!];
    const res = await search({ query: "jwt", repositoryIds: only });
    expect(res.stats.workspace_repository_count).toBe(1);
    expect(repoNames(res)).toEqual(["auth-service"]);
  });

  it("rejects repository_ids that are not workspace members", async () => {
    const outcome = await service.search({
      serviceId: SERVICE_A,
      workspaceId,
      query: "jwt",
      repositoryIds: ["repo-00000000"],
    });
    expect(outcome).toEqual({ kind: "invalid_repository_ids", repositoryIds: ["repo-00000000"] });
  });
});

describe("search_code evidence", () => {
  it("aggregates symbol hits across repositories with full provenance", async () => {
    const res = await search({ query: "jwt", repositoryLimit: 3 });
    expect(res.results.length).toBeGreaterThan(0);

    for (const item of res.results) {
      const md = item.metadata as CodeEvidenceMetadata;
      expect(item.source_type).toBe("code_graph");
      expect(item.repository_id).toMatch(/^repo-/);
      expect(item.repository_name).toBeTruthy();
      expect(item.asset_id).toMatch(/^cg-/);
      expect(md.code_graph_id).toBe(item.asset_id);
      expect(md.symbol).toBeTruthy();
      expect(md.file).toBeTruthy();
      expect(md.operation).toBe("search");
      expect(md.scope).toBe("repository");
      // Location must be re-openable: file#Symbol:start-end
      expect(item.location).toBe(
        `${md.file}#${md.symbol}${md.line ? `:${md.line}${md.end_line && md.end_line !== md.line ? `-${md.end_line}` : ""}` : ""}`,
      );
    }
  });

  it("carries the engine score as a local diagnostic only", async () => {
    const res = await search({ query: "jwt" });
    expect(res.results.every((r) => typeof r.raw_score === "number")).toBe(true);
    // Ordering is by ranking_score, which is allowed to disagree with raw_score.
    const scores = res.results.map((r) => r.ranking_score);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });

  it("labels the ranking source and leaves rerank_score null by default", async () => {
    const res = await search({ query: "jwt" });
    expect(res.stats.ranking_source).toBe("fallback");
    for (const item of res.results) {
      expect(item.ranking_source).toBe("fallback");
      expect(item.rerank_score).toBeNull();
    }
  });

  it("honours the limit and reports it", async () => {
    const res = await search({ query: "jwt", repositoryLimit: 3, limit: 2 });
    expect(res.results).toHaveLength(2);
    expect(res.stats.returned_count).toBe(2);
    expect(res.stats.candidate_count).toBeGreaterThanOrEqual(2);
  });

  it("groups results by repository using indexes", async () => {
    const res = await search({ query: "jwt", repositoryLimit: 3 });
    const covered = res.groups.flatMap((g) => g.result_indexes).sort((a, b) => a - b);
    expect(covered).toEqual(res.results.map((_, i) => i));
    for (const g of res.groups) {
      for (const i of g.result_indexes) expect(res.results[i].repository_id).toBe(g.repository_id);
    }
  });
});

describe("callers / callees are repository-local", () => {
  it("never stitches a call chain across repositories", async () => {
    // `login` exists in BOTH auth-service and gateway, with different callees.
    const res = await service.search({
      serviceId: SERVICE_A,
      workspaceId,
      query: "login",
      symbol: "login",
      operation: "callees",
      repositoryLimit: 3,
    });
    if (res.kind !== "ok") throw new Error(res.kind);

    for (const item of res.response.results) {
      const md = item.metadata as CodeEvidenceMetadata;
      expect(md.scope).toBe("repository");
      expect(md.related_to).toBe("login");
      // The callee must live in the SAME repository's graph as the evidence claims.
      expect(md.code_graph_id).toBe(codeGraphIdByRepo.get(nameByRepositoryId.get(item.repository_id)!));
    }

    // gateway's `login` calls verifyJwtAtEdge; auth-service's does not call it.
    const gatewayItems = res.response.results.filter(
      (r) => nameByRepositoryId.get(r.repository_id) === "gateway",
    );
    for (const item of gatewayItems) {
      expect((item.metadata as CodeEvidenceMetadata).file).toMatch(/^src\/(edge|proxy)\.ts$/);
    }
  });

  it("returns callers with the edge the graph reported", async () => {
    const res = await service.search({
      serviceId: SERVICE_A,
      workspaceId,
      query: "validateJwtToken",
      symbol: "validateJwtToken",
      operation: "callers",
      repositoryLimit: 3,
    });
    if (res.kind !== "ok") throw new Error(res.kind);

    const item = res.response.results.find(
      (r) => (r.metadata as CodeEvidenceMetadata).symbol === "login",
    )!;
    const md = item.metadata as CodeEvidenceMetadata;
    expect(md.operation).toBe("callers");
    expect(md.edge_kind).toBe("calls");
    expect(md.confidence).toBe(0.9);
    expect(md.scope).toBe("repository");
    expect(res.response.stats.operation).toBe("callers");
  });

  it("a repository that does not define the symbol contributes nothing, and is not a failure", async () => {
    const res = await service.search({
      serviceId: SERVICE_A,
      workspaceId,
      query: "validateJwtToken",
      symbol: "validateJwtToken",
      operation: "callers",
      retrievalMode: "exhaustive",
    });
    if (res.kind !== "ok") throw new Error(res.kind);
    // Only auth-service defines it; the other two graphs were queried and answered empty.
    expect(res.response.failures).toEqual([]);
    expect(res.response.stats.searched_code_graph_count).toBe(3);
    expect(repoNames(res.response)).toEqual(["auth-service"]);
  });

  it("requires a symbol for relation operations", async () => {
    for (const operation of ["callers", "callees"] as const) {
      expect(
        await service.search({ serviceId: SERVICE_A, workspaceId, query: "x", operation }),
      ).toEqual({ kind: "symbol_required" });
    }
  });
});

describe("partial failure isolation", () => {
  it("one broken graph does not lose the other repositories", async () => {
    const brokenId = codeGraphIdByRepo.get("gateway")!;
    graphByCodeGraphId.set(brokenId, makeBrokenCodeGraph());
    service = await build();

    const res = await search({ query: "jwt", repositoryLimit: 3 });
    expect(res.stats.partial).toBe(true);
    expect(res.failures.some((f) => f.asset_id === brokenId && f.reason === "error")).toBe(true);
    expect(repoNames(res)).toContain("auth-service");
    expect(res.results.every((r) => r.asset_id !== brokenId)).toBe(true);
  });

  it("reports a hanging graph as a timeout instead of blocking the search", async () => {
    const slowId = codeGraphIdByRepo.get("auth-service")!;
    graphByCodeGraphId.set(slowId, makeHangingCodeGraph());
    const cfg = { ...CONFIG, code: { ...CONFIG.code, timeoutMs: 40 } };
    service = await build({ config: cfg, now: () => Date.now() });

    const res = await search({ query: "jwt", repositoryLimit: 3 });
    expect(res.failures.find((f) => f.asset_id === slowId)?.reason).toBe("timeout");
    expect(res.stats.partial).toBe(true);
  });

  it("reports a not-ready graph without treating it as an error", async () => {
    const cgId = codeGraphIdByRepo.get("auth-service")!;
    h.assetStore.updateCodeGraphStatus(SERVICE_A, cgId, { status: "processing" });

    const res = await search({ query: "jwt", repositoryLimit: 3 });
    const failure = res.failures.find((f) => f.asset_id === cgId);
    expect(failure?.reason).toBe("not_ready");
    expect(failure?.status).toBe("processing");
  });

  it("reports an unloadable graph as unavailable, not a crash", async () => {
    service = await build({}, async () => null);
    const res = await search({ query: "jwt", repositoryLimit: 3 });
    expect(res.results).toEqual([]);
    expect(res.failures.every((f) => f.reason === "unavailable")).toBe(true);
    expect(res.stats.partial).toBe(true);
  });

  it("all graphs failing still returns a well-formed response", async () => {
    for (const id of graphByCodeGraphId.keys()) graphByCodeGraphId.set(id, makeBrokenCodeGraph());
    service = await build();
    const res = await search({ query: "jwt", retrievalMode: "exhaustive" });
    expect(res.results).toEqual([]);
    expect(res.groups).toEqual([]);
    expect(res.stats.failed_code_graph_count).toBe(3);
    expect(res.stats.partial).toBe(true);
  });

  it("a deleted graph behind a stale binding is reported as not_found", async () => {
    const cgId = codeGraphIdByRepo.get("auth-service")!;
    h.assetStore.deleteCodeGraph(SERVICE_A, TEAM_A, cgId);

    const res = await search({ query: "jwt", repositoryLimit: 3 });
    expect(res.failures.some((f) => f.asset_id === cgId && f.reason === "not_found")).toBe(true);
    // The binding row survives — only the asset is gone.
    expect(
      h.service
        .listRepositoryAssets(SERVICE_A, repositoryIdByName.get("auth-service")!, "code_graph")!
        .map((a) => a.asset_id),
    ).toContain(cgId);
  });
});

describe("bindings and scope", () => {
  it("a repository with no code graph contributes nothing and is not a failure", async () => {
    const { row: repo } = h.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "docs-only",
      description: "jwt documentation only",
      tags: ["jwt"],
    });
    h.service.bindRepository(SERVICE_A, workspaceId, repo.repository_id, TEAM_A, 99);
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "Docs Wiki");
    h.service.bindAsset(SERVICE_A, repo.repository_id, "wiki", wiki.wiki_id, TEAM_A);
    service = await build();

    const res = await search({ query: "jwt", retrievalMode: "exhaustive" });
    expect(res.failures).toEqual([]);
    // The wiki binding must not be mistaken for a code graph.
    expect(res.stats.code_graph_binding_count).toBe(3);
  });

  it("counts a shared graph once but attributes it to every owning repository", async () => {
    const shared = codeGraphIdByRepo.get("auth-service")!;
    h.service.bindAsset(SERVICE_A, repositoryIdByName.get("payment-service")!, "code_graph", shared, TEAM_A);
    service = await build();

    const res = await search({ query: "jwt", retrievalMode: "exhaustive" });
    // 4 bindings across 3 repositories, 3 distinct graphs.
    expect(res.stats.code_graph_binding_count).toBe(4);
    expect(res.stats.unique_code_graph_count).toBe(3);
    expect(res.stats.searched_code_graph_count).toBe(3);

    const owners = res.results
      .filter((r) => r.asset_id === shared)
      .map((r) => nameByRepositoryId.get(r.repository_id));
    expect(new Set(owners)).toEqual(new Set(["auth-service", "payment-service"]));
  });

  it("404s a workspace from another tenant exactly like an unknown one", async () => {
    expect((await service.search({ serviceId: SERVICE_B, workspaceId, query: "jwt" })).kind).toBe(
      "workspace_not_found",
    );
    expect(
      (await service.search({ serviceId: SERVICE_A, workspaceId: "ws-00000000", query: "jwt" })).kind,
    ).toBe("workspace_not_found");
  });

  it("cannot reach a code graph belonging to another team", async () => {
    const foreign = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_B, "foreign");
    expect(
      h.service.bindAsset(SERVICE_A, repositoryIdByName.get("auth-service")!, "code_graph", foreign.code_graph_id, TEAM_A),
    ).toEqual({ kind: "team_mismatch" });
  });
});

describe("stats", () => {
  it("reports every documented counter", async () => {
    const res = await search({ query: "jwt" });
    expect(Object.keys(res.stats).sort()).toEqual(
      [
        "workspace_repository_count", "repository_candidate_count", "selected_repository_count",
        "code_graph_binding_count", "unique_code_graph_count", "searched_code_graph_count",
        "failed_code_graph_count", "attribution_failure_count", "candidate_count",
        "reranked_candidate_count", "returned_count", "partial", "routing_fallback",
        "retrieval_mode", "ranking_source", "operation",
        "routing_latency_ms", "code_retrieval_latency_ms", "rerank_latency_ms", "total_latency_ms",
      ].sort(),
    );
  });

  it("exhaustive opens every repository; routed does not", async () => {
    const routed = await search({ query: "jwt" });
    const exhaustive = await search({ query: "jwt", retrievalMode: "exhaustive" });

    expect(exhaustive.stats.retrieval_mode).toBe("exhaustive");
    expect(exhaustive.stats.selected_repository_count).toBe(3);
    expect(exhaustive.stats.searched_code_graph_count).toBe(3);
    expect(routed.stats.searched_code_graph_count).toBeLessThan(3);
    // No routing ran in exhaustive mode, so no score is claimed.
    expect(exhaustive.results.every((r) => r.repository_score === null)).toBe(true);
  });

  it("flags a routing fallback when nothing matches lexically", async () => {
    const res = await search({ query: "zzz-nonexistent-subject" });
    expect(res.stats.routing_fallback).toBe(true);
  });
});

describe("code hit ranking", () => {
  /**
   * Found on real repositories, not in fixtures: asked "JWT token validation",
   * node-jsonwebtoken returned ten copies of the `const jwt = require('../')` line that
   * heads every test file, ahead of the library's own code. These pin the ordering that
   * fixed it.
   */
  const node = (kind: string, filePath: string) => ({ id: "x", kind, name: "n", filePath });

  it("recognises test and fixture paths across layouts", () => {
    for (const p of [
      "test/jwt.tests.js", "tests/a.js", "__tests__/a.ts", "src/spec/a.ts",
      "e2e/a.ts", "fixtures/a.ts", "benchmarks/a.ts", "examples/a.ts",
      "src/thing.test.ts", "src/thing.spec.tsx", "src/deep/test/a.js",
    ]) {
      expect(isTestPath(p), p).toBe(true);
    }
    for (const p of ["src/index.ts", "lib/verify.js", "src/latest.ts", "src/contest.ts"]) {
      expect(isTestPath(p), p).toBe(false);
    }
  });

  it("ranks shipped source above tests, and definitions above bindings", () => {
    const sourceDefinition = codeHitTier(node("class", "src/index.ts"));
    const sourceBinding = codeHitTier(node("constant", "src/index.ts"));
    const sourceFile = codeHitTier(node("file", "src/index.ts"));
    const testDefinition = codeHitTier(node("function", "test/helper.js"));
    const testBinding = codeHitTier(node("constant", "test/a.test.js"));

    // Source beats tests even when the test node is a definition — that inversion is
    // exactly what put `verifyJWTHelper` above the library's own code.
    expect(sourceDefinition).toBeGreaterThan(testDefinition);
    expect(sourceBinding).toBeGreaterThan(testDefinition);
    expect(sourceFile).toBeGreaterThan(testDefinition);
    // Within a location, definitions beat bindings and file nodes come last.
    expect(sourceDefinition).toBeGreaterThan(sourceBinding);
    expect(sourceBinding).toBeGreaterThan(sourceFile);
    expect(testDefinition).toBeGreaterThan(testBinding);
  });

  it("prefers a source definition over a higher-scored test binding", async () => {
    const { row: repo } = h.service.createRepository({
      service_id: SERVICE_A, team_id: TEAM_A, name: "ranked", description: "jwt tokens", tags: ["jwt"],
    });
    h.service.bindRepository(SERVICE_A, workspaceId, repo.repository_id, TEAM_A, 90);
    const cg = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_A, "ranked");
    h.service.bindAsset(SERVICE_A, repo.repository_id, "code_graph", cg.code_graph_id, TEAM_A);
    graphByCodeGraphId.set(
      cg.code_graph_id,
      makeFakeCodeGraph([
        // The engine would rank this first: exact name, and it appears earlier.
        { name: "jwtToken", kind: "constant", file: "test/jwt.test.js", line: 1 },
        { name: "jwtTokenVerify", kind: "function", file: "src/verify.ts", line: 10 },
      ]),
    );
    service = await build();

    const res = await search({ query: "jwtToken", repositoryIds: [repo.repository_id] });
    const first = res.results[0].metadata as CodeEvidenceMetadata;
    expect(first.file).toBe("src/verify.ts");
    expect(first.symbol_type).toBe("function");
    // The test binding is still returned — a preference, never a filter.
    expect(res.results.map((r) => (r.metadata as CodeEvidenceMetadata).file)).toContain("test/jwt.test.js");
  });
});

describe("identifier routing", () => {
  /**
   * Repository profiles are topical, so a bare identifier matches nothing and routing
   * falls back. Measured live: `LRUCache` and `createCommand` both fell back and missed
   * their repository, while "LRU Cache" / "create Command" routed correctly.
   */
  it("recognises identifiers but leaves phrases alone", () => {
    for (const id of ["LRUCache", "createCommand", "reserve_inventory", "validateJwtToken", "AuthService.login"]) {
      expect(looksLikeIdentifier(id), id).toBe(true);
    }
    for (const phrase of ["lru cache eviction", "JWT token validation", "", "  ", "how does login work"]) {
      expect(looksLikeIdentifier(phrase), JSON.stringify(phrase)).toBe(false);
    }
  });

  it("expands an identifier into its words, keeping the original first", () => {
    expect(identifierToRoutingQuery("LRUCache")).toBe("LRUCache LRU Cache");
    expect(identifierToRoutingQuery("reserve_inventory")).toBe("reserve_inventory reserve inventory");
    // Nothing to split — do not pad the query with itself.
    expect(identifierToRoutingQuery("cache")).toBe("cache");
  });

  it("routes a bare identifier to the repository whose profile mentions its words", async () => {
    const { row: repo } = h.service.createRepository({
      service_id: SERVICE_A, team_id: TEAM_A, name: "cache-service",
      description: "least recently used in-memory cache with eviction", tags: ["cache", "lru"],
    });
    h.service.bindRepository(SERVICE_A, workspaceId, repo.repository_id, TEAM_A, 80);
    const cg = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_A, "cache-service");
    h.service.bindAsset(SERVICE_A, repo.repository_id, "code_graph", cg.code_graph_id, TEAM_A);
    graphByCodeGraphId.set(cg.code_graph_id, makeFakeCodeGraph([{ name: "LRUCache", kind: "class", file: "src/index.ts", line: 10 }]));
    // Register it so `build()` builds its routing profile, as production does on create.
    repositoryIdByName.set("cache-service", repo.repository_id);
    nameByRepositoryId.set(repo.repository_id, "cache-service");
    service = await build();

    // `LRUCache` appears in no profile; only its split words do — without the expansion
    // this routes to the deterministic fallback and misses the repository entirely.
    const res = await search({ query: "LRUCache", repositoryLimit: 1 });
    expect(res.stats.routing_fallback).toBe(false);
    expect(nameByRepositoryId.get(res.results[0].repository_id)).toBe("cache-service");
    expect(res.results.some((r) => (r.metadata as CodeEvidenceMetadata).symbol === "LRUCache")).toBe(true);
  });
});
