/**
 * 12-repository code retrieval acceptance against REAL CodeGraph indexes.
 *
 * Twelve small TypeScript repositories are written to disk and indexed by the production
 * `indexProject` — the same engine a deployed instance uses. Routing, binding resolution,
 * aggregation and evidence normalisation are all production code. Nothing about the code
 * path is faked.
 *
 * It measures rather than smoke-tests: repository Recall@1/@3 against declared ground
 * truth, expected-symbol hit rate, selectivity, and a selective-vs-exhaustive comparison
 * that shows what routing actually buys.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { indexProject, type CodeGraphInstance } from "../engines/code/index.js";
import { WorkspaceCodeSearchService, type WorkspaceCodeSearchResponse } from "./workspace-code-search.js";
import { LexicalRepositoryRetriever } from "./repository-retriever.js";
import { SqliteRepositoryProfileStore } from "./repository-profile-store.js";
import { RepositoryProfileService } from "./repository-profile-service.js";
import { resolveWorkspaceRetrievalConfig } from "./config.js";
import type { CodeEvidenceMetadata } from "./evidence.js";
import { recallAtK } from "./__fixtures__/microservices.js";
import {
  createHarness,
  makeCodeGraph,
  SERVICE_A,
  TEAM_A,
  type TestHarness,
} from "../store/__fixtures__/workspace.js";

interface RepoSpec {
  name: string;
  description: string;
  tags: string[];
  /** file name → source. Symbol names are what the ground truth points at. */
  files: Record<string, string>;
}

const REPOSITORIES: RepoSpec[] = [
  {
    name: "auth-service",
    description: "issues and validates JWT access tokens and runs the OAuth2 login flow",
    tags: ["auth", "jwt", "oauth2"],
    files: {
      "auth.ts": `/** Validates a JWT access token against the signing key. */
export function validateJwtToken(raw: string): boolean { return decodeJwt(raw) !== null; }
function decodeJwt(raw: string): string | null { return raw || null; }
export function rotateRefreshToken(id: string): string { return id + "-rotated"; }
`,
    },
  },
  {
    name: "gateway",
    description: "edge API gateway doing request routing, rate limiting and JWT verification",
    tags: ["gateway", "routing", "jwt"],
    files: {
      "edge.ts": `/** Verifies the JWT signature at the edge before routing upstream. */
export function verifyJwtAtEdge(token: string): boolean { return token.length > 0; }
export function applyRateLimit(clientId: string): boolean { return clientId !== ""; }
`,
    },
  },
  {
    name: "user-service",
    description: "user profiles, avatars and account preferences",
    tags: ["user", "profile"],
    files: { "profile.ts": `export function loadUserProfile(id: string): string { return id; }\n` },
  },
  {
    name: "order-service",
    description: "order lifecycle including cancellation and refund initiation",
    tags: ["order", "cancellation", "refund"],
    files: {
      "order.ts": `/** Cancels an order and initiates the refund. */
export function cancelOrder(orderId: string): string { return initiateOrderRefund(orderId); }
export function initiateOrderRefund(orderId: string): string { return orderId; }
`,
    },
  },
  {
    name: "payment-service",
    description: "card capture, settlement and refund processing",
    tags: ["payment", "refund", "settlement"],
    files: {
      "refund.ts": `/** Submits a refund to the payment provider. */
export function processRefund(paymentId: string): boolean { return reconcileSettlement(paymentId); }
export function reconcileSettlement(paymentId: string): boolean { return paymentId !== ""; }
`,
    },
  },
  {
    name: "inventory-service",
    description: "stock levels, warehouse allocation and the reservation ledger",
    tags: ["inventory", "reservation", "stock"],
    files: {
      "ledger.ts": `/** Reserves stock for the duration of a checkout. */
export function reserveInventory(sku: string, qty: number): boolean { return qty > 0 && sku !== ""; }
export function releaseReservation(sku: string): void { void sku; }
`,
    },
  },
  {
    name: "notification-service",
    description: "email, SMS and push notification delivery with templating",
    tags: ["notification", "email", "push"],
    files: {
      "email.ts": `/** Renders and sends a templated notification email. */
export function sendNotificationEmail(to: string, template: string): boolean { return !!to && !!template; }
`,
    },
  },
  {
    name: "admin-web",
    description: "internal admin console with React dashboards and operator tooling",
    tags: ["frontend", "admin", "dashboard"],
    files: { "dashboard.ts": `export function renderDashboard(widgets: string[]): number { return widgets.length; }\n` },
  },
  {
    name: "recommendation-service",
    description: "candidate generation and ranking model serving for the personalised feed",
    tags: ["recommendation", "ranking", "ml"],
    files: {
      "ranker.ts": `/** Scores candidates with the ranking model. */
export function rankRecommendations(candidates: string[]): string[] { return candidates.slice().sort(); }
`,
    },
  },
  {
    name: "common-sdk",
    description: "shared client SDK with transport, retry policy and tracing",
    tags: ["sdk", "retry", "tracing"],
    files: { "retry.ts": `export function retryWithBackoff(attempt: number): number { return 2 ** attempt; }\n` },
  },
  {
    name: "analytics-service",
    description: "event ingestion, funnel aggregation and dashboard metric rollups",
    tags: ["analytics", "events", "metrics"],
    files: { "funnel.ts": `export function aggregateFunnel(events: string[]): number { return events.length; }\n` },
  },
  {
    name: "deployment-service",
    description: "release pipelines, database migration and canary rollout orchestration",
    tags: ["deployment", "release", "migration"],
    files: {
      "migrate.ts": `/** Runs the pending database migrations for a release. */
export function runDatabaseMigration(version: string): boolean { return version !== ""; }
export function rollbackCanary(release: string): boolean { return release !== ""; }
`,
    },
  },
];

