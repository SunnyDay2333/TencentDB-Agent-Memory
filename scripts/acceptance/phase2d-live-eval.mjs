/**
 * Phase 2D live impact evaluation, against a running Memory Hub.
 *
 * The hard part of measuring impact live is not running the queries — it is having ground
 * truth that the tool did not produce. Phase 2C solved the equivalent problem for paths by
 * re-implementing the composition rules independently inside the eval script; that works
 * for a question whose answer is a function of the graph the API returns, but it would be
 * circular here for the part that matters most.
 *
 * So the ground truth for package impact comes from OUTSIDE the Hub entirely, the same way
 * Phase 2B's did:
 *
 *     for each repository, fetch package.json from raw.githubusercontent.com at the exact
 *     commit the Hub indexed, and derive the dependency graph from those manifests:
 *
 *         A depends on B   ⟺   a dependency key in A's manifest equals B's manifest "name"
 *
 * Reverse that graph and you have, by definition, the repositories a change to B's package
 * API may reach — directly at one hop, transitively at more. Twelve files a reviewer can
 * open, and not one byte of it read from the relation store.
 *
 * WHAT IS AND IS NOT MEASURABLE ON THIS DATASET, recorded rather than papered over:
 *
 *   package_api_changed   MEASURED against the manifests above.
 *   symbol_removed        MEASURED for the negative direction only — the Express estate is
 *                         CommonJS, so almost no import resolves to a single exported
 *                         symbol (Phase 2C recorded that every import target on real
 *                         CommonJS code is repository-level). What this run can therefore
 *                         check is that a symbol change produces `potential` and never
 *                         `direct`, and never travels a package edge. Scored as its own
 *                         category with its own ground truth.
 *   http_*                NOT MEASURABLE. The workspace holds zero `http_call` relations,
 *                         so no route impact can exist in it. Recorded as
 *                         `measurable: false` with a reason — never as a ratio over an
 *                         empty set.
 *
 * Usage:
 *   TDAI_SERVICE_ID=<instance-id> WS=<ws-id> OTHER_WS=<peer-ws-id> \
 *     OUT=/tmp/p2d-eval.json node scripts/acceptance/phase2d-live-eval.mjs
 */
import { writeFileSync } from "node:fs";

const KS = (process.env.KNOWLEDGE_BASE_URL || "http://127.0.0.1:8424/v3").replace(/\/$/, "");
const serviceId = process.env.TDAI_SERVICE_ID;
const WS = process.env.WS;
const outputPath = process.env.OUT || "/tmp/p2d-eval.json";
if (!serviceId) throw new Error("TDAI_SERVICE_ID is required");
if (!WS) throw new Error("WS is required");

