/**
 * HTTP surface for cross-repository paths: `/workspace/relations/paths`, its bounds
 * endpoint, and the `find_cross_repository_paths` Agent tool.
 *
 * The behaviours worth pinning are the ones a caller can be hurt by:
 *   - the capability is not advertised when it is not wired;
 *   - a foreign tenant gets 404, and a repository from another Workspace is refused
 *     even when the tenant owns it;
 *   - `found: false` always arrives with the sentence that stops it being read as
 *     "no dependency exists";
 *   - the Agent tool cannot reach the operator-only traversal knobs.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";

import { createWorkspaceRoutes } from "../../routes/workspace.js";
import { createToolsRoutes } from "../../routes/tools.js";
import { WikiService, CodeGraphService } from "../../store/index.js";
import type { WikiSourceManager } from "../../engines/wiki/index.js";
import type { CodeGraphInstancePool } from "../../module.js";
import {
  createHarness,
  SERVICE_A,
  SERVICE_B,
  TEAM_A,
  type TestHarness,
} from "../../store/__fixtures__/workspace.js";
import { SqliteWorkspaceRelationStore } from "../store/relation-store.js";
import { WorkspaceRelationSearchService } from "../relation-search.js";
import { relationId } from "../relation-id.js";
import type { CrossRepositoryRelationType, VerifiedCrossRepositoryRelation } from "../types.js";
import { WorkspacePathSearchService } from "./path-search.js";

let h: TestHarness;
let store: SqliteWorkspaceRelationStore;
let workspaceId: string;
/** A → B → C, plus D which nothing reaches. */
let A: string;
let B: string;
let C: string;
let D: string;

function post(app: Hono, path: string, body: unknown, serviceId: string | null = SERVICE_A) {
  return app.request(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(serviceId ? { "x-tdai-service-id": serviceId } : {}),
    },
    body: JSON.stringify(body),
  });
}

function buildWorkspaceApp(withPaths = true): Hono {
  const app = new Hono();
  const pathSearch = new WorkspacePathSearchService({
    workspaceService: h.service,
    relationStore: store,
  });
  app.route(
    "/workspace",
    createWorkspaceRoutes({
      workspaceService: h.service,
      ...(withPaths ? { pathSearch } : {}),
    }),
  );
  return app;
}

function buildToolsApp(withPaths = true): Hono {
  const app = new Hono();
  const wikiMgr = {} as WikiSourceManager;
  const wikiService = new WikiService({
    store: h.assetStore,
    dataRoot: "/tmp/unused-path-api",
    worker: async () => ({ pageCount: 0 }),
  });
  const cgService = new CodeGraphService({
    store: h.assetStore,
    dataRoot: "/tmp/unused-path-api",
    worker: async () => ({}),
  });
  const instancePool = { get: () => undefined } as unknown as CodeGraphInstancePool;
  const pathSearch = new WorkspacePathSearchService({
    workspaceService: h.service,
    relationStore: store,
  });
  const relationSearch = new WorkspaceRelationSearchService({
    workspaceService: h.service,
    relationStore: store,
  });

  app.route(
    "/tools",
    createToolsRoutes({
      wikiService,
      wikiMgr,
      cgService,
      instancePool,
      workspaceService: h.service,
      workspaceRetriever: { search: async () => ({ kind: "workspace_not_found" as const }) } as never,
      relationSearch,
      ...(withPaths ? { pathSearch } : {}),
    }),
  );
  return app;
}

function seed(
  source: string,
  target: string,
  type: CrossRepositoryRelationType = "package_dependency",
): VerifiedCrossRepositoryRelation {
  const sourceEndpoint = { repositoryId: source, codeGraphId: `cg-${source.slice(5, 13)}` };
  const targetEndpoint = { repositoryId: target, codeGraphId: `cg-${target.slice(5, 13)}` };
  const relation: VerifiedCrossRepositoryRelation = {
    relationId: relationId({ workspaceId, type, source: sourceEndpoint, target: targetEndpoint }),
    workspaceId,
    type,
    source: sourceEndpoint,
    target: targetEndpoint,
    evidence: [
      {
        kind: "package_manifest_dependency",
        repositoryId: source,
        codeGraphId: sourceEndpoint.codeGraphId,
        file: "package.json",
        line: 7,
        snippet: '"@acme/thing": "^1.0.0"',
        metadata: { dependency_name: "@acme/thing" },
      },
    ],
    signals: [{ type: "manifest_dependency_exact", weight: 0.8 }],
    confidence: 0.95,
    resolver: "package-resolver",
    status: "verified",
    createdAt: 1000,
    updatedAt: 1000,
    lastVerifiedAt: 1000,
  };
  store.upsertMany(SERVICE_A, [relation]);
  return relation;
}

