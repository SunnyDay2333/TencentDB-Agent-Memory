/**
 * Phase 2C live evaluation — compose paths over a real Workspace's relation graph and
 * check every answer against a ground truth this script derives itself.
 *
 * The trick Phase 2B used for edges was to fetch the manifests from GitHub, so recall
 * was measured against something the tool had never touched. Paths have no external
 * oracle: nobody publishes "the set of two-hop dependency paths in the Express
 * ecosystem". So the oracle here is an INDEPENDENT re-implementation of the composition
 * rules and the traversal, written in this file, reading only the relation list the API
 * returns. It shares no code with `src/relations/path/` — if the service and this file
 * agree on every path of every ordered pair of twelve repositories, the two
 * implementations are unlikely to be wrong in the same way.
 *
 * What is measured, in decreasing order of how much it proves:
 *
 *   1. Path precision / recall / F1 against that independent enumeration, over EVERY
 *      ordered repository pair at 2 and 3 hops, plus source expansion from every
 *      repository. Nothing is sampled.
 *   2. FALSE SEMANTIC UPGRADES — a chain returned with a stronger meaning than the rules
 *      allow. Counted separately because it is the failure this phase exists to prevent.
 *   3. Evidence: every edge of every returned path must carry a file, a line and a
 *      snippet, and its relation must be re-fetchable by id through relations/search.
 *   4. Cycle safety: no returned path may visit a repository twice, at any hop bound.
 *   5. `found: false` semantics — the coverage block and its sentence must be present on
 *      every answer, empty or not.
 *   6. Workspace isolation — a repository of another Workspace is refused as an
 *      endpoint, and another tenant sees nothing at all.
 *   7. The Agent path: `tools/list` advertises the path tool and `tools/call` answers.
 *
 * Everything goes through the production Knowledge Service API. Nothing reads a
 * database, imports the path finder, or mocks a relation.
 *
 * Usage:
 *   TDAI_SERVICE_ID=<instance> WS=<ws-id> OUT=/tmp/p2c-eval.json \
 *     node scripts/acceptance/phase2c-live-eval.mjs
 */
import { writeFileSync } from "node:fs";

const KS = (process.env.KNOWLEDGE_BASE_URL || "http://127.0.0.1:8424/v3").replace(/\/$/, "");
const serviceId = process.env.TDAI_SERVICE_ID;
const WS = process.env.WS;
const outputPath = process.env.OUT || "/tmp/p2c-eval.json";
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

// ═══════════════════════════════════════════════════════════════════════
//  The independent oracle
//
//  A second implementation of the Phase 2C rules, written from the delivery report
//  rather than from the source. Deliberately naive: enumerate every simple path, fold
//  the semantics, and never try to be clever about bounds.
// ═══════════════════════════════════════════════════════════════════════

const STATIC = new Set(["package_dependency", "import_dependency"]);
const REQUEST = new Set(["http_call"]);

function baseSemantic(type) {
  if (STATIC.has(type)) return "static_dependency";
  if (REQUEST.has(type)) return "request_flow";
  return "graph_connectivity";
}

function meet(a, b) {
  return a === b ? a : "graph_connectivity";
}

/** The composition matrix, re-stated. `null` means the join is not permitted at all. */
function joinSemantic(left, right) {
  if (STATIC.has(left) && STATIC.has(right)) return "static_dependency";
  return "graph_connectivity";
}

function foldSemantic(types) {
  let semantic = baseSemantic(types[0]);
  for (let i = 1; i < types.length; i++) semantic = meet(semantic, baseSemantic(types[i]));
  for (let i = 0; i + 1 < types.length; i++) {
    semantic = meet(semantic, joinSemantic(types[i], types[i + 1]));
  }
  return semantic;
}

