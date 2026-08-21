/**
 * Phase 2D acceptance — 19 repositories, a declared relation graph, and declared
 * change→impact ground truth.
 *
 * The Workspace, the Repositories, the bindings, the relation store and the impact service
 * are all production code. The relations are authored rather than discovered, and that is
 * the point: Phase 2B measured whether the resolvers find the right EDGES, Phase 2C whether
 * chains of them get the right MEANING. What this measures is whether a TYPED CHANGE
 * travels the right edges — a question that has nothing to do with discovery and everything
 * to do with the propagation matrix.
 *
 * What it measures rather than smoke-tests:
 *   - impact Precision / Recall / F1 against exhaustive per-scenario ground truth;
 *   - the same, per level (`direct` / `transitive` / `potential`);
 *   - FALSE IMPACTS — a repository told it is affected when it is not. This is the number
 *     the phase is judged on: a false impact is a person changing code that did not need
 *     changing, and unlike a missing one it is actively expensive;
 *   - LEVEL UPGRADES — the right repository at a stronger level than the evidence allows.
 *     The direct analogue of Phase 2C's false semantic upgrade;
 *   - the direction trap, the internal-file case, the runtime boundary and cycles.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { writeFileSync } from "node:fs";

import {
  createHarness,
  SERVICE_A,
  TEAM_A,
  type TestHarness,
} from "../../store/__fixtures__/workspace.js";
import { SqliteWorkspaceRelationStore } from "../store/relation-store.js";
import { relationId } from "../relation-id.js";
import { WorkspaceImpactAnalysisService } from "./impact-service.js";
import type { ImpactLevel } from "./types.js";
import {
  FIXTURE_REPOSITORIES,
  FIXTURE_RELATIONS,
  IMPACT_SCENARIOS,
  buildFixtureRelations,
  scoreImpacts,
  accumulateImpactScore,
  finaliseImpactScore,
  emptyImpactScore,
  type ImpactScenario,
  type ImpactScore,
} from "./__fixtures__/impact-system.js";

interface Built {
  harness: TestHarness;
  workspaceId: string;
  service: WorkspaceImpactAnalysisService;
  store: SqliteWorkspaceRelationStore;
  idByKey: Map<string, string>;
  keyById: Map<string, string>;
}

let built: Built;

function build(): Built {
  const harness = createHarness();
  const store = new SqliteWorkspaceRelationStore(
    harness.db,
    (serviceId, wsId) => harness.workspaceStore.getWorkspaceById(serviceId, wsId)?.team_id ?? null,
  );
  const { row: workspace } = harness.service.createWorkspace({
    service_id: SERVICE_A,
    team_id: TEAM_A,
    name: "Phase 2D acceptance",
  });

  const idByKey = new Map<string, string>();
  const keyById = new Map<string, string>();
  for (const key of FIXTURE_REPOSITORIES) {
    const { row } = harness.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: key,
    });
    idByKey.set(key, row.repository_id);
    keyById.set(row.repository_id, key);
    harness.service.bindRepository(SERVICE_A, workspace.workspace_id, row.repository_id);
  }

  const relations = buildFixtureRelations({
    workspaceId: workspace.workspace_id,
    repositoryIdByKey: idByKey,
    // The production id function, so the layer runs on ids the real pipeline mints.
    relationIdFor: (r) => relationId({ workspaceId: workspace.workspace_id, ...r }),
  });
  store.upsertMany(SERVICE_A, relations);

  const service = new WorkspaceImpactAnalysisService({
    workspaceService: harness.service,
    relationStore: store,
  });

  return { harness, workspaceId: workspace.workspace_id, service, store, idByKey, keyById };
}

/** Run one scenario through the production service and reduce to scored identities. */
function run(scenario: ImpactScenario): Array<{ repository: string; level: ImpactLevel }> {
  const { repository, ...change } = scenario.change;
  const outcome = built.service.analyze({
    serviceId: SERVICE_A,
    change: {
      ...change,
      workspaceId: built.workspaceId,
      repositoryId: built.idByKey.get(repository)!,
    },
    ...(scenario.maxHops !== undefined ? { maxHops: scenario.maxHops } : {}),
  });
  if (outcome.kind !== "ok") throw new Error(`scenario "${scenario.name}" failed: ${outcome.kind}`);
  return outcome.response.impacts.map((i) => ({
    repository: built.keyById.get(i.impactedRepositoryId)!,
    level: i.level,
  }));
}

function fullResults(scenario: ImpactScenario) {
  const { repository, ...change } = scenario.change;
  const outcome = built.service.analyze({
    serviceId: SERVICE_A,
    change: {
      ...change,
      workspaceId: built.workspaceId,
      repositoryId: built.idByKey.get(repository)!,
    },
    ...(scenario.maxHops !== undefined ? { maxHops: scenario.maxHops } : {}),
  });
  if (outcome.kind !== "ok") throw new Error(outcome.kind);
  return outcome.response;
}