beforeEach(() => {
  h = createHarness();
  store = new SqliteWorkspaceRelationStore(
    h.db,
    (serviceId, wsId) => h.workspaceStore.getWorkspaceById(serviceId, wsId)?.team_id ?? null,
  );
  workspaceId = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "ws" }).row
    .workspace_id;
  const repo = (name: string) =>
    h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name }).row.repository_id;
  A = repo("gateway");
  B = repo("auth-sdk");
  C = repo("common-sdk");
  D = repo("unrelated");
  for (const id of [A, B, C, D]) h.service.bindRepository(SERVICE_A, workspaceId, id);
});

describe("POST /workspace/relations/paths", () => {
  it("503s when path composition is not wired rather than pretending", async () => {
    const res = await post(buildWorkspaceApp(false), "/workspace/relations/paths", {
      workspace_id: workspaceId,
      from_repository_id: A,
    });
    expect(res.status).toBe(503);
  });

  it("requires the tenant header, a ws- id and a repo- start", async () => {
    const app = buildWorkspaceApp();
    expect(
      (await post(app, "/workspace/relations/paths", { workspace_id: workspaceId, from_repository_id: A }, null)).status,
    ).toBe(400);
    expect((await post(app, "/workspace/relations/paths", { workspace_id: workspaceId })).status).toBe(400);
    const badNamespace = await post(app, "/workspace/relations/paths", {
      workspace_id: workspaceId,
      from_repository_id: workspaceId,
    });
    expect(badNamespace.status).toBe(400);
    expect(await badNamespace.text()).toContain("repo-");
  });

  it("404s another tenant's workspace without revealing that it exists", async () => {
    const res = await post(
      buildWorkspaceApp(),
      "/workspace/relations/paths",
      { workspace_id: workspaceId, from_repository_id: A },
      SERVICE_B,
    );
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain(workspaceId);
  });

  it("refuses an endpoint that is not a member of this workspace", async () => {
    const outsider = h.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "elsewhere",
    }).row.repository_id;
    const res = await post(buildWorkspaceApp(), "/workspace/relations/paths", {
      workspace_id: workspaceId,
      from_repository_id: A,
      to_repository_id: outsider,
    });
    expect(res.status).toBe(404);
    expect(await res.text()).toContain(outsider);
  });

  it("composes a two-hop chain and returns every edge's evidence", async () => {
    seed(A, B);
    seed(B, C);
    const res = await post(buildWorkspaceApp(), "/workspace/relations/paths", {
      workspace_id: workspaceId,
      from_repository_id: A,
      to_repository_id: C,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, any> };
    expect(body.data.found).toBe(true);
    expect(body.data.paths).toHaveLength(1);

    const [path] = body.data.paths;
    expect(path.semantic).toBe("static_dependency");
    expect(path.granularity).toBe("repository");
    expect(path.hops).toBe(2);
    expect(path.joins[0].rule).toBe("static∘static");
    for (const edge of path.edges) {
      expect(edge.scope).toBe("workspace");
      expect(edge.evidence[0].file).toBe("package.json");
      expect(edge.evidence[0].snippet).toContain("@acme/thing");
    }
    // The explanation is one sentence per edge plus one conclusion, built from the
    // evidence rather than written by a model.
    expect(path.explanation).toHaveLength(3);
    expect(path.explanation[0]).toContain("@acme/thing");
  });

  it("returns coverage on a found result AND on an empty one", async () => {
    seed(A, B);
    const app = buildWorkspaceApp();

    const hit = (await (
      await post(app, "/workspace/relations/paths", {
        workspace_id: workspaceId,
        from_repository_id: A,
        to_repository_id: B,
      })
    ).json()) as { data: Record<string, any> };
    expect(hit.data.coverage.incomplete_static_graph).toBe(true);

    const miss = (await (
      await post(app, "/workspace/relations/paths", {
        workspace_id: workspaceId,
        from_repository_id: A,
        to_repository_id: D,
      })
    ).json()) as { data: Record<string, any> };
    expect(miss.data.found).toBe(false);
    expect(miss.data.paths).toEqual([]);
    // The sentence that stops "no path" turning into "no dependency".
    expect(miss.data.coverage.no_path_meaning).toContain("not evidence that no dependency exists");
    expect(miss.data.coverage.relation_coverage.http_call).toBe("partial");
    expect(miss.data.coverage.relation_coverage.package_dependency).toBe("strong");
  });

  it("rejects an unknown path semantic and names the supported ones", async () => {
    const res = await post(buildWorkspaceApp(), "/workspace/relations/paths", {
      workspace_id: workspaceId,
      from_repository_id: A,
      semantics: ["impact_path"],
    });
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain("static_dependency");
    expect(body).toContain("graph_connectivity");
  });

  it("expands from a source when no target is named", async () => {
    seed(A, B);
    seed(B, C);
    const res = await post(buildWorkspaceApp(), "/workspace/relations/paths", {
      workspace_id: workspaceId,
      from_repository_id: A,
    });
    const body = (await res.json()) as { data: Record<string, any> };
    // The path domain type goes on the wire as-is, exactly like `relations` does on
    // /relations/search — camelCase inside the domain object, snake_case around it.
    expect(body.data.paths.map((p: any) => p.target.repositoryId).sort()).toEqual([B, C].sort());
    expect(body.data.to_repository).toBeUndefined();
  });

  it("publishes its own traversal bounds", async () => {
    const res = await post(buildWorkspaceApp(), "/workspace/relations/paths/bounds", {});
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, any> };
    expect(body.data.max_hops).toEqual({ default: 3, hard_maximum: 5 });
    expect(body.data.supported_path_semantics).toEqual([
      "graph_connectivity",
      "static_dependency",
      "request_flow",
    ]);
  });
});

