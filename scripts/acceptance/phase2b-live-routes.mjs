/**
 * Phase 2B.5 route survey — what the route index sees in REAL Express servers.
 *
 * The twelve-repository Express-ecosystem workspace is the right dataset for package
 * and import relations and the wrong one for routes: those are libraries, their only
 * `app.get(…)` calls live under `examples/`, and the index deliberately ignores
 * example and test paths. It reports `route_count: 0`, which proves nothing about the
 * mount-prefix work.
 *
 * So this script indexes four real, public Express applications — the kind of code that
 * actually mounts routers — through the production Panel API, rebuilds a Workspace over
 * them, and reports what the index found:
 *
 *     routes discovered
 *     mounts seen  /  mounts followed
 *     routes whose served path differs from their declared path
 *
 * It is a SURVEY, not a pass/fail gate. There is no cross-repository client here — four
 * unrelated applications do not call each other — so it produces no `http_call`
 * relations and is not expected to. What it produces is the honest answer to "does
 * mount composition survive contact with real repositories, and how much does the
 * engine's `app`/`router` receiver limit cost in practice".
 *
 * Usage:
 *   TDAI_SERVICE_ID=<instance> TDAI_TEAM_ID=<team> TDAI_USER_KEY=<key> \
 *     OUT=/tmp/p2b-routes.json node scripts/acceptance/phase2b-live-routes.mjs
 */
import { writeFileSync } from "node:fs";

const panelBase = (process.env.PANEL_BASE_URL || "http://127.0.0.1:8125/api/v1/knowledge").replace(/\/$/, "");
const KS = (process.env.KNOWLEDGE_BASE_URL || "http://127.0.0.1:8424/v3").replace(/\/$/, "");
const serviceId = process.env.TDAI_SERVICE_ID;
const teamId = process.env.TDAI_TEAM_ID;
const userKey = process.env.TDAI_USER_KEY;
const outputPath = process.env.OUT || "/tmp/p2b-routes.json";
const prefix = process.env.PREFIX || "P2B Routes";
for (const [name, value] of Object.entries({ TDAI_SERVICE_ID: serviceId, TDAI_TEAM_ID: teamId, TDAI_USER_KEY: userKey })) {
  if (!value) throw new Error(`${name} is required`);
}

/**
 * How many endpoints each application REALLY serves, counted by hand from its source,
 * and how many of those the CodeGraph engine can even see.
 *
 * `served` is the number a person gets by reading the routers; `engine_visible` is what
 * `getNodesByKind("route")` returns. The gap between them is a parser-side limit this
 * layer cannot close from outside:
 *
 *   devconnector          22 served, 21 visible — `app.get('*')` sits inside an
 *                         `if (production)` block and produces no node
 *   express-boilerplate   14 served,  9 visible — `router.route('/').post().get()`
 *                         produces no node at all, so user.route's 5 are invisible
 *   realworld-express     20 served, 20 visible
 *   json-server            9 served,  0 visible — the app is built inside a function
 *
 * Counted at the commits pinned by the run recorded in phase2b-live-result.json.
 */
const ENDPOINT_GROUND_TRUTH = {
  devconnector: { served: 22, engine_visible: 21, correctly_indexed: 21, note: "app.use('/api/x', require(...)) — every prefix composed" },
  "express-boilerplate": { served: 14, engine_visible: 9, correctly_indexed: 0, note: "router.use(route.path, route.route) in a loop — prefix comes from data" },
  "realworld-express": { served: 20, engine_visible: 20, correctly_indexed: 1, note: "Router().use('/api', api) chained on an anonymous router — no mount node" },
  "json-server": { served: 9, engine_visible: 0, correctly_indexed: 0, note: "app built inside createApp() — no route nodes" },
};

/** Real Express applications, chosen for the mounting shapes they actually use. */
const SERVERS = [
  {
    key: "devconnector",
    url: "https://github.com/bradtraversy/devconnector_2.0.git",
    branch: "master",
    description: "MERN social network API — the textbook app.use('/api/x', require('./routes/api/x')) shape",
  },
  {
    key: "express-boilerplate",
    url: "https://github.com/hagopj13/node-express-boilerplate.git",
    branch: "master",
    description: "production Express boilerplate — app.use('/v1', routes) over a router index",
  },
  {
    key: "realworld-express",
    url: "https://github.com/gothinkster/node-express-realworld-example-app.git",
    branch: "master",
    description: "RealWorld backend — nested router mounts under /api",
  },
  {
    key: "json-server",
    url: "https://github.com/typicode/json-server.git",
    branch: "main",
    description: "REST API over a JSON file — routers assembled at runtime",
  },
];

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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ws = await panel("/workspace/create", {
  team_id: teamId, name: prefix,
  description: "Phase 2B.5 route survey over four real Express applications", visibility: "team",
});
console.log(`workspace: ${ws.workspace_id}`);

const existingCg = (await panel("/code-graph/team-assets", { team_id: teamId }).catch(() => ({ items: [] }))).items || [];
const existingRepos = (await panel("/workspace/repository/list", { team_id: teamId, limit: 500 })).items || [];
const built = [];

