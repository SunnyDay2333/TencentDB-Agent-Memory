/**
 * Collapse the Phase 2B.5 live runs into one machine-readable result.
 *
 * The four scripts each write their own detailed report; this one takes the numbers a
 * reader of the freeze decision actually needs and puts them in a single file with the
 * commit and the timestamp attached, so a later run can be diffed against it.
 *
 * It invents nothing. Every field is copied from a run that happened, and a section
 * whose input file is missing is written as `null` rather than as a zero.
 *
 * Usage:
 *   EVAL=/tmp/p2b-eval.json LIFECYCLE=/tmp/p2b-lifecycle.json PERF=/tmp/p2b-perf.json \
 *     ROUTES=/tmp/p2b-routes.json GT=/tmp/p2b-package-gt.json \
 *     OUT=scripts/acceptance/phase2b-live-result.json \
 *     node scripts/acceptance/phase2b-live-result.mjs
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";

const read = (path) => (path && existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : null);

const evaluation = read(process.env.EVAL || "/tmp/p2b-eval.json");
const lifecycle = read(process.env.LIFECYCLE || "/tmp/p2b-lifecycle.json");
const performance = read(process.env.PERF || "/tmp/p2b-perf.json");
const routes = read(process.env.ROUTES || "/tmp/p2b-routes.json");
const groundTruth = read(process.env.GT || "/tmp/p2b-package-gt.json");
const outputPath = process.env.OUT || "scripts/acceptance/phase2b-live-result.json";

if (!evaluation) throw new Error("the evaluation report is required — run phase2b-live-eval.mjs first");

const commit = execSync("git rev-parse HEAD", { encoding: "utf-8" }).trim();

const result = {
  timestamp: new Date().toISOString(),
  commit,
  phase: "2B.5",
  workspace_id: evaluation.workspace_id,
  knowledge_base_url: evaluation.knowledge_base_url,

  workspace_repository_count: evaluation.repository_count,
  repository_count: evaluation.repository_count,
  // Candidates proposed by discovery vs relations that survived verification. The gap is
  // where the required-signal gate did its work.
  discovered_relation_count: evaluation.rebuild_stats?.candidate_count ?? null,
  verified_relation_count: evaluation.rebuild_stats?.verified_count ?? null,
  rejected_relation_count: evaluation.rebuild_stats?.rejected_count ?? null,
  relation_count: evaluation.relation_count,
  relations_by_type: evaluation.by_type,
  index_sizes: evaluation.rebuild_stats
    ? {
        manifests: evaluation.rebuild_stats.manifest_count,
        exported_symbols: evaluation.rebuild_stats.exported_symbol_count,
        routes: evaluation.rebuild_stats.route_count,
        route_mounts: evaluation.rebuild_stats.route_mount_count,
        route_mounts_followed: evaluation.rebuild_stats.route_mount_resolved_count,
        routes_prefixed: evaluation.rebuild_stats.route_prefixed_count,
        routes_dropped_unmounted: evaluation.rebuild_stats.route_unmounted_count,
        http_client_calls: evaluation.rebuild_stats.http_client_call_count,
        files_scanned: evaluation.rebuild_stats.scanned_file_count,
      }
    : null,

  package_metrics: evaluation.package_metrics
    ? {
        ground_truth: "package.json fetched from raw.githubusercontent.com at the indexed commit",
        ground_truth_edges: groundTruth?.edge_count ?? evaluation.package_metrics.expected,
        tp: evaluation.package_metrics.tp,
        fp: evaluation.package_metrics.fp,
        fn: evaluation.package_metrics.fn,
        precision: evaluation.package_metrics.precision,
        recall: evaluation.package_metrics.recall,
        f1: evaluation.package_metrics.f1,
        missing: evaluation.package_metrics.missing,
        unexpected: evaluation.package_metrics.unexpected,
      }
    : null,

  import_manual_validation: evaluation.import_manual_validation
    ? {
        total: evaluation.import_manual_validation.total,
        sampled: evaluation.import_manual_validation.sampled,
        verified: evaluation.import_manual_validation.verified,
        false_positive: evaluation.import_manual_validation.false_positive,
      }
    : null,

  http_manual_validation: evaluation.http_manual_validation
    ? {
        total: evaluation.http_manual_validation.total,
        sampled: evaluation.http_manual_validation.sampled,
        verified: evaluation.http_manual_validation.verified,
        false_positive: evaluation.http_manual_validation.false_positive,
        // Endpoints a real service serves that this layer cannot see. Measured by the
        // route survey, not guessed: see `route_survey` below.
        known_false_negative: routes
          ? (routes.stats.route_unmounted_count ?? 0) + (routes.engine_invisible_routes ?? 0)
          : null,
        known_false_negative_basis: routes
          ? "endpoints of four real Express applications this layer cannot reach: " +
            `${routes.engine_invisible_routes} invisible to the engine, ` +
            `${routes.stats.route_unmounted_count ?? 0} on routers with no readable mount`
          : null,
      }
    : null,

  provenance: evaluation.provenance
    ? {
        evidence_checked: evaluation.provenance.checked,
        matched_real_source: evaluation.provenance.ok,
        unverifiable: evaluation.provenance.unverifiable,
        mismatched: evaluation.provenance.bad.length,
        mismatches: evaluation.provenance.bad,
      }
    : null,

  rebuild: evaluation.rebuild,

  negative_case_pass_rate:
    evaluation.negative_cases_total > 0
      ? evaluation.negative_cases_passed / evaluation.negative_cases_total
      : null,
  negative_cases_passed: evaluation.negative_cases_passed,
  negative_cases_total: evaluation.negative_cases_total,
  negative_cases: evaluation.negative_cases,
  negative_workspace: evaluation.negative_workspace ?? null,

  agent_tools: evaluation.agent_tools,
  graph: evaluation.graph,

  lifecycle: lifecycle
    ? {
        checks_passed: lifecycle.passed,
        checks_total: lifecycle.total,
        isolation: lifecycle.isolation,
        membership: lifecycle.membership,
        refresh: lifecycle.refresh,
        partial_failure: lifecycle.partial_failure,
        checks: lifecycle.checks,
      }
    : null,

  performance: performance
    ? { rows: performance.rows, per_repository_growth: performance.per_repository_growth }
    : null,

  route_survey: routes
    ? {
        workspace_id: routes.workspace_id,
        repositories: routes.repositories,
        routes_indexed: routes.stats.route_count,
        mounts_seen: routes.stats.route_mount_count,
        mounts_followed: routes.stats.route_mount_resolved_count,
        routes_with_composed_prefix: routes.stats.route_prefixed_count,
        routes_dropped_unmounted: routes.stats.route_unmounted_count,
        mount_follow_rate: routes.mount_follow_rate,
        endpoints_served: routes.endpoints_served,
        endpoints_engine_visible: routes.endpoints_engine_visible,
        endpoints_correct: routes.endpoints_correct,
        route_precision: routes.route_precision,
        route_recall: routes.route_recall,
        endpoint_ground_truth: routes.endpoint_ground_truth,
      }
    : null,

  evidence_integrity_problems: evaluation.evidence_integrity?.problems ?? [],
  failures_summary: evaluation.failures_summary ?? [],
};

writeFileSync(outputPath, JSON.stringify(result, null, 2));
console.log(`wrote ${outputPath}`);
console.log(
  `package P=${result.package_metrics?.precision?.toFixed(3)} R=${result.package_metrics?.recall?.toFixed(3)} ` +
    `F1=${result.package_metrics?.f1?.toFixed(3)}  ` +
    `negatives ${result.negative_cases_passed}/${result.negative_cases_total}  ` +
    `lifecycle ${result.lifecycle?.checks_passed ?? "—"}/${result.lifecycle?.checks_total ?? "—"}  ` +
    `idempotent=${result.rebuild?.idempotent}`,
);
