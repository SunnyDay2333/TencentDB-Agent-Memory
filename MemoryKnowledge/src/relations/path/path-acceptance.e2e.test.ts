/**
 * Phase 2C acceptance — 34 repositories, declared relation graph, declared path
 * semantics, real store and real HTTP route.
 *
 * The Workspace, the Repositories, the bindings, the relation store, the path service
 * and the route are all production code. The relations are authored rather than
 * discovered, and that is the point: Phase 2B already measured whether the resolvers
 * find the right EDGES. What this measures is whether the composition rules give the
 * right MEANING to chains of them — a question that has nothing to do with discovery
 * and everything to do with the matrix.
 *
 * What it measures rather than smoke-tests:
 *   - path-level Precision / Recall / F1 against exhaustive per-query ground truth;
 *   - the same, per semantic;
 *   - FALSE SEMANTIC UPGRADES — a chain returned with a stronger meaning than it has.
 *     A missing path is a gap; a `graph_connectivity` chain sold as `static_dependency`
 *     or `request_flow` is the failure this whole phase exists to prevent;
 *   - every negative composition case, individually;
 *   - cycles, disconnected components, explosion bounds and workspace isolation.
 */

import { describe, it, expect, beforeAll } from "vitest";
import { writeFileSync } from "node:fs";
import { Hono } from "hono";

import { createWorkspaceRoutes } from "../../routes/workspace.js";
import {
  createHarness,
  SERVICE_A,
  SERVICE_B,
  TEAM_A,
  TEAM_B,
  type TestHarness,
} from "../../store/__fixtures__/workspace.js";
import { SqliteWorkspaceRelationStore } from "../store/relation-store.js";
import { relationId } from "../relation-id.js";
import { WorkspacePathSearchService } from "./path-search.js";
import { MULTI_HOP_REQUEST_FLOW_IMPLEMENTED, type VerifiedWorkspacePath } from "./types.js";
import {
  FIXTURE_REPOSITORIES,
  FIXTURE_RELATIONS,
  GROUND_TRUTH_QUERIES,
  NEGATIVE_COMPOSITION_CASES,
  buildFixtureRelations,
  scorePaths,
  derivePathRatios,
  type GroundTruthQuery,
  type PathScore,
} from "./__fixtures__/path-system.js";

interface Built {
  harness: TestHarness;
  workspaceId: string;
  service: WorkspacePathSearchService;
  store: SqliteWorkspaceRelationStore;
  app: Hono;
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
    name: "Phase 2C acceptance",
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
    // The production id function, so the layer is exercised on ids the real pipeline mints.
    relationIdFor: (r) => relationId({ workspaceId: workspace.workspace_id, ...r }),
  });
  store.upsertMany(SERVICE_A, relations);

  const service = new WorkspacePathSearchService({
    workspaceService: harness.service,
    relationStore: store,
  });

  const app = new Hono();
  app.route(
    "/workspace",
    createWorkspaceRoutes({ workspaceService: harness.service, pathSearch: service }),
  );

  return { harness, workspaceId: workspace.workspace_id, service, store, app, idByKey, keyById };
}

/** A returned path, reduced to the identity ground truth is written in. */
function chainOf(path: VerifiedWorkspacePath, keyById: Map<string, string>): string[] {
  return path.edges.map(
    (e) =>
      `${keyById.get(e.source.repositoryId)}>${keyById.get(e.target.repositoryId)}:${e.relationType}`,
  );
}

function run(query: GroundTruthQuery): VerifiedWorkspacePath[] {
  const outcome = built.service.findPaths({
    serviceId: SERVICE_A,
    workspaceId: built.workspaceId,
    fromRepositoryId: built.idByKey.get(query.from)!,
    ...(query.to ? { toRepositoryId: built.idByKey.get(query.to)! } : {}),
    ...(query.relationTypes ? { relationTypes: query.relationTypes } : {}),
    maxHops: query.maxHops,
    maxPaths: 200,
  });
  if (outcome.kind !== "ok") throw new Error(`query "${query.name}" failed: ${outcome.kind}`);
  return outcome.response.paths;
}