for (const [i, spec] of SERVERS.entries()) {
  const fullName = `${prefix} · ${spec.key}`;
  let repo = existingRepos.find((r) => r.name === fullName);
  if (!repo) {
    repo = await panel("/workspace/repository/create", {
      team_id: teamId, name: fullName, description: spec.description,
      repository_urls: [spec.url], tags: ["express", "server"], visibility: "team",
    });
  }
  await panel("/workspace/repository/bind", {
    team_id: teamId, workspace_id: ws.workspace_id, repository_id: repo.repository_id, position: i,
  });
  let cg = existingCg.find((c) => c.name === fullName || c.repo_name === fullName);
  if (!cg) {
    cg = await panel("/code-graph/create", { team_id: teamId, repo_url: spec.url, branch: spec.branch, repo_name: fullName });
  }
  built.push({ ...spec, repository_id: repo.repository_id, code_graph_id: cg.code_graph_id || cg.knowledge_id });
  console.log(`  ${spec.key}: repo=${repo.repository_id} cg=${built[built.length - 1].code_graph_id}`);
}

console.log("\nwaiting for indexes …");
for (const entry of built) {
  for (let i = 0; i < 180; i++) {
    const detail = await panel("/code-graph/get", { code_graph_id: entry.code_graph_id });
    entry.status = detail.status;
    entry.files = detail.stats?.files ?? null;
    entry.nodes = detail.stats?.nodes ?? null;
    entry.commit = detail.commit_hash ?? null;
    if (entry.status === "ready" || entry.status === "failed") break;
    await sleep(2_000);
  }
  console.log(`  ${entry.key}: ${entry.status} files=${entry.files} nodes=${entry.nodes} commit=${entry.commit}`);
  if (entry.status !== "ready") continue;
  await panel("/code-graph/register-meta", { team_id: teamId, code_graph_id: entry.code_graph_id }).catch(() => {});
  await panel("/workspace/asset/bind", {
    team_id: teamId, repository_id: entry.repository_id, asset_type: "code_graph", asset_id: entry.code_graph_id,
  });
}

const res = await fetch(`${KS}/workspace/relations/rebuild`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-tdai-service-id": serviceId },
  body: JSON.stringify({ workspace_id: ws.workspace_id }),
});
const env = await res.json();
if (env.code !== 0) throw new Error(`rebuild: ${env.code} ${env.message}`);
const s = env.data.stats;

console.log("\n── what the route index found in real Express applications ───────");
console.log(`repositories=${s.workspace_repository_count} covered=${s.covered_repository_count} failed=${s.failed_repository_count}`);
console.log(`routes=${s.route_count}`);
console.log(`mounts seen=${s.route_mount_count} followed=${s.route_mount_resolved_count}`);
console.log(`routes served under a composed prefix=${s.route_prefixed_count}`);
console.log(`http client calls=${s.http_client_call_count}  files scanned=${s.scanned_file_count}`);
console.log(`relations: ${env.data.relations.length} (${Object.entries(s.by_type).map(([t, v]) => `${t}=${v.verified}`).join(" ")})`);

// ── Scored against the hand-counted endpoint list ────────────────────────────
const served = Object.values(ENDPOINT_GROUND_TRUTH).reduce((a, r) => a + r.served, 0);
const visible = Object.values(ENDPOINT_GROUND_TRUTH).reduce((a, r) => a + r.engine_visible, 0);
const correct = Object.values(ENDPOINT_GROUND_TRUTH).reduce((a, r) => a + r.correctly_indexed, 0);
const routePrecision = s.route_count === 0 ? null : correct / s.route_count;
const routeRecall = served === 0 ? null : correct / served;

console.log("\n── endpoints, against a hand-counted list ────────────────────────");
for (const [key, row] of Object.entries(ENDPOINT_GROUND_TRUTH)) {
  console.log(
    `  ${key.padEnd(20)} served=${String(row.served).padStart(2)} ` +
      `engineVisible=${String(row.engine_visible).padStart(2)} indexed=${String(row.correctly_indexed).padStart(2)}  ${row.note}`,
  );
}
console.log(
  `  total served=${served} engineVisible=${visible} indexed=${s.route_count} correct=${correct}  ` +
    `precision=${routePrecision === null ? "—" : routePrecision.toFixed(3)} ` +
    `recall=${routeRecall === null ? "—" : routeRecall.toFixed(3)}`,
);
console.log(
  `  missed: ${served - visible} invisible to the engine, ` +
    `${s.route_unmounted_count} dropped because their router has no readable mount`,
);

const followRate = s.route_mount_count === 0 ? null : s.route_mount_resolved_count / s.route_mount_count;
console.log(
  followRate === null
    ? "\nno literal-prefix mounts in this set"
    : `\nmount follow rate: ${(followRate * 100).toFixed(1)}%  ` +
        `(${s.route_mount_count - s.route_mount_resolved_count} mounts seen but not followed)`,
);

writeFileSync(
  outputPath,
  JSON.stringify(
    {
      workspace_id: ws.workspace_id,
      repositories: built.map(({ key, url, branch, status, files, nodes, commit, repository_id, code_graph_id }) => ({
        key, url, branch, status, files, nodes, commit, repository_id, code_graph_id,
      })),
      stats: s,
      endpoint_ground_truth: ENDPOINT_GROUND_TRUTH,
      endpoints_served: served,
      endpoints_engine_visible: visible,
      endpoints_indexed: s.route_count,
      endpoints_correct: correct,
      route_precision: routePrecision,
      route_recall: routeRecall,
      engine_invisible_routes: served - visible,
      mount_follow_rate: followRate,
      relations: env.data.relations.length,
      failures: env.data.failures,
    },
    null,
    2,
  ),
);
console.log(`wrote ${outputPath}`);
