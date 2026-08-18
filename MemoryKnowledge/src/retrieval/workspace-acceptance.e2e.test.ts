/**
 * Ten-repository acceptance against the REAL wiki engine and the REAL router.
 *
 * Nothing below the service seam is mocked: ten actual wiki directories on disk, indexed
 * by the production `createWikiSourceManager` (FTS5 + BM25), routed by the production
 * `LexicalRepositoryRetriever` over profiles built by the production
 * `RepositoryProfileService`, queried through the production `wikiMgr.search`. The only
 * absent component is the LLM reranker, which is exercised in `reranker.test.ts` — here
 * the deterministic ranking runs, which is exactly the production fallback.
 *
 * This test does not settle for "it returned 200". For each query it computes and
 * asserts:
 *
 *   - Repository Recall@K   did routing surface the repositories that hold the answer?
 *   - Evidence hit          did the expected page actually come back as evidence?
 *   - Selectivity           were FEWER repositories opened than the workspace holds?
 *
 * The measured numbers are printed so a run doubles as a benchmark record.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createWikiSourceManager, type WikiSourceManager } from "../engines/wiki/index.js";
import { WorkspaceRetriever, type WorkspaceSearchResponse } from "./workspace-retriever.js";
import { LexicalRepositoryRetriever } from "./repository-retriever.js";
import { SqliteRepositoryProfileStore } from "./repository-profile-store.js";
import { RepositoryProfileService } from "./repository-profile-service.js";
import { resolveWorkspaceRetrievalConfig } from "./config.js";
import { recallAtK } from "./__fixtures__/microservices.js";
import {
  createHarness,
  makeWiki,
  makeCodeGraph,
  SERVICE_A,
  TEAM_A,
  type TestHarness,
} from "../store/__fixtures__/workspace.js";

/**
 * Twelve repositories from a plausible e-commerce platform. Subject matter is genuinely
 * different per repository — the point is that a query about refunds must not be answered
 * by the recommendation service.
 */
interface RepoSpec {
  name: string;
  description: string;
  tags: string[];
  pages: Array<{ title: string; body: string }>;
}

const REPOSITORIES: RepoSpec[] = [
  {
    name: "auth-service",
    description: "Issues and validates JWT access tokens and runs the OAuth2 login flow.",
    tags: ["auth", "jwt", "oauth2"],
    pages: [
      { title: "JWT token validation", body: "Access tokens are validated against the rotating signing key on every request." },
      { title: "Refresh token rotation", body: "Refresh tokens rotate on use and the previous token is revoked." },
    ],
  },
  {
    name: "gateway",
    description: "Edge API gateway performing request routing, rate limiting and JWT verification.",
    tags: ["gateway", "routing", "jwt"],
    pages: [
      { title: "Edge JWT verification", body: "The gateway verifies the JWT signature before any upstream call." },
      { title: "Rate limiting buckets", body: "Token buckets are keyed by client id and refilled per second." },
    ],
  },
  {
    name: "user-service",
    description: "User profiles, avatars and account preferences.",
    tags: ["user", "profile", "account"],
    pages: [
      { title: "User profile schema", body: "Profiles hold display name, locale and avatar reference." },
      { title: "Avatar upload pipeline", body: "Uploads are resized and stored in object storage." },
    ],
  },
  {
    name: "order-service",
    description: "Order lifecycle including creation, cancellation and refund initiation.",
    tags: ["order", "cancellation", "refund"],
    pages: [
      { title: "Order cancellation flow", body: "Cancellation releases the inventory reservation and initiates a refund." },
      { title: "Checkout state machine", body: "Orders move through created, reserved, paid and shipped." },
    ],
  },
  {
    name: "payment-service",
    description: "Card capture, settlement and refund processing with the payment provider.",
    tags: ["payment", "refund", "settlement"],
    pages: [
      { title: "Refund processing", body: "Refunds are submitted to the provider and reconciled on settlement." },
      { title: "Chargeback handling", body: "Chargebacks open a dispute record and freeze the payout." },
    ],
  },
  {
    name: "inventory-service",
    description: "Stock levels, warehouse allocation and the reservation ledger.",
    tags: ["inventory", "stock", "reservation"],
    pages: [
      { title: "Inventory reservation ledger", body: "A reservation holds stock for the duration of a checkout." },
      { title: "Stock reconciliation", body: "Nightly reconciliation compares ledger totals against warehouse counts." },
    ],
  },
  {
    name: "notification-service",
    description: "Delivers email, SMS and push notifications with templating and retries.",
    tags: ["notification", "email", "push"],
    pages: [
      { title: "Email template rendering", body: "Templates are rendered per locale before delivery." },
      { title: "Push delivery retries", body: "Failed push deliveries retry with exponential backoff." },
    ],
  },
  {
    name: "admin-web",
    description: "Internal admin console with React dashboards and operator tooling.",
    tags: ["frontend", "react", "admin"],
    pages: [
      { title: "Dashboard layout", body: "The console renders a grid of operator widgets." },
      { title: "Operator audit view", body: "Every operator action is written to the audit log." },
    ],
  },
  {
    name: "recommendation-service",
    description: "Candidate generation and ranking model serving for the personalised feed.",
    tags: ["recommendation", "ranking", "ml"],
    pages: [
      { title: "Ranking model serving", body: "The ranking model scores candidates and returns the ordered feed." },
      { title: "Candidate generation", body: "Candidates come from co-visitation and popularity sources." },
    ],
  },
  {
    name: "common-sdk",
    description: "Shared client SDK with transport, retry policy and tracing helpers.",
    tags: ["sdk", "retry", "tracing"],
    pages: [
      { title: "Retry and backoff policy", body: "Requests retry with jittered exponential backoff." },
      { title: "Trace propagation", body: "Trace headers propagate across every service hop." },
    ],
  },
  {
    name: "search-service",
    description: "Product catalogue search with faceting and synonym expansion.",
    tags: ["search", "catalogue", "facets"],
    pages: [
      { title: "Facet computation", body: "Facets are computed from the catalogue index at query time." },
      { title: "Synonym expansion", body: "Query terms expand through a curated synonym dictionary." },
    ],
  },
  {
    name: "shipping-service",
    description: "Carrier integration, label generation and delivery tracking.",
    tags: ["shipping", "carrier", "tracking"],
    pages: [
      { title: "Label generation", body: "Labels are generated per carrier from the shipment manifest." },
      { title: "Delivery tracking webhooks", body: "Carriers post tracking updates to a signed webhook." },
    ],
  },
];