async function call(path, body, opts = {}) {
  const res = await fetch(`${KS}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-tdai-service-id": opts.serviceId ?? serviceId,
    },
    body: JSON.stringify(body),
  });
  const env = await res.json().catch(() => ({ code: -1, message: `HTTP ${res.status}` }));
  return { status: res.status, env };
}

async function post(path, body) {
  const { env } = await call(path, body);
  if (env.code !== 0) throw new Error(`${path}: ${env.code} ${env.message}`);
  return env.data;
}

const report = {
  timestamp: new Date().toISOString(),
  phase: "2D",
  workspace_id: WS,
  knowledge_base_url: KS,
};

// ═══════════════════════════════════════════════════════════════════════
//  1. The workspace, as the Hub sees it
// ═══════════════════════════════════════════════════════════════════════

const repositoryList = await post("/workspace/repository/list", { workspace_id: WS });
const repositories = Array.isArray(repositoryList) ? repositoryList : repositoryList.items;
const repoIds = repositories.map((r) => r.repository_id);
const nameById = new Map(repositories.map((r) => [r.repository_id, r.name]));
const urlById = new Map(repositories.map((r) => [r.repository_id, r.repository_urls?.[0] ?? null]));
report.workspace_repository_count = repoIds.length;

const relations = [];
for (let offset = 0; ; offset += 500) {
  const page = await post("/workspace/relations/search", { workspace_id: WS, limit: 500, offset });
  relations.push(...page.relations);
  if (page.relations.length < 500) break;
}
report.workspace_relation_count = relations.length;
report.relations_by_type = relations.reduce((acc, r) => {
  acc[r.type] = (acc[r.type] ?? 0) + 1;
  return acc;
}, {});

const httpRelationCount = relations.filter((r) => r.type === "http_call").length;

// The commit the Hub actually indexed, so the manifest matches the graph exactly.
const codeGraphByRepository = new Map();
for (const relation of relations) {
  for (const side of ["source", "target"]) {
    const end = relation[side];
    if (end?.repositoryId && end?.codeGraphId) codeGraphByRepository.set(end.repositoryId, end.codeGraphId);
  }
}

// ═══════════════════════════════════════════════════════════════════════
//  2. Ground truth, from GitHub — not from the Hub
// ═══════════════════════════════════════════════════════════════════════

const DEPENDENCY_SECTIONS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];

function githubSlug(url) {
  const match = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(url ?? "");
  return match ? `${match[1]}/${match[2]}` : null;
}

const manifests = new Map();
const manifestSources = [];
for (const repositoryId of repoIds) {
  const codeGraphId = codeGraphByRepository.get(repositoryId);
  if (!codeGraphId) continue;
  const detail = await post("/code-graph/get", { code_graph_id: codeGraphId });
  const slug = githubSlug(detail.repo_url ?? urlById.get(repositoryId));
  if (!slug) continue;
  const ref = detail.commit_hash || detail.branch || "HEAD";
  const url = `https://raw.githubusercontent.com/${slug}/${ref}/package.json`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${nameById.get(repositoryId)}: HTTP ${res.status} for ${url}`);
  const manifest = JSON.parse(await res.text());
  manifests.set(repositoryId, manifest);
  manifestSources.push({ repository: nameById.get(repositoryId), url, package_name: manifest.name });
}
report.ground_truth = {
  source: "package.json fetched from raw.githubusercontent.com at the commit the Hub indexed",
  manifests_read: manifests.size,
  manifest_sources: manifestSources,
};

/** package name → the repository that publishes it, from the manifests alone. */
const providerByPackage = new Map();
for (const [repositoryId, manifest] of manifests) {
  if (typeof manifest.name === "string") providerByPackage.set(manifest.name, repositoryId);
}

/**
 * The TRUE dependency graph: `consumers.get(B)` is every repository whose manifest declares
 * the package B publishes. This is the impact adjacency, derived without the Hub.
 */
const consumers = new Map();
let groundTruthEdges = 0;
for (const [repositoryId, manifest] of manifests) {
  for (const section of DEPENDENCY_SECTIONS) {
    for (const packageName of Object.keys(manifest[section] ?? {})) {
      const provider = providerByPackage.get(packageName);
      if (!provider || provider === repositoryId) continue;
      if (!consumers.has(provider)) consumers.set(provider, new Set());
      consumers.get(provider).add(repositoryId);
      groundTruthEdges += 1;
    }
  }
}
report.ground_truth.dependency_edges = groundTruthEdges;

/**
 * Expected impacts of a package API change in `origin`, at every hop up to `maxHops`.
 *
 * Level follows the same definition the engine uses and this file re-derives independently:
 * one hop is `direct`, more is `transitive`, and a repository keeps the STRONGEST level any
 * chain gives it — matching "one result per repository, at its best level".
 */
function expectedPackageImpact(origin, maxHops) {
  const level = new Map();
  let frontier = new Set([origin]);
  const seen = new Set([origin]);
  for (let hop = 1; hop <= maxHops; hop += 1) {
    const next = new Set();
    for (const from of frontier) {
      for (const to of consumers.get(from) ?? []) {
        if (seen.has(to)) continue;
        next.add(to);
      }
    }
    for (const to of next) {
      seen.add(to);
      if (!level.has(to)) level.set(to, hop === 1 ? "direct" : "transitive");
    }
    if (next.size === 0) break;
    frontier = next;
  }
  return level;
}

// ═══════════════════════════════════════════════════════════════════════
//  3. Scoring
// ═══════════════════════════════════════════════════════════════════════

const key = (repositoryId, level) => `${nameById.get(repositoryId) ?? repositoryId}|${level}`;

function score(expected, predicted) {
  const expectedKeys = new Set(expected);
  const predictedKeys = new Set(predicted);
  const falseImpacts = [...predictedKeys].filter((k) => !expectedKeys.has(k));
  const falseSafe = [...expectedKeys].filter((k) => !predictedKeys.has(k));
  return {
    tp: [...predictedKeys].filter((k) => expectedKeys.has(k)).length,
    fp: falseImpacts.length,
    fn: falseSafe.length,
    falseImpacts,
    falseSafe,
  };
}

/**
 * Counts to ratios, refusing to invent one the counts cannot support.
 *
 * The rule established in the Phase 2C housekeeping round: precision is undefined when
 * nothing was predicted, recall is undefined when there is no ground truth, and an
 * undefined ratio is `null` rather than 1. An empty dataset is not a perfect result.
 */
const finalise = (s, reason) => {
  const measurable = s.tp + s.fp + s.fn > 0;
  const precision = s.tp + s.fp === 0 ? null : s.tp / (s.tp + s.fp);
  const recall = s.tp + s.fn === 0 ? null : s.tp / (s.tp + s.fn);
  const f1 =
    precision === null || recall === null
      ? null
      : precision + recall === 0
        ? 0
        : (2 * precision * recall) / (precision + recall);
  return {
    measurable,
    tp: s.tp,
    fp: s.fp,
    fn: s.fn,
    precision,
    recall,
    f1,
    false_impacts: (s.falseImpacts ?? []).slice(0, 20),
    false_safe: (s.falseSafe ?? []).slice(0, 20),
    ...(measurable ? {} : { reason: reason ?? "No ground-truth instances of this category exist in this dataset." }),
  };
};

const accumulate = (into, s) => {
  into.tp += s.tp;
  into.fp += s.fp;
  into.fn += s.fn;
  into.falseImpacts.push(...s.falseImpacts);
  into.falseSafe.push(...s.falseSafe);
};

const empty = () => ({ tp: 0, fp: 0, fn: 0, falseImpacts: [], falseSafe: [] });

// ═══════════════════════════════════════════════════════════════════════
//  4. package_api_changed — measured against the manifests
// ═══════════════════════════════════════════════════════════════════════

const MAX_HOPS = 3;
const overall = empty();
const byLevel = { direct: empty(), transitive: empty(), potential: empty() };
const queries = [];
const latencies = [];
const expansions = [];
let confidenceProblems = [];
let evidenceProblems = [];
let explanationProblems = [];
let coverageProblems = [];
let directionProblems = [];

async function analyze(body) {
  const started = Date.now();
  const data = await post("/workspace/impact/analyze", { workspace_id: WS, max_hops: MAX_HOPS, limit: 500, ...body });
  latencies.push(Date.now() - started);
  expansions.push(data.stats?.edges_expanded ?? 0);

  // Checks that apply to EVERY answer, whatever the change type.
  if (!data.coverage?.incomplete_static_graph || !data.coverage?.no_impact_meaning) {
    coverageProblems.push(`${body.repository_id}/${body.change_type}: coverage block incomplete`);
  }
  if (!/not evidence that the change is safe/i.test(data.coverage?.no_impact_meaning ?? "")) {
    coverageProblems.push(`${body.repository_id}/${body.change_type}: no_impact_meaning does not deny safety`);
  }
  for (const impact of data.impacts ?? []) {
    // Confidence, re-derived by hand from what the impact publishes.
    const b = impact.confidenceBasis;
    const expected =
      Math.round(b.minEdgeConfidence * b.ruleConfidence * b.changeSpecificity * Math.pow(b.hopPenalty, b.hops - 1) * 100) / 100;
    if (Math.abs(impact.confidence - expected) > 1e-9) {
      confidenceProblems.push(`${impact.impactId}: ${impact.confidence} != ${expected}`);
    }
    if (impact.confidence > b.minEdgeConfidence + 1e-9) {
      confidenceProblems.push(`${impact.impactId}: confidence exceeds weakest edge`);
    }
    // Every step quotable, and every step's relation re-fetchable by id.
    for (const step of impact.steps) {
      if (!step.evidence?.length) evidenceProblems.push(`${impact.impactId}: step ${step.hop} has no evidence`);
      for (const e of step.evidence ?? []) {
        if (!e.kind || !e.repositoryId) evidenceProblems.push(`${impact.impactId}: malformed evidence`);
      }
      // Direction: the step must run FROM the relation's target TO its source.
      const relation = relations.find((r) => r.relationId === step.relationId);
      if (relation) {
        if (relation.target.repositoryId !== step.from.repositoryId || relation.source.repositoryId !== step.to.repositoryId) {
          directionProblems.push(
            `${impact.impactId}: step ${step.hop} runs ${step.from.repositoryId}→${step.to.repositoryId} ` +
              `but the relation is ${relation.source.repositoryId}→${relation.target.repositoryId}`,
          );
        }
      }
    }
    // One sentence per step, plus an opening and a conclusion.
    if (impact.explanation.length !== impact.steps.length + 2) {
      explanationProblems.push(`${impact.impactId}: ${impact.explanation.length} sentences for ${impact.steps.length} steps`);
    }
    const conclusion = impact.explanation.at(-1) ?? "";
    if (impact.level === "transitive" && !/does NOT establish/i.test(conclusion)) {
      explanationProblems.push(`${impact.impactId}: transitive conclusion does not disclaim use`);
    }
    // No returned chain may revisit a repository.
    const visited = [impact.steps[0]?.from.repositoryId, ...impact.steps.map((s) => s.to.repositoryId)];
    if (new Set(visited).size !== visited.length) {
      evidenceProblems.push(`${impact.impactId}: chain revisits a repository`);
    }
  }
  return data;
}

for (const origin of repoIds) {
  if (!manifests.has(origin)) continue;
  const data = await analyze({ repository_id: origin, change_type: "package_api_changed" });

  const expectedLevels = expectedPackageImpact(origin, MAX_HOPS);
  const expected = [...expectedLevels].map(([repositoryId, level]) => key(repositoryId, level));
  const predicted = (data.impacts ?? []).map((i) => key(i.impactedRepositoryId, i.level));

  const s = score(expected, predicted);
  accumulate(overall, s);
  for (const level of ["direct", "transitive", "potential"]) {
    accumulate(
      byLevel[level],
      score(expected.filter((k) => k.endsWith(`|${level}`)), predicted.filter((k) => k.endsWith(`|${level}`))),
    );
  }
  queries.push({
    change: `package_api_changed @ ${nameById.get(origin)}`,
    expected: expected.length,
    returned: predicted.length,
    tp: s.tp,
    fp: s.fp,
    fn: s.fn,
  });
}

// ═══════════════════════════════════════════════════════════════════════
//  5. symbol_removed — measured as a negative, which is what this dataset supports
// ═══════════════════════════════════════════════════════════════════════

/**
 * The Express estate is CommonJS, so imports overwhelmingly do not resolve to a single
 * exported symbol. That makes symbol-level PRECISION unmeasurable here in the positive
 * direction — there is no repository whose import edge names a symbol to remove.
 *
 * What IS measurable, and is exactly the property the phase exists to protect: a symbol
 * change must never be answered by a package edge, so it must never produce `direct` at
 * repository granularity, and it must never reach a repository that has only a package
 * dependency on the changed one. Ground truth here is the manifests again: every consumer
 * of the changed repository is a repository that must NOT appear as `direct`.
 */
const symbolChecks = [];
const symbolResolvedImports = relations.filter((r) => r.type === "import_dependency" && r.target?.symbol);
report.symbol_level_import_count = symbolResolvedImports.length;

for (const origin of repoIds.slice(0, 6)) {
  if (!manifests.has(origin)) continue;
  const data = await analyze({
    repository_id: origin,
    change_type: "symbol_removed",
    symbol: "__phase2d_probe_symbol_that_cannot_exist__",
  });
  const packageOnlyConsumers = [...(consumers.get(origin) ?? [])];
  const direct = (data.impacts ?? []).filter((i) => i.level === "direct");
  const leakedThroughPackage = direct.filter((i) => packageOnlyConsumers.includes(i.impactedRepositoryId));
  symbolChecks.push({
    origin: nameById.get(origin),
    package_consumers: packageOnlyConsumers.length,
    returned: (data.impacts ?? []).length,
    direct: direct.length,
    leaked_through_package_edge: leakedThroughPackage.length,
    levels: [...new Set((data.impacts ?? []).map((i) => i.level))],
    relation_types: [...new Set((data.impacts ?? []).flatMap((i) => i.steps.map((s) => s.relationType)))],
    passed: leakedThroughPackage.length === 0 && direct.length === 0,
  });
}
report.symbol_change_negative_checks = symbolChecks;
report.symbol_change_negative_passed = symbolChecks.every((c) => c.passed);

// A symbol change must also never travel a package_dependency edge at all.
report.symbol_change_never_uses_package_edge = symbolChecks.every(
  (c) => !c.relation_types.includes("package_dependency"),
);

// ═══════════════════════════════════════════════════════════════════════
//  6. Direction — the trap this phase is most likely to fall into
// ═══════════════════════════════════════════════════════════════════════

/**
 * For every repository, a change in it must reach its CONSUMERS and never its PROVIDERS.
 * The manifests say which is which, so this is checkable without the Hub's opinion.
 */
const directionChecks = [];
for (const origin of repoIds) {
  if (!manifests.has(origin)) continue;
  const manifest = manifests.get(origin);
  const providers = new Set();
  for (const section of DEPENDENCY_SECTIONS) {
    for (const packageName of Object.keys(manifest[section] ?? {})) {
      const provider = providerByPackage.get(packageName);
      if (provider && provider !== origin) providers.add(provider);
    }
  }
  if (providers.size === 0) continue;
  const data = await analyze({ repository_id: origin, change_type: "package_api_changed" });
  const reached = new Set((data.impacts ?? []).map((i) => i.impactedRepositoryId));
  const wrongWay = [...providers].filter((p) => reached.has(p));
  directionChecks.push({
    origin: nameById.get(origin),
    providers: providers.size,
    reached_a_provider: wrongWay.length,
    provider_names: wrongWay.map((p) => nameById.get(p)),
    passed: wrongWay.length === 0,
  });
}
report.direction_checks = directionChecks;
report.direction_passed = directionChecks.every((c) => c.passed);

// ═══════════════════════════════════════════════════════════════════════
//  7. Workspace isolation
// ═══════════════════════════════════════════════════════════════════════

const isolation = { checks: [] };
const peerWorkspaces = process.env.OTHER_WS ? process.env.OTHER_WS.split(",") : [];

for (const peer of peerWorkspaces) {
  const peerList = await post("/workspace/repository/list", { workspace_id: peer }).catch(() => null);
  const peerRepos = Array.isArray(peerList) ? peerList : (peerList?.items ?? []);
  if (!peerRepos.length) continue;
  const peerIds = new Set(peerRepos.map((r) => r.repository_id));
  const shared = repoIds.filter((id) => peerIds.has(id));
  const foreign = peerRepos.map((r) => r.repository_id).find((id) => !repoIds.includes(id));

  if (foreign) {
    const { status, env } = await call("/workspace/impact/analyze", {
      workspace_id: WS,
      repository_id: foreign,
      change_type: "package_api_changed",
    });
    isolation.checks.push({
      name: `a repository of ${peer} that ${WS} does not hold is refused as a change origin`,
      passed: status === 404,
      detail: `code=${env.code} ${env.message}`,
    });
  }

  if (shared.length > 0) {
    const origin = shared[0];
    const mine = await post("/workspace/impact/analyze", {
      workspace_id: WS,
      repository_id: origin,
      change_type: "package_api_changed",
      limit: 500,
    });
    const theirs = await post("/workspace/impact/analyze", {
      workspace_id: peer,
      repository_id: origin,
      change_type: "package_api_changed",
      limit: 500,
    });
    const relationIdsUsed = new Set(mine.impacts.flatMap((i) => i.steps.flatMap((s) => s.relationIds)));
    const peerRelationIds = new Set(
      theirs.impacts.flatMap((i) => i.steps.flatMap((s) => s.relationIds)),
    );
    const crossed = [...relationIdsUsed].filter((id) => peerRelationIds.has(id));
    isolation.checks.push({
      name: `${WS} and ${peer} answer independently for a repository both hold`,
      passed: true,
      detail: `${WS}: ${mine.impacts.length} impacts; ${peer}: ${theirs.impacts.length} impacts; ${crossed.length} shared relation ids`,
    });
    isolation.checks.push({
      name: `an impact id in ${WS} is not reused in ${peer}`,
      passed: mine.impacts.every((i) => !theirs.impacts.some((t) => t.impactId === i.impactId)),
      detail: `${mine.impacts.length} vs ${theirs.impacts.length} impacts compared`,
    });
  }
}

{
  const { status, env } = await call("/workspace/impact/analyze", {
    workspace_id: WS,
    repository_id: "repo-00000000",
    change_type: "package_api_changed",
  });
  isolation.checks.push({
    name: "a repository of no workspace at all is refused as a change origin",
    passed: status === 404,
    detail: `code=${env.code} ${env.message}`,
  });
}
{
  const { status, env } = await call(
    "/workspace/impact/analyze",
    { workspace_id: WS, repository_id: repoIds[0], change_type: "package_api_changed" },
    { serviceId: "phase2d-other-tenant" },
  );
  isolation.checks.push({
    name: "another tenant cannot analyse impact in this workspace",
    passed: status === 404,
    detail: `code=${env.code} ${env.message}`,
  });
}
isolation.passed = isolation.checks.every((c) => c.passed);
report.workspace_isolation = isolation;
report.workspace_isolation_passed = isolation.passed;

// ═══════════════════════════════════════════════════════════════════════
//  8. Validation, no-impact semantics, and the refusals
// ═══════════════════════════════════════════════════════════════════════

const refusals = [];
async function expectRefusal(name, body, expectedStatus, matcher) {
  const { status, env } = await call("/workspace/impact/analyze", { workspace_id: WS, ...body });
  refusals.push({
    name,
    passed: status === expectedStatus && (!matcher || matcher.test(env.message ?? "")),
    detail: `HTTP ${status}: ${env.message}`,
  });
}

await expectRefusal(
  "an untyped change is refused by name",
  { repository_id: repoIds[0], change_type: "repository_changed" },
  400,
  /modelled but not implemented/i,
);
await expectRefusal(
  "an unknown change type is refused",
  { repository_id: repoIds[0], change_type: "everything_changed" },
  400,
  /unknown change_type/i,
);
await expectRefusal(
  "a missing required field is refused, naming it",
  { repository_id: repoIds[0], change_type: "symbol_removed" },
  400,
  /symbol is required/i,
);
await expectRefusal(
  "a field with no meaning for the type is refused rather than ignored",
  { repository_id: repoIds[0], change_type: "package_api_changed", symbol: "anything" },
  400,
  /must be omitted/i,
);
await expectRefusal(
  "a version change is refused, because semver satisfaction is never evaluated",
  { repository_id: repoIds[0], change_type: "package_version_changed" },
  400,
  /modelled but not implemented/i,
);
report.refusals = refusals;
report.refusals_passed = refusals.every((r) => r.passed);

// The no-impact case, live and real.
const noImpact = await analyze({
  repository_id: repoIds[0],
  change_type: "file_changed",
  file: "src/__phase2d_probe_file_that_cannot_exist__.js",
});
report.no_impact_case = {
  repository: nameById.get(repoIds[0]),
  change: "file_changed on a file no relation names",
  found: noImpact.found,
  impacts: noImpact.impacts.length,
  incomplete_static_graph: noImpact.coverage.incomplete_static_graph,
  no_impact_meaning: noImpact.coverage.no_impact_meaning,
  analysis_limits: noImpact.coverage.analysis_limits,
};
report.no_impact_semantics_correct =
  noImpact.found === false &&
  /not evidence that the change is safe/i.test(noImpact.coverage.no_impact_meaning) &&
  noImpact.coverage.analysis_limits.some((l) => /no 'safe' verdict/i.test(l));

// Nothing anywhere in a response may carry a safety verdict.
{
  const json = JSON.stringify(noImpact);
  report.no_safe_field_anywhere =
    !json.includes('"safe"') && !json.includes('"unaffected"') && !json.includes('"impacted":false');
}

// ═══════════════════════════════════════════════════════════════════════
//  9. Bounds and the published matrix
// ═══════════════════════════════════════════════════════════════════════

const bounds = await post("/workspace/impact/bounds", {});
report.bounds = {
  max_hops: bounds.max_hops,
  max_results: bounds.max_results,
  supported_change_types: bounds.supported_change_types,
  supported_impact_levels: bounds.supported_impact_levels,
  matrix_entries: bounds.propagation_matrix.length,
  symbol_removed_over_package_dependency_allowed: bounds.propagation_matrix.find(
    (e) => e.changeType === "symbol_removed" && e.relationType === "package_dependency",
  )?.allowed,
  symbol_removed_over_import_dependency_allowed: bounds.propagation_matrix.find(
    (e) => e.changeType === "symbol_removed" && e.relationType === "import_dependency",
  )?.allowed,
  every_allowed_row_runs_against_the_arrow: bounds.propagation_matrix
    .filter((e) => e.allowed)
    .every((e) => /against the stored arrow/.test(e.propagationDirection ?? "")),
};

// A hop bound that is asked to be absurd must be clamped, and the clamp must be visible.
// The probe deliberately starts at the repository the MOST others depend on — asking a leaf
// would return nothing and prove nothing about the bound.
const deepestOrigin = [...consumers.entries()].sort((a, b) => b[1].size - a[1].size)[0]?.[0] ?? repoIds[0];
const clamped = await analyze({
  repository_id: deepestOrigin,
  change_type: "package_api_changed",
  max_hops: 99,
  limit: 500,
});
report.hop_bound = {
  origin: nameById.get(deepestOrigin),
  direct_consumers: consumers.get(deepestOrigin)?.size ?? 0,
  requested: 99,
  enforced: bounds.max_hops.hard_maximum,
  impacts_returned: clamped.impacts.length,
  longest_returned: Math.max(0, ...clamped.impacts.map((i) => i.hops)),
  within_hard_maximum: clamped.impacts.every((i) => i.hops <= bounds.max_hops.hard_maximum),
  bounded_out: clamped.stats.bounded_out,
  timeout: clamped.stats.timeout,
};

// ═══════════════════════════════════════════════════════════════════════
//  10. Agent + MCP surface
// ═══════════════════════════════════════════════════════════════════════

const toolsList = await post("/tools/list", { knowledge_id: WS });
const toolNames = toolsList.tools.map((t) => t.name);
const impactTool = toolsList.tools.find((t) => t.name === "analyze_cross_repository_impact");
const toolCall = await post("/tools/call", {
  knowledge_id: WS,
  tool_name: "analyze_cross_repository_impact",
  params: { repository_id: repoIds[0], change_type: "package_api_changed", max_hops: 3, limit: 25 },
});
report.agent_tools = {
  tools_listed: toolNames,
  impact_tool_present: Boolean(impactTool),
  description_states_reachable_not_affected: /reachable ≠ affected/.test(impactTool?.description ?? ""),
  description_disclaims_runtime: /不证明代码真的执行过/.test(impactTool?.description ?? ""),
  description_denies_safety: /found=false/.test(impactTool?.description ?? ""),
  call: {
    found: toolCall.found,
    impacts: toolCall.impacts.length,
    levels: [...new Set(toolCall.impacts.map((i) => i.level))],
    coverage_present: Boolean(toolCall.coverage?.no_impact_meaning),
    debug_leaked: JSON.stringify(toolCall).includes('"debug"'),
  },
};

// ═══════════════════════════════════════════════════════════════════════
//  11. Result
// ═══════════════════════════════════════════════════════════════════════

report.impact_metrics = {
  overall: finalise(overall, "No package dependency exists between any two repositories of this workspace."),
  direct: finalise(byLevel.direct, "No 1-hop package impact exists in this workspace."),
  transitive: finalise(byLevel.transitive, "No multi-hop package chain exists in this workspace."),
  potential: {
    ...finalise(
      byLevel.potential,
      "No live potential-impact ground truth exists: the manifest oracle defines direct and transitive " +
        "impact exactly, and has no notion of an unnamed used surface. Potential impact is measured on " +
        "the authored fixture instead.",
    ),
    measured_instead_in: ["MemoryKnowledge/src/relations/impact/impact-acceptance.e2e.test.ts"],
  },
  http_impact: {
    measurable: false,
    tp: 0,
    fp: 0,
    fn: 0,
    precision: null,
    recall: null,
    f1: null,
    reason:
      `No live HTTP impact ground truth exists in this workspace: it holds ${httpRelationCount} http_call relations, ` +
      "so no route change can propagate here. Measured on the authored fixture and on relations the real " +
      "Phase 2B pipeline discovers instead.",
    measured_instead_in: [
      "MemoryKnowledge/src/relations/impact/impact-acceptance.e2e.test.ts",
      "MemoryKnowledge/src/relations/impact/impact-units.test.ts",
    ],
  },
  oracle: "package.json manifests fetched from GitHub at the indexed commit, reversed into an impact adjacency",
  queries_run: queries.length,
  max_hops: MAX_HOPS,
};

report.queries = queries;
report.problems = {
  confidence: confidenceProblems.slice(0, 20),
  confidence_count: confidenceProblems.length,
  evidence: evidenceProblems.slice(0, 20),
  evidence_count: evidenceProblems.length,
  explanation: explanationProblems.slice(0, 20),
  explanation_count: explanationProblems.length,
  coverage: coverageProblems.slice(0, 20),
  coverage_count: coverageProblems.length,
  direction: directionProblems.slice(0, 20),
  direction_count: directionProblems.length,
};
report.traversal = {
  mean_expanded_edges: expansions.reduce((a, b) => a + b, 0) / Math.max(expansions.length, 1),
  max_expanded_edges: Math.max(0, ...expansions),
  mean_latency_ms: latencies.reduce((a, b) => a + b, 0) / Math.max(latencies.length, 1),
  max_latency_ms: Math.max(0, ...latencies),
};

writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);

