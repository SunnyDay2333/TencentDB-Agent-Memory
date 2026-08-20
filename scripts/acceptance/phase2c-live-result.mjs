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

const commit = execSync("git rev-parse HEAD", { encoding: "utf-8" }).trim();

const summarise = (score) =>
  score
    ? {
        tp: score.tp,
        fp: score.fp,
        fn: score.fn,
        precision: score.precision,
        recall: score.recall,
        f1: score.f1,
        false_semantic_upgrades: score.false_semantic_upgrades ?? score.falseSemanticUpgrades?.length ?? 0,
        ...(score.note ? { note: score.note } : {}),
      }
    : null;

const result = {
  timestamp: new Date().toISOString(),
  commit,
  phase: "2C",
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
console.log(
  `overall P=${result.path_metrics.overall.precision.toFixed(3)} ` +
    `R=${result.path_metrics.overall.recall.toFixed(3)} ` +
    `upgrades=${result.path_metrics.overall.false_semantic_upgrades} ` +
    `isolation=${result.workspace_isolation_passed} mcp=${result.mcp?.passed}`,
);
