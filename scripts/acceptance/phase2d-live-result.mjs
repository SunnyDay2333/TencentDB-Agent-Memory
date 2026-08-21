/**
 * Collapse the Phase 2D runs into one machine-readable result.
 *
 * Same contract as `phase2c-live-result.mjs`, including the two rules that round taught us:
 *
 *   1. **An empty dataset is not a perfect measured result.** Every ratio is re-derived
 *      here from the counts it is published beside, and a category with no instance is
 *      written as `measurable: false` with `null` ratios and a `reason` — never as 1.
 *   2. **Name the commits separately.** `code_commit`, `validated_source_commit` and
 *      `artifact_commit: null`, instead of one ambiguous `commit` that leaves a reader
 *      unsure which tree to build.
 *
 * It invents nothing. Every field is copied from a run that happened, and a section whose
 * input file is missing is written as `null` rather than as a zero.
 *
 * Usage:
 *   EVAL=/tmp/p2d-eval.json AUTHORED=/tmp/p2d-authored.json \
 *     P2C=/tmp/p2d-regression-p2c.json P2B=/tmp/p2d-regression-p2b.json \
 *     P2A=/tmp/p2d-regression-p2a.json P1=/tmp/p2d-regression-p1.json \
 *     OUT=scripts/acceptance/phase2d-live-result.json \
 *     node scripts/acceptance/phase2d-live-result.mjs
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";

const read = (path) => (path && existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : null);

const evaluation = read(process.env.EVAL || "/tmp/p2d-eval.json");
const authored = read(process.env.AUTHORED || "/tmp/p2d-authored.json");
const p2c = read(process.env.P2C || "/tmp/p2d-regression-p2c.json");
const p2b = read(process.env.P2B || "/tmp/p2d-regression-p2b.json");
const p2a = read(process.env.P2A || "/tmp/p2d-regression-p2a.json");
const p1 = read(process.env.P1 || "/tmp/p2d-regression-p1.json");
const outputPath = process.env.OUT || "scripts/acceptance/phase2d-live-result.json";

if (!evaluation) throw new Error("the live evaluation report is required — run phase2d-live-eval.mjs first");

const git = (cmd) => execSync(`git ${cmd}`, { encoding: "utf-8" }).trim();

/**
 * Three commits, each named for what it is. See `phase2c-live-result.mjs` for why one
 * unqualified `commit` was not enough.
 */
const validatedSourceCommit = process.env.VALIDATED_SOURCE_COMMIT || git("rev-parse HEAD");
const codeCommit =
  process.env.CODE_COMMIT ||
  git(
    "log -1 --format=%H -- MemoryKnowledge/src/relations/impact " +
      "':(exclude)MemoryKnowledge/src/relations/impact/*test*' " +
      "':(exclude)MemoryKnowledge/src/relations/impact/__fixtures__'",
  ) ||
  validatedSourceCommit;
const provenance = {
  code_commit: codeCommit,
  code_commit_subject: codeCommit ? git(`log -1 --format=%s ${codeCommit}`) : null,
  validated_source_commit: validatedSourceCommit,
  validated_source_subject: git(`log -1 --format=%s ${validatedSourceCommit}`),
  artifact_commit: null,
  artifact_commit_note:
    "unknowable at write time — this file is generated before the commit that contains it; see PHASE_2D_DELIVERY_REPORT.md §22",
  branch: process.env.BRANCH || git("rev-parse --abbrev-ref HEAD"),
  production_code_clean:
    git("status --porcelain -- MemoryKnowledge/src MemoryPanel/src MemoryCore MemoryProxy")
      .split("\n")
      .filter((l) => l.trim() && !/\.test\.ts$|__fixtures__/.test(l)).length === 0,
};

/** Where the numbers were produced. Passed in, so this script keeps no docker dependency. */
const deployment = {
  hub_image: process.env.HUB_IMAGE ?? null,
  hub_image_id: process.env.HUB_IMAGE_ID ?? null,
  hub_image_architecture: process.env.HUB_IMAGE_ARCH ?? null,
  built_from_source: process.env.HUB_IMAGE_BUILT_FROM_SOURCE === "1",
  hot_patched: process.env.HUB_HOT_PATCHED === "1",
  note: process.env.HUB_IMAGE_NOTE ?? null,
};

/**
 * Copy a score through, re-deriving every ratio from the counts it is published beside.
 *
 * Derived rather than trusted: a ratio a reader can check against the TP / FP / FN printed
 * next to it is worth more than one this file took on faith, and a stale upstream number
 * cannot survive into the artifact.
 */
const summarise = (score, fallbackReason) => {
  if (!score) return null;
  const tp = score.tp ?? 0;
  const fp = score.fp ?? 0;
  const fn = score.fn ?? 0;
  const measurable = tp + fp + fn > 0;
  const precision = tp + fp === 0 ? null : tp / (tp + fp);
  const recall = tp + fn === 0 ? null : tp / (tp + fn);
  const f1 =
    precision === null || recall === null
      ? null
      : precision + recall === 0
        ? 0
        : (2 * precision * recall) / (precision + recall);
  return {
    measurable,
    tp,
    fp,
    fn,
    precision,
    recall,
    f1,
    /**
     * The number this phase is judged on. A false impact is a person changing code that did
     * not need changing — unlike a missing one, it is actively expensive, so it is counted
     * separately rather than left inside `fp`.
     */
    false_impacts: score.false_impacts?.length ?? score.falseImpacts?.length ?? fp,
    false_safe: score.false_safe?.length ?? score.falseSafe?.length ?? fn,
    level_upgrades: score.levelUpgrades?.length ?? 0,
    ...(measurable
      ? {}
      : { reason: score.reason ?? fallbackReason ?? "No ground-truth instances of this category exist in this dataset." }),
    ...(score.measured_instead_in ? { measured_instead_in: score.measured_instead_in } : {}),
  };
};