/** Group relations exactly as a path speaks: one edge per (source, target, type). */
function buildEdges(relations) {
  const groups = new Map();
  for (const r of relations) {
    if (r.source.repositoryId === r.target.repositoryId) continue;
    const key = `${r.source.repositoryId}>${r.target.repositoryId}:${r.type}`;
    const existing = groups.get(key);
    if (!existing) groups.set(key, [r]);
    else existing.push(r);
  }
  const bySource = new Map();
  for (const [key, members] of groups) {
    const [source, rest] = key.split(">");
    const [target, type] = rest.split(":");
    const edge = { key, source, target, type, members };
    if (!bySource.has(source)) bySource.set(source, []);
    bySource.get(source).push(edge);
  }
  return bySource;
}

/** Every simple path from `from` (optionally to `to`) up to `maxHops`. */
function enumeratePaths(bySource, from, to, maxHops, allowedTypes) {
  const out = [];
  const visited = new Set([from]);
  const stack = [];

  const walk = (current, depth) => {
    if (depth >= maxHops) return;
    for (const edge of bySource.get(current) ?? []) {
      if (allowedTypes && !allowedTypes.has(edge.type)) continue;
      if (visited.has(edge.target)) continue;
      stack.push(edge);
      visited.add(edge.target);
      if (to === undefined || edge.target === to) {
        out.push({
          chain: stack.map((e) => e.key),
          semantic: foldSemantic(stack.map((e) => e.type)),
          hops: stack.length,
        });
      }
      walk(edge.target, depth + 1);
      visited.delete(edge.target);
      stack.pop();
    }
  };

  walk(from, 0);
  return out;
}

const pathKey = (p) => `${p.chain.join(" -> ")}|${p.semantic}`;
const SPECIFICITY = { graph_connectivity: 0, static_dependency: 1, request_flow: 1 };

function score(expected, predicted) {
  const expectedKeys = new Set(expected.map(pathKey));
  const expectedByChain = new Map(expected.map((e) => [e.chain.join(" -> "), e.semantic]));
  const predictedKeys = new Set(predicted.map(pathKey));

  const spurious = [];
  const upgrades = [];
  for (const p of predicted) {
    const key = pathKey(p);
    if (expectedKeys.has(key)) continue;
    spurious.push(key);
    const expectedSemantic = expectedByChain.get(p.chain.join(" -> "));
    if (expectedSemantic && SPECIFICITY[p.semantic] > SPECIFICITY[expectedSemantic]) {
      upgrades.push(`${key} (expected ${expectedSemantic})`);
    }
  }
  const missing = [...expectedKeys].filter((k) => !predictedKeys.has(k));
  return {
    tp: [...predictedKeys].filter((k) => expectedKeys.has(k)).length,
    fp: spurious.length,
    fn: missing.length,
    spurious,
    missing,
    upgrades,
  };
}

// ═══════════════════════════════════════════════════════════════════════
//  Run
// ═══════════════════════════════════════════════════════════════════════

const report = {
  timestamp: new Date().toISOString(),
  commit: process.env.COMMIT ?? null,
  phase: "2C",
  workspace_id: WS,
  knowledge_base_url: KS,
};

const repositoryList = await post("/workspace/repository/list", { workspace_id: WS });
// The envelope is `{ workspace, items, total }`; older builds returned a bare array.
const repositories = Array.isArray(repositoryList) ? repositoryList : repositoryList.items;
const repoIds = repositories.map((r) => r.repository_id);
const nameById = new Map(repositories.map((r) => [r.repository_id, r.name]));
report.workspace_repository_count = repoIds.length;

// ── Every verified relation, paged ──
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

const bySource = buildEdges(relations);
report.candidate_edge_count = [...bySource.values()].reduce((n, list) => n + list.length, 0);

const relationById = new Map(relations.map((r) => [r.relationId, r]));

async function findPaths(body) {
  return post("/workspace/relations/paths", { workspace_id: WS, ...body });
}

/** A returned path, reduced to the identity the oracle speaks. */
function predictedOf(path) {
  return {
    chain: path.edges.map(
      (e) => `${e.source.repositoryId}>${e.target.repositoryId}:${e.relationType}`,
    ),
    semantic: path.semantic,
    hops: path.hops,
  };
}

