/**
 * Phase 2B acceptance — twelve repositories, real CodeGraph indexes, declared ground truth.
 *
 * Every repository in `multi-repo-system.ts` is written to disk and indexed by the
 * production `indexProject`. The Workspace, the Repositories, the bindings, the store,
 * the resolvers and the manager are all production code. Nothing is mocked.
 *
 * What it measures, rather than smoke-tests:
 *   - edge-level Precision / Recall / F1 against `GROUND_TRUTH`;
 *   - the same, per relation type;
 *   - the false-positive rate, which is the number that matters most for a relation
 *     graph — a missing edge is a gap, a wrong edge is a lie;
 *   - every `NEGATIVE_CASE`, individually.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { indexProject, type CodeGraphInstance } from "../engines/code/index.js";
import { createHarness, makeCodeGraph, SERVICE_A, TEAM_A, type TestHarness } from "../store/__fixtures__/workspace.js";
import { SqliteWorkspaceRelationStore } from "./store/relation-store.js";
import { CrossRepositoryRelationManager } from "./relation-manager.js";
import { WorkspaceRelationSearchService } from "./relation-search.js";
import {
  GROUND_TRUTH,
  NEGATIVE_CASES,
  REPOSITORIES,
  scoreEdges,
  type GroundTruthType,
} from "./__fixtures__/multi-repo-system.js";

const INDEX_TIMEOUT_MS = 300_000;

interface Built {
  harness: TestHarness;
  workspaceId: string;
  manager: CrossRepositoryRelationManager;
  search: WorkspaceRelationSearchService;
  store: SqliteWorkspaceRelationStore;
  /** repository id → fixture key, for scoring against ground truth. */
  keyByRepositoryId: Map<string, string>;
  repositoryIdByKey: Map<string, string>;
  instances: CodeGraphInstance[];
  root: string;
}

let built: Built;

async function build(): Promise<Built> {
  const root = mkdtempSync(join(tmpdir(), "p2b-acceptance-"));
  const harness = createHarness();
  const { row: workspace } = harness.service.createWorkspace({
    service_id: SERVICE_A,
    team_id: TEAM_A,
    name: "Phase 2B acceptance",
  });

  const instances: CodeGraphInstance[] = [];
  const instanceByGraphId = new Map<string, CodeGraphInstance>();
  const keyByRepositoryId = new Map<string, string>();
  const repositoryIdByKey = new Map<string, string>();

  for (const spec of REPOSITORIES) {
    const dir = join(root, spec.key);
    for (const [rel, body] of Object.entries(spec.files)) {
      const path = join(dir, rel);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, body);
    }

    const instance = await indexProject(dir);
    instances.push(instance);

    const { row: repository } = harness.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: spec.key,
      description: spec.description,
      tags: spec.tags,
    });
    const cgRow = makeCodeGraph(harness.assetStore, SERVICE_A, TEAM_A, spec.key);
    harness.service.bindAsset(SERVICE_A, repository.repository_id, "code_graph", cgRow.code_graph_id);
    harness.service.bindRepository(SERVICE_A, workspace.workspace_id, repository.repository_id);

    instanceByGraphId.set(cgRow.code_graph_id, instance);
    keyByRepositoryId.set(repository.repository_id, spec.key);
    repositoryIdByKey.set(spec.key, repository.repository_id);
  }

  const store = new SqliteWorkspaceRelationStore(
    harness.db,
    (serviceId, workspaceId) =>
      harness.workspaceStore.getWorkspaceById(serviceId, workspaceId)?.team_id ?? null,
  );

  const manager = new CrossRepositoryRelationManager({
    workspaceService: harness.service,
    assetStore: harness.assetStore,
    relationStore: store,
    loadCodeGraph: async (row) => instanceByGraphId.get(row.code_graph_id) ?? null,
  });

  const search = new WorkspaceRelationSearchService({
    workspaceService: harness.service,
    relationStore: store,
  });

  return {
    harness,
    workspaceId: workspace.workspace_id,
    manager,
    search,
    store,
    keyByRepositoryId,
    repositoryIdByKey,
    instances,
    root,
  };
}

beforeAll(async () => {
  built = await build();
}, INDEX_TIMEOUT_MS);

afterAll(() => {
  for (const instance of built?.instances ?? []) {
    try {
      instance.cg.close?.();
    } catch {
      /* best effort */
    }
  }
  if (built?.root) rmSync(built.root, { recursive: true, force: true });
});

/** Verified relations as `(sourceKey, targetKey, type)` triples. */
function predictedEdges(relations: Array<{ source: { repositoryId: string }; target: { repositoryId: string }; type: string }>) {
  return relations.map((r) => ({
    source: built.keyByRepositoryId.get(r.source.repositoryId) ?? r.source.repositoryId,
    target: built.keyByRepositoryId.get(r.target.repositoryId) ?? r.target.repositoryId,
    type: r.type,
  }));
}