interface AcceptanceCase {
  query: string;
  expectedRepositories: string[];
  expectedEvidenceTitle: string;
}

const CASES: AcceptanceCase[] = [
  { query: "JWT token validation", expectedRepositories: ["auth-service", "gateway"], expectedEvidenceTitle: "JWT token validation" },
  { query: "refund processing after order cancellation", expectedRepositories: ["order-service", "payment-service"], expectedEvidenceTitle: "Refund processing" },
  { query: "inventory reservation ledger", expectedRepositories: ["inventory-service"], expectedEvidenceTitle: "Inventory reservation ledger" },
  { query: "email notification delivery", expectedRepositories: ["notification-service"], expectedEvidenceTitle: "Email template rendering" },
  { query: "ranking model serving", expectedRepositories: ["recommendation-service"], expectedEvidenceTitle: "Ranking model serving" },
  { query: "carrier label generation", expectedRepositories: ["shipping-service"], expectedEvidenceTitle: "Label generation" },
];

const TOP_K = 3;

let h: TestHarness;
let wikiMgr: WikiSourceManager;
let root: string;
let retriever: WorkspaceRetriever;
let workspaceId: string;
let repositoryIdByName: Map<string, string>;
let nameByRepositoryId: Map<string, string>;

/** Write a real wiki on disk, then register + index it through the production engine. */
function buildWikiOnDisk(wikiId: string, spec: RepoSpec): void {
  const dir = join(root, wikiId);
  mkdirSync(join(dir, "wiki", "concepts"), { recursive: true });
  spec.pages.forEach((page, i) => {
    writeFileSync(
      join(dir, "wiki", "concepts", `page-${i}.md`),
      `---\ntype: concept\ntitle: ${page.title}\ndescription: ${page.title} in ${spec.name}\n---\n\n# ${page.title}\n\n${page.body}\n`,
      "utf-8",
    );
  });
  const state = wikiMgr.init({ name: wikiId, path: dir });
  if (state.status !== "ready") throw new Error(`wiki fixture not ready: ${state.error}`);
}

interface CaseResult {
  query: string;
  repositoryRecall: number;
  evidenceHit: boolean;
  selected: string[];
  searchedRepositoryCount: number;
  totalLatencyMs: number;
}

const measured: CaseResult[] = [];