// ── 1. Every ordered pair, at 2 and 3 hops ──
const overall = { tp: 0, fp: 0, fn: 0, spurious: [], missing: [], upgrades: [] };
const bySemantic = {};
const latencies = [];
const expansions = [];
const queries = [];

function accumulate(target, s) {
  target.tp += s.tp;
  target.fp += s.fp;
  target.fn += s.fn;
  target.spurious.push(...s.spurious);
  target.missing.push(...s.missing);
  target.upgrades.push(...s.upgrades);
}

const evidenceProblems = [];
const cycleProblems = [];
const granularityProblems = [];
const coverageProblems = [];
let pathsReturned = 0;
let noPathAnswers = 0;

async function runQuery(label, body, expectedTypes) {
  const data = await findPaths({ ...body, max_paths: 200 });
  latencies.push(data.stats.total_latency_ms);
  expansions.push(data.stats.expanded_edges);

  // Coverage is mandatory on EVERY answer, found or not.
  if (
    data.coverage?.incomplete_static_graph !== true ||
    !/not evidence that no dependency exists/i.test(data.coverage?.no_path_meaning ?? "")
  ) {
    coverageProblems.push(label);
  }
  if (!data.found) noPathAnswers++;

  const predicted = data.paths.map(predictedOf);
  pathsReturned += predicted.length;

  for (const path of data.paths) {
    // Cycle safety: a repository may never appear twice on one path.
    const visited = [path.edges[0].source.repositoryId, ...path.edges.map((e) => e.target.repositoryId)];
    if (new Set(visited).size !== visited.length) cycleProblems.push(`${label}: ${path.pathId}`);

    // A composed path may never publish a finer claim than repository.
    if (path.hops > 1 && path.granularity !== "repository") {
      granularityProblems.push(`${label}: ${path.pathId} → ${path.granularity}`);
    }
    if (path.hops > 1 && (path.source.symbol || path.target.symbol || path.source.file)) {
      granularityProblems.push(`${label}: ${path.pathId} carries a symbol/file endpoint`);
    }

    // Evidence: every edge quotable, and its relation re-fetchable by id.
    for (const edge of path.edges) {
      if (!edge.evidence?.length) evidenceProblems.push(`${label}: ${edge.relationId} has no evidence`);
      for (const item of edge.evidence ?? []) {
        if (!item.file || item.line === undefined || !item.snippet) {
          evidenceProblems.push(`${label}: ${edge.relationId} evidence missing file/line/snippet`);
        }
      }
      if (edge.scope !== "workspace") evidenceProblems.push(`${label}: ${edge.relationId} scope=${edge.scope}`);
      if (!relationById.has(edge.relationId)) {
        evidenceProblems.push(`${label}: ${edge.relationId} not in relations/search`);
      }
      // Confidence must be the stored relation's own number, unchanged.
      const stored = relationById.get(edge.relationId);
      if (stored && stored.confidence !== edge.confidence) {
        evidenceProblems.push(`${label}: ${edge.relationId} confidence ${edge.confidence} != ${stored.confidence}`);
      }
    }

    // Confidence, re-derived by hand from what the path publishes.
    const minEdge = Math.min(...path.edges.map((e) => e.confidence));
    const factor = path.joins.reduce((acc, j) => acc * j.confidenceFactor, 1);
    const expected = Math.round(minEdge * Math.round(factor * 100) / 100 * 100) / 100;
    if (Math.abs(path.confidence - expected) > 1e-9 || path.confidence > minEdge + 1e-9) {
      evidenceProblems.push(
        `${label}: ${path.pathId} confidence ${path.confidence} != min(${minEdge}) x ${factor}`,
      );
    }
  }

  const expected = enumeratePaths(
    bySource,
    body.from_repository_id,
    body.to_repository_id,
    body.max_hops,
    expectedTypes,
  );
  const s = score(expected, predicted);
  accumulate(overall, s);

  for (const semantic of ["static_dependency", "request_flow", "graph_connectivity"]) {
    bySemantic[semantic] ??= { tp: 0, fp: 0, fn: 0, spurious: [], missing: [], upgrades: [] };
    accumulate(
      bySemantic[semantic],
      score(
        expected.filter((e) => e.semantic === semantic),
        predicted.filter((p) => p.semantic === semantic),
      ),
    );
  }

  queries.push({
    label,
    expected: expected.length,
    returned: predicted.length,
    tp: s.tp,
    fp: s.fp,
    fn: s.fn,
    latency_ms: data.stats.total_latency_ms,
  });
  return data;
}