describe("Phase 2B — cross-repository relations over real CodeGraph indexes", () => {
  it(
    "discovers the declared relations and no others",
    async () => {
      const outcome = await built.manager.rebuild({
        serviceId: SERVICE_A,
        workspaceId: built.workspaceId,
      });
      expect(outcome.kind).toBe("ok");
      if (outcome.kind !== "ok") return;

      const { relations, stats } = outcome.response;
      const predicted = predictedEdges(relations);
      const overall = scoreEdges(predicted, GROUND_TRUTH);

      const lines: string[] = [];
      lines.push("");
      lines.push("── Phase 2B relation discovery ──────────────────────────────────");
      lines.push(
        `repositories=${stats.workspace_repository_count} covered=${stats.covered_repository_count} ` +
          `graphs=${stats.code_graph_binding_count} manifests=${stats.manifest_count} ` +
          `symbols=${stats.exported_symbol_count} routes=${stats.route_count} ` +
          `clientCalls=${stats.http_client_call_count}`,
      );
      lines.push(
        `candidates=${stats.candidate_count} verified=${stats.verified_count} ` +
          `rejected=${stats.rejected_count} partial=${stats.partial}`,
      );
      lines.push("");
      lines.push("type                 candidates  verified  rejected");
      for (const [type, s] of Object.entries(stats.by_type)) {
        lines.push(
          `${type.padEnd(20)} ${String(s.candidates).padStart(10)} ${String(s.verified).padStart(9)} ${String(s.rejected).padStart(9)}`,
        );
      }
      lines.push("");
      lines.push("edge-level scoring (source, target, type)");
      lines.push(
        `overall              P=${overall.precision.toFixed(3)} R=${overall.recall.toFixed(3)} F1=${overall.f1.toFixed(3)} ` +
          `TP=${overall.truePositives} FP=${overall.falsePositives} FN=${overall.falseNegatives}`,
      );

      const types: GroundTruthType[] = ["package_dependency", "import_dependency", "http_call"];
      for (const type of types) {
        const perType = scoreEdges(
          predicted.filter((p) => p.type === type),
          GROUND_TRUTH.filter((t) => t.type === type),
        );
        lines.push(
          `${type.padEnd(20)} P=${perType.precision.toFixed(3)} R=${perType.recall.toFixed(3)} F1=${perType.f1.toFixed(3)} ` +
            `TP=${perType.truePositives} FP=${perType.falsePositives} FN=${perType.falseNegatives}`,
        );
        if (perType.missing.length) lines.push(`  missing:  ${perType.missing.join(", ")}`);
        if (perType.spurious.length) lines.push(`  spurious: ${perType.spurious.join(", ")}`);
      }
      lines.push("─────────────────────────────────────────────────────────────────");
      console.log(lines.join("\n"));

      // A spurious edge is a lie the service tells an Agent. Zero, not "few".
      expect(overall.spurious).toEqual([]);
      expect(overall.precision).toBe(1);
      // Recall is allowed to be imperfect — a missed edge is a gap, not a falsehood —
      // but a regression below this floor means a resolver stopped working.
      expect(overall.recall).toBeGreaterThanOrEqual(0.9);
      expect(stats.partial).toBe(false);
    },
    INDEX_TIMEOUT_MS,
  );

  it("produces at least two relation types, one of them package or import", async () => {
    const outcome = await built.manager.rebuild({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
    });
    if (outcome.kind !== "ok") throw new Error("rebuild failed");
    const types = new Set(outcome.response.relations.map((r) => r.type));
    expect(types.size).toBeGreaterThanOrEqual(2);
    expect(types.has("package_dependency") || types.has("import_dependency")).toBe(true);
  });

  it("attaches real source evidence to every relation", async () => {
    const outcome = await built.manager.rebuild({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
    });
    if (outcome.kind !== "ok") throw new Error("rebuild failed");

    for (const relation of outcome.response.relations) {
      expect(relation.evidence.length).toBeGreaterThan(0);
      for (const evidence of relation.evidence) {
        expect(evidence.file).toBeTruthy();
        expect(evidence.snippet).toBeTruthy();
        // Evidence must attribute to one of the relation's own repositories.
        expect([relation.source.repositoryId, relation.target.repositoryId]).toContain(
          evidence.repositoryId,
        );
      }
      // Confidence must be reproducible from the listed signals.
      const sum = relation.signals.reduce((acc, s) => acc + s.weight, 0);
      expect(relation.confidence).toBeCloseTo(Math.round(Math.min(1, sum) * 100) / 100, 5);
      expect(relation.source.repositoryId).not.toBe(relation.target.repositoryId);
    }
  });

  describe("negative cases — pairs that look related and are not", () => {
    it.each(NEGATIVE_CASES)("$name → no relation", async ({ source, target, trap }) => {
      const outcome = await built.manager.rebuild({
        serviceId: SERVICE_A,
        workspaceId: built.workspaceId,
      });
      if (outcome.kind !== "ok") throw new Error("rebuild failed");

      const sourceId = built.repositoryIdByKey.get(source)!;
      const targetId = built.repositoryIdByKey.get(target)!;
      const offending = outcome.response.relations.filter(
        (r) => r.source.repositoryId === sourceId && r.target.repositoryId === targetId,
      );
      expect(
        offending.map((r) => `${r.type} (${r.resolver}, confidence ${r.confidence})`),
        `trap: ${trap}`,
      ).toEqual([]);
    });
  });

  it("is idempotent — a second rebuild changes nothing but timestamps", async () => {
    const first = await built.manager.rebuild({ serviceId: SERVICE_A, workspaceId: built.workspaceId });
    const second = await built.manager.rebuild({ serviceId: SERVICE_A, workspaceId: built.workspaceId });
    if (first.kind !== "ok" || second.kind !== "ok") throw new Error("rebuild failed");

    const firstIds = first.response.relations.map((r) => r.relationId).sort();
    const secondIds = second.response.relations.map((r) => r.relationId).sort();
    expect(secondIds).toEqual(firstIds);
    // Nothing became stale: the workspace did not change between the two runs.
    expect(second.response.stats.stale_marked_count).toBe(0);

    // And the store holds exactly one row per relation, not two.
    const stored = built.store.listIds(SERVICE_A, built.workspaceId);
    expect(stored.length).toBe(firstIds.length);
  });

  it("returns relation evidence with workspace scope and re-readable locations", async () => {
    await built.manager.rebuild({ serviceId: SERVICE_A, workspaceId: built.workspaceId });
    const outcome = built.search.search({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      limit: 200,
    });
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") return;

    expect(outcome.response.results.length).toBeGreaterThan(0);
    for (const item of outcome.response.results) {
      expect(item.source_type).toBe("cross_repository_relation");
      expect(item.metadata.scope).toBe("workspace");
      expect(item.location).toContain("→");
      expect(item.snippet).toBeTruthy();
      // Not an LLM ordering — the score is the relation's own confidence.
      expect(item.ranking_source).toBe("fallback");
      expect(item.rerank_score).toBeNull();
    }
  });

  it("filters by repository, symbol and relation type", async () => {
    await built.manager.rebuild({ serviceId: SERVICE_A, workspaceId: built.workspaceId });
    const gatewayId = built.repositoryIdByKey.get("gateway")!;

    const byRepository = built.search.search({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      repositoryId: gatewayId,
      limit: 200,
    });
    if (byRepository.kind !== "ok") throw new Error("search failed");
    expect(byRepository.response.relations.length).toBeGreaterThan(0);
    for (const relation of byRepository.response.relations) {
      expect([relation.source.repositoryId, relation.target.repositoryId]).toContain(gatewayId);
    }

    const byType = built.search.search({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      relationTypes: ["package_dependency"],
      limit: 200,
    });
    if (byType.kind !== "ok") throw new Error("search failed");
    expect(byType.response.relations.length).toBeGreaterThan(0);
    expect(byType.response.relations.every((r) => r.type === "package_dependency")).toBe(true);

    const bySymbol = built.search.search({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      symbol: "verifyToken",
      limit: 200,
    });
    if (bySymbol.kind !== "ok") throw new Error("search failed");
    expect(bySymbol.response.relations.length).toBeGreaterThan(0);
    for (const relation of bySymbol.response.relations) {
      expect([relation.source.symbol, relation.target.symbol]).toContain("verifyToken");
    }
  });

  it("builds a workspace graph of crossing edges only", async () => {
    await built.manager.rebuild({ serviceId: SERVICE_A, workspaceId: built.workspaceId });
    const outcome = built.search.graph({ serviceId: SERVICE_A, workspaceId: built.workspaceId });
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") return;

    for (const edge of outcome.graph.edges) {
      expect(edge.source_repository_id).not.toBe(edge.target_repository_id);
    }
    // The four repositories designed to be unconnected must show up as isolated.
    const isolatedKeys = outcome.graph.isolated_repository_ids
      .map((id) => built.keyByRepositoryId.get(id))
      .sort();
    console.log(`\nisolated repositories: ${isolatedKeys.join(", ")}\n`);
    expect(isolatedKeys).toContain("legacy-parser");
    expect(isolatedKeys).toContain("report-parser");
    expect(isolatedKeys).toContain("analytics-service");
    expect(isolatedKeys).toContain("standalone-cli");
    expect(isolatedKeys).toContain("mirror-service");
  });
});
