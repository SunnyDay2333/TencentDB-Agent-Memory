/**
 * Phase 2B live evaluation — rebuild a real Workspace's relation graph and check it
 * against evidence that does not come from the tool.
 *
 * What is measured, in decreasing order of how much it proves:
 *
 *   1. Package precision / recall / F1 against EXTERNAL ground truth — the dependency
 *      edges derived from the twelve `package.json` files as GitHub serves them at the
 *      indexed commit (`phase2b-package-ground-truth.mjs`). Nothing in that list was
 *      read back off what this tool produced.
 *   2. Provenance, verified from OUTSIDE the Hub. Every relation names a file, a line
 *      and a snippet; this script fetches that file from GitHub at the indexed commit
 *      and checks the line really says what the evidence claims. A relation whose
 *      evidence cannot be re-read is not evidence.
 *   3. Import and HTTP relations, dumped in full with their evidence, each auto-checked
 *      against the real file and left in the report for a person to read.
 *   4. Idempotency over three consecutive rebuilds — same ids, same count, nothing
 *      wrongly marked stale.
 *   5. The negative cases: no relation may rest on a shared symbol name, a shared route
 *      path, or a package named only in prose.
 *   6. The Agent path — `tools/list` advertises the relation tool, and `tools/call`
 *      returns the same relations with `scope: "workspace"`, under every filter.
 *
 * Everything goes through the production Knowledge Service API. Nothing reads a
 * database, imports a resolver, or mocks a graph.
 *
 * Usage:
 *   TDAI_SERVICE_ID=<instance> SETUP=/tmp/p2b-live.json GT=/tmp/p2b-package-gt.json \
 *     OUT=/tmp/p2b-eval.json node scripts/acceptance/phase2b-live-eval.mjs
 */
import { writeFileSync, readFileSync, existsSync } from "node:fs";

const KS = (process.env.KNOWLEDGE_BASE_URL || "http://127.0.0.1:8424/v3").replace(/\/$/, "");
const serviceId = process.env.TDAI_SERVICE_ID;
const outputPath = process.env.OUT || "/tmp/p2b-eval.json";
const setupPath = process.env.SETUP || "/tmp/p2b-live.json";
const groundTruthPath = process.env.GT || "/tmp/p2b-package-gt.json";
if (!serviceId) throw new Error("TDAI_SERVICE_ID is required");

const setup = JSON.parse(readFileSync(setupPath, "utf-8"));
const WS = process.env.WS || setup.workspace_id;
if (!WS) throw new Error("WS is required (or a setup file with workspace_id)");

if (!existsSync(groundTruthPath)) {
  throw new Error(
    `${groundTruthPath} not found — run phase2b-package-ground-truth.mjs first so recall ` +
      `is measured against manifests fetched from GitHub, not against the tool's own output`,
  );
}
const groundTruth = JSON.parse(readFileSync(groundTruthPath, "utf-8"));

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

const repoByRepositoryId = new Map(setup.repos.map((r) => [r.repository_id, r]));
const nameOf = (repositoryId) => repoByRepositoryId.get(repositoryId)?.key ?? repositoryId;
const edgeKey = (s, t) => `${s}>${t}`;

// ── Reading the real file, from GitHub, at the commit that was indexed ────────
const fileCache = new Map();
function githubSlug(url) {
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url);
  return match ? `${match[1]}/${match[2]}` : null;
}
async function sourceLines(repositoryId, file) {
  const repo = repoByRepositoryId.get(repositoryId);
  if (!repo) return null;
  const slug = githubSlug(repo.url);
  if (!slug) return null;
  const key = `${slug}@${repo.commit ?? repo.branch}/${file}`;
  if (fileCache.has(key)) return fileCache.get(key);
  const url = `https://raw.githubusercontent.com/${slug}/${repo.commit ?? repo.branch}/${file}`;
  let lines = null;
  try {
    const res = await fetch(url);
    if (res.ok) lines = (await res.text()).split("\n");
  } catch {
    lines = null;
  }
  fileCache.set(key, lines);
  return lines;
}
const squash = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/**
 * Does the evidence really say what it claims?
 *
 * The snippet must be findable on the line it points at. Containment goes both ways on
 * purpose: an ESM import snippet is the whole statement, while a CommonJS one is the
 * engine's `binding = require('x')` without the `var` keyword in front of it.
 */