beforeAll(() => {
  built = build();
});

describe("Phase 2D acceptance — the dataset", () => {
  it("holds at least ten repositories and every shape the phase must handle", () => {
    expect(FIXTURE_REPOSITORIES.length).toBeGreaterThanOrEqual(10);
    const types = new Set(FIXTURE_RELATIONS.map((r) => r.type));
    expect([...types].sort()).toEqual(["http_call", "import_dependency", "package_dependency"]);
    // Ground truth is exhaustive per scenario, so it must contain the empty answers too —
    // and enough of them that a permissive engine cannot pass by being right about the
    // positives.
    const empty = IMPACT_SCENARIOS.filter((s) => s.expected.length === 0);
    expect(empty.length).toBeGreaterThanOrEqual(6);
    expect(IMPACT_SCENARIOS.length).toBeGreaterThanOrEqual(15);
    // Every level is exercised by ground truth, or the per-level metrics below are vacuous.
    const levels = new Set(IMPACT_SCENARIOS.flatMap((s) => s.expected.map((e) => e.level)));
    expect([...levels].sort()).toEqual(["direct", "potential", "transitive"]);
  });

  it("stored every declared relation, workspace-scoped", () => {
    const counts = built.store.countByType(SERVICE_A, built.workspaceId);
    expect(counts.total).toBe(FIXTURE_RELATIONS.length);
  });
});

describe("Phase 2D acceptance — impact metrics", () => {
  it("scores Precision / Recall / F1 overall and per level", () => {
    const overall = emptyImpactScore();
    const byLevel: Record<string, ImpactScore> = {
      direct: emptyImpactScore(),
      transitive: emptyImpactScore(),
      potential: emptyImpactScore(),
    };

    for (const scenario of IMPACT_SCENARIOS) {
      const predicted = run(scenario);
      accumulateImpactScore(overall, scoreImpacts(scenario.expected, predicted));

      for (const level of Object.keys(byLevel) as ImpactLevel[]) {
        accumulateImpactScore(
          byLevel[level],
          scoreImpacts(
            scenario.expected.filter((e) => e.level === level),
            predicted.filter((p) => p.level === level),
          ),
        );
      }
    }

    finaliseImpactScore(overall);
    for (const score of Object.values(byLevel)) finaliseImpactScore(score);

    // Printed rather than only asserted: the delivery report quotes these numbers, and a
    // number nobody can reproduce from a test run is not a measurement.
    const num = (v: number | null) => (v === null ? "  n/a" : v.toFixed(3));
    const line = (name: string, s: ImpactScore) =>
      `${name.padEnd(12)} P=${num(s.precision)} R=${num(s.recall)} F1=${num(s.f1)} TP=${s.tp} FP=${s.fp} FN=${s.fn}` +
      (s.measurable ? "" : "  (NOT MEASURABLE on this dataset)");
    console.log(`\n${line("overall", overall)}`);
    for (const [level, score] of Object.entries(byLevel)) console.log(line(level, score));
    console.log(`false impacts   : ${overall.falseImpacts.length}`);
    console.log(`false safe      : ${overall.falseSafe.length}`);
    console.log(`level upgrades  : ${overall.levelUpgrades.length}`);

    if (process.env.PHASE2D_METRICS_OUT) {
      writeFileSync(
        process.env.PHASE2D_METRICS_OUT,
        `${JSON.stringify(
          {
            repositories: FIXTURE_REPOSITORIES.length,
            relations: FIXTURE_RELATIONS.length,
            scenarios: IMPACT_SCENARIOS.length,
            empty_scenarios: IMPACT_SCENARIOS.filter((s) => s.expected.length === 0).length,
            declared_impacts: IMPACT_SCENARIOS.reduce((n, s) => n + s.expected.length, 0),
            overall,
            by_level: byLevel,
          },
          null,
          2,
        )}\n`,
      );
    }

    // A false impact is a person changing code that did not need changing; a false safe is
    // a gap. Both fail, and the upgrade count is asserted separately so a regression there
    // can never be read as ordinary noise.
    expect(overall.levelUpgrades).toEqual([]);
    expect(overall.falseImpacts).toEqual([]);
    expect(overall.falseSafe).toEqual([]);
    expect(overall.measurable).toBe(true);
    expect(overall.precision).toBe(1);
    expect(overall.recall).toBe(1);

    // Every level really was measured — otherwise the per-level table above is three rows
    // of nothing and the phase has no evidence for two of its three claims.
    for (const [level, score] of Object.entries(byLevel)) {
      expect(score.measurable, `${level} has no ground truth in this dataset`).toBe(true);
      expect(score.precision, `${level} precision`).not.toBeNull();
      expect(score.recall, `${level} recall`).not.toBeNull();
    }

    const declared = IMPACT_SCENARIOS.reduce((n, s) => n + s.expected.length, 0);
    expect(overall.tp).toBe(declared);
    expect(declared).toBeGreaterThanOrEqual(20);
  });

  it("returns the declared granularity and hop count for every expected impact", () => {
    for (const scenario of IMPACT_SCENARIOS) {
      const response = fullResults(scenario);
      for (const expected of scenario.expected) {
        const match = response.impacts.find(
          (i) => built.keyById.get(i.impactedRepositoryId) === expected.repository,
        );
        expect(match, `${scenario.name}: ${expected.repository}`).toBeDefined();
        expect(match!.level, `${scenario.name} level`).toBe(expected.level);
        if (expected.granularity !== undefined) {
          expect(match!.granularity, `${scenario.name} granularity`).toBe(expected.granularity);
        }
        if (expected.hops !== undefined) {
          expect(match!.hops, `${scenario.name} hops`).toBe(expected.hops);
        }
      }
    }
  });
});