beforeAll(async () => {
  h = createHarness();
  root = mkdtempSync(join(tmpdir(), "ws-acceptance-"));
  wikiMgr = createWikiSourceManager(join(root, "_engines"));

  const config = resolveWorkspaceRetrievalConfig({});
  config.routing.topK = TOP_K;
  const profileStore = new SqliteRepositoryProfileStore(h.db);
  const profileService = new RepositoryProfileService({
    workspaceStore: h.workspaceStore,
    assetStore: h.assetStore,
    profileStore,
    config: config.profile,
    // Production wiring reads titles through WikiService; here the engine is the source
    // of truth for what was actually indexed, which is a stricter check.
    wikiPageTitles: (_s, _t, wikiId) => wikiMgr.getPages(wikiId).map((p) => p.title),
  });

  retriever = new WorkspaceRetriever({
    workspaceService: h.service,
    assetStore: h.assetStore,
    searchWiki: (wikiId, query, limit) => wikiMgr.search(wikiId, query, limit),
    repositoryRetriever: new LexicalRepositoryRetriever({ profileStore, config: config.routing }),
    config,
  });

  const { row: workspace } = h.service.createWorkspace({
    service_id: SERVICE_A,
    team_id: TEAM_A,
    name: "Commerce Platform",
  });
  workspaceId = workspace.workspace_id;
  repositoryIdByName = new Map();
  nameByRepositoryId = new Map();

  REPOSITORIES.forEach((spec, index) => {
    const { row: repository } = h.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: spec.name,
      description: spec.description,
      tags: spec.tags,
      repository_urls: [`https://example.com/${spec.name}.git`],
      default_branch: "main",
    });
    repositoryIdByName.set(spec.name, repository.repository_id);
    nameByRepositoryId.set(repository.repository_id, spec.name);
    h.service.bindRepository(SERVICE_A, workspaceId, repository.repository_id, TEAM_A, index);

    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, `${spec.name} Wiki`);
    h.service.bindAsset(SERVICE_A, repository.repository_id, "wiki", wiki.wiki_id, TEAM_A);
    buildWikiOnDisk(wiki.wiki_id, spec);

    // A CodeGraph binding alongside the wiki: the edge is recorded and must not disturb
    // wiki retrieval in any way.
    const cg = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_A, spec.name);
    h.service.bindAsset(SERVICE_A, repository.repository_id, "code_graph", cg.code_graph_id, TEAM_A);
  });

  // Profiles are indexed from the real engine's page titles.
  for (const repositoryId of repositoryIdByName.values()) {
    await profileService.refresh(SERVICE_A, repositoryId);
  }
}, 120_000);

