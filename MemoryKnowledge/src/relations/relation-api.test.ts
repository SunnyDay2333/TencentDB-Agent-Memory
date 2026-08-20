/**
 * HTTP surface for cross-repository relations: the three `/workspace/relations/*`
 * endpoints and the `find_cross_repository_relations` Agent tool.
 *
 * The behaviours worth pinning here are the ones a caller can be hurt by:
 *   - the capability is not advertised when it is not wired;
 *   - a foreign tenant gets 404, never a leak;
 *   - the tool cannot trigger a rebuild, and cannot ask for stale relations;
 *   - relation evidence carries `scope: "workspace"` while code evidence does not.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";

import { createWorkspaceRoutes } from "../routes/workspace.js";
import { createToolsRoutes } from "../routes/tools.js";
import { WikiService, CodeGraphService } from "../store/index.js";
import type { WikiSourceManager } from "../engines/wiki/index.js";
import type { CodeGraphInstancePool } from "../module.js";
import { createHarness, SERVICE_A, SERVICE_B, TEAM_A, type TestHarness } from "../store/__fixtures__/workspace.js";
import { SqliteWorkspaceRelationStore } from "./store/relation-store.js";
import { CrossRepositoryRelationManager } from "./relation-manager.js";
import { WorkspaceRelationSearchService } from "./relation-search.js";
import { relationId } from "./relation-id.js";
import type { VerifiedCrossRepositoryRelation } from "./types.js";

let h: TestHarness;
let store: SqliteWorkspaceRelationStore;
let workspaceId: string;
let sourceRepositoryId: string;
let targetRepositoryId: string;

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

/** Workspace routes with the relation layer wired. */
function buildWorkspaceApp(withRelations = true): Hono {
  const app = new Hono();
  const manager = new CrossRepositoryRelationManager({
    workspaceService: h.service,
    assetStore: h.assetStore,
    relationStore: store,
    loadCodeGraph: async () => null,
  });
  const search = new WorkspaceRelationSearchService({
    workspaceService: h.service,
    relationStore: store,
  });
  app.route(
    "/workspace",
    createWorkspaceRoutes({
      workspaceService: h.service,
      ...(withRelations ? { relationManager: manager, relationSearch: search } : {}),
    }),
  );
  return app;
}

/** Tools routes with just enough wiring to reach the workspace tool dispatch. */
function buildToolsApp(withRelations = true): Hono {
  const app = new Hono();
  const wikiMgr = {} as WikiSourceManager;
  const wikiService = new WikiService({
    store: h.assetStore,
    dataRoot: "/tmp/unused-relations-api",
    worker: async () => ({ pageCount: 0 }),
  });
  const cgService = new CodeGraphService({
    store: h.assetStore,
    dataRoot: "/tmp/unused-relations-api",
    worker: async () => ({}),
  });
  const instancePool = { get: () => undefined } as unknown as CodeGraphInstancePool;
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
      // The wiki retriever is required for the workspace branch to be reachable at all;
      // the relation tool does not use it.
      workspaceRetriever: { search: async () => ({ kind: "workspace_not_found" as const }) } as never,
      ...(withRelations ? { relationSearch } : {}),
    }),
  );
  return app;
}

function seedRelation(overrides: Partial<VerifiedCrossRepositoryRelation> = {}): VerifiedCrossRepositoryRelation {
  const type = overrides.type ?? "import_dependency";
  const source = {
    repositoryId: sourceRepositoryId,
    codeGraphId: "cg-src00000",
    file: "src/server.ts",
    line: 3,
  };
  const target = {
    repositoryId: targetRepositoryId,
    codeGraphId: "cg-tgt00000",
    symbol: "verifyToken",
    file: "src/verify.ts",
    line: 2,
  };
  const relation: VerifiedCrossRepositoryRelation = {
    relationId: relationId({ workspaceId, type, source, target }),
    workspaceId,
    type,
    source,
    target,
    evidence: [
      {
        kind: "import_statement",
        repositoryId: sourceRepositoryId,
        codeGraphId: "cg-src00000",
        file: "src/server.ts",
        line: 3,
        snippet: 'import { verifyToken } from "@acme/auth-sdk";',
      },
    ],
    signals: [
      { type: "import_statement", weight: 0.55 },
      { type: "package_provided_in_workspace", weight: 0.2 },
    ],
    confidence: 0.75,
    resolver: "import-resolver",
    status: "verified",
    createdAt: 1000,
    updatedAt: 1000,
    lastVerifiedAt: 1000,
    ...overrides,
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
  workspaceId = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "ws" }).row.workspace_id;
  sourceRepositoryId = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "gateway" }).row.repository_id;
  targetRepositoryId = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "auth-sdk" }).row.repository_id;
  h.service.bindRepository(SERVICE_A, workspaceId, sourceRepositoryId);
  h.service.bindRepository(SERVICE_A, workspaceId, targetRepositoryId);
});