const result = {
  timestamp: new Date().toISOString(),
  phase: "2D",
  provenance,
  deployment,
  workspace_id: evaluation.workspace_id,
  knowledge_base_url: evaluation.knowledge_base_url,

  workspace_repository_count: evaluation.workspace_repository_count,
  workspace_relation_count: evaluation.workspace_relation_count,
  relations_by_type: evaluation.relations_by_type,

  /**
   * Live impact metrics, scored against package manifests fetched from GitHub at the
   * indexed commit — NOT against the service's own answers, and not against a stored
   * expectation. The oracle is outside the Hub entirely.
   */
  impact_metrics: {
    overall: summarise(evaluation.impact_metrics.overall),
    direct: summarise(evaluation.impact_metrics.direct),
    transitive: summarise(evaluation.impact_metrics.transitive),
    potential: summarise(evaluation.impact_metrics.potential),
    http_impact: summarise(evaluation.impact_metrics.http_impact),
    oracle: evaluation.impact_metrics.oracle,
    queries_run: evaluation.impact_metrics.queries_run,
    max_hops: evaluation.impact_metrics.max_hops,
  },

  ground_truth: evaluation.ground_truth,

  /**
   * The authored acceptance suite, which is where every level and every change type IS
   * measurable: the live Express workspace holds no `http_call` relation and, being
   * CommonJS, no symbol-resolved import at all.
   */
  authored_metrics: authored
    ? {
        repositories: authored.repositories,
        relations: authored.relations,
        scenarios: authored.scenarios,
        empty_scenarios: authored.empty_scenarios,
        declared_impacts: authored.declared_impacts,
        overall: summarise(authored.overall),
        direct: summarise(authored.by_level.direct),
        transitive: summarise(authored.by_level.transitive),
        potential: summarise(authored.by_level.potential),
      }
    : null,

  /**
   * The live dataset cannot exercise symbol-level impact positively — see
   * `symbol_level_import_count`. What it CAN do is prove the negative, which is the
   * property the phase exists to protect.
   */
  symbol_level: {
    live_symbol_resolved_imports: evaluation.symbol_level_import_count,
    positive_measurable: (evaluation.symbol_level_import_count ?? 0) > 0,
    reason:
      "The live Express estate is CommonJS, so no import_dependency relation resolves to a " +
      "single exported symbol. Symbol-level impact is therefore measured positively on the " +
      "authored fixture, and negatively here.",
    negative_checks: evaluation.symbol_change_negative_checks,
    negative_passed: evaluation.symbol_change_negative_passed,
    never_travels_a_package_edge: evaluation.symbol_change_never_uses_package_edge,
  },

  direction: {
    passed: evaluation.direction_passed,
    checks: evaluation.direction_checks,
    step_direction_problems: evaluation.problems.direction_count,
  },

  workspace_isolation_passed: evaluation.workspace_isolation_passed,
  workspace_isolation: evaluation.workspace_isolation,

  refusals_passed: evaluation.refusals_passed,
  refusals: evaluation.refusals,

  no_impact_semantics_correct: evaluation.no_impact_semantics_correct,
  no_impact_case: evaluation.no_impact_case,
  no_safe_field_anywhere: evaluation.no_safe_field_anywhere,

  integrity: {
    confidence_problems: evaluation.problems.confidence_count,
    evidence_problems: evaluation.problems.evidence_count,
    explanation_problems: evaluation.problems.explanation_count,
    coverage_problems: evaluation.problems.coverage_count,
    direction_problems: evaluation.problems.direction_count,
    details: evaluation.problems,
  },

  bounds: evaluation.bounds,
  hop_bound: evaluation.hop_bound,
  traversal: evaluation.traversal,
  agent_tools: evaluation.agent_tools,
  queries: evaluation.queries,

  regression: {
    phase_2c_live: p2c
      ? {
          overall: summarise(p2c.path_metrics?.overall),
          static_dependency: summarise(p2c.path_metrics?.static_dependency),
          queries_run: p2c.queries_run,
          paths_returned: p2c.paths_returned,
          workspace_isolation_passed: p2c.workspace_isolation_passed,
        }
      : null,
    phase_2b_live: p2b
      ? {
          passed: p2b.passed,
          checks_passed: p2b.checks.filter((c) => c.passed).length,
          checks_total: p2b.checks.length,
        }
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
const overall = result.impact_metrics.overall;
console.log(
  `live overall P=${num(overall.precision)} R=${num(overall.recall)} ` +
    `false_impacts=${overall.false_impacts} false_safe=${overall.false_safe} ` +
    `direction=${result.direction.passed} isolation=${result.workspace_isolation_passed}`,
);
const unmeasurable = ["overall", "direct", "transitive", "potential", "http_impact"].filter(
  (k) => result.impact_metrics[k] && !result.impact_metrics[k].measurable,
);
console.log(
  unmeasurable.length === 0
    ? "every impact level had live ground truth"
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