afterAll(() => {
  // Benchmark record: this is the acceptance output, not decoration.
  const rows = measured.map((m) => ({
    query: m.query,
    "repo recall@3": m.repositoryRecall.toFixed(2),
    "evidence hit": m.evidenceHit ? "yes" : "no",
    "repos searched": `${m.searchedRepositoryCount}/${REPOSITORIES.length}`,
    selected: m.selected.join(", "),
    "latency ms": m.totalLatencyMs,
  }));
  // eslint-disable-next-line no-console
  console.log(`\n=== Workspace acceptance: ${REPOSITORIES.length} repositories ===`);
  // eslint-disable-next-line no-console
  console.table(rows);
  const meanRecall = measured.reduce((n, m) => n + m.repositoryRecall, 0) / (measured.length || 1);
  const meanSearched =
    measured.reduce((n, m) => n + m.searchedRepositoryCount, 0) / (measured.length || 1);
  // eslint-disable-next-line no-console
  console.log(
    `mean repository recall@${TOP_K} = ${meanRecall.toFixed(3)}; ` +
      `mean repositories searched = ${meanSearched.toFixed(2)} / ${REPOSITORIES.length}\n`,
  );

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

async function run(query: string, overrides: Record<string, unknown> = {}): Promise<WorkspaceSearchResponse> {
  const outcome = await retriever.search({
    serviceId: SERVICE_A,
    workspaceId,
    query,
    limit: 20,
    debug: true,
    ...overrides,
  });
  if (outcome.kind !== "ok") throw new Error(`expected ok, got ${outcome.kind}`);
  return outcome.response;
}

describe(`acceptance: ${REPOSITORIES.length} repositories, real wiki indexes`, () => {
  it("seeds more than ten repositories, each with a wiki and a code graph", () => {
    expect(REPOSITORIES.length).toBeGreaterThanOrEqual(10);
    for (const name of repositoryIdByName.keys()) {
      const assets = h.service.listRepositoryAssets(SERVICE_A, repositoryIdByName.get(name)!)!;
      expect(assets.filter((a) => a.asset_type === "wiki")).toHaveLength(1);
      expect(assets.filter((a) => a.asset_type === "code_graph")).toHaveLength(1);
    }
  });

  it.each(CASES)(
    "$query — routes correctly, retrieves selectively, returns the expected evidence",
    async ({ query, expectedRepositories, expectedEvidenceTitle }) => {
      const res = await run(query);

      const selected = (res.debug?.selected_repositories ?? []).map(
        (s) => nameByRepositoryId.get(s.repository_id)!,
      );
      const repositoryRecall = recallAtK(selected, expectedRepositories, TOP_K);
      const evidenceHit = res.results.some((r) => r.title === expectedEvidenceTitle);

      measured.push({
        query,
        repositoryRecall,
        evidenceHit,
        selected,
        searchedRepositoryCount: res.stats.selected_repository_count,
        totalLatencyMs: res.stats.total_latency_ms,
      });

      // 1. The right repositories were opened.
      expect(repositoryRecall, `selected=${selected.join(",")}`).toBe(1);
      // 2. Only a few of them.
      expect(res.stats.selected_repository_count).toBeLessThanOrEqual(TOP_K);
      expect(res.stats.selected_repository_count).toBeLessThan(res.stats.workspace_repository_count);
      // 3. The expected page came back as citable evidence.
      expect(res.results.map((r) => r.title)).toContain(expectedEvidenceTitle);
      // 4. Routing was a real decision, not a fallback.
      expect(res.stats.routing_fallback).toBe(false);
      // 5. Nothing failed.
      expect(res.failures).toEqual([]);
      expect(res.stats.partial).toBe(false);
    },
  );

  it("every evidence item is traceable back to a real page", async () => {
    const res = await run("JWT token validation");
    expect(res.results.length).toBeGreaterThan(0);
    for (const item of res.results) {
      expect(item.repository_id).toMatch(/^repo-/);
      expect(item.asset_id).toMatch(/^wiki-/);
      // The reported location must actually read back from the engine.
      const page = wikiMgr.readPage(item.asset_id, item.location);
      expect(page, `${item.asset_id} ${item.location}`).toBeTruthy();
      expect(item.snippet.length).toBeGreaterThan(0);
    }
  });

  it("does not merge the twelve indexes — a term unique to one repository stays there", async () => {
    const res = await run("chargeback dispute payout");
    const names = new Set(res.results.map((r) => nameByRepositoryId.get(r.repository_id)));
    expect(names.has("payment-service")).toBe(true);
    expect(names.size).toBe(1);
  });

  it("keeps the other repositories alive when one wiki is not ready", async () => {
    const repositoryId = repositoryIdByName.get("auth-service")!;
    const wikiBinding = h.service
      .listRepositoryAssets(SERVICE_A, repositoryId, "wiki")!
      .find((a) => a.asset_type === "wiki")!;
    h.assetStore.updateWikiStatus(SERVICE_A, wikiBinding.asset_id, { status: "processing" });
    try {
      const res = await run("JWT token validation");
      expect(res.stats.partial).toBe(true);
      expect(res.failures).toEqual([
        expect.objectContaining({ repository_id: repositoryId, reason: "not_ready", status: "processing" }),
      ]);
      // The gateway still answers the question.
      expect(res.results.some((r) => nameByRepositoryId.get(r.repository_id) === "gateway")).toBe(true);
    } finally {
      h.assetStore.updateWikiStatus(SERVICE_A, wikiBinding.asset_id, { status: "ready" });
    }
  });

  it("exhaustive mode opens every repository — the routed default does not", async () => {
    const routed = await run("JWT token validation");
    const exhaustive = await run("JWT token validation", { retrievalMode: "exhaustive" });

    expect(exhaustive.stats.selected_repository_count).toBe(REPOSITORIES.length);
    expect(exhaustive.stats.searched_wiki_count).toBe(REPOSITORIES.length);
    expect(routed.stats.searched_wiki_count).toBeLessThan(exhaustive.stats.searched_wiki_count);
    // And the routed run still found the answer the exhaustive run found.
    expect(routed.results.map((r) => r.title)).toContain("JWT token validation");
  });

  it("is deterministic across repeated identical queries", async () => {
    const key = (res: WorkspaceSearchResponse) =>
      res.results.map((r) => `${r.repository_id}|${r.asset_id}|${r.location}`);
    const first = key(await run("refund processing after order cancellation"));
    expect(key(await run("refund processing after order cancellation"))).toEqual(first);
    expect(key(await run("refund processing after order cancellation"))).toEqual(first);
  });

  it("never emits a fusion score anywhere in the response", async () => {
    const res = await run("JWT token validation");
    expect(JSON.stringify(res)).not.toContain("fusion_score");
    expect(res.stats.ranking_source).toBe("fallback");
    for (const item of res.results) expect(item.rerank_score).toBeNull();
  });
});
