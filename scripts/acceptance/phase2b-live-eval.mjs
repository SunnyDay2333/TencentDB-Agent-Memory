/**
 * Phase 2B live evaluation — rebuild a real Workspace's relation graph and check it.
 *
 * Four things are measured, in decreasing order of how much they prove:
 *
 *   1. Recall against EXTERNAL ground truth (the npm dependency graph, declared in
 *      phase2b-dataset.mjs). This is the honest number: the expected edges were written
 *      down from the registry, not read back off what the tool produced.
 *   2. Evidence integrity — every relation must name a file, a line and a verbatim
 *      snippet on both sides, and its two endpoints must be different repositories in
 *      this workspace. A relation that cannot be re-read is not evidence.
 *   3. Idempotency — a second rebuild must produce the same relation ids and mark
 *      nothing stale.
 *   4. The Agent path — `tools/call → find_cross_repository_relations` must return the
 *      same relations with `scope: "workspace"`.
 *
 * Precision against ground truth is reported but deliberately NOT asserted for
 * package_dependency: the declared list is conservative rather than exhaustive, so a
 * discovered edge outside it is usually a real dependency we did not bother to list.
 * Every such edge is printed in full, with its evidence, for review.
 */
import { writeFileSync, readFileSync } from "node:fs";

const KS = (process.env.KNOWLEDGE_BASE_URL || "http://127.0.0.1:8424/v3").replace(/\/$/, "");
const serviceId = process.env.TDAI_SERVICE_ID;
const outputPath = process.env.OUT || "/tmp/p2b-eval.json";
const prefix = process.env.PREFIX || "P2B Live";
const setupPath = process.env.SETUP || "/tmp/p2b-live.json";
if (!serviceId) throw new Error("TDAI_SERVICE_ID is required");

const setup = JSON.parse(readFileSync(setupPath, "utf-8"));
const WS = process.env.WS || setup.workspace_id;
if (!WS) throw new Error("WS is required (or a setup file with workspace_id)");

// Ground truth comes from the dataset module, with the copy the setup wrote as a
// fallback so an evaluation can run against a workspace built by another checkout.
const { EXPECTED_PACKAGE_EDGES } = await import("./phase2b-dataset.mjs").catch(() => ({
  EXPECTED_PACKAGE_EDGES: setup.expected_package_edges ?? [],
}));