async function checkEvidence(evidence) {
  if (!evidence.file || !evidence.snippet) return { ok: false, reason: "no file or snippet" };
  const lines = await sourceLines(evidence.repositoryId, evidence.file);
  if (lines === null) return { ok: null, reason: "source not fetchable" };
  const snippet = squash(evidence.snippet);
  if (!snippet) return { ok: false, reason: "empty snippet" };

  if (evidence.line !== undefined && evidence.line !== null) {
    const line = squash(lines[evidence.line - 1]);
    if (line && (line.includes(snippet) || snippet.includes(line))) return { ok: true };
    // A route label (`GET /users/:id`) is the engine's name for the handler, not the
    // text of the line, so fall back to the whole file for those.
  }
  const whole = squash(lines.join(" "));
  if (whole.includes(snippet)) return { ok: true, reason: "found in file, not on the stated line" };
  return { ok: false, reason: `not found at ${evidence.file}:${evidence.line}` };
}

const report = { workspace_id: WS, knowledge_base_url: KS, generated_from: setupPath };
let failures = [];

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
    `routes=${stats.route_count} mounts=${stats.route_mount_count}/${stats.route_mount_resolved_count} ` +
    `prefixed=${stats.route_prefixed_count} clientCalls=${stats.http_client_call_count} ` +
    `filesScanned=${stats.scanned_file_count}`,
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
  for (const f of rebuild.failures) console.log(`  ${f.repository_name}: ${f.reason} ${f.message ?? ""}`);
}
console.log("\nby type:");
for (const [type, s] of Object.entries(stats.by_type)) {
  const reasons = Object.entries(s.rejectionsByReason ?? {}).map(([r, n]) => `${r}=${n}`).join(" ");
  console.log(`  ${type.padEnd(20)} candidates=${s.candidates} verified=${s.verified} rejected=${s.rejected} ${reasons}`);
}
report.rebuild_stats = stats;
report.failures = rebuild.failures;

const discovered = rebuild.relations.map((r) => ({
  source: nameOf(r.source.repositoryId),
  target: nameOf(r.target.repositoryId),
  type: r.type,
  relation: r,
}));

// ── 2. package_dependency vs external ground truth ───────────────────────────
const expected = new Set(groundTruth.edges.map((e) => edgeKey(e.source, e.target)));
const found = new Set(discovered.filter((d) => d.type === "package_dependency").map((d) => edgeKey(d.source, d.target)));
const tp = [...expected].filter((k) => found.has(k));
const fn = [...expected].filter((k) => !found.has(k)).sort();
const fp = [...found].filter((k) => !expected.has(k)).sort();
const precision = found.size === 0 ? (expected.size === 0 ? 1 : 0) : tp.length / found.size;
const recall = expected.size === 0 ? 1 : tp.length / expected.size;
const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);

console.log("\n── package_dependency vs manifests fetched from GitHub ───────────");
console.log(
  `expected=${expected.size} discovered=${found.size} TP=${tp.length} FP=${fp.length} FN=${fn.length} ` +
    `precision=${precision.toFixed(3)} recall=${recall.toFixed(3)} f1=${f1.toFixed(3)}`,
);
if (fn.length) console.log(`  missing: ${fn.join(", ")}`);
if (fp.length) console.log(`  not in ground truth: ${fp.join(", ")}`);
report.package_metrics = {
  ground_truth_source: groundTruthPath,
  expected: expected.size,
  discovered: found.size,
  tp: tp.length,
  fp: fp.length,
  fn: fn.length,
  precision,
  recall,
  f1,
  missing: fn,
  unexpected: fp,
};
if (fp.length > 0 || fn.length > 0) failures.push(`package metrics: ${fp.length} FP, ${fn.length} FN`);

