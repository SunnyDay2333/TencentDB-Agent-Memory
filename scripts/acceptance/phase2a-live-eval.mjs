/** Phase 2A live routing evaluation + provenance check against real cloned source. */
import { writeFileSync } from "node:fs";
const KS = (process.env.KNOWLEDGE_BASE_URL || "http://127.0.0.1:8424/v3").replace(/\/$/, "");
const WS = process.env.WS;
const serviceId = process.env.TDAI_SERVICE_ID;
const outputPath = process.env.OUT || "/tmp/p2a-eval.json";
const prefix = process.env.PREFIX || "P2A Live";
if (!WS) throw new Error("WS is required");
if (!serviceId) throw new Error("TDAI_SERVICE_ID is required");

const CASES = [
  // exact symbol
  { q: "LRUCache", type: "exact-symbol", expect: ["cache-service"] },
  { q: "TokenExpiredError", type: "exact-symbol", expect: ["auth-service"] },
  { q: "createCommand", type: "exact-symbol", expect: ["cli-admin"] },
  // natural language code query
  { q: "JWT token validation", type: "natural", expect: ["auth-service"] },
  { q: "lru cache eviction", type: "natural", expect: ["cache-service"] },
  { q: "uuid generation", type: "natural", expect: ["id-service"] },
  { q: "retry with exponential backoff", type: "natural", expect: ["retry-sdk"] },
  // domain query
  { q: "structured json logging", type: "domain", expect: ["logging-service"] },
  { q: "schema validation of untrusted input", type: "domain", expect: ["validation-service"] },
  { q: "template rendering with helpers", type: "domain", expect: ["templating-service"] },
  // ambiguous / broad
  { q: "handler", type: "ambiguous", expect: [] },
  { q: "config", type: "ambiguous", expect: [] },
];

async function post(path, body) {
  const res = await fetch(`${KS}${path}`, { method: "POST",
    headers: { "content-type": "application/json", "x-tdai-service-id": serviceId }, body: JSON.stringify(body) });
  const env = await res.json();
  if (!res.ok || env.code !== 0) throw new Error(`${path}: ${env.code} ${env.message}`);
  return env.data;
}
const short = (n) => n.replace(`${prefix} · `, "");
const recallAtK = (got, want, k) => want.length === 0 ? null
  : want.filter((w) => got.slice(0, k).includes(w)).length / want.length;

const rows = [], per = [];
for (const c of CASES) {
  const d = await post("/workspace/code/search", { workspace_id: WS, query: c.q, limit: 10, debug: true });
  const s = d.stats;
  const selected = (d.debug?.selected_repositories ?? []).map((r) => short(r.repository_name));
  const hitRepos = [...new Set(d.results.map((r) => short(r.repository_name)))];
  const r1 = recallAtK(selected, c.expect, 1), r3 = recallAtK(selected, c.expect, 3);
  const evidenceHit = c.expect.length === 0 ? null : c.expect.some((e) => hitRepos.includes(e));
  rows.push({ query: c.q, type: c.type, "R@1": r1 === null ? "—" : r1.toFixed(2), "R@3": r3 === null ? "—" : r3.toFixed(2),
    evidence: evidenceHit === null ? "—" : (evidenceHit ? "hit" : "MISS"),
    graphs: `${s.searched_code_graph_count}/${s.workspace_repository_count}`,
    cands: s.candidate_count, fallback: s.routing_fallback,
    ms: s.total_latency_ms, route: s.routing_latency_ms, retrieve: s.code_retrieval_latency_ms,
    selected: selected.join(",") });
  per.push({ ...c, selected, hitRepos, r1, r3, evidenceHit, stats: s,
    sample: d.results.slice(0, 3).map((e) => ({ repo: short(e.repository_name), ...e.metadata, location: e.location, snippet: e.snippet })) });
}

console.table(rows);
const scored = per.filter((p) => p.r1 !== null);
const mean = (f) => scored.reduce((n, p) => n + f(p), 0) / (scored.length || 1);
const meanAll = (f) => per.reduce((n, p) => n + f(p), 0) / per.length;
const summary = {
  queries: per.length, scored: scored.length,
  repository_recall_at_1: mean((p) => p.r1), repository_recall_at_3: mean((p) => p.r3),
  evidence_hit_rate: mean((p) => (p.evidenceHit ? 1 : 0)),
  mean_selected_repositories: meanAll((p) => p.stats.selected_repository_count),
  mean_searched_code_graphs: meanAll((p) => p.stats.searched_code_graph_count),
  workspace_code_graphs: per[0].stats.workspace_repository_count,
  routing_fallback_rate: meanAll((p) => (p.stats.routing_fallback ? 1 : 0)),
  partial_failure_rate: meanAll((p) => (p.stats.partial ? 1 : 0)),
  mean_routing_latency_ms: meanAll((p) => p.stats.routing_latency_ms),
  mean_code_retrieval_latency_ms: meanAll((p) => p.stats.code_retrieval_latency_ms),
  mean_total_latency_ms: meanAll((p) => p.stats.total_latency_ms),
};
console.log("summary:", JSON.stringify(summary, null, 1));
writeFileSync(outputPath, JSON.stringify({ workspace_id: WS, summary, per_query: per }, null, 2));