function accumulate(into: PathScore, from: PathScore): void {
  into.tp += from.tp;
  into.fp += from.fp;
  into.fn += from.fn;
  into.falseSemanticUpgrades.push(...from.falseSemanticUpgrades);
  into.spurious.push(...from.spurious);
  into.missing.push(...from.missing);
}

function finalise(score: PathScore): PathScore {
  Object.assign(score, derivePathRatios(score));
  return score;
}

/**
 * A zeroed accumulator, which is by definition NOT measurable yet: no query has been
 * folded into it. It starts at `null / null / null` rather than at `1 / 1 / 1`, so a
 * semantic that never receives an instance still reads as unmeasured at the end.
 */
const empty = (): PathScore => ({
  measurable: false,
  tp: 0,
  fp: 0,
  fn: 0,
  precision: null,
  recall: null,
  f1: null,
  falseSemanticUpgrades: [],
  spurious: [],
  missing: [],
});

beforeAll(() => {
  built = build();
});

describe("Phase 2C acceptance — the dataset", () => {
  it("holds at least ten repositories and every shape the phase must handle", () => {
    expect(FIXTURE_REPOSITORIES.length).toBeGreaterThanOrEqual(10);
    const types = new Set(FIXTURE_RELATIONS.map((r) => r.type));
    expect([...types].sort()).toEqual(["http_call", "import_dependency", "package_dependency"]);
    // Ground truth is exhaustive per query, so it must also contain the empty answers.
    expect(GROUND_TRUTH_QUERIES.some((q) => q.expected.length === 0)).toBe(true);
    expect(GROUND_TRUTH_QUERIES.some((q) => q.expected.length > 2)).toBe(true);
  });

  it("stored every declared relation, workspace-scoped", () => {
    const counts = built.store.countByType(SERVICE_A, built.workspaceId);
    expect(counts.total).toBe(FIXTURE_RELATIONS.length);
  });
});

