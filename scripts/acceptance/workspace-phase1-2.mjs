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
  ["search-service", "product catalogue search with faceting and synonym expansion", ["search", "catalogue"], "Facet computation"],
  ["shipping-service", "carrier integration, label generation and delivery tracking", ["shipping", "carrier"], "Label generation"],
];

/** Queries whose correct repositories are known in advance. */
const acceptanceCases = [
  { query: "JWT token validation", expected: ["auth-service", "gateway"], evidence: "JWT token validation" },
  { query: "refund processing after order cancellation", expected: ["order-service", "payment-service"], evidence: "Refund processing" },
  { query: "inventory reservation ledger", expected: ["inventory-service"], evidence: "Inventory reservation ledger" },
  { query: "email notification delivery", expected: ["notification-service"], evidence: "Email template rendering" },
  { query: "ranking model serving", expected: ["recommendation-service"], evidence: "Ranking model serving" },
  { query: "carrier label generation", expected: ["shipping-service"], evidence: "Label generation" },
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
    if (wiki.status === "ready") return wiki;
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

    const content =
      `# ${repositoryName}\n\n` +
      `${repositoryName} ${purpose}.\n\n` +
      `## ${evidenceTitle}\n\n` +
      `This page documents ${evidenceTitle.toLowerCase()} in ${repositoryName}. ` +
      `It exists so acceptance can assert an exact, citable evidence page.\n`;
    await panel("/wiki/raw/write", {
      team_id: teamId,
      wiki_id: wiki.wiki_id,
      files: [{ filename: "acceptance.md", content }],
    });

    const current = await panel("/wiki/get", { wiki_id: wiki.wiki_id });
    if (current.status !== "ready") {
      await panel("/wiki/ingest", { wiki_id: wiki.wiki_id });
    }
    readyWikis.push(await waitForWiki(wiki.wiki_id));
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
      asset_id: readyWikis[index].wiki_id,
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
    const recall = recallAtK(selected, testCase.expected, selected.length || 1);
    const evidenceHit = search.results.some((item) => item.title === testCase.evidence);

    rows.push({
      query: testCase.query,
      "repo recall": recall.toFixed(2),
      "evidence hit": evidenceHit ? "yes" : "no",
      "repos searched": `${search.stats.selected_repository_count}/${search.stats.workspace_repository_count}`,
      "ranking source": search.stats.ranking_source,
      "routing fallback": search.stats.routing_fallback,
      "latency ms": search.stats.total_latency_ms,
      selected: selected.join(", "),
    });

    if (recall < 1) failures.push(`${testCase.query}: recall ${recall.toFixed(2)} (selected ${selected.join(", ")})`);
    if (!evidenceHit) failures.push(`${testCase.query}: expected evidence "${testCase.evidence}" not returned`);
    if (search.stats.selected_repository_count >= search.stats.workspace_repository_count) {
      failures.push(`${testCase.query}: no selectivity — every repository was opened`);
    }
    if (search.results.some((item) => "fusion_score" in item)) {
      failures.push(`${testCase.query}: response still carries fusion_score`);
    }
  }

  console.log("\n=== Repository routing acceptance ===");
  console.table(rows);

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

  // The exhaustive baseline must still be reachable, and must open everything.
  const baseline = await panel("/workspace/wiki/search", {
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