describe("find_cross_repository_paths (Agent tool)", () => {
  it("is not advertised when path composition is not wired", async () => {
    const res = await post(buildToolsApp(false), "/tools/list", { knowledge_id: workspaceId });
    const body = (await res.json()) as { data: { tools: Array<{ name: string }> } };
    expect(body.data.tools.map((t) => t.name)).not.toContain("find_cross_repository_paths");
  });

  it("is advertised, and its description refuses impact analysis in the agent's language", async () => {
    const res = await post(buildToolsApp(), "/tools/list", { knowledge_id: workspaceId });
    const body = (await res.json()) as {
      data: { tools: Array<{ name: string; description: string }> };
    };
    const tool = body.data.tools.find((t) => t.name === "find_cross_repository_paths");
    expect(tool).toBeDefined();
    expect(tool!.description).toContain("static_dependency");
    expect(tool!.description).toContain("request_flow");
    expect(tool!.description).toContain("graph_connectivity");
    expect(tool!.description).toContain("影响面");
    expect(tool!.description).toContain("0.338");
  });

  it("answers a path question through tools/call", async () => {
    seed(A, B);
    seed(B, C);
    const res = await post(buildToolsApp(), "/tools/call", {
      knowledge_id: workspaceId,
      tool_name: "find_cross_repository_paths",
      params: { from_repository_id: A, to_repository_id: C },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, any> };
    expect(body.data.found).toBe(true);
    expect(body.data.paths[0].semantic).toBe("static_dependency");
    expect(body.data.coverage.incomplete_static_graph).toBe(true);
  });

  it("cannot reach the operator-only traversal knobs", async () => {
    seed(A, B);
    const res = await post(buildToolsApp(), "/tools/call", {
      knowledge_id: workspaceId,
      tool_name: "find_cross_repository_paths",
      params: {
        from_repository_id: A,
        // All four are ignored by the tool layer: they reshape what "no path" means.
        debug: true,
        min_confidence: 0.99,
        max_expansions: 1,
        timeout_ms: 1,
      },
    });
    const body = (await res.json()) as { data: Record<string, any> };
    expect(body.data.stats.rejected_compositions).toBeUndefined();
    // min_confidence 0.99 would have dropped this 0.95 path had it been forwarded.
    expect(body.data.found).toBe(true);
  });

  it("validates its own parameters rather than passing junk downstream", async () => {
    const app = buildToolsApp();
    const badFrom = await post(app, "/tools/call", {
      knowledge_id: workspaceId,
      tool_name: "find_cross_repository_paths",
      params: { from_repository_id: "not-an-id" },
    });
    expect(badFrom.status).toBe(400);

    const badType = await post(app, "/tools/call", {
      knowledge_id: workspaceId,
      tool_name: "find_cross_repository_paths",
      params: { from_repository_id: A, relation_types: ["telepathy"] },
    });
    expect(badType.status).toBe(400);
    expect(await badType.text()).toContain("package_dependency");
  });
});