interface CodeCase {
  query: string;
  expectedRepositories: string[];
  /** A symbol the routed search should surface. */
  expectedSymbol: string;
}

const CASES: CodeCase[] = [
  { query: "JWT validation", expectedRepositories: ["auth-service", "gateway"], expectedSymbol: "validateJwtToken" },
  { query: "order refund", expectedRepositories: ["order-service", "payment-service"], expectedSymbol: "initiateOrderRefund" },
  { query: "inventory reservation", expectedRepositories: ["inventory-service"], expectedSymbol: "reserveInventory" },
  { query: "email notification", expectedRepositories: ["notification-service"], expectedSymbol: "sendNotificationEmail" },
  { query: "recommendation ranker", expectedRepositories: ["recommendation-service"], expectedSymbol: "rankRecommendations" },
  { query: "database migration", expectedRepositories: ["deployment-service"], expectedSymbol: "runDatabaseMigration" },
];

const TOP_K = 3;

let h: TestHarness;
let root: string;
let service: WorkspaceCodeSearchService;
let workspaceId: string;
let repositoryIdByName: Map<string, string>;
let nameByRepositoryId: Map<string, string>;
const instances = new Map<string, CodeGraphInstance>();

interface Row {
  query: string;
  recall1: number;
  recall3: number;
  symbolHit: boolean;
  selected: string[];
  searchedGraphs: number;
  candidates: number;
  partial: boolean;
  totalMs: number;
  exhaustiveGraphs: number;
  exhaustiveMs: number;
  exhaustiveCandidates: number;
}
const measured: Row[] = [];

beforeAll(async () => {
  h = createHarness();
  root = mkdtempSync(join(tmpdir(), "ws-code-acceptance-"));
  const config = resolveWorkspaceRetrievalConfig({});
  config.routing.topK = TOP_K;

  const { row: workspace } = h.service.createWorkspace({
    service_id: SERVICE_A, team_id: TEAM_A, name: "Commerce Platform",
  });
  workspaceId = workspace.workspace_id;
  repositoryIdByName = new Map();
  nameByRepositoryId = new Map();

  const profileStore = new SqliteRepositoryProfileStore(h.db);
  const profileService = new RepositoryProfileService({
    workspaceStore: h.workspaceStore, assetStore: h.assetStore, profileStore, config: config.profile,
  });

  for (const [index, spec] of REPOSITORIES.entries()) {
    const { row: repo } = h.service.createRepository({
      service_id: SERVICE_A, team_id: TEAM_A, name: spec.name,
      description: spec.description, tags: spec.tags,
      repository_urls: [`https://example.com/${spec.name}.git`], default_branch: "main",
    });
    repositoryIdByName.set(spec.name, repo.repository_id);
    nameByRepositoryId.set(repo.repository_id, spec.name);
    h.service.bindRepository(SERVICE_A, workspaceId, repo.repository_id, TEAM_A, index);

    // Write and index a REAL repository.
    const dir = join(root, spec.name, "src");
    mkdirSync(dir, { recursive: true });
    for (const [file, source] of Object.entries(spec.files)) writeFileSync(join(dir, file), source, "utf-8");
    instances.set(spec.name, await indexProject(join(root, spec.name)));

    const cg = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_A, spec.name);
    h.service.bindAsset(SERVICE_A, repo.repository_id, "code_graph", cg.code_graph_id, TEAM_A);
    // Map the asset row back to the real indexed instance.
    instances.set(cg.code_graph_id, instances.get(spec.name)!);
    await profileService.refresh(SERVICE_A, repo.repository_id);
  }

  service = new WorkspaceCodeSearchService({
    workspaceService: h.service,
    assetStore: h.assetStore,
    repositoryRetriever: new LexicalRepositoryRetriever({ profileStore, config: config.routing }),
    loadCodeGraph: async (row) => instances.get(row.code_graph_id) ?? null,
    config,
  });
}, 600_000);

