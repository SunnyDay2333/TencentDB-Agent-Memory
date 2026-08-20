/**
 * Phase 2B live lifecycle — what happens to a relation graph when the world moves.
 *
 * The evaluation script measures a rebuild that stands still. This one changes things
 * underneath it, through the production Panel and Knowledge APIs, and checks the four
 * behaviours a Workspace relation graph has to get right:
 *
 *   ISOLATION      Two Workspaces holding the SAME repositories keep separate graphs.
 *                  Relation ids differ (the workspace is inside the hash), neither
 *                  Workspace can see the other's rows, and another tenant sees neither.
 *
 *   MEMBERSHIP     Unbinding a Repository removes the edges that touch it — and only
 *                  those. Re-binding brings back the identical ids, which is what makes
 *                  removal safe to do at all.
 *
 *   REFRESH        Re-indexing a CodeGraph does not require re-binding anything, and
 *                  does not churn relation ids.
 *
 *   PARTIAL        A repository whose graph cannot be read is reported as a failure and
 *                  its relations are LEFT ALONE. One broken index must never empty a
 *                  Workspace's graph.
 *
 * Usage:
 *   TDAI_SERVICE_ID=<instance> TDAI_TEAM_ID=<team> TDAI_USER_KEY=<key> \
 *     SETUP=/tmp/p2b-live.json OUT=/tmp/p2b-lifecycle.json \
 *     node scripts/acceptance/phase2b-live-lifecycle.mjs
 */
import { readFileSync, writeFileSync } from "node:fs";

const panelBase = (process.env.PANEL_BASE_URL || "http://127.0.0.1:8125/api/v1/knowledge").replace(/\/$/, "");
const KS = (process.env.KNOWLEDGE_BASE_URL || "http://127.0.0.1:8424/v3").replace(/\/$/, "");
const serviceId = process.env.TDAI_SERVICE_ID;
const teamId = process.env.TDAI_TEAM_ID;
const userKey = process.env.TDAI_USER_KEY;
const setupPath = process.env.SETUP || "/tmp/p2b-live.json";
const outputPath = process.env.OUT || "/tmp/p2b-lifecycle.json";
const prefix = process.env.PREFIX || "P2B Live";
for (const [name, value] of Object.entries({ TDAI_SERVICE_ID: serviceId, TDAI_TEAM_ID: teamId, TDAI_USER_KEY: userKey })) {
  if (!value) throw new Error(`${name} is required`);
}
const setup = JSON.parse(readFileSync(setupPath, "utf-8"));
const byKey = new Map(setup.repos.map((r) => [r.key, r]));