describe("POST /workspace/relations/rebuild", () => {
  it("503s when relation discovery is not wired rather than pretending", async () => {
    const res = await post(buildWorkspaceApp(false), "/workspace/relations/rebuild", { workspace_id: workspaceId });
    expect(res.status).toBe(503);
  });

  it("requires the tenant header and a ws- id", async () => {
    const app = buildWorkspaceApp();
    expect((await post(app, "/workspace/relations/rebuild", { workspace_id: workspaceId }, null)).status).toBe(400);
    expect((await post(app, "/workspace/relations/rebuild", {})).status).toBe(400);
    // A well-formed id of the WRONG namespace is a caller mistake, named as such.
    const badNamespace = await post(app, "/workspace/relations/rebuild", { workspace_id: "repo-12345678" });
    expect(badNamespace.status).toBe(400);
    expect(await badNamespace.text()).toContain("ws-");
  });

  it("404s another tenant's workspace without revealing that it exists", async () => {
    const res = await post(buildWorkspaceApp(), "/workspace/relations/rebuild", { workspace_id: workspaceId }, SERVICE_B);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain(workspaceId);
  });

  it("rejects an unknown relation type and names the supported ones", async () => {
    const res = await post(buildWorkspaceApp(), "/workspace/relations/rebuild", {
      workspace_id: workspaceId,
      relation_types: ["telepathy"],
    });
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toContain("package_dependency");
  });

  it("reports the relation types this build can actually produce", async () => {
    const res = await post(buildWorkspaceApp(), "/workspace/relations/rebuild", { workspace_id: workspaceId });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { supported_relation_types: string[] } };
    expect(body.data.supported_relation_types).toEqual([
      "package_dependency",
      "import_dependency",
      "http_call",
    ]);
  });
});

describe("POST /workspace/relations/search", () => {
  it("returns evidence with workspace scope and a re-readable location", async () => {
    seedRelation();
    const res = await post(buildWorkspaceApp(), "/workspace/relations/search", { workspace_id: workspaceId });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { results: Array<Record<string, unknown>>; relations: unknown[] } };

    expect(body.data.relations).toHaveLength(1);
    const item = body.data.results[0];
    expect(item.source_type).toBe("cross_repository_relation");
    expect((item.metadata as Record<string, unknown>).scope).toBe("workspace");
    expect(item.location).toContain("gateway/src/server.ts");
    expect(item.location).toContain("auth-sdk/src/verify.ts");
    expect(item.snippet).toContain("verifyToken");
    // The score is the relation's own confidence, not an LLM judgement.
    expect(item.ranking_score).toBe(0.75);
    expect(item.rerank_source ?? item.ranking_source).toBe("fallback");
    expect(item.rerank_score).toBeNull();
  });

  it("hides stale relations unless an operator asks", async () => {
    const relation = seedRelation();
    store.markStale(SERVICE_A, workspaceId, [relation.relationId], 2000);
    const app = buildWorkspaceApp();

    const hidden = (await (await post(app, "/workspace/relations/search", { workspace_id: workspaceId })).json()) as {
      data: { relations: unknown[] };
    };
    expect(hidden.data.relations).toHaveLength(0);

    const shown = (await (
      await post(app, "/workspace/relations/search", { workspace_id: workspaceId, include_stale: true })
    ).json()) as { data: { relations: unknown[] } };
    expect(shown.data.relations).toHaveLength(1);
  });

  it("filters by repository, symbol and type", async () => {
    seedRelation();
    seedRelation({ type: "package_dependency" });
    const app = buildWorkspaceApp();

    const byType = (await (
      await post(app, "/workspace/relations/search", { workspace_id: workspaceId, relation_type: "package_dependency" })
    ).json()) as { data: { relations: Array<{ type: string }> } };
    expect(byType.data.relations.map((r) => r.type)).toEqual(["package_dependency"]);

    const bySymbol = (await (
      await post(app, "/workspace/relations/search", { workspace_id: workspaceId, symbol: "verifyToken" })
    ).json()) as { data: { relations: unknown[] } };
    expect(bySymbol.data.relations).toHaveLength(2);

    const noSuchSymbol = (await (
      await post(app, "/workspace/relations/search", { workspace_id: workspaceId, symbol: "nope" })
    ).json()) as { data: { relations: unknown[] } };
    expect(noSuchSymbol.data.relations).toHaveLength(0);

    const byRepository = (await (
      await post(app, "/workspace/relations/search", { workspace_id: workspaceId, repository_id: sourceRepositoryId })
    ).json()) as { data: { relations: unknown[] } };
    expect(byRepository.data.relations).toHaveLength(2);
  });

  it("rejects a repository id from the wrong namespace", async () => {
    const res = await post(buildWorkspaceApp(), "/workspace/relations/search", {
      workspace_id: workspaceId,
      repository_id: "wiki-12345678",
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("repo-");
  });
});

describe("POST /workspace/relations/graph", () => {
  it("returns crossing edges and names the repositories with none", async () => {
    seedRelation();
    const isolated = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "lonely" }).row;
    h.service.bindRepository(SERVICE_A, workspaceId, isolated.repository_id);

    const res = await post(buildWorkspaceApp(), "/workspace/relations/graph", { workspace_id: workspaceId });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: { graph: { edges: Array<{ source_repository_id: string; target_repository_id: string }>; isolated_repository_ids: string[] } };
    };
    expect(body.data.graph.edges).toHaveLength(1);
    expect(body.data.graph.edges[0].source_repository_id).toBe(sourceRepositoryId);
    expect(body.data.graph.isolated_repository_ids).toContain(isolated.repository_id);
  });
});