describe("Phase 2D acceptance — every scenario, individually", () => {
  it.each(IMPACT_SCENARIOS.map((s) => [s.name, s] as const))("%s", (_name, scenario) => {
    const predicted = run(scenario);
    const score = scoreImpacts(scenario.expected, predicted);
    expect(score.falseImpacts, scenario.rationale).toEqual([]);
    expect(score.falseSafe, scenario.rationale).toEqual([]);
  });
});

describe("Phase 2D acceptance — reachable is not affected", () => {
  it("never answers a symbol question from a package edge", () => {
    // reporting depends on auth-sdk by package AND imports `sign`. Removing `verify` must
    // not reach it, even though a package edge connects them.
    const scenario = IMPACT_SCENARIOS.find((s) => s.change.symbol === "verify" && s.change.changeType === "symbol_removed")!;
    const predicted = run(scenario);
    expect(predicted.map((p) => p.repository)).not.toContain("reporting");
  });

  it("propagates against the stored arrow, never along it", () => {
    // svc-a -> svc-b -> svc-c. A change in svc-b reaches svc-a, never svc-c.
    const response = fullResults(
      IMPACT_SCENARIOS.find((s) => s.name.includes("svc-b"))!,
    );
    const reached = response.impacts.map((i) => built.keyById.get(i.impactedRepositoryId));
    expect(reached).toContain("svc-a");
    expect(reached).not.toContain("svc-c");
  });

  it("stops at the runtime boundary rather than composing through it", () => {
    const response = fullResults(
      IMPACT_SCENARIOS.find((s) => s.name.includes("runtime boundary"))!,
    );
    const reached = response.impacts.map((i) => built.keyById.get(i.impactedRepositoryId));
    expect(reached).toEqual(["cart-sdk"]);
    expect(reached).not.toContain("shop-web");
  });

  it("never returns a repository twice on one chain", () => {
    const response = fullResults(IMPACT_SCENARIOS.find((s) => s.name.includes("cycle"))!);
    for (const impact of response.impacts) {
      const visited = [
        impact.steps[0].from.repositoryId,
        ...impact.steps.map((s) => s.to.repositoryId),
      ];
      expect(new Set(visited).size, `${impact.impactId} revisits a repository`).toBe(visited.length);
    }
  });

  it("does not let a potential first hop extend into a chain", () => {
    // telemetry's namespace import is `potential`. Nothing may propagate through it, even
    // though telemetry has its own dependencies in principle.
    const response = fullResults(
      IMPACT_SCENARIOS.find((s) => s.change.symbol === "rotate")!,
    );
    expect(response.impacts.every((i) => i.hops === 1)).toBe(true);
    expect(response.impacts.every((i) => i.level === "potential")).toBe(true);
  });
});