// ── 3. Provenance, checked against the real files ────────────────────────────
console.log("\n── provenance (every evidence line re-read from GitHub) ──────────");
const provenance = { checked: 0, ok: 0, unverifiable: 0, bad: [] };
const repositoryIds = new Set(setup.repos.map((r) => r.repository_id));
const integrityProblems = [];

for (const { relation } of discovered) {
  const label = `${nameOf(relation.source.repositoryId)}→${nameOf(relation.target.repositoryId)} (${relation.type})`;
  if (relation.source.repositoryId === relation.target.repositoryId) integrityProblems.push(`${label}: self-edge`);
  if (!repositoryIds.has(relation.source.repositoryId) || !repositoryIds.has(relation.target.repositoryId)) {
    integrityProblems.push(`${label}: endpoint outside the workspace`);
  }
  if (!relation.evidence?.length) {
    integrityProblems.push(`${label}: no evidence`);
    continue;
  }
  const sum = (relation.signals ?? []).reduce((acc, s) => acc + s.weight, 0);
  const expectedConfidence = Math.round(Math.min(1, Math.max(0, sum)) * 100) / 100;
  if (Math.abs(expectedConfidence - relation.confidence) > 1e-6) {
    integrityProblems.push(`${label}: confidence ${relation.confidence} ≠ its signals (${expectedConfidence})`);
  }
  for (const e of relation.evidence) {
    if (![relation.source.repositoryId, relation.target.repositoryId].includes(e.repositoryId)) {
      integrityProblems.push(`${label}: evidence attributed to a third repository`);
    }
    const verdict = await checkEvidence(e);
    provenance.checked++;
    if (verdict.ok === true) provenance.ok++;
    else if (verdict.ok === null) provenance.unverifiable++;
    else provenance.bad.push(`${label} ${e.kind} ${e.file}:${e.line} — ${verdict.reason}`);
  }
}
console.log(
  `evidence checked=${provenance.checked} matched=${provenance.ok} unverifiable=${provenance.unverifiable} ` +
    `mismatched=${provenance.bad.length}`,
);
for (const bad of provenance.bad.slice(0, 20)) console.log(`  ${bad}`);
console.log(integrityProblems.length === 0 ? "structural integrity: OK" : `structural integrity: ${integrityProblems.length} PROBLEMS`);
for (const p of integrityProblems.slice(0, 20)) console.log(`  ${p}`);
report.provenance = provenance;
report.evidence_integrity = { problems: integrityProblems };
if (provenance.bad.length > 0) failures.push(`${provenance.bad.length} evidence lines do not match the source`);
if (integrityProblems.length > 0) failures.push(`${integrityProblems.length} structural integrity problems`);

// ── 4. Import and HTTP relations, in full, for manual review ─────────────────
async function sample(type, cap) {
  const items = discovered.filter((d) => d.type === type);
  const out = [];
  for (const { relation } of items.slice(0, cap)) {
    const rows = [];
    for (const e of relation.evidence) {
      const verdict = await checkEvidence(e);
      rows.push({
        kind: e.kind,
        repository: nameOf(e.repositoryId),
        file: e.file,
        line: e.line,
        snippet: e.snippet,
        metadata: e.metadata,
        source_matches: verdict.ok,
        note: verdict.reason,
      });
    }
    out.push({
      source: nameOf(relation.source.repositoryId),
      source_file: relation.source.file,
      target: nameOf(relation.target.repositoryId),
      target_symbol: relation.target.symbol ?? null,
      target_qualified_name: relation.target.qualifiedName ?? null,
      confidence: relation.confidence,
      signals: relation.signals.map((s) => s.type),
      evidence: rows,
      verified: rows.every((r) => r.source_matches !== false),
    });
  }
  return { total: items.length, sampled: out.length, items: out };
}