describe("find_cross_repository_relations — the Agent tool", () => {
  it("is advertised only when the relation layer is wired", async () => {
    const withIt = (await (
      await post(buildToolsApp(true), "/tools/list", { knowledge_id: workspaceId })
    ).json()) as { data: { tools: Array<{ name: string }> } };
    expect(withIt.data.tools.map((t) => t.name)).toContain("find_cross_repository_relations");

    const withoutIt = (await (
      await post(buildToolsApp(false), "/tools/list", { knowledge_id: workspaceId })
    ).json()) as { data: { tools: Array<{ name: string }> } };
    expect(withoutIt.data.tools.map((t) => t.name)).not.toContain("find_cross_repository_relations");
  });

  it("describes itself as verified, workspace-scoped and non-inferential", async () => {
    const listed = (await (
      await post(buildToolsApp(), "/tools/list", { knowledge_id: workspaceId })
    ).json()) as { data: { tools: Array<{ name: string; description: string }> } };
    const tool = listed.data.tools.find((t) => t.name === "find_cross_repository_relations")!;

    // The description is the Agent's only contract. It must not overclaim.
    expect(tool.description).toContain("验证");
    expect(tool.description).toContain("workspace");
    expect(tool.description).not.toContain("完整调用链");
    expect(tool.description).toContain("不提供");
  });

  it("returns verified relations through tools/call", async () => {
    seedRelation();
    const res = await post(buildToolsApp(), "/tools/call", {
      knowledge_id: workspaceId,
      tool_name: "find_cross_repository_relations",
      params: { symbol: "verifyToken" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { relations: unknown[]; stats: { supported_relation_types: string[] } } };
    expect(body.data.relations).toHaveLength(1);
    expect(body.data.stats.supported_relation_types).toContain("http_call");
  });

  it("cannot rebuild, and cannot reach stale relations", async () => {
    const relation = seedRelation();
    store.markStale(SERVICE_A, workspaceId, [relation.relationId], 2000);
    const app = buildToolsApp();

    // Rebuild is a control-plane operation — not in the tool whitelist at all.
    const rebuild = await post(app, "/tools/call", {
      knowledge_id: workspaceId,
      tool_name: "rebuild_relations",
      params: {},
    });
    expect(rebuild.status).toBe(403);

    // `include_stale` is not a tool parameter; passing it changes nothing.
    const stale = (await (
      await post(app, "/tools/call", {
        knowledge_id: workspaceId,
        tool_name: "find_cross_repository_relations",
        params: { include_stale: true },
      })
    ).json()) as { data: { relations: unknown[] } };
    expect(stale.data.relations).toHaveLength(0);
  });

  it("rejects an unknown relation_type instead of silently ignoring it", async () => {
    const res = await post(buildToolsApp(), "/tools/call", {
      knowledge_id: workspaceId,
      tool_name: "find_cross_repository_relations",
      params: { relation_type: "psychic_link" },
    });
    expect(res.status).toBe(400);
  });

  it("404s a workspace from another tenant", async () => {
    const res = await post(
      buildToolsApp(),
      "/tools/call",
      { knowledge_id: workspaceId, tool_name: "find_cross_repository_relations", params: {} },
      SERVICE_B,
    );
    expect(res.status).toBe(404);
  });
});