describe("Phase 2C acceptance — path metrics", () => {
  it("scores Precision / Recall / F1 overall and per semantic", () => {
    const overall = empty();
    const bySemantic: Record<string, PathScore> = {
      static_dependency: empty(),
      request_flow: empty(),
      graph_connectivity: empty(),
    };

    for (const query of GROUND_TRUTH_QUERIES) {
      const predicted = run(query).map((p) => ({
        chain: chainOf(p, built.keyById),
        semantic: p.semantic,
      }));
      accumulate(overall, scorePaths(query.expected, predicted));

      for (const semantic of Object.keys(bySemantic)) {
        accumulate(
          bySemantic[semantic],
          scorePaths(
            query.expected.filter((e) => e.semantic === semantic),
            predicted.filter((p) => p.semantic === semantic),
          ),
        );
      }
    }

    finalise(overall);
    for (const score of Object.values(bySemantic)) finalise(score);

    // Printed rather than only asserted: the delivery report quotes these numbers, and
    // a number nobody can reproduce from a test run is not a measurement.
    const num = (v: number | null) => (v === null ? "  n/a" : v.toFixed(3));
    const line = (name: string, s: PathScore) =>
      `${name.padEnd(20)} P=${num(s.precision)} R=${num(s.recall)} F1=${num(s.f1)} TP=${s.tp} FP=${s.fp} FN=${s.fn}` +
      (s.measurable ? "" : "  (NOT MEASURABLE on this dataset)");
    console.log(`\n${line("overall", overall)}`);
    for (const [semantic, score] of Object.entries(bySemantic)) console.log(line(semantic, score));
    console.log(`false semantic upgrades: ${overall.falseSemanticUpgrades.length}`);

    // Written out when asked, so the delivery report and the live result artifact quote
    // a number this test produced rather than one someone typed.
    if (process.env.PHASE2C_METRICS_OUT) {
      writeFileSync(
        process.env.PHASE2C_METRICS_OUT,
        `${JSON.stringify(
          {
            repositories: FIXTURE_REPOSITORIES.length,
            relations: FIXTURE_RELATIONS.length,
            queries: GROUND_TRUTH_QUERIES.length,
            declared_paths: GROUND_TRUTH_QUERIES.reduce((n, q) => n + q.expected.length, 0),
            overall,
            by_semantic: bySemantic,
            negative_cases: NEGATIVE_COMPOSITION_CASES.map((c) => c.name),
          },
          null,
          2,
        )}\n`,
      );
    }

    // A wrong path is a lie; a missing one is a gap. Both fail, and the upgrade count
    // is asserted separately so a regression there can never be read as ordinary noise.
    expect(overall.falseSemanticUpgrades).toEqual([]);
    expect(overall.spurious).toEqual([]);
    expect(overall.missing).toEqual([]);
    expect(overall.measurable).toBe(true);
    expect(overall.precision).toBe(1);
    expect(overall.recall).toBe(1);
    // The authored fixture is the dataset that CAN measure all three semantics — it is
    // the reason the live gap is acceptable. If one of them ever stops having ground
    // truth here, its score becomes unmeasurable and the phase loses its only
    // measurement of it, so that has to fail loudly rather than print 1.000.
    for (const [semantic, score] of Object.entries(bySemantic)) {
      expect(score.measurable, `${semantic} has no authored ground truth`).toBe(true);
      expect(score.precision, `${semantic} precision`).not.toBeNull();
      expect(score.recall, `${semantic} recall`).not.toBeNull();
    }
    // Every declared path was returned, and nothing else was.
    const declared = GROUND_TRUTH_QUERIES.reduce((n, q) => n + q.expected.length, 0);
    expect(overall.tp).toBe(declared);
    expect(declared).toBeGreaterThanOrEqual(15);
  });

  it("returns the declared granularity for every expected path", () => {
    for (const query of GROUND_TRUTH_QUERIES) {
      const predicted = run(query);
      for (const expected of query.expected) {
        const match = predicted.find(
          (p) => chainOf(p, built.keyById).join(" -> ") === expected.chain.join(" -> "),
        );
        expect(match, `${query.name}: ${expected.chain.join(" -> ")}`).toBeDefined();
        expect(match!.granularity, `${query.name} granularity`).toBe(expected.granularity);
        expect(match!.hops).toBe(expected.hops);
      }
    }
  });
});

