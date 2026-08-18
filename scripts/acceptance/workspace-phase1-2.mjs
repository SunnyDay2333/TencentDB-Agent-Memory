#!/usr/bin/env node

/**
 * Real Phase 1/2 acceptance against a running Memory Hub.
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

const projects = [
  ["LightRAG", "semantic chunking with graph-aware entity extraction"],
  ["GraphRAG", "community-based graph chunking and hierarchical summaries"],
  ["RAGFlow", "layout-aware document chunking with table preservation"],
  ["Haystack", "component pipeline chunking with configurable split overlap"],
  ["LlamaIndex", "sentence-window and semantic-node chunking"],
  ["Verba", "reader-oriented chunking with vector retrieval"],
  ["Dify", "knowledge-pipeline chunking with parent-child segments"],
  ["Quivr", "file-type-aware chunking backed by embeddings"],
  ["Danswer", "connector-aware indexing and permission-aware retrieval"],
  ["PrivateGPT", "local privacy-preserving chunking and vector retrieval"],
];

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

  for (const [repositoryName, method] of projects) {
    const wikiName = `${prefix} · ${repositoryName}`;
    let wiki = wikiItems.find((item) => item.name === wikiName);
    if (!wiki) wiki = await panel("/wiki/create", { team_id: teamId, name: wikiName });

    const content = `# ${repositoryName} RAG Notes\n\n` +
      `## Chunking\n\n${repositoryName} uses ${method}. ` +
      `This acceptance page provides traceable evidence for cross-project chunking comparison.\n\n` +
      `## Retrieval\n\nThe retriever preserves project attribution and cites this Wiki page.\n`;
    await panel("/wiki/raw/write", {
      team_id: teamId,
      wiki_id: wiki.wiki_id,
      files: [{ filename: "rag-acceptance.md", content }],
    });

    const current = await panel("/wiki/get", { wiki_id: wiki.wiki_id });
    if (current.status !== "ready") {
      await panel("/wiki/ingest", { wiki_id: wiki.wiki_id });
    }
    readyWikis.push(await waitForWiki(wiki.wiki_id));
    console.log(`  ready wiki: ${repositoryName}`);
  }

  const collection = await panel("/workspace/create", {
    team_id: teamId,
    name: prefix,
    description: "Real deployment acceptance collection for ten RAG projects",
    visibility: "team",
  });

  const teamProjects = await panel("/workspace/project/list", { team_id: teamId, limit: 500 });
  const existingProjects = teamProjects.items || [];
  const repositoryIds = [];
  for (let index = 0; index < projects.length; index += 1) {
    const [repositoryName] = projects[index];
    const fullName = `${prefix} · ${repositoryName}`;
    let project = existingProjects.find((item) => item.name === fullName);
    if (!project) {
      project = await panel("/workspace/project/create", {
        team_id: teamId,
        name: fullName,
        description: `${repositoryName} related-work evidence`,
        repository_urls: [`https://github.com/acceptance/${repositoryName.toLowerCase()}`],
        tags: ["rag", "acceptance"],
        visibility: "team",
      });
    }
    repositoryIds.push(project.repository_id);
    await panel("/workspace/project/bind", {
      team_id: teamId,
      workspace_id: collection.workspace_id,
      repository_id: project.repository_id,
      position: index,
    });
    await panel("/workspace/asset/bind", {
      team_id: teamId,
      repository_id: project.repository_id,
      asset_type: "wiki",
      asset_id: readyWikis[index].wiki_id,
    });
  }

  if (agentId) {
    await panel("/allocate", {
      team_id: teamId,
      knowledge_id: collection.workspace_id,
      agent_id: agentId,
    });
    console.log(`Collection allocated to Agent ${agentId}`);
  }

  const detail = await panel("/workspace/get", { workspace_id: collection.workspace_id });
  if (detail.repository_count < 10 || detail.unique_wiki_count < 10) {
    throw new Error(`Expected >=10 projects/wikis, got ${detail.repository_count}/${detail.unique_wiki_count}`);
  }

  const search = await panel("/workspace/wiki/search", {
    workspace_id: collection.workspace_id,
    query: "chunking retrieval",
    limit: 100,
  });
  if (search.stats.repository_count < 10 || search.stats.searched_wiki_count < 10 || search.stats.partial) {
    throw new Error(`Cross-project search incomplete: ${JSON.stringify(search.stats)}`);
  }

  const tools = await knowledge("/tools/list", { knowledge_id: collection.workspace_id });
  const toolNames = tools.tools.map((tool) => tool.name);
  if (!toolNames.includes("list_repositories") || !toolNames.includes("search_wikis")) {
    throw new Error(`Unexpected tools: ${toolNames.join(", ")}`);
  }
  const toolResult = await knowledge("/tools/call", {
    knowledge_id: collection.workspace_id,
    tool_name: "search_wikis",
    params: { query: "chunking retrieval", limit: 100 },
  });
  if (toolResult.stats.repository_count < 10 || toolResult.stats.searched_wiki_count < 10) {
    throw new Error(`tools/call did not cover ten projects: ${JSON.stringify(toolResult.stats)}`);
  }

  console.log("Acceptance passed:");
  console.log(`  workspace_id=${collection.workspace_id}`);
  console.log(`  projects=${detail.repository_count}, unique_wikis=${detail.unique_wiki_count}`);
  console.log(`  results=${search.stats.returned_count}, failures=${search.failures.length}, partial=${search.stats.partial}`);
  console.log(`  tools=${toolNames.join(",")}; tools/call projects=${toolResult.stats.repository_count}`);
}

main().catch((error) => {
  console.error(`Acceptance failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
