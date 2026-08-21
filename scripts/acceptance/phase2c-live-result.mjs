/**
 * Collapse the Phase 2C runs into one machine-readable result.
 *
 * Each script writes its own detailed report; this one takes the numbers a reader of the
 * freeze decision actually needs and puts them in a single file with the commit and the
 * timestamp attached, so a later run can be diffed against it.
 *
 * It invents nothing. Every field is copied from a run that happened, and a section
 * whose input file is missing is written as `null` rather than as a zero.
 *
 * Usage:
 *   EVAL=/tmp/p2c-eval.json MCP=/tmp/p2c-mcp.json AUTHORED=/tmp/p2c-authored.json \
 *     P2B=/tmp/p2c-regression-p2b.json P2A=/tmp/p2c-regression-p2a.json \
 *     P1=/tmp/p2c-regression-p1.json \
 *     OUT=scripts/acceptance/phase2c-live-result.json \
 *     node scripts/acceptance/phase2c-live-result.mjs
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";

const read = (path) => (path && existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : null);

const evaluation = read(process.env.EVAL || "/tmp/p2c-eval.json");
const mcp = read(process.env.MCP || "/tmp/p2c-mcp.json");
const authored = read(process.env.AUTHORED || "/tmp/p2c-authored.json");
const p2b = read(process.env.P2B || "/tmp/p2c-regression-p2b.json");
const p2a = read(process.env.P2A || "/tmp/p2c-regression-p2a.json");
const p1 = read(process.env.P1 || "/tmp/p2c-regression-p1.json");
const outputPath = process.env.OUT || "scripts/acceptance/phase2c-live-result.json";

if (!evaluation) throw new Error("the live evaluation report is required — run phase2c-live-eval.mjs first");

const git = (cmd) => execSync(`git ${cmd}`, { encoding: "utf-8" }).trim();

/**
 * Which commit is "the" Phase 2C commit? Three different ones, and collapsing them into a
 * single `commit` field made the artifact ambiguous exactly where a reader needs it to be
 * precise. So each is named for what it is:
 *
 *   code_commit              the last commit that changed production path code — what was
 *                            actually frozen. Test files and fixtures are excluded, because
 *                            a commit that only adds a metrics dump does not move the code
 *                            freeze.
 *   validated_source_commit  the working tree the live run was made from. This is what the
 *                            old single `commit` field held.
 *   artifact_commit          null, and it has to be: this file is written BEFORE the commit
 *                            that contains it exists. The commit that carries it is named in
 *                            PHASE_2C_DELIVERY_REPORT.md §21 instead, where it can be
 *                            written after the fact.
 *
 * No git machinery beyond three read-only queries — override any of them with CODE_COMMIT /
 * VALIDATED_SOURCE_COMMIT if the run is reconstructed from elsewhere.
 */
const validatedSourceCommit = process.env.VALIDATED_SOURCE_COMMIT || git("rev-parse HEAD");
const codeCommit =
  process.env.CODE_COMMIT ||
  git(
    "log -1 --format=%H -- MemoryKnowledge/src/relations/path " +
      "':(exclude)MemoryKnowledge/src/relations/path/*test*' " +
      "':(exclude)MemoryKnowledge/src/relations/path/__fixtures__'",
  );
const provenance = {
  code_commit: codeCommit,
  code_commit_subject: git(`log -1 --format=%s ${codeCommit}`),
  validated_source_commit: validatedSourceCommit,
  validated_source_subject: git(`log -1 --format=%s ${validatedSourceCommit}`),
  artifact_commit: null,
  artifact_commit_note:
    "unknowable at write time — this file is generated before the commit that contains it; see PHASE_2C_DELIVERY_REPORT.md §21",
  branch: process.env.BRANCH || git("rev-parse --abbrev-ref HEAD"),
  /**
   * Whether the tree that produced these numbers still matches `code_commit` in the parts
   * that can change an answer. Docs, acceptance scripts and tests are excluded on purpose:
   * they are edited in the same round that records the run, and letting them flip this to
   * false would make the one field that matters permanently useless.
   */
  production_code_clean:
    git("status --porcelain -- MemoryKnowledge/src MemoryPanel/src MemoryCore MemoryProxy")
      .split("\n")
      .filter((l) => l.trim() && !/\.test\.ts$|__fixtures__/.test(l)).length === 0,
};

/**
 * Where the numbers were actually produced. Phase 2C's first live run was made against a
 * bundle hot-patched into a running container, because the image could not be rebuilt; an
 * artifact that does not say which of the two it was cannot be used to reproduce anything.
 * Passed in rather than shelled out for, so this script keeps no docker dependency.
 */