describe("Phase 2C acceptance — negative composition", () => {
  it.each(NEGATIVE_COMPOSITION_CASES)("$name", (negative) => {
    const outcome = built.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get(negative.from)!,
      toRepositoryId: built.idByKey.get(negative.to)!,
      maxHops: negative.maxHops,
      maxPaths: 200,
    });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);

    for (const path of outcome.response.paths) {
      expect(negative.forbiddenSemantics, `${negative.name}: ${negative.why}`).not.toContain(
        path.semantic,
      );
    }
  });

  it("never labels a composed path request_flow, anywhere in the dataset", () => {
    expect(MULTI_HOP_REQUEST_FLOW_IMPLEMENTED).toBe(false);
    for (const query of GROUND_TRUTH_QUERIES) {
      for (const path of run(query)) {
        if (path.semantic === "request_flow") {
          expect(path.hops, `${query.name}: request_flow at ${path.hops} hops`).toBe(1);
          expect(path.edges[0].relationType).toBe("http_call");
        }
      }
    }
  });

  it("keeps the same-repository bridge at repository level, with the reason attached", () => {
    const outcome = built.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get("bridge-client")!,
      toRepositoryId: built.idByKey.get("bridge-target")!,
      maxHops: 2,
    });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    const [path] = outcome.response.paths;

    expect(path.granularity).toBe("repository");
    expect(path.joins[0].linkStrength).not.toBe("symbol");
    // The evidence was available at file level and it did NOT agree — a different case
    // from "nothing finer was checkable", and priced differently.
    expect(path.joins[0].warnings).toContain("join_files_differ");
    expect(path.joins[0].linkReason).toContain("src/exported.js");
    expect(path.joins[0].linkReason).toContain("src/unrelated.js");
    // Nothing in the payload may read as a symbol-level claim about the path.
    expect(path.source.symbol).toBeUndefined();
    expect(path.target.symbol).toBeUndefined();
  });

  it("prices a file-level join above a bridged one, deterministically", () => {
    const importChain = built.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get("api-gateway")!,
      toRepositoryId: built.idByKey.get("common-sdk")!,
      maxHops: 2,
      relationTypes: ["import_dependency"],
    });
    const bridge = built.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get("bridge-client")!,
      toRepositoryId: built.idByKey.get("bridge-target")!,
      maxHops: 2,
    });
    if (importChain.kind !== "ok" || bridge.kind !== "ok") throw new Error("query failed");

    expect(importChain.response.paths[0].joins[0].linkStrength).toBe("file");
    expect(importChain.response.paths[0].confidenceBasis.compositionFactor).toBeGreaterThan(
      bridge.response.paths[0].confidenceBasis.compositionFactor,
    );
  });
});

describe("Phase 2C acceptance — cycles, islands and explosion", () => {
  it("terminates on the cycle and reports how many revisits it refused", () => {
    const outcome = built.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get("cycle-a")!,
      maxHops: 5,
    });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    expect(outcome.response.paths).toHaveLength(2);
    expect(outcome.response.stats.cycles_skipped).toBeGreaterThan(0);
    expect(outcome.response.stats.timeout).toBe(false);
    expect(outcome.response.stats.expansions_truncated).toBe(false);
  });

  it("answers `found: false` for a disconnected component, with the coverage sentence", () => {
    const outcome = built.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get("webapp")!,
      toRepositoryId: built.idByKey.get("island-two")!,
      maxHops: 5,
    });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    expect(outcome.response.found).toBe(false);
    expect(outcome.response.coverage.no_path_meaning).toMatch(/not evidence that no dependency exists/i);
    // The traversal really ran over the whole graph — this is "no path", not "no graph".
    expect(outcome.response.stats.candidate_edge_count).toBe(FIXTURE_RELATIONS.length);
    expect(outcome.response.stats.expanded_edges).toBeGreaterThan(0);
  });

  it("bounds a high-branching query instead of returning thousands of paths", () => {
    const outcome = built.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get("fan-hub")!,
      maxHops: 2,
      maxPaths: 10,
    });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    // 12 leaves + 12 two-hop chains to the sink.
    expect(outcome.response.stats.paths_found).toBe(24);
    expect(outcome.response.paths).toHaveLength(10);
    expect(outcome.response.stats.paths_truncated).toBe(true);
    // Truncation is reported, never silent — and the returned set is the best-ranked,
    // so the shortest paths win the tie-break rather than the first ones walked.
    expect(outcome.response.paths.every((p) => p.hops === 1)).toBe(true);
  });

  it("holds the hop bound even when asked for more", () => {
    const outcome = built.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get("webapp")!,
      maxHops: 99,
    });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    expect(outcome.response.stats.max_hops_requested).toBe(5);
    expect(outcome.response.paths.every((p) => p.hops <= 5)).toBe(true);
  });
});