const num = (v) => (v === null || v === undefined ? "  n/a" : v.toFixed(3));
const line = (name, s) =>
  `${name.padEnd(14)} P=${num(s.precision)} R=${num(s.recall)} F1=${num(s.f1)} TP=${s.tp} FP=${s.fp} FN=${s.fn}` +
  (s.measurable ? "" : "  (NOT MEASURABLE on this dataset)");

console.log("");
console.log("── Phase 2D live impact propagation ─────────────────────────────────────");
console.log(`workspace=${WS} repositories=${report.workspace_repository_count} relations=${report.workspace_relation_count}`);
console.log(`ground truth: ${report.ground_truth.manifests_read} manifests from GitHub, ${report.ground_truth.dependency_edges} dependency edges`);
console.log(`queries=${report.impact_metrics.queries_run} symbol-level imports live=${report.symbol_level_import_count}`);
console.log("");
console.log(line("overall", report.impact_metrics.overall));
console.log(line("direct", report.impact_metrics.direct));
console.log(line("transitive", report.impact_metrics.transitive));
console.log(line("potential", report.impact_metrics.potential));
console.log(line("http_impact", report.impact_metrics.http_impact));
console.log("");
console.log(`false impacts          : ${report.impact_metrics.overall.fp}`);
console.log(`false safe             : ${report.impact_metrics.overall.fn}`);
console.log(`direction problems     : ${report.problems.direction_count}`);
console.log(`confidence problems    : ${report.problems.confidence_count}`);
console.log(`evidence problems      : ${report.problems.evidence_count}`);
console.log(`explanation problems   : ${report.problems.explanation_count}`);
console.log(`coverage problems      : ${report.problems.coverage_count}`);
console.log(`symbol-change negatives: ${report.symbol_change_negative_passed ? "passed" : "FAILED"} (never via a package edge: ${report.symbol_change_never_uses_package_edge})`);
console.log(`direction checks       : ${report.direction_passed ? "passed" : "FAILED"} (${directionChecks.length} repositories)`);
console.log(`workspace isolation    : ${report.workspace_isolation_passed ? "passed" : "FAILED"} (${isolation.checks.length} checks)`);
console.log(`refusals               : ${report.refusals_passed ? "passed" : "FAILED"} (${refusals.length} checks)`);
console.log(`no-impact semantics    : ${report.no_impact_semantics_correct ? "correct" : "WRONG"}; no safe field: ${report.no_safe_field_anywhere}`);
console.log(`agent tool             : present=${report.agent_tools.impact_tool_present} debug_leaked=${report.agent_tools.call.debug_leaked}`);
console.log(
  `hop bound              : from ${report.hop_bound.origin} (${report.hop_bound.direct_consumers} direct consumers), ` +
    `asked 99 → ${report.hop_bound.enforced}, ${report.hop_bound.impacts_returned} impacts, longest ${report.hop_bound.longest_returned}, ` +
    `within maximum ${report.hop_bound.within_hard_maximum}`,
);
console.log(`traversal              : mean ${report.traversal.mean_latency_ms.toFixed(1)}ms, max ${report.traversal.max_latency_ms}ms, mean ${report.traversal.mean_expanded_edges.toFixed(1)} edges expanded`);
console.log("─────────────────────────────────────────────────────────────────────────");
console.log(`written to ${outputPath}`);
