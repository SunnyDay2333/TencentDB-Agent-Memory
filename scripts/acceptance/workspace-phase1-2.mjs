#!/usr/bin/env node

/**
 * Real Workspace acceptance against a running Memory Hub.
 *
 * Seeds twelve topically distinct repositories, each with its own real ingested Wiki,
 * then measures what the routed retrieval actually does:
 *
 *   - Repository Recall@K against declared ground truth per query;
 *   - whether the expected evidence page came back;
 *   - how many repositories were opened out of the whole Workspace.
 *
 * "The call returned 200" is not the bar.
 *
 * Required env (never printed): TDAI_USER_KEY
 * Required env: TDAI_SERVICE_ID, TDAI_TEAM_ID
 * Optional: TDAI_AGENT_ID, PANEL_BASE_URL, KNOWLEDGE_BASE_URL,
 *           ACCEPTANCE_PREFIX, ACCEPTANCE_TIMEOUT_MS
 *
 * The script is deliberately idempotent by asset name. It uses Panel production
 * routes for Wiki/Project/Collection management and the deployed Knowledge tools
 * routes for discovery/call. It never writes SQLite directly and never changes an
 * asset status by hand.
 */

import { writeFileSync } from "node:fs";

const panelBase = (process.env.PANEL_BASE_URL || "http://127.0.0.1:8125/api/v1/knowledge").replace(/\/$/, "");
const knowledgeBase = (process.env.KNOWLEDGE_BASE_URL || "http://127.0.0.1:8424/v3").replace(/\/$/, "");
const serviceId = required("TDAI_SERVICE_ID");
const teamId = required("TDAI_TEAM_ID");
const userKey = required("TDAI_USER_KEY");
const agentId = process.env.TDAI_AGENT_ID?.trim() || "";
const prefix = process.env.ACCEPTANCE_PREFIX?.trim() || "RAG Phase1-2 Acceptance";
const timeoutMs = Number(process.env.ACCEPTANCE_TIMEOUT_MS || 20 * 60_000);

/**
 * Twelve repositories with genuinely different subject matter. Routing can only be
 * measured if a wrong answer is distinguishable from a right one, which needs the
 * repositories to be about different things.
 */
const repositories = [
  ["auth-service", "issues and validates JWT access tokens and runs the OAuth2 login flow", ["auth", "jwt", "oauth2"], "JWT token validation"],
  ["gateway", "edge API gateway doing request routing, rate limiting and JWT verification", ["gateway", "routing", "jwt"], "Edge JWT verification"],
  ["user-service", "user profiles, avatars and account preferences", ["user", "profile"], "User profile schema"],
  ["order-service", "order lifecycle including cancellation and refund initiation", ["order", "cancellation", "refund"], "Order cancellation flow"],
  ["payment-service", "card capture, settlement and refund processing", ["payment", "refund", "settlement"], "Refund processing"],
  ["inventory-service", "stock levels, warehouse allocation and the reservation ledger", ["inventory", "reservation"], "Inventory reservation ledger"],
  ["notification-service", "email, SMS and push notification delivery with templating", ["notification", "email", "push"], "Email template rendering"],
  ["admin-web", "internal admin console with React dashboards and operator tooling", ["frontend", "react", "admin"], "Dashboard layout"],
  ["recommendation-service", "candidate generation and ranking model serving", ["recommendation", "ranking", "ml"], "Ranking model serving"],
  ["common-sdk", "shared client SDK with transport, retry policy and tracing", ["sdk", "retry", "tracing"], "Retry and backoff policy"],
  ["analytics-service", "event ingestion, funnel aggregation and dashboard metrics rollups", ["analytics", "events", "metrics"], "Funnel aggregation"],
  ["deployment-service", "release pipelines, canary rollout and rollback orchestration", ["deployment", "release", "rollout"], "Canary rollout"],
];