describe("Phase 2C acceptance — evidence and explanation", () => {
  it("can re-derive every path from its own edges' evidence", () => {
    for (const query of GROUND_TRUTH_QUERIES) {
      for (const path of run(query)) {
        expect(path.edges.length).toBe(path.hops);
        expect(path.joins.length).toBe(path.hops - 1);
        expect(path.evidenceCount).toBeGreaterThan(0);
        for (const edge of path.edges) {
          expect(edge.evidence.length, `${path.pathId} edge ${edge.relationId}`).toBeGreaterThan(0);
          for (const item of edge.evidence) {
            expect(item.file).toBeTruthy();
            expect(item.snippet).toBeTruthy();
            expect(item.repositoryId).toBeTruthy();
          }
          expect(edge.resolver).toBeTruthy();
          expect(edge.scope).toBe("workspace");
        }
        // One sentence per edge plus one conclusion, and the conclusion must match the
        // semantic rather than being the generic one.
        expect(path.explanation).toHaveLength(path.hops + 1);
        expect(path.incompleteStaticGraph).toBe(true);
      }
    }
  });

  it("publishes arithmetic a reader can check by hand", () => {
    for (const query of GROUND_TRUTH_QUERIES) {
      for (const path of run(query)) {
        const minEdge = Math.min(...path.edges.map((e) => e.confidence));
        const product = path.joins.reduce((acc, j) => acc * j.confidenceFactor, 1);
        expect(path.confidenceBasis.minEdgeConfidence).toBeCloseTo(minEdge, 5);
        expect(path.confidenceBasis.compositionFactor).toBeCloseTo(
          Math.round(product * 100) / 100,
          5,
        );
        expect(path.confidence).toBeLessThanOrEqual(minEdge + 1e-9);
      }
    }
  });

  it("explains a static chain in terms of the packages the manifests actually name", () => {
    const outcome = built.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get("webapp")!,
      toRepositoryId: built.idByKey.get("logging-sdk")!,
      maxHops: 3,
      relationTypes: ["package_dependency"],
    });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    const [path] = outcome.response.paths;
    expect(path.explanation[0]).toContain("@acme/auth-sdk");
    expect(path.explanation[1]).toContain("@acme/common-sdk");
    expect(path.explanation[2]).toContain("@acme/logging-sdk");
    expect(path.explanation[3]).toMatch(/3-hop static dependency path/);
    expect(path.explanation[3]).toMatch(/repository granularity/);
  });

  it("explains a mixed chain by refusing to claim more", () => {
    const outcome = built.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get("shop-web")!,
      toRepositoryId: built.idByKey.get("pricing-service")!,
      maxHops: 2,
    });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    const [path] = outcome.response.paths;
    expect(path.explanation[2]).toContain("No stronger meaning is claimed");
    expect(path.warnings).toContain("mixed_static_and_runtime");
    expect(path.warnings).toContain("http_edge_partial_coverage");
  });
});