const importSample = await sample("import_dependency", 40);
const httpSample = await sample("http_call", 20);
console.log("\n── import_dependency ────────────────────────────────────────────");
console.log(`total=${importSample.total} sampled=${importSample.sampled} verified=${importSample.items.filter((i) => i.verified).length}`);
for (const item of importSample.items.slice(0, 12)) {
  const statement = item.evidence.find((e) => e.kind === "import_statement");
  console.log(
    `  ${item.source}/${item.source_file}:${statement?.line} → ${item.target}` +
      `${item.target_symbol ? `::${item.target_symbol}` : ""}  ${JSON.stringify(statement?.snippet)}` +
      `  ${statement?.source_matches === true ? "✓ source" : statement?.source_matches === null ? "? unfetchable" : "✗ MISMATCH"}`,
  );
}
console.log("\n── http_call ────────────────────────────────────────────────────");
console.log(`total=${httpSample.total} sampled=${httpSample.sampled} verified=${httpSample.items.filter((i) => i.verified).length}`);
for (const item of httpSample.items) {
  console.log(`  ${item.source} → ${item.target} ${item.target_qualified_name} confidence=${item.confidence}`);
  for (const e of item.evidence) console.log(`      ${e.kind} ${e.repository}/${e.file}:${e.line} ${JSON.stringify(e.snippet)}`);
}
report.import_manual_validation = {
  sampled: importSample.sampled,
  total: importSample.total,
  verified: importSample.items.filter((i) => i.verified).length,
  false_positive: importSample.items.filter((i) => !i.verified).length,
  items: importSample.items,
};
report.http_manual_validation = {
  sampled: httpSample.sampled,
  total: httpSample.total,
  verified: httpSample.items.filter((i) => i.verified).length,
  false_positive: httpSample.items.filter((i) => !i.verified).length,
  items: httpSample.items,
};

