/**
 * Phase 2B live regression under the Phase 2C bundle.
 *
 * Phase 2C must consume the relation layer, not perturb it. This re-measures the parts
 * of the Phase 2B.5 recorded run that do not need the twelve repositories re-cloned:
 * relation counts by type, the repository-level graph, three idempotent rebuilds, and
 * the relation tool's own answers.
 */
import { readFileSync, writeFileSync } from "node:fs";

const KS = "http://127.0.0.1:8424/v3";
const serviceId = process.env.TDAI_SERVICE_ID || "default";
const WS = process.env.WS || "ws-h61u4o2u";
const baseline = JSON.parse(readFileSync(process.env.BASELINE, "utf-8"));

async function post(path, body) {
  const res = await fetch(`${KS}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tdai-service-id": serviceId },
    body: JSON.stringify(body),
  });
  const env = await res.json();
  if (env.code !== 0) throw new Error(`${path}: ${env.code} ${env.message}`);
  return env.data;
}

const checks = [];
const check = (name, passed, detail) => checks.push({ name, passed, detail });

const search = await post("/workspace/relations/search", { workspace_id: WS, limit: 500 });
check(
  "relation count matches the Phase 2B.5 recorded run",
  search.stats.stored_relation_count === baseline.relation_count,
  `${search.stats.stored_relation_count} vs ${baseline.relation_count}`,
);
check(
  "relations by type match the recorded run",
  JSON.stringify(search.stats.by_type) === JSON.stringify(baseline.relations_by_type),
  `${JSON.stringify(search.stats.by_type)} vs ${JSON.stringify(baseline.relations_by_type)}`,
);

const graph = await post("/workspace/relations/graph", { workspace_id: WS });
check(
  "repository graph matches the recorded run",
  graph.graph.nodes.length === baseline.graph.nodes && graph.graph.edges.length === baseline.graph.edges,
  `${graph.graph.nodes.length} nodes / ${graph.graph.edges.length} edges vs ${baseline.graph.nodes} / ${baseline.graph.edges}`,
);

// Three rebuilds: same ids, nothing stale, no duplicates.
const runs = [];
for (let i = 0; i < 3; i++) {
  const data = await post("/workspace/relations/rebuild", { workspace_id: WS });
  runs.push({
    count: data.relations.length,
    stale: data.stats.stale_marked_count ?? 0,
    ids: data.relations.map((r) => r.relationId).sort(),
    latency: data.stats.total_latency_ms,
    partial: data.stats.partial,
  });
}
const [a, b, c] = runs;
check("three rebuilds produce the same relation count", a.count === b.count && b.count === c.count, `${a.count}/${b.count}/${c.count}`);
check(
  "three rebuilds produce identical relation ids",
  JSON.stringify(a.ids) === JSON.stringify(b.ids) && JSON.stringify(b.ids) === JSON.stringify(c.ids),
  `${a.ids.length} ids`,
);
check("no relation is marked stale by a rebuild", a.stale === 0 && b.stale === 0 && c.stale === 0, `${a.stale}/${b.stale}/${c.stale}`);
check("no rebuild is partial", !a.partial && !b.partial && !c.partial, "");
check("no duplicate relation ids", new Set(a.ids).size === a.ids.length, `${new Set(a.ids).size} unique of ${a.ids.length}`);
check(
  "rebuild count still matches the recorded run",
  a.count === baseline.relation_count,
  `${a.count} vs ${baseline.relation_count}`,
);

// The relation tool is untouched by the path tool arriving next to it.
const tools = await post("/tools/list", { knowledge_id: WS });
const names = tools.tools.map((t) => t.name);
check(
  "every tool the recorded run advertised is still advertised",
  baseline.agent_tools.tools_listed.every((n) => names.includes(n)),
  names.join(","),
);
for (const [label, params] of Object.entries({
  all: {},
  "package only": { relation_type: "package_dependency" },
  "import only": { relation_type: "import_dependency" },
  "http only": { relation_type: "http_call" },
})) {
  const data = await post("/tools/call", {
    knowledge_id: WS,
    tool_name: "find_cross_repository_relations",
    params: { ...params, limit: 500 },
  });
  const expected = baseline.agent_tools.calls[label]?.returned;
  check(
    `find_cross_repository_relations "${label}" returns what it returned before`,
    expected === undefined || data.relations.length === expected,
    `${data.relations.length} vs ${expected}`,
  );
  const scopes = [...new Set(data.results.map((r) => r.metadata.scope))];
  check(
    `find_cross_repository_relations "${label}" still stamps scope: workspace`,
    scopes.length === 0 || (scopes.length === 1 && scopes[0] === "workspace"),
    scopes.join(","),
  );
}

const report = {
  timestamp: new Date().toISOString(),
  workspace_id: WS,
  baseline_commit: baseline.commit,
  rebuild_latencies_ms: runs.map((r) => r.latency),
  checks,
  passed: checks.every((c) => c.passed),
};
writeFileSync(process.env.OUT || "/tmp/p2c-regression-p2b.json", `${JSON.stringify(report, null, 2)}\n`);
for (const c of checks) console.log(`${c.passed ? "ok  " : "FAIL"}  ${c.name}${c.detail ? `  (${c.detail})` : ""}`);
console.log(`\nPhase 2B live regression: ${report.passed ? "PASSED" : "FAILED"} — ${checks.filter((c) => c.passed).length}/${checks.length}`);