afterAll(() => {
  const mean = (pick: (r: Row) => number) => measured.reduce((n, r) => n + pick(r), 0) / (measured.length || 1);
  // eslint-disable-next-line no-console
  console.log(`\n=== Code retrieval acceptance: ${REPOSITORIES.length} repositories, real CodeGraph indexes ===`);
  // eslint-disable-next-line no-console
  console.table(
    measured.map((r) => ({
      query: r.query,
      "recall@1": r.recall1.toFixed(2),
      "recall@3": r.recall3.toFixed(2),
      symbol: r.symbolHit ? "hit" : "MISS",
      "graphs (routed/exh)": `${r.searchedGraphs}/${r.exhaustiveGraphs}`,
      "cands (routed/exh)": `${r.candidates}/${r.exhaustiveCandidates}`,
      "ms (routed/exh)": `${r.totalMs}/${r.exhaustiveMs}`,
      selected: r.selected.join(", "),
    })),
  );
  // eslint-disable-next-line no-console
  console.log(
    `mean repository recall@1 = ${mean((r) => r.recall1).toFixed(3)}; ` +
      `recall@${TOP_K} = ${mean((r) => r.recall3).toFixed(3)}; ` +
      `symbol hit rate = ${mean((r) => (r.symbolHit ? 1 : 0)).toFixed(3)}\n` +
      `mean graphs searched: routed ${mean((r) => r.searchedGraphs).toFixed(2)} vs exhaustive ` +
      `${mean((r) => r.exhaustiveGraphs).toFixed(2)} / ${REPOSITORIES.length}; ` +
      `mean candidates: routed ${mean((r) => r.candidates).toFixed(1)} vs exhaustive ${mean((r) => r.exhaustiveCandidates).toFixed(1)}; ` +
      `mean latency: routed ${mean((r) => r.totalMs).toFixed(0)}ms vs exhaustive ${mean((r) => r.exhaustiveMs).toFixed(0)}ms\n`,
  );
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

async function run(params: Record<string, unknown>): Promise<WorkspaceCodeSearchResponse> {
  const outcome = await service.search({
    serviceId: SERVICE_A, workspaceId, limit: 20, debug: true, ...params,
  } as Parameters<WorkspaceCodeSearchService["search"]>[0]);
  if (outcome.kind !== "ok") throw new Error(`expected ok, got ${outcome.kind}`);
  return outcome.response;
}

describe(`acceptance: ${REPOSITORIES.length} repositories, real code graphs`, () => {
  it("seeds twelve repositories, each with a real indexed CodeGraph", () => {
    expect(REPOSITORIES.length).toBeGreaterThanOrEqual(12);
    for (const name of repositoryIdByName.keys()) {
      const assets = h.service.listRepositoryAssets(SERVICE_A, repositoryIdByName.get(name)!, "code_graph")!;
      expect(assets, name).toHaveLength(1);
      expect(instances.get(assets[0].asset_id), name).toBeDefined();
    }
  });

  it.each(CASES)(
    "$query — routes correctly, searches selectively, finds the expected symbol",
    async ({ query, expectedRepositories, expectedSymbol }) => {
      const routed = await run({ query });
      const exhaustive = await run({ query, retrievalMode: "exhaustive", limit: 200 });

      const selected = (routed.debug?.selected_repositories ?? []).map(
        (s) => nameByRepositoryId.get(s.repository_id)!,
      );
      const recall1 = recallAtK(selected, expectedRepositories, 1);
      const recall3 = recallAtK(selected, expectedRepositories, TOP_K);
      const symbols = routed.results.map((r) => (r.metadata as CodeEvidenceMetadata).symbol);

      measured.push({
        query, recall1, recall3,
        symbolHit: symbols.includes(expectedSymbol),
        selected,
        searchedGraphs: routed.stats.searched_code_graph_count,
        candidates: routed.stats.candidate_count,
        partial: routed.stats.partial,
        totalMs: routed.stats.total_latency_ms,
        exhaustiveGraphs: exhaustive.stats.searched_code_graph_count,
        exhaustiveMs: exhaustive.stats.total_latency_ms,
        exhaustiveCandidates: exhaustive.stats.candidate_count,
      });

      // 1. The right repositories were opened.
      expect(recall3, `selected=${selected.join(",")}`).toBe(1);
      // 2. Only a few of them.
      expect(routed.stats.searched_code_graph_count).toBeLessThan(REPOSITORIES.length);
      // 3. The expected symbol came back as citable evidence.
      expect(symbols, `symbols=${symbols.join(",")}`).toContain(expectedSymbol);
      // 4. Routing was a real decision, and nothing failed.
      expect(routed.stats.routing_fallback).toBe(false);
      expect(routed.failures).toEqual([]);
    },
    120_000,
  );

  it("every evidence item is traceable to workspace → repository → graph → symbol", async () => {
    const res = await run({ query: "JWT validation" });
    expect(res.workspace.workspace_id).toBe(workspaceId);
    expect(res.results.length).toBeGreaterThan(0);
    for (const item of res.results) {
      const md = item.metadata as CodeEvidenceMetadata;
      expect(item.repository_id).toMatch(/^repo-/);
      expect(nameByRepositoryId.has(item.repository_id)).toBe(true);
      expect(item.asset_id).toMatch(/^cg-/);
      expect(md.code_graph_id).toBe(item.asset_id);
      expect(md.symbol).toBeTruthy();
      expect(md.file).toBeTruthy();
      expect(md.line).toBeGreaterThan(0);
      expect(item.location).toContain(md.file);
      expect(item.snippet.length).toBeGreaterThan(0);
      expect(md.scope).toBe("repository");
    }
  }, 60_000);

  it("callers are resolved per repository and never stitched across repositories", async () => {
    const res = await run({ query: "initiateOrderRefund", symbol: "initiateOrderRefund", operation: "callers" });
    expect(res.results.length).toBeGreaterThan(0);
    for (const item of res.results) {
      const md = item.metadata as CodeEvidenceMetadata;
      expect(md.scope).toBe("repository");
      expect(md.operation).toBe("callers");
      expect(md.related_to).toBe("initiateOrderRefund");
      // The caller must belong to the same repository the evidence is attributed to.
      const owning = nameByRepositoryId.get(item.repository_id)!;
      expect(md.code_graph_id).toBe(
        h.service.listRepositoryAssets(SERVICE_A, repositoryIdByName.get(owning)!, "code_graph")![0].asset_id,
      );
    }
    // cancelOrder calls initiateOrderRefund inside order-service.
    expect(res.results.map((r) => (r.metadata as CodeEvidenceMetadata).symbol)).toContain("cancelOrder");
  }, 60_000);

  it("routing beats exhaustive on work done while matching it on the answer", async () => {
    const routed = await run({ query: "inventory reservation" });
    const exhaustive = await run({ query: "inventory reservation", retrievalMode: "exhaustive", limit: 200 });

    expect(exhaustive.stats.searched_code_graph_count).toBe(REPOSITORIES.length);
    expect(routed.stats.searched_code_graph_count).toBeLessThan(exhaustive.stats.searched_code_graph_count);
    expect(routed.stats.candidate_count).toBeLessThanOrEqual(exhaustive.stats.candidate_count);

    // The answer survives the narrowing — that is what makes the saving worth having.
    const symbolOf = (r: WorkspaceCodeSearchResponse) =>
      r.results.map((x) => (x.metadata as CodeEvidenceMetadata).symbol);
    expect(symbolOf(routed)).toContain("reserveInventory");
    expect(symbolOf(exhaustive)).toContain("reserveInventory");
  }, 120_000);

  it("survives one broken graph and still answers from the others", async () => {
    const gatewayCg = h.service.listRepositoryAssets(
      SERVICE_A, repositoryIdByName.get("gateway")!, "code_graph",
    )![0].asset_id;
    const saved = instances.get(gatewayCg)!;
    instances.set(gatewayCg, { cg: { searchNodes() { throw new Error("index corrupted"); } } } as unknown as CodeGraphInstance);
    try {
      const res = await run({ query: "JWT validation" });
      expect(res.stats.partial).toBe(true);
      expect(res.failures.some((f) => f.asset_id === gatewayCg)).toBe(true);
      // auth-service still answers.
      expect(res.results.map((r) => (r.metadata as CodeEvidenceMetadata).symbol)).toContain("validateJwtToken");
    } finally {
      instances.set(gatewayCg, saved);
    }
  }, 60_000);

  it("is deterministic across repeated identical queries", async () => {
    const key = (r: WorkspaceCodeSearchResponse) =>
      r.results.map((x) => `${x.repository_id}|${x.location}`);
    const first = key(await run({ query: "order refund" }));
    expect(key(await run({ query: "order refund" }))).toEqual(first);
    expect(key(await run({ query: "order refund" }))).toEqual(first);
  }, 120_000);
});