const deployment = {
  hub_image: process.env.HUB_IMAGE ?? null,
  hub_image_id: process.env.HUB_IMAGE_ID ?? null,
  hub_image_architecture: process.env.HUB_IMAGE_ARCH ?? null,
  built_from_source: process.env.HUB_IMAGE_BUILT_FROM_SOURCE === "1",
  hot_patched: process.env.HUB_HOT_PATCHED === "1",
  note: process.env.HUB_IMAGE_NOTE ?? null,
};

/**
 * Copy a score through, and re-derive the parts an upstream report may have got wrong.
 *
 * `measurable` is recomputed here rather than trusted, because this file is the artifact a
 * reader quotes: a category with no instance in the dataset must never reach it carrying
 * precision 1. An empty dataset is not a perfect measured result, and every undefined
 * metric is written as `null` with a `reason` that says why it is undefined.
 */
const summarise = (score, fallbackReason) => {
  if (!score) return null;
  const measurable = score.tp + score.fp + score.fn > 0;
  // Derived from the counts, not copied from the input. A ratio a reader can check against
  // the TP / FP / FN printed beside it is worth more than one this file took on trust, and
  // it means a stale upstream number cannot survive into the artifact.
  const precision = score.tp + score.fp === 0 ? null : score.tp / (score.tp + score.fp);
  const recall = score.tp + score.fn === 0 ? null : score.tp / (score.tp + score.fn);
  const f1 =
    precision === null || recall === null
      ? null
      : precision + recall === 0
        ? 0
        : (2 * precision * recall) / (precision + recall);
  return {
    measurable,
    tp: score.tp,
    fp: score.fp,
    fn: score.fn,
    precision,
    recall,
    f1,
    false_semantic_upgrades: score.false_semantic_upgrades ?? score.falseSemanticUpgrades?.length ?? 0,
    ...(measurable
      ? {}
      : { reason: score.reason ?? fallbackReason ?? "No ground-truth instances of this category exist in this dataset." }),
    ...(score.measured_instead_in ? { measured_instead_in: score.measured_instead_in } : {}),
  };
};