/** Queries whose correct repositories are known in advance. */
const acceptanceCases = [
  { query: "JWT token validation", expected: ["auth-service", "gateway"], evidence: "JWT token validation" },
  { query: "refund processing after order cancellation", expected: ["order-service", "payment-service"], evidence: "Refund processing" },
  { query: "inventory reservation ledger", expected: ["inventory-service"], evidence: "Inventory reservation ledger" },
  { query: "email notification delivery", expected: ["notification-service"], evidence: "Email template rendering" },
  { query: "ranking model serving", expected: ["recommendation-service"], evidence: "Ranking model serving" },
  { query: "canary rollout and rollback", expected: ["deployment-service"], evidence: "Canary rollout" },
];

/** Recall@K of an ordered id list against a ground-truth set. */
function recallAtK(retrieved, expected, k) {
  if (expected.length === 0) return 1;
  const top = new Set(retrieved.slice(0, k));
  return expected.filter((e) => top.has(e)).length / expected.length;
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

async function post(base, path, body, includeUserKey = true) {
  const headers = {
    "content-type": "application/json",
    "x-tdai-service-id": serviceId,
  };
  if (includeUserKey) headers["x-tdai-user-key"] = userKey;
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let envelope;
  try {
    envelope = JSON.parse(text);
  } catch {
    throw new Error(`${path}: HTTP ${response.status}, non-JSON response`);
  }
  if (!response.ok || envelope.code !== 0) {
    throw new Error(`${path}: HTTP ${response.status}, code=${envelope.code}, message=${envelope.message}`);
  }
  return envelope.data;
}

const panel = (path, body) => post(panelBase, path, body, true);
const knowledge = (path, body) => post(knowledgeBase, path, body, false);

async function waitForWiki(wikiId) {
  const deadline = Date.now() + timeoutMs;
  let last = "unknown";
  while (Date.now() < deadline) {
    const wiki = await panel("/wiki/get", { wiki_id: wikiId });
    last = wiki.status;
    if (wiki.status === "ready") return wikiId;
    if (wiki.status === "failed") {
      throw new Error(`Wiki ${wikiId} ingest failed: ${wiki.sync_error || "unknown error"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`Wiki ${wikiId} did not become ready before timeout (last=${last})`);
}

async function main() {
  console.log(`Acceptance target: ${prefix}`);
  console.log(`Service/team: ${serviceId}/${teamId}; credentials: configured (redacted)`);

  const existingWikis = await panel("/wiki/team-assets", { team_id: teamId });
  const wikiItems = existingWikis.items || [];
  const readyWikis = [];

  for (const [repositoryName, purpose, , evidenceTitle] of repositories) {
    const wikiName = `${prefix} · ${repositoryName}`;
    let wiki = wikiItems.find((item) => item.name === wikiName);
    if (!wiki) wiki = await panel("/wiki/create", { team_id: teamId, name: wikiName });
    // `/wiki/create` answers with `wiki_id`; the team-asset listing answers with
    // `knowledge_id`. Normalise, or the idempotent re-run path silently loses the id.
    const wikiId = wiki.wiki_id ?? wiki.knowledge_id;
    if (!wikiId) throw new Error(`could not resolve a wiki id for ${wikiName}`);

    const content =
      `# ${repositoryName}\n\n` +
      `${repositoryName} ${purpose}.\n\n` +
      `## ${evidenceTitle}\n\n` +
      `This page documents ${evidenceTitle.toLowerCase()} in ${repositoryName}. ` +
      `It exists so acceptance can assert an exact, citable evidence page.\n`;
    // Only (re)write + ingest when the wiki is not already usable: a re-run must not pay
    // for twelve LLM ingests to re-assert content that is already indexed.
    const current = await panel("/wiki/get", { wiki_id: wikiId });
    if (current.status !== "ready") {
      await panel("/wiki/raw/write", {
        team_id: teamId,
        wiki_id: wikiId,
        files: [{ filename: "acceptance.md", content }],
      });
      await panel("/wiki/ingest", { wiki_id: wikiId });
    }
    readyWikis.push(await waitForWiki(wikiId));
    console.log(`  ready wiki: ${repositoryName}`);
  }

  const workspace = await panel("/workspace/create", {
    team_id: teamId,
    name: prefix,
    description: "Real deployment acceptance workspace for twelve repositories",
    visibility: "team",
  });

  const teamRepositories = await panel("/workspace/repository/list", { team_id: teamId, limit: 500 });
  const existingRepositories = teamRepositories.items || [];
  const repositoryIdByName = new Map();

  for (let index = 0; index < repositories.length; index += 1) {
    const [repositoryName, purpose, tags] = repositories[index];
    const fullName = `${prefix} · ${repositoryName}`;
    let repository = existingRepositories.find((item) => item.name === fullName);
    if (!repository) {
      repository = await panel("/workspace/repository/create", {
        team_id: teamId,
        name: fullName,
        description: `${repositoryName} ${purpose}`,
        repository_urls: [`https://github.com/acceptance/${repositoryName}`],
        tags,
        visibility: "team",
      });
    }
    repositoryIdByName.set(repositoryName, repository.repository_id);
    await panel("/workspace/repository/bind", {
      team_id: teamId,
      workspace_id: workspace.workspace_id,
      repository_id: repository.repository_id,
      position: index,
    });
    await panel("/workspace/asset/bind", {
      team_id: teamId,
      repository_id: repository.repository_id,
      asset_type: "wiki",
      asset_id: readyWikis[index],
    });
    // Bindings refresh the routing profile automatically, but the wiki was ingested
    // after the binding in a re-run, so ask for the explicit refresh too.
    await panel("/workspace/repository/profile/refresh", {
      team_id: teamId,
      repository_id: repository.repository_id,
    });
  }

  if (agentId) {
    await panel("/allocate", {
      team_id: teamId,
      knowledge_id: workspace.workspace_id,
      agent_id: agentId,
    });
    console.log(`Workspace allocated to Agent ${agentId}`);
  }

  const detail = await panel("/workspace/get", { workspace_id: workspace.workspace_id });
  if (detail.repository_count < 10 || detail.unique_wiki_count < 10) {
    throw new Error(
      `Expected >=10 repositories/wikis, got ${detail.repository_count}/${detail.unique_wiki_count}`,
    );
  }

  const nameByRepositoryId = new Map(
    [...repositoryIdByName.entries()].map(([name, id]) => [id, name]),
  );
  const rows = [];
  const failures = [];
  const perQuery = [];

  for (const testCase of acceptanceCases) {
    const search = await panel("/workspace/wiki/search", {
      workspace_id: workspace.workspace_id,
      query: testCase.query,
      limit: 20,
      debug: true,
    });

    const selected = (search.debug?.selected_repositories ?? []).map(
      (item) => nameByRepositoryId.get(item.repository_id) ?? item.repository_id,
    );
    const recall1 = recallAtK(selected, testCase.expected, 1);
    const recall3 = recallAtK(selected, testCase.expected, 3);
    /**
     * What the system actually promises is PROVENANCE: evidence that comes from the
     * right repository and carries a re-readable location. Page titles are authored by
     * the LLM during ingest ("JWT token validation" comes back as "JWT Token Validation",
     * and a page may be split or named differently altogether), so asserting an exact
     * title would be asserting something the product never guaranteed. The title match is
     * still recorded, as a soft observation.
     */
    const expectedIds = new Set(testCase.expected.map((name) => repositoryIdByName.get(name)));
    const evidenceHit = search.results.some((item) => expectedIds.has(item.repository_id));
    const titleHit = search.results.some(
      (item) => item.title.toLowerCase() === testCase.evidence.toLowerCase(),
    );
    const traceable = search.results.every((item) => item.location && item.repository_id);
    const s = search.stats;

    perQuery.push({
      query: testCase.query,
      expected_repositories: testCase.expected,
      selected_repositories: selected,
      repository_recall_at_1: recall1,
      repository_recall_at_3: recall3,
      evidence_expected: testCase.evidence,
      evidence_from_expected_repository: evidenceHit,
      evidence_exact_title_match: titleHit,
      evidence_all_traceable: traceable,
      workspace_repository_count: s.workspace_repository_count,
      selected_repository_count: s.selected_repository_count,
      searched_wiki_count: s.searched_wiki_count,
      failed_wiki_count: s.failed_wiki_count,
      candidate_count: s.candidate_count,
      returned_count: s.returned_count,
      routing_fallback: s.routing_fallback,
      partial: s.partial,
      ranking_source: s.ranking_source,
      routing_latency_ms: s.routing_latency_ms,
      retrieval_latency_ms: s.retrieval_latency_ms,
      rerank_latency_ms: s.rerank_latency_ms,
      total_latency_ms: s.total_latency_ms,
    });

    rows.push({
      query: testCase.query,
      "recall@1": recall1.toFixed(2),
      "recall@3": recall3.toFixed(2),
      evidence: evidenceHit ? "hit" : "MISS",
      title: titleHit ? "exact" : "differs",
      "repos": `${s.selected_repository_count}/${s.workspace_repository_count}`,
      rank: s.ranking_source,
      fallback: s.routing_fallback,
      "ms": s.total_latency_ms,
    });

    if (recall3 < 1) failures.push(`${testCase.query}: recall@3 ${recall3.toFixed(2)} (selected ${selected.join(", ")})`);
    if (!evidenceHit) {
      failures.push(`${testCase.query}: no evidence from any expected repository (${testCase.expected.join(", ")})`);
    }
    if (!traceable) failures.push(`${testCase.query}: an evidence item lacks a location or repository`);
    if (s.selected_repository_count >= s.workspace_repository_count) {
      failures.push(`${testCase.query}: no selectivity — every repository was opened`);
    }
    if (search.results.some((item) => "fusion_score" in item)) {
      failures.push(`${testCase.query}: response still carries fusion_score`);
    }
  }

  const mean = (pick) => perQuery.reduce((n, q) => n + pick(q), 0) / (perQuery.length || 1);
  const summary = {
    repository_count: detail.repository_count,
    query_count: perQuery.length,
    repository_recall_at_1: mean((q) => q.repository_recall_at_1),
    repository_recall_at_3: mean((q) => q.repository_recall_at_3),
    mean_selected_repositories: mean((q) => q.selected_repository_count),
    mean_searched_wikis: mean((q) => q.searched_wiki_count),
    evidence_from_expected_repository_rate: mean((q) => (q.evidence_from_expected_repository ? 1 : 0)),
    evidence_exact_title_match_rate: mean((q) => (q.evidence_exact_title_match ? 1 : 0)),
    routing_fallback_rate: mean((q) => (q.routing_fallback ? 1 : 0)),
    partial_failure_rate: mean((q) => (q.partial ? 1 : 0)),
    llm_rerank_rate: mean((q) => (q.ranking_source === "llm" ? 1 : 0)),
    mean_routing_latency_ms: mean((q) => q.routing_latency_ms),
    mean_retrieval_latency_ms: mean((q) => q.retrieval_latency_ms),
    mean_rerank_latency_ms: mean((q) => q.rerank_latency_ms),
    mean_total_latency_ms: mean((q) => q.total_latency_ms),
  };

  /**
   * Repository routing must be deterministic; only the LLM rerank may vary. Repeat one
   * query and record how much the returned evidence order actually moves, rather than
   * asserting a number the model never promised.
   */
  const stabilityQuery = acceptanceCases[0];
  const stabilityRuns = [];
  for (let i = 0; i < 3; i += 1) {
    const run = await panel("/workspace/wiki/search", {
      workspace_id: workspace.workspace_id,
      query: stabilityQuery.query,
      limit: 10,
      debug: true,
    });
    stabilityRuns.push({
      selected: (run.debug?.selected_repositories ?? []).map((r) => r.repository_id),
      evidence: run.results.map((e) => `${e.repository_id}|${e.location}`),
      ranking_source: run.stats.ranking_source,
    });
  }
  const routingDeterministic = stabilityRuns.every(
    (r) => JSON.stringify(r.selected) === JSON.stringify(stabilityRuns[0].selected),
  );
  const evidenceIdentical = stabilityRuns.every(
    (r) => JSON.stringify(r.evidence) === JSON.stringify(stabilityRuns[0].evidence),
  );
  if (!routingDeterministic) {
    failures.push("repository routing was not deterministic across identical queries");
  }

  console.log("\n=== Repository routing acceptance ===");
  console.table(rows);
  console.log("summary:", JSON.stringify(summary, null, 2));
  console.log(
    `stability over 3 identical runs: routing deterministic=${routingDeterministic}, evidence order identical=${evidenceIdentical}`,
  );

  const tools = await knowledge("/tools/list", { knowledge_id: workspace.workspace_id });
  const toolNames = tools.tools.map((tool) => tool.name);
  if (!toolNames.includes("list_repositories") || !toolNames.includes("search_wikis")) {
    throw new Error(`Unexpected tools: ${toolNames.join(", ")}`);
  }
  const toolResult = await knowledge("/tools/call", {
    knowledge_id: workspace.workspace_id,
    tool_name: "search_wikis",
    params: { query: "JWT token validation", limit: 20 },
  });
  if (toolResult.stats.selected_repository_count >= toolResult.stats.workspace_repository_count) {
    throw new Error(`tools/call did not route: ${JSON.stringify(toolResult.stats)}`);
  }

  /**
   * The exhaustive baseline goes STRAIGHT to the Knowledge Service, not through the
   * Panel: `retrieval_mode` is an internal diagnostic and the Panel deliberately refuses
   * to forward it, so an operator benchmarking routed-vs-exhaustive talks to the service
   * that owns the knob.
   */
  const baseline = await knowledge("/workspace/wiki/search", {
    workspace_id: workspace.workspace_id,
    query: "JWT token validation",
    limit: 50,
    retrieval_mode: "exhaustive",
  });
  if (baseline.stats.selected_repository_count !== baseline.stats.workspace_repository_count) {
    throw new Error(`Exhaustive baseline did not open every repository: ${JSON.stringify(baseline.stats)}`);
  }

  if (failures.length > 0) {
    throw new Error(`Acceptance assertions failed:\n  - ${failures.join("\n  - ")}`);
  }

  const artefact = {
    generated_at: new Date().toISOString(),
    panel_base_url: panelBase,
    knowledge_base_url: knowledgeBase,
    workspace_id: workspace.workspace_id,
    summary,
    per_query: perQuery,
    stability: {
      query: stabilityQuery.query,
      runs: stabilityRuns.length,
      routing_deterministic: routingDeterministic,
      evidence_order_identical: evidenceIdentical,
    },
    baseline_exhaustive: {
      selected_repository_count: baseline.stats.selected_repository_count,
      workspace_repository_count: baseline.stats.workspace_repository_count,
    },
    tools_call_routed: {
      selected_repository_count: toolResult.stats.selected_repository_count,
      workspace_repository_count: toolResult.stats.workspace_repository_count,
    },
    failures,
  };
  const outPath = process.env.ACCEPTANCE_JSON || "acceptance-result.json";
  writeFileSync(outPath, JSON.stringify(artefact, null, 2));
  console.log(`machine-readable results → ${outPath}`);

  console.log("Acceptance passed:");
  console.log(`  workspace_id=${workspace.workspace_id}`);
  console.log(`  repositories=${detail.repository_count}, unique_wikis=${detail.unique_wiki_count}`);
  console.log(`  routed tools/call opened ${toolResult.stats.selected_repository_count}/${toolResult.stats.workspace_repository_count} repositories`);
  console.log(`  exhaustive baseline opened ${baseline.stats.selected_repository_count}/${baseline.stats.workspace_repository_count}`);
  console.log(`  tools=${toolNames.join(",")}`);
}

main().catch((error) => {
  console.error(`Acceptance failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