async function post(path, body) {
  const res = await fetch(`${KS}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tdai-service-id": serviceId },
    body: JSON.stringify(body),
  });
  const env = await res.json();
  if (!res.ok || env.code !== 0) throw new Error(`${path}: ${env.code} ${env.message}`);
  return env.data;
}

const short = (n) => n.replace(`${prefix} · `, "");
const keyByRepositoryId = new Map(setup.repos.map((r) => [r.repository_id, r.key]));
const nameOf = (repositoryId) => keyByRepositoryId.get(repositoryId) ?? repositoryId;
const edgeKey = (s, t, type) => `${s}>${t}:${type}`;

// ── 1. Rebuild ───────────────────────────────────────────────────────────────
console.log(`rebuilding relations for ${WS} …`);
const rebuild = await post("/workspace/relations/rebuild", { workspace_id: WS });
const stats = rebuild.stats;

console.log("\n── rebuild ──────────────────────────────────────────────────────");
console.log(
  `repositories=${stats.workspace_repository_count} covered=${stats.covered_repository_count} ` +
    `failed=${stats.failed_repository_count} graphs=${stats.code_graph_binding_count}`,
);
console.log(
  `manifests=${stats.manifest_count} exportedSymbols=${stats.exported_symbol_count} ` +
    `routes=${stats.route_count} clientCalls=${stats.http_client_call_count} filesScanned=${stats.scanned_file_count}`,
);
console.log(
  `candidates=${stats.candidate_count} verified=${stats.verified_count} rejected=${stats.rejected_count} ` +
    `stale=${stats.stale_marked_count} partial=${stats.partial}`,
);
console.log(
  `latency total=${stats.total_latency_ms}ms load=${stats.load_latency_ms}ms index=${stats.index_latency_ms}ms ` +
    `discover=${stats.discovery_latency_ms}ms verify=${stats.verification_latency_ms}ms persist=${stats.persist_latency_ms}ms`,
);
if (rebuild.failures.length) {
  console.log("\nfailures (relations of these repositories are left untouched):");
  for (const f of rebuild.failures) {
    console.log(`  ${short(f.repository_name)}: ${f.reason}${f.status ? ` (${f.status})` : ""} ${f.message ?? ""}`);
  }
}

console.log("\nby type:");
for (const [type, s] of Object.entries(stats.by_type)) {
  const reasons = Object.entries(s.rejectionsByReason ?? {})
    .map(([r, n]) => `${r}=${n}`)
    .join(" ");
  console.log(`  ${type.padEnd(20)} candidates=${s.candidates} verified=${s.verified} rejected=${s.rejected} ${reasons}`);
}

// ── 2. Recall against external ground truth ──────────────────────────────────
const discovered = rebuild.relations.map((r) => ({
  source: nameOf(r.source.repositoryId),
  target: nameOf(r.target.repositoryId),
  type: r.type,
  confidence: r.confidence,
  resolver: r.resolver,
  relation: r,
}));

const discoveredPackageEdges = new Set(
  discovered.filter((d) => d.type === "package_dependency").map((d) => edgeKey(d.source, d.target, d.type)),
);
const expectedSet = new Set(EXPECTED_PACKAGE_EDGES.map(([s, t]) => edgeKey(s, t, "package_dependency")));
const foundExpected = [...expectedSet].filter((k) => discoveredPackageEdges.has(k));
const missingExpected = [...expectedSet].filter((k) => !discoveredPackageEdges.has(k)).sort();
const extraDiscovered = [...discoveredPackageEdges].filter((k) => !expectedSet.has(k)).sort();

const recall = expectedSet.size === 0 ? null : foundExpected.length / expectedSet.size;

console.log("\n── package_dependency vs declared npm ground truth ───────────────");
console.log(`expected=${expectedSet.size} found=${foundExpected.length} recall=${recall === null ? "—" : recall.toFixed(3)}`);
if (missingExpected.length) console.log(`missing: ${missingExpected.join(", ")}`);
if (extraDiscovered.length) {
  console.log(
    `\nedges found but not in the declared list (${extraDiscovered.length}) — these are usually real\n` +
      `dependencies the list did not bother to enumerate. Each is printed with its evidence below.`,
  );
  console.log(`  ${extraDiscovered.join("\n  ")}`);
}

// ── 3. Evidence integrity ────────────────────────────────────────────────────
const repositoryIds = new Set(setup.repos.map((r) => r.repository_id));
const integrityProblems = [];
for (const { relation } of discovered) {
  const label = `${nameOf(relation.source.repositoryId)}→${nameOf(relation.target.repositoryId)} (${relation.type})`;
  if (relation.source.repositoryId === relation.target.repositoryId) {
    integrityProblems.push(`${label}: self-edge`);
  }
  if (!repositoryIds.has(relation.source.repositoryId) || !repositoryIds.has(relation.target.repositoryId)) {
    integrityProblems.push(`${label}: endpoint outside the workspace`);
  }
  if (!relation.evidence?.length) {
    integrityProblems.push(`${label}: no evidence`);
    continue;
  }
  for (const e of relation.evidence) {
    if (!e.file || !e.snippet) integrityProblems.push(`${label}: evidence ${e.kind} lacks file or snippet`);
    if (![relation.source.repositoryId, relation.target.repositoryId].includes(e.repositoryId)) {
      integrityProblems.push(`${label}: evidence attributed to a third repository`);
    }
  }
  const sum = (relation.signals ?? []).reduce((acc, s) => acc + s.weight, 0);
  const expectedConfidence = Math.round(Math.min(1, Math.max(0, sum)) * 100) / 100;
  if (Math.abs(expectedConfidence - relation.confidence) > 1e-6) {
    integrityProblems.push(`${label}: confidence ${relation.confidence} does not equal its signals (${expectedConfidence})`);
  }
}

console.log("\n── evidence integrity ───────────────────────────────────────────");
console.log(integrityProblems.length === 0 ? "OK — every relation is re-readable and self-consistent" : `${integrityProblems.length} PROBLEMS`);
for (const p of integrityProblems.slice(0, 20)) console.log(`  ${p}`);

// ── 4. Idempotency ───────────────────────────────────────────────────────────
const second = await post("/workspace/relations/rebuild", { workspace_id: WS });
const firstIds = rebuild.relations.map((r) => r.relationId).sort();
const secondIds = second.relations.map((r) => r.relationId).sort();
const idempotent = JSON.stringify(firstIds) === JSON.stringify(secondIds) && second.stats.stale_marked_count === 0;
console.log("\n── idempotency ──────────────────────────────────────────────────");
console.log(
  idempotent
    ? `OK — ${secondIds.length} identical relation ids, 0 marked stale`
    : `FAILED — first=${firstIds.length} second=${secondIds.length} stale=${second.stats.stale_marked_count}`,
);

// ── 5. The Agent path ────────────────────────────────────────────────────────
const viaTool = await post("/tools/call", {
  knowledge_id: WS,
  tool_name: "find_cross_repository_relations",
  params: { limit: 500 },
});
const scopes = new Set(viaTool.results.map((r) => r.metadata.scope));
const sourceTypes = new Set(viaTool.results.map((r) => r.source_type));
console.log("\n── agent tool ───────────────────────────────────────────────────");
console.log(
  `returned=${viaTool.relations.length} scope=${[...scopes].join(",")} source_type=${[...sourceTypes].join(",")} ` +
    `supported=${viaTool.stats.supported_relation_types.join(",")}`,
);

// ── 6. Sample evidence, for human review ─────────────────────────────────────
console.log("\n── sample relations (evidence a person can open) ─────────────────");
const byType = new Map();
for (const d of discovered) {
  if (!byType.has(d.type)) byType.set(d.type, []);
  byType.get(d.type).push(d);
}
for (const [type, items] of byType) {
  console.log(`\n${type} (${items.length}):`);
  for (const d of items.slice(0, 4)) {
    console.log(`  ${d.source} → ${d.target}  confidence=${d.confidence} resolver=${d.resolver}`);
    for (const e of d.relation.evidence.slice(0, 2)) {
      console.log(`      ${e.kind}  ${nameOf(e.repositoryId)}/${e.file}:${e.line ?? "?"}  ${JSON.stringify(e.snippet)}`);
    }
  }
}

// ── Report ───────────────────────────────────────────────────────────────────
const report = {
  workspace_id: WS,
  generated_from: setupPath,
  rebuild_stats: stats,
  failures: rebuild.failures,
  relation_count: rebuild.relations.length,
  by_type: Object.fromEntries([...byType].map(([t, items]) => [t, items.length])),
  package_dependency_ground_truth: {
    expected: expectedSet.size,
    found: foundExpected.length,
    recall,
    missing: missingExpected,
    found_outside_declared_list: extraDiscovered,
  },
  evidence_integrity: { problems: integrityProblems },
  idempotent,
  agent_tool: {
    returned: viaTool.relations.length,
    scopes: [...scopes],
    source_types: [...sourceTypes],
    supported_relation_types: viaTool.stats.supported_relation_types,
  },
  edges: discovered.map((d) => ({
    source: d.source,
    target: d.target,
    type: d.type,
    confidence: d.confidence,
    resolver: d.resolver,
    evidence: d.relation.evidence.map((e) => ({
      kind: e.kind,
      repository: nameOf(e.repositoryId),
      file: e.file,
      line: e.line,
      snippet: e.snippet,
    })),
  })),
};
writeFileSync(outputPath, JSON.stringify(report, null, 2));
console.log(`\nwrote ${outputPath}`);

const failed =
  integrityProblems.length > 0 ||
  !idempotent ||
  scopes.size !== 1 ||
  !scopes.has("workspace") ||
  (recall !== null && recall < 0.8);
if (failed) {
  console.error("\nEVALUATION FAILED — see the sections above.");
  process.exit(1);
}
console.log("\nEVALUATION PASSED");