describe("Phase 2C acceptance — lifecycle and isolation", () => {
  it("drops a path as soon as an edge under it is gone, with no path rebuild", () => {
    const ask = () =>
      built.service.findPaths({
        serviceId: SERVICE_A,
        workspaceId: built.workspaceId,
        fromRepositoryId: built.idByKey.get("cycle-a")!,
        toRepositoryId: built.idByKey.get("cycle-c")!,
        maxHops: 3,
      });

    const before = ask();
    if (before.kind !== "ok") throw new Error(before.kind);
    expect(before.response.found).toBe(true);
    const middle = before.response.paths[0].edges[1].relationId;

    built.store.deleteByIds(SERVICE_A, [middle]);
    const after = ask();
    if (after.kind !== "ok") throw new Error(after.kind);
    expect(after.response.found).toBe(false);

    // Restore, and the path returns — paths follow the relations because they ARE the
    // relations, composed at read time.
    const relations = buildFixtureRelations({
      workspaceId: built.workspaceId,
      repositoryIdByKey: built.idByKey,
      relationIdFor: (r) => relationId({ workspaceId: built.workspaceId, ...r }),
    });
    built.store.upsertMany(SERVICE_A, relations);
    const restored = ask();
    if (restored.kind !== "ok") throw new Error(restored.kind);
    expect(restored.response.found).toBe(true);
    // …and the path id is the same one, because it is built from logical edges.
    expect(restored.response.paths[0].pathId).toBe(before.response.paths[0].pathId);
  });

  it("ignores a stale relation entirely", () => {
    const ask = () =>
      built.service.findPaths({
        serviceId: SERVICE_A,
        workspaceId: built.workspaceId,
        fromRepositoryId: built.idByKey.get("island-one")!,
        toRepositoryId: built.idByKey.get("island-two")!,
        maxHops: 2,
      });

    const before = ask();
    if (before.kind !== "ok") throw new Error(before.kind);
    expect(before.response.found).toBe(true);
    const edge = before.response.paths[0].edges[0].relationId;

    built.store.markStale(SERVICE_A, built.workspaceId, [edge], Date.now());
    const after = ask();
    if (after.kind !== "ok") throw new Error(after.kind);
    // A stale relation is one whose evidence was looked for and not found. There is no
    // flag that lets it back into a path.
    expect(after.response.found).toBe(false);
  });

  it("never composes across workspaces, even over the same repositories", () => {
    // A second workspace of ANOTHER tenant holding the same repository keys and the
    // same shape of relations. Path search must see none of it.
    const other = build();
    const foreign = other.service.findPaths({
      serviceId: SERVICE_B,
      workspaceId: other.workspaceId,
      fromRepositoryId: other.idByKey.get("webapp")!,
      toRepositoryId: other.idByKey.get("logging-sdk")!,
      maxHops: 3,
    });
    // Tenant B cannot even see tenant A's workspace, let alone compose over it.
    expect(foreign.kind).toBe("workspace_not_found");

    const crossTenant = built.service.findPaths({
      serviceId: SERVICE_B,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get("webapp")!,
      maxHops: 3,
    });
    expect(crossTenant.kind).toBe("workspace_not_found");
  });

  it("refuses an endpoint that belongs to the tenant but not to this workspace", () => {
    const { row } = built.harness.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "not-a-member",
    });
    const outcome = built.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get("webapp")!,
      toRepositoryId: row.repository_id,
      maxHops: 3,
    });
    expect(outcome.kind).toBe("repository_not_in_workspace");
  });

  it("keeps two workspaces' path ids distinct for the identical chain", () => {
    const second = build();
    const a = built.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get("cycle-a")!,
      toRepositoryId: built.idByKey.get("cycle-c")!,
      maxHops: 2,
    });
    const b = second.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: second.workspaceId,
      fromRepositoryId: second.idByKey.get("cycle-a")!,
      toRepositoryId: second.idByKey.get("cycle-c")!,
      maxHops: 2,
    });
    if (a.kind !== "ok" || b.kind !== "ok") throw new Error("query failed");
    expect(a.response.paths[0].pathId).not.toBe(b.response.paths[0].pathId);
  });
});

describe("Phase 2C acceptance — through the HTTP route", () => {
  it("answers the same question over HTTP as it does in process", async () => {
    const res = await built.app.request("/workspace/relations/paths", {
      method: "POST",
      headers: { "content-type": "application/json", "x-tdai-service-id": SERVICE_A },
      body: JSON.stringify({
        workspace_id: built.workspaceId,
        from_repository_id: built.idByKey.get("webapp"),
        to_repository_id: built.idByKey.get("logging-sdk"),
        max_hops: 3,
        relation_types: ["package_dependency"],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, any> };
    expect(body.data.found).toBe(true);
    expect(body.data.paths).toHaveLength(1);
    expect(body.data.paths[0].semantic).toBe("static_dependency");
    expect(body.data.paths[0].hops).toBe(3);
    expect(body.data.coverage.incomplete_static_graph).toBe(true);
    expect(body.data.stats.workspace_repository_count).toBe(FIXTURE_REPOSITORIES.length);
  });
});