describe("Phase 2D acceptance — evidence and confidence", () => {
  it("gives every step quotable evidence from the traversed relation", () => {
    for (const scenario of IMPACT_SCENARIOS) {
      for (const impact of fullResults(scenario).impacts) {
        expect(impact.evidenceCount).toBeGreaterThan(0);
        for (const step of impact.steps) {
          expect(step.evidence.length, `${scenario.name}: ${step.relationId}`).toBeGreaterThan(0);
          for (const evidence of step.evidence) {
            expect(evidence.kind).toBeTruthy();
            expect(evidence.repositoryId).toBeTruthy();
          }
          // The relation is re-fetchable by id, so a consumer can check the claim.
          expect(built.store.getById(SERVICE_A, step.relationId)).not.toBeNull();
        }
      }
    }
  });

  it("publishes a confidence its own basis reproduces, and never raises it with hops", () => {
    for (const scenario of IMPACT_SCENARIOS) {
      for (const impact of fullResults(scenario).impacts) {
        const b = impact.confidenceBasis;
        const recomputed =
          Math.round(
            b.minEdgeConfidence *
              b.ruleConfidence *
              b.changeSpecificity *
              Math.pow(b.hopPenalty, b.hops - 1) *
              100,
          ) / 100;
        expect(impact.confidence, `${scenario.name}: ${impact.impactId}`).toBeCloseTo(recomputed, 10);
        expect(impact.confidence).toBeLessThanOrEqual(b.minEdgeConfidence + 1e-9);

        // Monotonic along the chain: a later hop is never more confident than an earlier one.
        for (let i = 1; i < impact.steps.length; i += 1) {
          expect(impact.steps[i].confidence).toBeLessThanOrEqual(
            impact.steps[i - 1].confidence + 1e-9,
          );
        }
      }
    }
  });

  it("explains every impact deterministically, ending in a conclusion that states the level", () => {
    for (const scenario of IMPACT_SCENARIOS) {
      for (const impact of fullResults(scenario).impacts) {
        // One opening sentence, one per step, one conclusion.
        expect(impact.explanation.length).toBe(impact.steps.length + 2);
        const conclusion = impact.explanation[impact.explanation.length - 1];
        if (impact.level === "direct") expect(conclusion).toContain("directly affected");
        if (impact.level === "transitive") {
          expect(conclusion).toContain("transitively affected");
          expect(conclusion).toContain("does NOT establish");
        }
        if (impact.level === "potential") expect(conclusion).toContain("potentially affected");
      }
    }
  });

  it("marks every composed impact as repository-granular and use-unproven", () => {
    for (const scenario of IMPACT_SCENARIOS) {
      for (const impact of fullResults(scenario).impacts) {
        if (impact.hops > 1) {
          expect(impact.granularity).toBe("repository");
          expect(impact.warnings).toContain("repository_granularity");
          expect(impact.warnings).toContain("transitive_use_unproven");
        }
      }
    }
  });
});

describe("Phase 2D acceptance — coverage and no-impact semantics", () => {
  it("carries coverage on every response, found or not", () => {
    for (const scenario of IMPACT_SCENARIOS) {
      const response = fullResults(scenario);
      expect(response.coverage.incomplete_static_graph).toBe(true);
      expect(response.coverage.no_impact_meaning).toMatch(/not evidence that the change is safe/i);
      expect(response.coverage.relation_coverage.http_call).toBe("partial");
      expect(response.coverage.analysis_limits.length).toBeGreaterThan(3);
      for (const impact of response.impacts) expect(impact.incompleteStaticGraph).toBe(true);
    }
  });

  it("has no way to say a change is safe", () => {
    // Structural, not stylistic. The word must not be expressible anywhere in a response
    // except inside the sentence that denies it.
    for (const scenario of IMPACT_SCENARIOS.filter((s) => s.expected.length === 0)) {
      const response = fullResults(scenario);
      expect(response.found).toBe(false);
      expect(response.impacts).toEqual([]);
      const json = JSON.stringify(response);
      // No field may carry a safety verdict, under any spelling.
      expect(json).not.toContain('"safe"');
      expect(json).not.toContain('"unaffected"');
      expect(json).not.toContain('"impacted":false');
      expect(json).not.toContain('"is_safe"');
      expect(json).not.toContain('"no_impact":true');

      // The word may appear ONLY inside the coverage block, and only in a sentence that
      // denies safety. Counting occurrences would be brittle — the point is that every
      // one of them is a denial, not that there is exactly one.
      const mentions = [
        response.coverage.no_impact_meaning,
        ...response.coverage.analysis_limits,
        ...response.coverage.notes,
      ].filter((sentence) => /\bsafe(ty)?\b/i.test(sentence));
      expect(mentions.length).toBeGreaterThan(0);
      for (const sentence of mentions) {
        expect(sentence, "a mention of safety that is not a denial").toMatch(
          /not evidence that the change is safe|never a safety claim|no 'safe' verdict/i,
        );
      }
      const outsideCoverage = JSON.stringify({ ...response, coverage: undefined });
      expect(outsideCoverage).not.toMatch(/\bsafe\b/i);
    }
  });

  it("summarises per level without the caller walking the array", () => {
    const response = fullResults(
      IMPACT_SCENARIOS.find((s) => s.name.includes("logging-sdk package API"))!,
    );
    expect(response.summary.total).toBe(response.impacts.length);
    expect(response.summary.direct + response.summary.transitive + response.summary.potential).toBe(
      response.impacts.length,
    );
    expect(response.summary.repositories).toBe(response.impacts.length);
  });
});