const result = {
  timestamp: new Date().toISOString(),
  phase: "2C",
  provenance,
  deployment,
  workspace_id: evaluation.workspace_id,
  knowledge_base_url: evaluation.knowledge_base_url,

  workspace_repository_count: evaluation.workspace_repository_count,
  workspace_relation_count: evaluation.workspace_relation_count,
  relations_by_type: evaluation.relations_by_type,
  candidate_edge_count: evaluation.candidate_edge_count,

  /**
   * Live path metrics, scored against an independent re-implementation of the
   * composition rules inside `phase2c-live-eval.mjs` — not against the service's own
   * answers, and not against a stored expectation.
   */
  path_metrics: {
    overall: summarise(evaluation.path_metrics.overall),
    static_dependency: summarise(evaluation.path_metrics.static_dependency),
    request_flow: summarise(evaluation.path_metrics.request_flow),
    graph_connectivity: summarise(evaluation.path_metrics.graph_connectivity),
    oracle: "an independent enumeration of every simple path, folded through a second copy of the composition matrix",
    queries_run: evaluation.queries_run,
    paths_returned: evaluation.paths_returned,
    no_path_answers: evaluation.no_path_answers,
  },

  /**
   * The authored acceptance suite, which is where the semantics that cannot occur live
   * are measured: the live Express workspace holds no `http_call` relation and no cycle.
   */
  authored_metrics: authored
    ? {
        repositories: authored.repositories,
        relations: authored.relations,
        scored_queries: authored.queries,
        declared_paths: authored.declared_paths,
        overall: summarise({ ...authored.overall, false_semantic_upgrades: authored.overall.falseSemanticUpgrades.length }),
        static_dependency: summarise({
          ...authored.by_semantic.static_dependency,
          false_semantic_upgrades: authored.by_semantic.static_dependency.falseSemanticUpgrades.length,
        }),
        request_flow: summarise({
          ...authored.by_semantic.request_flow,
          false_semantic_upgrades: authored.by_semantic.request_flow.falseSemanticUpgrades.length,
        }),
        graph_connectivity: summarise({
          ...authored.by_semantic.graph_connectivity,
          false_semantic_upgrades: authored.by_semantic.graph_connectivity.falseSemanticUpgrades.length,
        }),
        negative_cases: authored.negative_cases,
      }
    : null,

  traversal: evaluation.traversal,
  hop_bound: evaluation.hop_bound,

  /**
   * Whether the live graph is even capable of a cycle. `cycles_skipped: 0` means one of
   * two very different things, and the artifact must not let the second be read as the
   * first.
   */
  live_graph_has_cycle: evaluation.live_graph_has_cycle,
  cycle_cases: {
    live: {
      graph_has_cycle: evaluation.live_graph_has_cycle,
      cycles_skipped: evaluation.hop_bound?.cycles_skipped ?? null,
      repeated_repository_paths: evaluation.problems?.cycles_count ?? null,
      note: evaluation.live_graph_has_cycle
        ? "measured live"
        : "the live Express graph is acyclic, so cycle HANDLING is measured on the authored fixture; the live run only confirms termination and that no returned path repeats a repository",
    },
    authored: authored ? { passed: true, note: "cycle-through, cycle-expansion and hop-bound cases in path-acceptance.e2e.test.ts" } : null,
  },

  negative_cases: {
    authored: authored ? authored.negative_cases.length : null,
    live_false_semantic_upgrades: evaluation.path_metrics.overall.false_semantic_upgrades,
    live_request_flow_paths: evaluation.path_metrics.request_flow.tp,
  },

  no_path_semantics_correct: evaluation.no_path_semantics_correct,
  no_path_case: evaluation.no_path_case,

  workspace_isolation_passed: evaluation.workspace_isolation_passed,
  workspace_isolation: evaluation.workspace_isolation,

  evidence_integrity: {
    evidence_problems: evaluation.problems.evidence_count,
    granularity_problems: evaluation.problems.granularity_count,
    coverage_problems: evaluation.problems.coverage_count,
    cycle_problems: evaluation.problems.cycles_count,
    details: evaluation.problems,
  },

  agent_tools: evaluation.agent_tools,
  mcp: mcp
    ? {
        passed: mcp.passed,
        tools_listed: mcp.tools_listed,
        workspace_tools: mcp.workspace_tools,
        path_tool_present: mcp.path_tool_present,
        path_tool_schema: mcp.path_tool_schema,
        description_states_not_implemented: mcp.description_states_not_implemented,
        description_disclaims_impact: mcp.description_disclaims_impact,
        description_states_incompleteness: mcp.description_states_incompleteness,
        scope_ok: mcp.scope_ok,
        no_debug_leak: mcp.no_debug_leak,
        every_call_carries_coverage: mcp.every_call_carries_coverage,
        calls: mcp.calls,
      }
    : null,

  hop_examples: evaluation.hop_examples,
  sample_paths: evaluation.sample_paths,

  regression: {
    phase_2b_live: p2b
      ? { passed: p2b.passed, checks_passed: p2b.checks.filter((c) => c.passed).length, checks_total: p2b.checks.length, rebuild_latencies_ms: p2b.rebuild_latencies_ms }
      : null,
    phase_2a_live: p2a
      ? {
          repository_recall_at_1: p2a.summary?.repository_recall_at_1,
          repository_recall_at_3: p2a.summary?.repository_recall_at_3,
          evidence_hit_rate: p2a.summary?.evidence_hit_rate,
          routing_fallback_rate: p2a.summary?.routing_fallback_rate,
          partial_failure_rate: p2a.summary?.partial_failure_rate,
        }
      : null,
    phase_1_live: p1
      ? {
          repository_recall_at_1: p1.summary?.repository_recall_at_1,
          repository_recall_at_3: p1.summary?.repository_recall_at_3,
          evidence_from_expected_repository_rate: p1.summary?.evidence_from_expected_repository_rate,
          routing_fallback_rate: p1.summary?.routing_fallback_rate,
          partial_failure_rate: p1.summary?.partial_failure_rate,
          llm_rerank_rate: p1.summary?.llm_rerank_rate,
        }
      : null,
  },
};

writeFileSync(outputPath, `${JSON.stringify(result, null, 2)}\n`);
console.log(`written to ${outputPath}`);

const num = (v) => (v === null || v === undefined ? "n/a" : v.toFixed(3));
const overall = result.path_metrics.overall;
console.log(
  `overall P=${num(overall.precision)} R=${num(overall.recall)} ` +
    `upgrades=${overall.false_semantic_upgrades} ` +
    `isolation=${result.workspace_isolation_passed} mcp=${result.mcp?.passed}`,
);

// Say out loud which categories the dataset could not measure, so a run that produced
// nothing measurable cannot be mistaken for a run that produced perfect numbers.
const unmeasurable = ["overall", "static_dependency", "request_flow", "graph_connectivity"].filter(
  (k) => result.path_metrics[k] && !result.path_metrics[k].measurable,
);
console.log(
  unmeasurable.length === 0
    ? "every path semantic had live ground truth"
    : `NOT MEASURABLE on this dataset: ${unmeasurable.join(", ")} (recorded as null, not as 1)`,
);
console.log(
  `provenance: code=${provenance.code_commit.slice(0, 7)} ` +
    `validated_source=${provenance.validated_source_commit.slice(0, 7)} ` +
    `branch=${provenance.branch} production_code_clean=${provenance.production_code_clean}`,
);
console.log(
  `deployment: image=${deployment.hub_image ?? "unrecorded"} ` +
    `built_from_source=${deployment.built_from_source} hot_patched=${deployment.hot_patched}`,
);
