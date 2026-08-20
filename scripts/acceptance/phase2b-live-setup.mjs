/**
 * Phase 2B live setup — a REAL multi-repository system with REAL cross-repo dependencies.
 *
 * Phase 2A's live set was ten topically distinct libraries that share nothing; that is
 * the right dataset for "which repository holds this code?" and useless for "how are
 * these repositories wired together?", because none of them depends on another.
 *
 * So this one uses the Express ecosystem, which is a genuine multi-repo system: express
 * is assembled from a dozen small packages, each in its own repository, each declaring
 * the others in its own package.json. Every edge the relation layer finds here is one a
 * person can check by opening two files on GitHub.
 *
 * Everything goes through the production Panel API; nothing writes a database directly.
 */
import { REPOS, EXPECTED_PACKAGE_EDGES } from "./phase2b-dataset.mjs";

const panelBase = (process.env.PANEL_BASE_URL || "http://127.0.0.1:8125/api/v1/knowledge").replace(/\/$/, "");
const serviceId = process.env.TDAI_SERVICE_ID;
const teamId = process.env.TDAI_TEAM_ID;
const userKey = process.env.TDAI_USER_KEY;
const prefix = process.env.PREFIX || "P2B Live";
for (const [name, value] of Object.entries({ TDAI_SERVICE_ID: serviceId, TDAI_TEAM_ID: teamId, TDAI_USER_KEY: userKey })) {
  if (!value) throw new Error(`${name} is required`);
}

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
    description: "Phase 2B live validation over the Express ecosystem — twelve repositories that really depend on each other",
    visibility: "team",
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
    // Creating a CodeGraph does not attach it to the logical Repository, and relation
    // discovery only follows explicit Repository↔asset bindings — skip this and the
    // Workspace has twelve repositories and zero readable graphs.
    await post("/workspace/asset/bind", {
      team_id: teamId, repository_id: repo.repository_id, asset_type: "code_graph", asset_id: cgId,
    });
    out.push({ key: spec.key, package: spec.package, repository_id: repo.repository_id, code_graph_id: cgId, url: spec.url, branch: spec.branch });
    console.log(`  ${spec.key}: repo=${repo.repository_id} cg=${cgId}`);
  }

  // The expected edges ride along in the output so the evaluation has the ground truth
  // even when it is run from a different checkout or a different machine.
  const payload = { workspace_id: ws.workspace_id, prefix, repos: out, expected_package_edges: EXPECTED_PACKAGE_EDGES };
  const fs = await import("node:fs");
  fs.writeFileSync(process.env.OUT || "/tmp/p2b-live.json", JSON.stringify(payload, null, 2));
  console.log(`\nwrote ${process.env.OUT || "/tmp/p2b-live.json"}`);
  console.log("Wait for every code graph to reach status=ready, then run phase2b-live-eval.mjs.");
}
main().catch((e) => { console.error("SETUP FAILED:", e.message); process.exit(1); });