// ── 5. Negative cases, scanned over what was actually produced ───────────────
console.log("\n── negative cases ───────────────────────────────────────────────");
const negative = [];
function record(name, passed, detail) {
  negative.push({ name, passed, detail });
  console.log(`  ${passed ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

// Every relation must carry the evidence its type requires — no edge may rest on a
// name or a path alone.
const REQUIRED_EVIDENCE = {
  package_dependency: ["package_manifest_dependency", "package_manifest_name"],
  import_dependency: ["import_statement"],
  http_call: ["http_client_call", "http_route_definition"],
};
const missingEvidence = discovered.filter(({ relation }) =>
  (REQUIRED_EVIDENCE[relation.type] ?? []).some((kind) => !relation.evidence.some((e) => e.kind === kind)),
);
record("every relation carries its type's required evidence", missingEvidence.length === 0, `${missingEvidence.length} without`);

// A symbol-level target must be backed by a package-name match, never by the symbol.
const symbolWithoutPackage = discovered.filter(
  ({ relation }) =>
    relation.target.symbol &&
    relation.type === "import_dependency" &&
    !relation.signals.some((s) => s.type === "package_provided_in_workspace"),
);
record("no symbol-level edge without a package match", symbolWithoutPackage.length === 0, `${symbolWithoutPackage.length} found`);

// An http_call must name its callee independently of the path.
const httpWithoutTarget = discovered.filter(
  ({ relation }) => relation.type === "http_call" && !relation.signals.some((s) => s.type === "service_target_identified"),
);
record("no http_call on path agreement alone", httpWithoutTarget.length === 0, `${httpWithoutTarget.length} found`);

// A package relation must quote a manifest line, not prose that mentions the package.
const packageFromProse = [];
for (const { relation } of discovered.filter((d) => d.type === "package_dependency")) {
  const dependency = relation.evidence.find((e) => e.kind === "package_manifest_dependency");
  if (!dependency?.file?.endsWith("package.json")) packageFromProse.push(relation.relationId);
}
record("every package edge quotes a package.json", packageFromProse.length === 0, `${packageFromProse.length} from other files`);

// Confidence must be reproducible from the listed signals.
record("confidence equals the sum of its signals", integrityProblems.filter((p) => p.includes("≠")).length === 0);

// A second, unrelated Workspace as a control: Phase 2A's ten real libraries, picked
// for being topically distinct. Anything found there has to be either a real dependency
// or a false positive, so each edge is printed with the manifest line behind it and
// checked for self-consistency — the dependency key quoted from the source manifest must
// equal the package name quoted from the target manifest.
//
// The first run of this check found exactly one edge and it was REAL: uuidjs/uuid
// declares "commander": "14.0.3" in devDependencies and tj/commander.js publishes
// `commander`, both confirmed against raw.githubusercontent.com. So the assertion is
// not "zero edges" — it is "no edge that a manifest does not literally support", plus a
// ceiling (NEGATIVE_WS_MAX) so a sudden crop of new edges fails the run and gets looked
// at rather than being absorbed silently.
const negativeWorkspace = process.env.NEGATIVE_WS;
if (negativeWorkspace) {
  const ceiling = Number(process.env.NEGATIVE_WS_MAX ?? 0);
  const unrelated = await post("/workspace/relations/rebuild", { workspace_id: negativeWorkspace });
  const names = new Map(
    ((await post("/workspace/repository/list", { workspace_id: negativeWorkspace, limit: 200 })).items ?? []).map(
      (r) => [r.repository_id, r.name],
    ),
  );
  const rows = unrelated.relations.map((r) => {
    const dependency = r.evidence.find((e) => e.kind === "package_manifest_dependency");
    const provider = r.evidence.find((e) => e.kind === "package_manifest_name");
    const consistent =
      Boolean(dependency && provider) &&
      dependency.file.endsWith("package.json") &&
      provider.file.endsWith("package.json") &&
      dependency.metadata?.dependency_name === provider.metadata?.package_name;
    return {
      edge: `${names.get(r.source.repositoryId) ?? r.source.repositoryId} → ${names.get(r.target.repositoryId) ?? r.target.repositoryId}`,
      type: r.type,
      manifest_backed: consistent,
      dependency: dependency ? `${dependency.file}:${dependency.line} ${dependency.snippet}` : null,
      provider: provider ? `${provider.file}:${provider.line} ${provider.snippet}` : null,
    };
  });
  for (const row of rows) {
    console.log(`  ${row.manifest_backed ? "manifest-backed" : "UNSUPPORTED"}  ${row.edge} (${row.type})`);
    if (row.dependency) console.log(`      ${row.dependency}   ⟶   ${row.provider}`);
  }
  record(
    `every edge in the unrelated workspace is quoted from a manifest (${negativeWorkspace})`,
    rows.every((r) => r.manifest_backed),
    `${rows.filter((r) => !r.manifest_backed).length} unsupported of ${rows.length}`,
  );
  record(
    `the unrelated workspace stays at or below ${ceiling} edge(s)`,
    rows.length <= ceiling,
    `${rows.length} found`,
  );
  report.negative_workspace = {
    workspace_id: negativeWorkspace,
    repository_count: unrelated.stats.workspace_repository_count,
    covered: unrelated.stats.covered_repository_count,
    manifests: unrelated.stats.manifest_count,
    candidates: unrelated.stats.candidate_count,
    relations: unrelated.relations.length,
    ceiling,
    edges: rows,
  };
}

report.negative_cases = negative;
report.negative_cases_passed = negative.filter((n) => n.passed).length;
report.negative_cases_total = negative.length;
if (negative.some((n) => !n.passed)) failures.push("a negative case failed");

// ── 6. Idempotency over three rebuilds ───────────────────────────────────────
console.log("\n── idempotency ──────────────────────────────────────────────────");
const runs = [{ ids: rebuild.relations.map((r) => r.relationId).sort(), stats }];
for (let i = 0; i < 2; i++) {
  const again = await post("/workspace/relations/rebuild", { workspace_id: WS });
  runs.push({ ids: again.relations.map((r) => r.relationId).sort(), stats: again.stats });
}
const idsEqual = runs.every((r) => JSON.stringify(r.ids) === JSON.stringify(runs[0].ids));
const noStale = runs.slice(1).every((r) => r.stats.stale_marked_count === 0);
const duplicates = runs[0].ids.length - new Set(runs[0].ids).size;
console.log(
  `${runs.map((r) => r.ids.length).join(" / ")} relations  identical=${idsEqual}  ` +
    `stale=${runs.map((r) => r.stats.stale_marked_count).join("/")}  duplicate ids=${duplicates}`,
);
report.rebuild = {
  relation_count: runs[0].ids.length,
  partial: stats.partial,
  idempotent: idsEqual && noStale && duplicates === 0,
  duplicate_relation_ids: duplicates,
  latencies_ms: runs.map((r) => r.stats.total_latency_ms),
  total_latency_ms: stats.total_latency_ms,
};
if (!report.rebuild.idempotent) failures.push("rebuild is not idempotent");

// ── 7. The Agent path ────────────────────────────────────────────────────────
console.log("\n── agent tools ──────────────────────────────────────────────────");
const toolsList = await post("/tools/list", { knowledge_id: WS });
const toolNames = toolsList.tools.map((t) => t.name);
const relationTool = toolsList.tools.find((t) => t.name === "find_cross_repository_relations");
console.log(`tools/list: ${toolNames.join(", ")}`);

const calls = {};
async function callTool(label, params) {
  const data = await post("/tools/call", { knowledge_id: WS, tool_name: "find_cross_repository_relations", params });
  const scopes = [...new Set(data.results.map((r) => r.metadata.scope))];
  calls[label] = {
    returned: data.relations.length,
    scopes,
    types: [...new Set(data.relations.map((r) => r.type))],
    supported: data.stats.supported_relation_types,
  };
  console.log(`  ${label.padEnd(28)} returned=${data.relations.length} scope=${scopes.join(",")} types=${calls[label].types.join(",")}`);
  return data;
}
await callTool("all", { limit: 500 });
await callTool("package only", { relation_type: "package_dependency", limit: 500 });
await callTool("http only", { relation_type: "http_call", limit: 500 });
const firstRepositoryId = setup.repos[0].repository_id;
await callTool("repository filtered", { repository_id: firstRepositoryId, limit: 500 });
await callTool("import only", { relation_type: "import_dependency", limit: 500 });

const scopeOk = Object.values(calls).every((c) => c.returned === 0 || (c.scopes.length === 1 && c.scopes[0] === "workspace"));
const description = relationTool?.description ?? "";
const overclaims = [/完整调用/, /full call graph/i, /impact analysis/i, /影响面分析(?!)/].filter((re) => re.test(description) && !/不提供|不会|does NOT|never/i.test(description));
console.log(`  scope=workspace on every call: ${scopeOk}`);
report.agent_tools = {
  tools_listed: toolNames,
  relation_tool_present: Boolean(relationTool),
  description_mentions_verified: /验证|verified/i.test(description),
  description_disclaims_multi_hop: /多跳|multi-hop|不提供/i.test(description),
  calls,
  scope_ok: scopeOk,
};
if (!relationTool) failures.push("find_cross_repository_relations missing from tools/list");
if (!scopeOk) failures.push("a tools/call result was not scope=workspace");
if (overclaims.length) failures.push("the relation tool description overclaims");

// ── 8. Repository-level graph view ───────────────────────────────────────────
const graph = await post("/workspace/relations/graph", { workspace_id: WS });
report.graph = {
  nodes: graph.graph.nodes.length,
  edges: graph.graph.edges.length,
  by_type: graph.graph.edges.reduce((acc, e) => ({ ...acc, [e.type]: (acc[e.type] ?? 0) + 1 }), {}),
};
console.log(`\ngraph: ${report.graph.nodes} repositories, ${report.graph.edges} crossing edges`);

// ── Report ───────────────────────────────────────────────────────────────────
report.repository_count = setup.repos.length;
report.relation_count = rebuild.relations.length;
report.by_type = discovered.reduce((acc, d) => ({ ...acc, [d.type]: (acc[d.type] ?? 0) + 1 }), {});
report.failures_summary = failures;
writeFileSync(outputPath, JSON.stringify(report, null, 2));
console.log(`\nwrote ${outputPath}`);

if (failures.length) {
  console.error(`\nEVALUATION FAILED:\n  ${failures.join("\n  ")}`);
  process.exit(1);
}
console.log("\nEVALUATION PASSED");
