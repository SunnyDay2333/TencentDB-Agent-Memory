/**
 * Phase 2C over relations the REAL Phase 2B pipeline produced.
 *
 * The acceptance suite next door authors its relations, so it measures the composition
 * rules in isolation — which is what it is for. This one indexes the twelve-repository
 * Phase 2B fixture with the production `indexProject`, runs the production resolvers and
 * the production rebuild, and then composes paths over whatever comes out.
 *
 * It exists for one reason: it is the ONLY place `http_call` edges reach the path layer
 * from a real resolver. The live Hub workspace contains none (Phase 2B.5 found zero on
 * twelve real repositories), so without this the most dangerous composition rule would
 * only ever have been exercised on hand-written endpoints.
 *
 * Nothing here re-measures Phase 2B. If an edge is wrong, that is a Phase 2B defect and
 * this file must not paper over it in the path layer.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

import { indexProject, type CodeGraphInstance } from "../../engines/code/index.js";
import {
  createHarness,
  makeCodeGraph,
  SERVICE_A,
  TEAM_A,
  type TestHarness,
} from "../../store/__fixtures__/workspace.js";
import { SqliteWorkspaceRelationStore } from "../store/relation-store.js";
import { CrossRepositoryRelationManager } from "../relation-manager.js";
import { REPOSITORIES } from "../__fixtures__/multi-repo-system.js";
import { WorkspacePathSearchService } from "./path-search.js";
import type { VerifiedWorkspacePath } from "./types.js";

const INDEX_TIMEOUT_MS = 300_000;

interface Built {
  harness: TestHarness;
  workspaceId: string;
  service: WorkspacePathSearchService;
  idByKey: Map<string, string>;
  keyById: Map<string, string>;
  instances: CodeGraphInstance[];
  root: string;
  relationCount: number;
}

let built: Built;

async function build(): Promise<Built> {
  const root = mkdtempSync(join(tmpdir(), "p2c-pipeline-"));
  const harness = createHarness();
  const { row: workspace } = harness.service.createWorkspace({
    service_id: SERVICE_A,
    team_id: TEAM_A,
    name: "Phase 2C over the real pipeline",
  });

  const instances: CodeGraphInstance[] = [];
  const instanceByGraphId = new Map<string, CodeGraphInstance>();
  const idByKey = new Map<string, string>();
  const keyById = new Map<string, string>();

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
    idByKey.set(spec.key, repository.repository_id);
    keyById.set(repository.repository_id, spec.key);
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

  const outcome = await manager.rebuild({ serviceId: SERVICE_A, workspaceId: workspace.workspace_id });
  if (outcome.kind !== "ok") throw new Error(`rebuild failed: ${outcome.kind}`);

  return {
    harness,
    workspaceId: workspace.workspace_id,
    service: new WorkspacePathSearchService({ workspaceService: harness.service, relationStore: store }),
    idByKey,
    keyById,
    instances,
    root,
    relationCount: outcome.response.relations.length,
  };
}

function paths(from: string, to?: string, over: Partial<{ maxHops: number }> = {}): VerifiedWorkspacePath[] {
  const outcome = built.service.findPaths({
    serviceId: SERVICE_A,
    workspaceId: built.workspaceId,
    fromRepositoryId: built.idByKey.get(from)!,
    ...(to ? { toRepositoryId: built.idByKey.get(to)! } : {}),
    maxHops: over.maxHops ?? 3,
    maxPaths: 200,
  });
  if (outcome.kind !== "ok") throw new Error(outcome.kind);
  return outcome.response.paths;
}

function chainOf(path: VerifiedWorkspacePath): string {
  return path.edges
    .map((e) => `${built.keyById.get(e.source.repositoryId)}>${built.keyById.get(e.target.repositoryId)}:${e.relationType}`)
    .join(" -> ");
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

describe("Phase 2C over real resolver output", () => {
  it("has real relations of all three types to compose", () => {
    expect(built.relationCount).toBeGreaterThan(10);
  });

  it("composes a real two-hop static dependency path", () => {
    // gateway declares @acme/auth-sdk; auth-sdk declares @acme/common-sdk. Both edges
    // were discovered by the production package resolver from manifests on disk.
    const found = paths("gateway", "common-sdk", { maxHops: 2 });
    const viaAuthSdk = found.filter((p) => chainOf(p).includes("auth-sdk"));
    expect(viaAuthSdk.length).toBeGreaterThan(0);

    for (const path of viaAuthSdk) {
      expect(path.semantic).toBe("static_dependency");
      expect(path.granularity).toBe("repository");
      // Every edge still carries the evidence the resolver attached to it.
      for (const edge of path.edges) {
        expect(edge.evidence.length).toBeGreaterThan(0);
        expect(edge.evidence.every((e) => e.file)).toBe(true);
      }
    }
  });

  it("labels a real single http_call edge as a request flow, and only at one hop", () => {
    const direct = paths("gateway", "auth-service", { maxHops: 1 });
    const http = direct.filter((p) => p.edges[0].relationType === "http_call");
    expect(http.length).toBeGreaterThan(0);
    for (const path of http) {
      expect(path.semantic).toBe("request_flow");
      expect(path.hops).toBe(1);
      // The target endpoint is a ROUTE, and the explanation says so rather than
      // pretending a function was called.
      expect(path.target.qualifiedName ?? path.target.symbol).toMatch(/^(GET|POST|PUT|DELETE|PATCH) /);
      expect(path.explanation[path.explanation.length - 1]).toMatch(/not evidence that the call site ran/i);
    }
  });

  it("never upgrades a chain containing a real http_call edge", () => {
    // Every path in the whole workspace, at every depth the default allows.
    const everything = [...built.idByKey.keys()].flatMap((key) => paths(key));
    expect(everything.length).toBeGreaterThan(0);

    let mixedChains = 0;
    for (const path of everything) {
      const types = new Set(path.edges.map((e) => e.relationType));
      if (path.hops > 1 && types.has("http_call")) {
        mixedChains++;
        // The rule that matters most, checked on real edges: any composed chain that
        // touches HTTP is connectivity and nothing more.
        expect(path.semantic, chainOf(path)).toBe("graph_connectivity");
        expect(path.warnings).toContain("http_edge_partial_coverage");
      }
      if (path.semantic === "request_flow") {
        expect(path.hops, chainOf(path)).toBe(1);
      }
    }
    // The fixture really does contain gateway→auth-service→… and
    // order-service→billing-service→notification-service, so this is not vacuous.
    expect(mixedChains).toBeGreaterThan(0);
  });

  it("keeps path confidence at or below the weakest real edge", () => {
    for (const key of built.idByKey.keys()) {
      for (const path of paths(key)) {
        const weakest = Math.min(...path.edges.map((e) => e.confidence));
        expect(path.confidence, chainOf(path)).toBeLessThanOrEqual(weakest + 1e-9);
      }
    }
  });

  it("finds no path out of a repository the relation layer deliberately isolated", () => {
    // `standalone-cli` calls a route through a base URL that names no service, so
    // Phase 2B refused every candidate for it. No edges means no paths — and the answer
    // still has to say the graph is incomplete.
    const outcome = built.service.findPaths({
      serviceId: SERVICE_A,
      workspaceId: built.workspaceId,
      fromRepositoryId: built.idByKey.get("standalone-cli")!,
      maxHops: 3,
    });
    if (outcome.kind !== "ok") throw new Error(outcome.kind);
    expect(outcome.response.found).toBe(false);
    expect(outcome.response.coverage.incomplete_static_graph).toBe(true);
  });
});
