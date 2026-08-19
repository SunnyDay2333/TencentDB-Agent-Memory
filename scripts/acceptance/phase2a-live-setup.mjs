/**
 * Phase 2A live setup: real public repositories → real CodeGraphs → Workspace bindings.
 * Everything goes through the production Panel API; nothing writes a database directly.
 */
const panelBase = (process.env.PANEL_BASE_URL || "http://127.0.0.1:8125/api/v1/knowledge").replace(/\/$/, "");
const serviceId = process.env.TDAI_SERVICE_ID;
const teamId = process.env.TDAI_TEAM_ID;
const userKey = process.env.TDAI_USER_KEY;
const prefix = process.env.PREFIX || "P2A Live";
for (const [name, value] of Object.entries({ TDAI_SERVICE_ID: serviceId, TDAI_TEAM_ID: teamId, TDAI_USER_KEY: userKey })) {
  if (!value) throw new Error(`${name} is required`);
}

/** Real, topically distinct public repositories. Small enough to clone+index quickly. */
export const REPOS = [
  { key: "auth-service", url: "https://github.com/auth0/node-jsonwebtoken.git", branch: "master",
    description: "signs and verifies JWT access tokens, validating signature and expiry", tags: ["auth","jwt","token","verify"] },
  { key: "gateway", url: "https://github.com/senchalabs/connect.git", branch: "master",
    description: "HTTP middleware gateway dispatching requests through a handler stack", tags: ["gateway","http","middleware","routing"] },
  { key: "validation-service", url: "https://github.com/colinhacks/zod.git", branch: "main",
    description: "schema declaration and runtime validation of untrusted input", tags: ["validation","schema","parse"] },
  { key: "retry-sdk", url: "https://github.com/tim-kos/node-retry.git", branch: "master",
    description: "retry and exponential backoff strategy for failed operations", tags: ["retry","backoff","sdk"] },
  { key: "cache-service", url: "https://github.com/isaacs/node-lru-cache.git", branch: "main",
    description: "least recently used in-memory cache with eviction and TTL", tags: ["cache","lru","eviction","ttl"] },
  { key: "logging-service", url: "https://github.com/pinojs/pino.git", branch: "main",
    description: "structured JSON logger with levels, redaction and transports", tags: ["logging","logger","json"] },
  { key: "cli-admin", url: "https://github.com/tj/commander.js.git", branch: "master",
    description: "command line interface parser for options, arguments and subcommands", tags: ["cli","command","admin","parser"] },
  { key: "datetime-service", url: "https://github.com/iamkun/dayjs.git", branch: "dev",
    description: "date and time parsing, formatting, timezone and duration arithmetic", tags: ["date","time","format","timezone"] },
  { key: "id-service", url: "https://github.com/uuidjs/uuid.git", branch: "main",
    description: "generates and parses RFC universally unique identifiers", tags: ["uuid","identifier","random"] },
  { key: "templating-service", url: "https://github.com/handlebars-lang/handlebars.js.git", branch: "master",
    description: "template compilation and rendering with helpers and partials", tags: ["template","render","compile"] },
];

async function post(path, body) {
  const res = await fetch(`${panelBase}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tdai-service-id": serviceId, "x-tdai-user-key": userKey },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let env; try { env = JSON.parse(text); } catch { throw new Error(`${path}: HTTP ${res.status} non-JSON: ${text.slice(0,200)}`); }
  if (!res.ok || env.code !== 0) throw new Error(`${path}: HTTP ${res.status} code=${env.code} ${env.message}`);
  return env.data;
}

async function main() {
  console.log(`prefix=${prefix} service=${serviceId} team=${teamId}`);
  const ws = await post("/workspace/create", {
    team_id: teamId, name: prefix,
    description: "Phase 2A live validation across ten real public repositories", visibility: "team",
  });
  console.log(`workspace: ${ws.workspace_id}`);

  const existingCg = (await post("/code-graph/team-assets", { team_id: teamId }).catch(() => ({ items: [] }))).items || [];
  const existingRepos = (await post("/workspace/repository/list", { team_id: teamId, limit: 500 })).items || [];
  const out = [];

  for (const [i, spec] of REPOS.entries()) {
    const fullName = `${prefix} · ${spec.key}`;
    let repo = existingRepos.find((r) => r.name === fullName);
    if (!repo) {
      repo = await post("/workspace/repository/create", {
        team_id: teamId, name: fullName, description: spec.description,
        repository_urls: [spec.url], tags: spec.tags, visibility: "team",
      });
    }
    await post("/workspace/repository/bind", {
      team_id: teamId, workspace_id: ws.workspace_id, repository_id: repo.repository_id, position: i,
    });

    let cg = existingCg.find((c) => c.name === fullName || c.repo_url === spec.url);
    if (!cg) {
      cg = await post("/code-graph/create", {
        team_id: teamId, repo_url: spec.url, branch: spec.branch, repo_name: fullName,
      });
    }
    const cgId = cg.code_graph_id || cg.knowledge_id;
    // Creating a CodeGraph does not attach it to the logical Repository. Retrieval only
    // follows explicit Repository↔asset bindings, so omitting this step leaves the
    // Workspace with ten repositories but zero searchable graphs on a clean run.
    await post("/workspace/asset/bind", {
      team_id: teamId,
      repository_id: repo.repository_id,
      asset_type: "code_graph",
      asset_id: cgId,
    });
    out.push({ key: spec.key, repository_id: repo.repository_id, code_graph_id: cgId, url: spec.url, branch: spec.branch });
    console.log(`  ${spec.key}: repo=${repo.repository_id} cg=${cgId}`);
  }

  console.log(JSON.stringify({ workspace_id: ws.workspace_id, repos: out }, null, 1));
  const fs = await import("node:fs");
  fs.writeFileSync(process.env.OUT || "/tmp/p2a-live.json", JSON.stringify({ workspace_id: ws.workspace_id, repos: out }, null, 2));
}
main().catch((e) => { console.error("SETUP FAILED:", e.message); process.exit(1); });