async function panel(path, body) {
  const res = await fetch(`${panelBase}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tdai-service-id": serviceId, "x-tdai-user-key": userKey },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let env; try { env = JSON.parse(text); } catch { throw new Error(`${path}: HTTP ${res.status} ${text.slice(0, 200)}`); }
  if (!res.ok || env.code !== 0) throw new Error(`${path}: HTTP ${res.status} code=${env.code} ${env.message}`);
  return env.data;
}
async function ks(path, body, asServiceId = serviceId) {
  const res = await fetch(`${KS}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tdai-service-id": asServiceId },
    body: JSON.stringify(body),
  });
  const env = await res.json().catch(() => ({ code: -1, message: "non-JSON" }));
  return { status: res.status, code: env.code, message: env.message, data: env.data };
}
async function rebuild(workspaceId) {
  const res = await ks("/workspace/relations/rebuild", { workspace_id: workspaceId });
  if (res.code !== 0) throw new Error(`rebuild ${workspaceId}: ${res.code} ${res.message}`);
  return res.data;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
function check(name, passed, detail) {
  results.push({ name, passed, detail: detail ?? null });
  console.log(`  ${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}
const nameOf = (repositoryId) => setup.repos.find((r) => r.repository_id === repositoryId)?.key ?? repositoryId;
const edgeOf = (r) => `${nameOf(r.source.repositoryId)}>${nameOf(r.target.repositoryId)}:${r.type}`;

const report = { generated_from: setupPath, source_workspace: setup.workspace_id };

// ═══════════════════════════════════════════════════════════════════════════
//  ISOLATION — two Workspaces over the same repositories
// ═══════════════════════════════════════════════════════════════════════════
console.log("\n── workspace isolation ──────────────────────────────────────────");
const SUBSET = ["send", "etag", "fresh", "escape-html"];
const wsB = await panel("/workspace/create", {
  team_id: teamId,
  name: `${prefix} · isolation B`,
  description: "Phase 2B.5 isolation check — a subset of the same repositories",
  visibility: "team",
});
for (const [i, key] of SUBSET.entries()) {
  await panel("/workspace/repository/bind", {
    team_id: teamId, workspace_id: wsB.workspace_id, repository_id: byKey.get(key).repository_id, position: i,
  });
}
const buildA = await rebuild(setup.workspace_id);
const buildB = await rebuild(wsB.workspace_id);
const idsA = new Set(buildA.relations.map((r) => r.relationId));
const idsB = new Set(buildB.relations.map((r) => r.relationId));
const shared = [...idsB].filter((id) => idsA.has(id));

console.log(`  A: ${idsA.size} relations   B: ${idsB.size} relations (${SUBSET.join(", ")})`);
check("the same repository pair gets a different id in each Workspace", shared.length === 0, `${shared.length} shared ids`);

const searchA = await ks("/workspace/relations/search", { workspace_id: setup.workspace_id, limit: 500 });
const searchB = await ks("/workspace/relations/search", { workspace_id: wsB.workspace_id, limit: 500 });
const leakedIntoA = searchA.data.relations.filter((r) => idsB.has(r.relationId));
const leakedIntoB = searchB.data.relations.filter((r) => idsA.has(r.relationId));
check("A's query returns none of B's relations", leakedIntoA.length === 0, `${leakedIntoA.length} leaked`);
check("B's query returns none of A's relations", leakedIntoB.length === 0, `${leakedIntoB.length} leaked`);
check(
  "every relation in B is between B's repositories",
  searchB.data.relations.every((r) => {
    const s = nameOf(r.source.repositoryId);
    const t = nameOf(r.target.repositoryId);
    return SUBSET.includes(s) && SUBSET.includes(t);
  }),
);

// Another tenant, same workspace id: the id is not a capability.
const otherTenant = await ks("/workspace/relations/search", { workspace_id: wsB.workspace_id, limit: 10 }, "not-my-service");
check("another tenant cannot read this Workspace's relations", otherTenant.code !== 0, `code=${otherTenant.code} ${otherTenant.message}`);
const otherTenantRebuild = await ks("/workspace/relations/rebuild", { workspace_id: wsB.workspace_id }, "not-my-service");
check("another tenant cannot rebuild this Workspace", otherTenantRebuild.code !== 0, `code=${otherTenantRebuild.code}`);

report.isolation = {
  workspace_a: setup.workspace_id,
  workspace_b: wsB.workspace_id,
  relations_a: idsA.size,
  relations_b: idsB.size,
  shared_ids: shared.length,
  b_edges: buildB.relations.map(edgeOf).sort(),
  cross_tenant_read_blocked: otherTenant.code !== 0,
  cross_tenant_rebuild_blocked: otherTenantRebuild.code !== 0,
};

// ═══════════════════════════════════════════════════════════════════════════
//  MEMBERSHIP — unbind, rebuild, re-bind, rebuild
// ═══════════════════════════════════════════════════════════════════════════
console.log("\n── repository removal and re-addition ───────────────────────────");
const touchingEtag = buildB.relations.filter(
  (r) => nameOf(r.source.repositoryId) === "etag" || nameOf(r.target.repositoryId) === "etag",
);
const untouched = buildB.relations.filter((r) => !touchingEtag.includes(r)).map((r) => r.relationId).sort();

await panel("/workspace/repository/unbind", {
  team_id: teamId, workspace_id: wsB.workspace_id, repository_id: byKey.get("etag").repository_id,
});
const afterRemove = await rebuild(wsB.workspace_id);
const afterRemoveIds = new Set(afterRemove.relations.map((r) => r.relationId));
const searchAfterRemove = await ks("/workspace/relations/search", { workspace_id: wsB.workspace_id, limit: 500, include_stale: true });
const survivingEtag = searchAfterRemove.data.relations.filter(
  (r) => nameOf(r.source.repositoryId) === "etag" || nameOf(r.target.repositoryId) === "etag",
);

console.log(`  before=${buildB.relations.length} after removing etag=${afterRemove.relations.length} removed_count=${afterRemove.stats.removed_count}`);
check("edges touching the removed repository are gone", survivingEtag.length === 0, `${survivingEtag.length} survived (even with include_stale)`);
check("edges not touching it are untouched", untouched.every((id) => afterRemoveIds.has(id)), `${untouched.filter((id) => !afterRemoveIds.has(id)).length} lost`);
check("the removal is reported", afterRemove.stats.removed_count === touchingEtag.length, `removed_count=${afterRemove.stats.removed_count}, expected ${touchingEtag.length}`);
check("workspace A is unaffected by B's membership change", (await rebuild(setup.workspace_id)).relations.length === idsA.size);

await panel("/workspace/repository/bind", {
  team_id: teamId, workspace_id: wsB.workspace_id, repository_id: byKey.get("etag").repository_id, position: 9,
});
const afterReadd = await rebuild(wsB.workspace_id);
const afterReaddIds = new Set(afterReadd.relations.map((r) => r.relationId));
check(
  "re-binding restores the identical relation ids",
  touchingEtag.every((r) => afterReaddIds.has(r.relationId)) && afterReaddIds.size === idsB.size,
  `${afterReadd.relations.length} vs ${idsB.size}`,
);
report.membership = {
  before: buildB.relations.length,
  after_remove: afterRemove.relations.length,
  removed_count: afterRemove.stats.removed_count,
  edges_touching_removed: touchingEtag.length,
  after_readd: afterReadd.relations.length,
  ids_restored: touchingEtag.every((r) => afterReaddIds.has(r.relationId)),
};

// ═══════════════════════════════════════════════════════════════════════════
//  REFRESH — re-index a CodeGraph, do not re-bind anything
// ═══════════════════════════════════════════════════════════════════════════
console.log("\n── code graph re-index ──────────────────────────────────────────");
const target = byKey.get("send");
await panel("/code-graph/sync", { code_graph_id: target.code_graph_id });
let syncStatus = "unknown";
for (let i = 0; i < 60; i++) {
  const detail = await panel("/code-graph/get", { code_graph_id: target.code_graph_id });
  syncStatus = detail.status;
  if (syncStatus === "ready" || syncStatus === "failed") break;
  await sleep(2_000);
}
const afterSync = await rebuild(wsB.workspace_id);
const afterSyncIds = new Set(afterSync.relations.map((r) => r.relationId));
console.log(`  sync status=${syncStatus}  relations ${afterReadd.relations.length} → ${afterSync.relations.length}`);
check("a re-indexed graph needs no re-binding", syncStatus === "ready");
check(
  "re-indexing does not churn relation ids",
  afterSyncIds.size === afterReaddIds.size && [...afterReaddIds].every((id) => afterSyncIds.has(id)),
);
check("re-indexing marks nothing stale", afterSync.stats.stale_marked_count === 0, `stale=${afterSync.stats.stale_marked_count}`);
report.refresh = {
  code_graph_id: target.code_graph_id,
  sync_status: syncStatus,
  relations_before: afterReadd.relations.length,
  relations_after: afterSync.relations.length,
  stale_marked: afterSync.stats.stale_marked_count,
  ids_stable: afterSyncIds.size === afterReaddIds.size && [...afterReaddIds].every((id) => afterSyncIds.has(id)),
};

// ═══════════════════════════════════════════════════════════════════════════
//  PARTIAL — a graph that cannot be read must not empty the graph
// ═══════════════════════════════════════════════════════════════════════════
console.log("\n── partial failure ──────────────────────────────────────────────");
// A throwaway Repository whose CodeGraph can be destroyed without touching the twelve
// the evaluation depends on.
//
// It has to be a repository the main dataset does NOT use: `code-graph/create`
// deduplicates by (team, repo_url, branch), so asking for a second graph of
// `escape-html` hands back the graph the evaluation workspace is already bound to, and
// deleting "the probe" deletes that. This script did exactly that once; the assertion
// below is what stops it happening again.
//
// `jshttp/mime-types` fits: `send` really declares `"mime-types": "^3.0.2"`, so the
// pair produces a genuine package edge, and nothing else in the dataset uses it.
const PROBE_URL = "https://github.com/jshttp/mime-types.git";
const PROBE_BRANCH = "master";
const dupName = `${prefix} · mime-types (partial-failure probe)`;
const existingRepos = (await panel("/workspace/repository/list", { team_id: teamId, limit: 500 })).items || [];
let dupRepo = existingRepos.find((r) => r.name === dupName);
if (!dupRepo) {
  dupRepo = await panel("/workspace/repository/create", {
    team_id: teamId, name: dupName, description: "throwaway repository used to break one index on purpose",
    repository_urls: [PROBE_URL], tags: ["probe"], visibility: "team",
  });
}
const dupGraph = await panel("/code-graph/create", {
  team_id: teamId, repo_url: PROBE_URL, branch: PROBE_BRANCH, repo_name: dupName,
});
const dupGraphId = dupGraph.code_graph_id || dupGraph.knowledge_id;
if (setup.repos.some((r) => r.code_graph_id === dupGraphId)) {
  throw new Error(
    `refusing to run: the probe resolved to ${dupGraphId}, which the evaluation workspace ` +
      `is bound to. Deleting it would break the dataset — pick a repository the dataset does not use.`,
  );
}
let dupStatus = "unknown";
for (let i = 0; i < 90; i++) {
  const detail = await panel("/code-graph/get", { code_graph_id: dupGraphId });
  dupStatus = detail.status;
  if (dupStatus === "ready" || dupStatus === "failed") break;
  await sleep(2_000);
}
await panel("/code-graph/register-meta", { team_id: teamId, code_graph_id: dupGraphId }).catch(() => {});

// Every previous run left a binding to an index it then deleted. Those are what make a
// "healthy" rebuild report `partial: true` before anything has been broken on purpose,
// so clear them before binding the fresh one.
const probeDetail = (await ks("/workspace/repository/get", { repository_id: dupRepo.repository_id })).data;
for (const asset of probeDetail?.assets ?? []) {
  if (asset.asset_type !== "code_graph" || asset.asset_id === dupGraphId) continue;
  await panel("/workspace/asset/unbind", {
    team_id: teamId, repository_id: dupRepo.repository_id, asset_type: "code_graph", asset_id: asset.asset_id,
  }).catch(() => {});
}

await panel("/workspace/asset/bind", {
  team_id: teamId, repository_id: dupRepo.repository_id, asset_type: "code_graph", asset_id: dupGraphId,
});

const wsC = await panel("/workspace/create", {
  team_id: teamId, name: `${prefix} · partial C`,
  description: "Phase 2B.5 partial-failure check", visibility: "team",
});
// Workspace creation is idempotent by name, so a re-run inherits whatever the last one
// left behind — including a repository whose index this script deleted on purpose. Reset
// the membership so "healthy" really is healthy and the comparison below means something.
const staleMembers = (await panel("/workspace/repository/list", { workspace_id: wsC.workspace_id, limit: 200 })).items ?? [];
for (const member of staleMembers) {
  await panel("/workspace/repository/unbind", {
    team_id: teamId, workspace_id: wsC.workspace_id, repository_id: member.repository_id,
  });
}
for (const [i, repositoryId] of [byKey.get("send").repository_id, dupRepo.repository_id].entries()) {
  await panel("/workspace/repository/bind", {
    team_id: teamId, workspace_id: wsC.workspace_id, repository_id: repositoryId, position: i,
  });
}
const healthy = await rebuild(wsC.workspace_id);
console.log(`  healthy rebuild: ${healthy.relations.length} relations, partial=${healthy.stats.partial}`);

// Destroy the probe's index through the production delete path.
await panel("/code-graph/delete", { code_graph_ids: [dupGraphId] });
const broken = await rebuild(wsC.workspace_id);
const stillThere = await ks("/workspace/relations/search", { workspace_id: wsC.workspace_id, limit: 100 });
console.log(
  `  after deleting the index: relations=${broken.relations.length} partial=${broken.stats.partial} ` +
    `failures=${broken.failures.length} stale=${broken.stats.stale_marked_count} removed=${broken.stats.removed_count} ` +
    `still queryable=${stillThere.data.relations.length}`,
);
check("an unreadable index does not empty the Workspace graph", stillThere.data.relations.length === healthy.relations.length,
  `${stillThere.data.relations.length} of ${healthy.relations.length} survived`);
check("nothing is marked stale on the strength of a missing index", broken.stats.stale_marked_count === 0, `stale=${broken.stats.stale_marked_count}`);
check("nothing is deleted on the strength of a missing index", broken.stats.removed_count === 0, `removed=${broken.stats.removed_count}`);
check("the failure is reported rather than swallowed", broken.failures.length > 0 || broken.stats.partial === true,
  `failures=${broken.failures.length} partial=${broken.stats.partial}`);
check("the other Workspaces are unaffected", (await rebuild(setup.workspace_id)).relations.length === idsA.size);

report.partial_failure = {
  workspace: wsC.workspace_id,
  probe_repository: dupRepo.repository_id,
  probe_graph: dupGraphId,
  probe_graph_status_before_delete: dupStatus,
  relations_when_healthy: healthy.relations.length,
  relations_after_break: stillThere.data.relations.length,
  partial: broken.stats.partial,
  failures: broken.failures,
  stale_marked: broken.stats.stale_marked_count,
  removed: broken.stats.removed_count,
};

// ── Report ───────────────────────────────────────────────────────────────────
report.checks = results;
report.passed = results.filter((r) => r.passed).length;
report.total = results.length;
writeFileSync(outputPath, JSON.stringify(report, null, 2));
console.log(`\n${report.passed}/${report.total} lifecycle checks passed — wrote ${outputPath}`);
if (report.passed !== report.total) {
  console.error("\nLIFECYCLE CHECKS FAILED");
  process.exit(1);
}