for (const from of repoIds) {
  for (const to of repoIds) {
    if (from === to) continue;
    for (const maxHops of [2, 3]) {
      await runQuery(`${nameById.get(from)} → ${nameById.get(to)} @${maxHops}`, {
        from_repository_id: from,
        to_repository_id: to,
        max_hops: maxHops,
      });
    }
  }
}

// ── 2. Source expansion from every repository ──
for (const from of repoIds) {
  await runQuery(`expand ${nameById.get(from)} @3`, { from_repository_id: from, max_hops: 3 });
}

// ── 3. Relation-type constrained ──
for (const type of ["package_dependency", "import_dependency"]) {
  for (const from of repoIds.slice(0, 4)) {
    await runQuery(`expand ${nameById.get(from)} @3 [${type}]`, {
      from_repository_id: from,
      max_hops: 3,
      relation_types: [type],
    }, new Set([type]));
  }
}

/**
 * Turn counts into a score, and REFUSE to invent one that the dataset cannot support.
 *
 * An empty dataset is not a perfect result. When nothing was predicted, precision has no
 * value — not 1. When there is no ground truth, recall has no value — not 1. Defaulting
 * either to 1 turns "we could not measure this here" into "we measured this and it was
 * flawless", which is the single most misleading thing an acceptance artifact can say.
 *
 * So: an undefined metric is written as `null`, `measurable` states up front whether the
 * category had any instance at all, and `reason` says why when it did not.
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
    false_semantic_upgrades: s.upgrades.length,
    ...(measurable ? {} : { reason: reason ?? "No ground-truth instances of this category exist in this dataset." }),
    upgrades: s.upgrades.slice(0, 20),
    spurious: s.spurious.slice(0, 20),
    missing: s.missing.slice(0, 20),
  };
};

const httpRelationCount = relations.filter((r) => r.type === "http_call").length;

report.path_metrics = {
  overall: finalise(overall, "No query in this run produced or expected a single path."),
  static_dependency: finalise(
    bySemantic.static_dependency,
    "No live static_dependency ground-truth instances exist in this workspace.",
  ),
  request_flow: {
    ...finalise(
      bySemantic.request_flow,
      `No live request_flow ground-truth instances exist in this workspace: it holds ${httpRelationCount} http_call relations, so no request_flow path can exist here. Measured on the authored fixture and on relations the real Phase 2B pipeline discovers instead.`,
    ),
    ...(httpRelationCount === 0
      ? {
          measured_instead_in: [
            "MemoryKnowledge/src/relations/path/path-acceptance.e2e.test.ts",
            "MemoryKnowledge/src/relations/path/path-pipeline.e2e.test.ts",
          ],
        }
      : {}),
  },
  graph_connectivity: finalise(
    bySemantic.graph_connectivity,
    "No live graph_connectivity ground-truth instances exist in this workspace: every live relation is static, and a chain of static edges never falls to connectivity. Measured on the authored fixture instead.",
  ),
};

report.queries_run = queries.length;
report.paths_returned = pathsReturned;
report.no_path_answers = noPathAnswers;
report.traversal = {
  mean_expanded_edges: expansions.reduce((a, b) => a + b, 0) / Math.max(expansions.length, 1),
  max_expanded_edges: Math.max(...expansions),
  mean_latency_ms: latencies.reduce((a, b) => a + b, 0) / Math.max(latencies.length, 1),
  max_latency_ms: Math.max(...latencies),
  max_hops: 3,
};

// ── 4. Deep hop bound and cycle safety at the maximum ──
const deep = await findPaths({ from_repository_id: repoIds[0], max_hops: 99, max_paths: 200 });
report.hop_bound = {
  requested: 99,
  enforced: deep.stats.max_hops_requested,
  longest_returned: deep.stats.max_hops_used,
  cycles_skipped: deep.stats.cycles_skipped,
  timeout: deep.stats.timeout,
  expansions_truncated: deep.stats.expansions_truncated,
};
for (const path of deep.paths) {
  const visited = [path.edges[0].source.repositoryId, ...path.edges.map((e) => e.target.repositoryId)];
  if (new Set(visited).size !== visited.length) cycleProblems.push(`deep: ${path.pathId}`);
}

// ── 4b. Is the live graph even capable of a cycle? ──
//
// Measured rather than assumed. `cycles_skipped: 0` above means one of two very
// different things — the traversal handled cycles, or there were none — and the report
// must not present the second as evidence of the first.
function hasCycle(adjacency) {
  const colour = new Map();
  const visit = (node) => {
    colour.set(node, 1);
    for (const edge of adjacency.get(node) ?? []) {
      const c = colour.get(edge.target) ?? 0;
      if (c === 1) return true;
      if (c === 0 && visit(edge.target)) return true;
    }
    colour.set(node, 2);
    return false;
  };
  for (const node of adjacency.keys()) {
    if ((colour.get(node) ?? 0) === 0 && visit(node)) return true;
  }
  return false;
}
report.live_graph_has_cycle = hasCycle(bySource);

// ── 4c. Worked examples at two and three hops, kept for a reader ──
report.hop_examples = {};
for (const hops of [2, 3]) {
  let example = null;
  outer: for (const from of repoIds) {
    for (const to of repoIds) {
      if (from === to) continue;
      const data = await findPaths({
        from_repository_id: from,
        to_repository_id: to,
        max_hops: hops,
        max_paths: 200,
      });
      const match = data.paths.find((p) => p.hops === hops);
      if (match) {
        example = {
          from: nameById.get(from),
          to: nameById.get(to),
          path_id: match.pathId,
          hops: match.hops,
          semantic: match.semantic,
          granularity: match.granularity,
          confidence: match.confidence,
          confidence_basis: match.confidenceBasis,
          warnings: match.warnings,
          joins: match.joins.map((j) => ({
            rule: j.rule,
            link_strength: j.linkStrength,
            link_reason: j.linkReason,
            factor: j.confidenceFactor,
          })),
          edges: match.edges.map((e) => ({
            relation_id: e.relationId,
            type: e.relationType,
            parallel_relations: e.relationIds.length,
            evidence: e.evidence.map((x) => ({ kind: x.kind, file: x.file, line: x.line, snippet: x.snippet })),
          })),
          explanation: match.explanation,
        };
        break outer;
      }
    }
  }
  report.hop_examples[`${hops}_hop`] = example;
}

// ── 5. No-path semantics, on a pair that genuinely has none ──
let noPathCase = null;
for (const from of repoIds) {
  for (const to of repoIds) {
    if (from === to) continue;
    if (enumeratePaths(bySource, from, to, 3).length === 0) {
      const data = await findPaths({ from_repository_id: from, to_repository_id: to, max_hops: 3 });
      noPathCase = {
        from: nameById.get(from),
        to: nameById.get(to),
        found: data.found,
        paths: data.paths.length,
        incomplete_static_graph: data.coverage.incomplete_static_graph,
        no_path_meaning: data.coverage.no_path_meaning,
        relation_coverage: data.coverage.relation_coverage,
        // The traversal really ran over the whole graph.
        candidate_edge_count: data.stats.candidate_edge_count,
        expanded_edges: data.stats.expanded_edges,
      };
      break;
    }
  }
  if (noPathCase) break;
}
report.no_path_case = noPathCase;
report.no_path_semantics_correct = Boolean(
  noPathCase &&
    noPathCase.found === false &&
    noPathCase.incomplete_static_graph === true &&
    /not evidence that no dependency exists/i.test(noPathCase.no_path_meaning) &&
    noPathCase.candidate_edge_count > 0,
);

// ── 6. Workspace isolation ──
//
// The interesting case is NOT a repository that belongs to neither workspace — that is
// just an id check. It is a repository that belongs to BOTH: two Workspaces over the
// same Repository have independent relation sets, so a path query in one must compose
// only that one's edges even though the endpoints exist in the other.
const isolation = { checks: [] };
const peerWorkspaces = process.env.OTHER_WS ? process.env.OTHER_WS.split(",") : [];

for (const peer of peerWorkspaces) {
  const peerList = await post("/workspace/repository/list", { workspace_id: peer }).catch(() => null);
  const peerRepos = Array.isArray(peerList) ? peerList : (peerList?.items ?? []);
  if (!peerRepos.length) continue;

  const peerIds = new Set(peerRepos.map((r) => r.repository_id));
  const shared = repoIds.filter((id) => peerIds.has(id));
  const foreign = peerRepos.map((r) => r.repository_id).find((id) => !repoIds.includes(id));

  // (a) A repository this Workspace does not hold is refused as an endpoint.
  if (foreign) {
    const { status, env } = await call("/workspace/relations/paths", {
      workspace_id: WS,
      from_repository_id: repoIds[0],
      to_repository_id: foreign,
      max_hops: 3,
    });
    isolation.checks.push({
      name: `a repository of ${peer} that ${WS} does not hold is refused as an endpoint`,
      passed: status === 404,
      detail: `code=${env.code} ${env.message}`,
    });
  }

  // (b) A repository BOTH hold composes only the peer's own edges when asked in the peer.
  if (shared.length > 0) {
    const from = shared[0];
    const peerRelations = [];
    for (let offset = 0; ; offset += 500) {
      const page = await post("/workspace/relations/search", {
        workspace_id: peer,
        limit: 500,
        offset,
      });
      peerRelations.push(...page.relations);
      if (page.relations.length < 500) break;
    }
    const peerRelationIds = new Set(peerRelations.map((r) => r.relationId));
    const ourRelationIds = new Set(relations.map((r) => r.relationId));

    const peerPaths = await post("/workspace/relations/paths", {
      workspace_id: peer,
      from_repository_id: from,
      max_hops: 3,
      max_paths: 200,
    });
    const usedIds = peerPaths.paths.flatMap((p) => p.edges.flatMap((e) => e.relationIds ?? [e.relationId]));
    const leaked = usedIds.filter((id) => !peerRelationIds.has(id));
    const borrowed = usedIds.filter((id) => ourRelationIds.has(id));

    isolation.checks.push({
      name: `${peer} composes only its own relations for a repository both workspaces hold`,
      passed: leaked.length === 0 && borrowed.length === 0,
      detail: `${usedIds.length} relation ids used, ${leaked.length} not in ${peer}, ${borrowed.length} belonging to ${WS}`,
    });

    // (c) The same repository reaches a DIFFERENT set in each Workspace, so the two
    //     answers are genuinely independent rather than coincidentally equal.
    const ourPaths = await post("/workspace/relations/paths", {
      workspace_id: WS,
      from_repository_id: from,
      max_hops: 3,
      max_paths: 200,
    });
    const peerTargets = new Set(peerPaths.paths.map((p) => p.target.repositoryId));
    const ourTargets = new Set(ourPaths.paths.map((p) => p.target.repositoryId));
    isolation.checks.push({
      name: `${peer} and ${WS} answer differently for the same repository`,
      passed: peerPaths.paths.length !== ourPaths.paths.length || peerTargets.size !== ourTargets.size,
      detail: `${peer}: ${peerPaths.paths.length} paths / ${peerTargets.size} targets; ${WS}: ${ourPaths.paths.length} paths / ${ourTargets.size} targets`,
    });

    // (d) Path ids are workspace-scoped: an identical chain in two Workspaces is two
    //     different answers and must not share an id.
    const ourById = new Map(
      ourPaths.paths.map((p) => [
        p.edges.map((e) => `${e.source.repositoryId}>${e.target.repositoryId}:${e.relationType}`).join(" -> "),
        p.pathId,
      ]),
    );
    const collisions = peerPaths.paths.filter((p) => {
      const chain = p.edges
        .map((e) => `${e.source.repositoryId}>${e.target.repositoryId}:${e.relationType}`)
        .join(" -> ");
      return ourById.has(chain) && ourById.get(chain) === p.pathId;
    });
    isolation.checks.push({
      name: `an identical chain gets a different path id in ${peer} than in ${WS}`,
      passed: collisions.length === 0,
      detail: `${collisions.length} shared ids`,
    });

    isolation.shared_repository_id = from;
    isolation.peer_workspace_id = peer;
  }
}

{
  const { status, env } = await call(
    "/workspace/relations/paths",
    { workspace_id: WS, from_repository_id: repoIds[0], max_hops: 3 },
    { serviceId: "another-tenant" },
  );
  isolation.checks.push({
    name: "another tenant cannot compose paths in this workspace",
    passed: status === 404,
    detail: `code=${env.code} ${env.message}`,
  });
}
{
  const { status, env } = await call("/workspace/relations/paths", {
    workspace_id: WS,
    from_repository_id: "repo-00000000",
    max_hops: 3,
  });
  isolation.checks.push({
    name: "a repository of no workspace at all is refused as an endpoint",
    passed: status === 404,
    detail: `code=${env.code} ${env.message}`,
  });
}
isolation.passed = isolation.checks.every((c) => c.passed);
report.workspace_isolation = isolation;
report.workspace_isolation_passed = isolation.passed;

// ── 7. The Agent path ──
const toolsList = await post("/tools/list", { knowledge_id: WS });
const pathTool = toolsList.tools.find((t) => t.name === "find_cross_repository_paths");
const agent = {
  tools_listed: toolsList.tools.map((t) => t.name),
  path_tool_present: Boolean(pathTool),
  description_disclaims_impact: Boolean(pathTool && /影响面/.test(pathTool.description)),
  description_states_incompleteness: Boolean(pathTool && /0\.338/.test(pathTool.description)),
  calls: {},
};

for (const [label, params] of Object.entries({
  "two hop": { from_repository_id: repoIds[0], max_hops: 2 },
  "three hop": { from_repository_id: repoIds[0], max_hops: 3 },
  "package only": { from_repository_id: repoIds[0], max_hops: 3, relation_types: ["package_dependency"] },
  "static only": { from_repository_id: repoIds[0], max_hops: 3, semantics: ["static_dependency"] },
})) {
  const data = await post("/tools/call", {
    knowledge_id: WS,
    tool_name: "find_cross_repository_paths",
    params,
  });
  agent.calls[label] = {
    found: data.found,
    paths: data.paths.length,
    semantics: [...new Set(data.paths.map((p) => p.semantic))],
    scopes: [...new Set(data.paths.flatMap((p) => p.edges.map((e) => e.scope)))],
    incomplete_static_graph: data.coverage.incomplete_static_graph,
    // Operator-only fields must never appear on the Agent surface.
    debug_leaked: data.stats.rejected_compositions !== undefined,
  };
}
agent.no_debug_leak = Object.values(agent.calls).every((c) => !c.debug_leaked);
agent.scope_ok = Object.values(agent.calls).every(
  (c) => c.scopes.length === 0 || (c.scopes.length === 1 && c.scopes[0] === "workspace"),
);
report.agent_tools = agent;

// ── 8. Sample paths, kept in the artifact so a person can read them ──
const sample = await findPaths({ from_repository_id: repoIds[0], max_hops: 3, max_paths: 5 });
report.sample_paths = sample.paths.map((p) => ({
  path_id: p.pathId,
  from: nameById.get(p.source.repositoryId),
  to: nameById.get(p.target.repositoryId),
  hops: p.hops,
  semantic: p.semantic,
  granularity: p.granularity,
  confidence: p.confidence,
  confidence_basis: p.confidenceBasis,
  warnings: p.warnings,
  joins: p.joins.map((j) => ({ rule: j.rule, link: j.linkStrength, factor: j.confidenceFactor })),
  explanation: p.explanation,
  evidence_count: p.evidenceCount,
}));

report.problems = {
  evidence: evidenceProblems.slice(0, 20),
  evidence_count: evidenceProblems.length,
  cycles: cycleProblems.slice(0, 20),
  cycles_count: cycleProblems.length,
  granularity: granularityProblems.slice(0, 20),
  granularity_count: granularityProblems.length,
  coverage: coverageProblems.slice(0, 20),
  coverage_count: coverageProblems.length,
};

writeFileSync(outputPath, `${JSON.stringify(report, null, 2)}\n`);

const m = report.path_metrics.overall;
console.log("");
console.log("── Phase 2C live path composition ───────────────────────────────────────");
console.log(`workspace=${WS} repositories=${report.workspace_repository_count} relations=${report.workspace_relation_count} edges=${report.candidate_edge_count}`);
console.log(`queries=${report.queries_run} paths=${report.paths_returned} no-path answers=${report.no_path_answers}`);
console.log("");
// An unmeasurable metric prints as "n/a", never as a number, so the console says exactly
// what the artifact says.
const num = (v) => (v === null || v === undefined ? "  n/a" : v.toFixed(3));
const line = (name, s) =>
  `${name.padEnd(20)} P=${num(s.precision)} R=${num(s.recall)} F1=${num(s.f1)} TP=${s.tp} FP=${s.fp} FN=${s.fn}` +
  (s.measurable ? "" : "  (NOT MEASURABLE on this dataset)");
console.log(line("overall", m));
for (const semantic of ["static_dependency", "graph_connectivity", "request_flow"]) {
  console.log(line(semantic, report.path_metrics[semantic]));
}
console.log("");
console.log(`false semantic upgrades : ${m.false_semantic_upgrades}`);
console.log(`evidence problems       : ${report.problems.evidence_count}`);
console.log(`cycle problems          : ${report.problems.cycles_count}`);
console.log(`granularity problems    : ${report.problems.granularity_count}`);
console.log(`coverage problems       : ${report.problems.coverage_count}`);
console.log(`no-path semantics       : ${report.no_path_semantics_correct ? "correct" : "WRONG"}`);
console.log(`workspace isolation     : ${report.workspace_isolation_passed ? "passed" : "FAILED"}`);
console.log(`agent tool              : present=${agent.path_tool_present} scope_ok=${agent.scope_ok} no_debug_leak=${agent.no_debug_leak}`);
console.log(`hop bound               : asked 99 → ${report.hop_bound.enforced}, longest ${report.hop_bound.longest_returned}, cycles skipped ${report.hop_bound.cycles_skipped}`);
console.log(`live graph has a cycle  : ${report.live_graph_has_cycle} (if false, cycle handling is validated on the authored fixture)`);
console.log(`worked examples         : 2-hop ${report.hop_examples["2_hop"] ? "yes" : "none"}, 3-hop ${report.hop_examples["3_hop"] ? "yes" : "none"}`);
console.log(`traversal               : mean ${report.traversal.mean_latency_ms.toFixed(1)}ms, max ${report.traversal.max_latency_ms}ms, mean ${report.traversal.mean_expanded_edges.toFixed(1)} edges expanded`);
console.log("─────────────────────────────────────────────────────────────────────────");
console.log(`written to ${outputPath}`);
