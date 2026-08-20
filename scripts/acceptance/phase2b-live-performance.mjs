/**
 * Phase 2B live performance — does a rebuild scale with the workspace, or with N²?
 *
 * The authored benchmark (`relation-performance.e2e.test.ts`) already measures 5 / 10 /
 * 20 fixture repositories. This one measures the same shape on the deployed Hub, over
 * the real Express-ecosystem graphs, so the numbers include real manifest reads, real
 * node enumerations and real file scanning rather than a fixture's.
 *
 * Method: build Workspaces holding the first 5, 10 and 12 of the same repositories,
 * rebuild each three times, and report the per-repository cost. A discovery pass that
 * compares every node against every other node shows up immediately here — per-repo
 * cost climbs with N. Index lookups keep it flat or falling.
 *
 * Usage:
 *   TDAI_SERVICE_ID=<instance> TDAI_TEAM_ID=<team> TDAI_USER_KEY=<key> \
 *     SETUP=/tmp/p2b-live.json OUT=/tmp/p2b-perf.json \
 *     node scripts/acceptance/phase2b-live-performance.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";

const panelBase = (process.env.PANEL_BASE_URL || "http://127.0.0.1:8125/api/v1/knowledge").replace(/\/$/, "");
const KS = (process.env.KNOWLEDGE_BASE_URL || "http://127.0.0.1:8424/v3").replace(/\/$/, "");
const serviceId = process.env.TDAI_SERVICE_ID;
const teamId = process.env.TDAI_TEAM_ID;
const userKey = process.env.TDAI_USER_KEY;
const setupPath = process.env.SETUP || "/tmp/p2b-live.json";
const outputPath = process.env.OUT || "/tmp/p2b-perf.json";
const prefix = process.env.PREFIX || "P2B Live";
for (const [name, value] of Object.entries({ TDAI_SERVICE_ID: serviceId, TDAI_TEAM_ID: teamId, TDAI_USER_KEY: userKey })) {
  if (!value) throw new Error(`${name} is required`);
}
const setup = JSON.parse(readFileSync(setupPath, "utf-8"));

async function panel(path, body) {
  const res = await fetch(`${panelBase}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tdai-service-id": serviceId, "x-tdai-user-key": userKey },
    body: JSON.stringify(body),
  });
  const env = await res.json();
  if (!res.ok || env.code !== 0) throw new Error(`${path}: ${env.code} ${env.message}`);
  return env.data;
}
async function rebuild(workspaceId) {
  const res = await fetch(`${KS}/workspace/relations/rebuild`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tdai-service-id": serviceId },
    body: JSON.stringify({ workspace_id: workspaceId }),
  });
  const env = await res.json();
  if (env.code !== 0) throw new Error(`rebuild: ${env.code} ${env.message}`);
  return env.data;
}

const SIZES = [5, 10, setup.repos.length];
const rows = [];

for (const size of SIZES) {
  const ws = await panel("/workspace/create", {
    team_id: teamId, name: `${prefix} · perf ${size}`,
    description: `Phase 2B.5 performance probe over ${size} repositories`, visibility: "team",
  });
  for (const [i, repo] of setup.repos.slice(0, size).entries()) {
    await panel("/workspace/repository/bind", {
      team_id: teamId, workspace_id: ws.workspace_id, repository_id: repo.repository_id, position: i,
    });
  }

  // Three runs: the first pays for cold file reads, the rest are the steady state.
  const runs = [];
  for (let i = 0; i < 3; i++) runs.push(await rebuild(ws.workspace_id));
  const last = runs[runs.length - 1];
  const s = last.stats;
  const median = [...runs.map((r) => r.stats.total_latency_ms)].sort((a, b) => a - b)[1];

  rows.push({
    repositories: size,
    workspace_id: ws.workspace_id,
    covered: s.covered_repository_count,
    manifests: s.manifest_count,
    exported_symbols: s.exported_symbol_count,
    routes: s.route_count,
    route_mounts: s.route_mount_count,
    http_client_calls: s.http_client_call_count,
    files_scanned: s.scanned_file_count,
    candidates: s.candidate_count,
    verified: s.verified_count,
    latencies_ms: runs.map((r) => r.stats.total_latency_ms),
    median_total_ms: median,
    load_ms: s.load_latency_ms,
    index_ms: s.index_latency_ms,
    discovery_ms: s.discovery_latency_ms,
    verification_ms: s.verification_latency_ms,
    persist_ms: s.persist_latency_ms,
    per_repository_ms: Number((median / size).toFixed(3)),
  });
  console.log(
    `${String(size).padStart(2)} repositories: median=${median}ms ` +
      `(load ${s.load_latency_ms} / index ${s.index_latency_ms} / discover ${s.discovery_latency_ms} / ` +
      `verify ${s.verification_latency_ms} / persist ${s.persist_latency_ms})  ` +
      `per-repo=${(median / size).toFixed(2)}ms  candidates=${s.candidate_count} verified=${s.verified_count}`,
  );
}

const growth = rows[rows.length - 1].per_repository_ms / rows[0].per_repository_ms;
console.log(
  `\nper-repository cost ${rows.map((r) => `${r.repositories}:${r.per_repository_ms}ms`).join("  ")}  ` +
    `→ ×${growth.toFixed(2)} from smallest to largest`,
);
console.log(
  growth <= 2
    ? "index lookups, not an all-pairs scan"
    : "WARNING — per-repository cost is climbing with N; check for an all-pairs comparison",
);

writeFileSync(outputPath, JSON.stringify({ rows, per_repository_growth: growth }, null, 2));
console.log(`wrote ${outputPath}`);
