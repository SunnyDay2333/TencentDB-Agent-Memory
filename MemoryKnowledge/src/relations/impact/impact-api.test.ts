/**
 * The impact surfaces: the HTTP route, the bounds endpoint and the Agent tool.
 *
 * Two things this file exists to pin that the engine tests cannot:
 *
 *   - **Validation is a boundary, not a suggestion.** An untyped change, a missing
 *     required field and a field that has no meaning for the type must each come back as a
 *     400 that says which field and why. The Agent surface must give the same answer as the
 *     HTTP surface for the same mistake, or two callers get two different mental models of
 *     the same API.
 *   - **The Agent surface is narrower than the operator one.** `debug`, `min_confidence`,
 *     `max_expansions` and `timeout_ms` are traversal infrastructure. An Agent that could
 *     set them could silently reshape what "no impact" means between two identical
 *     questions — and "no impact" is the one answer here that must never be cheap to
 *     manufacture.
 */

import { describe, it, expect, beforeAll } from "vitest";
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
import { relationId } from "../relation-id.js";
import { WorkspaceImpactAnalysisService } from "./impact-service.js";
import { IMPACT_BOUNDS } from "./impact-engine.js";
import { PHASE_2D_CHANGE_TYPES } from "./types.js";
import {
  FIXTURE_REPOSITORIES,
  buildFixtureRelations,
} from "./__fixtures__/impact-system.js";

interface Built {
  harness: TestHarness;
  app: Hono;
  tools: Hono;
  workspaceId: string;
  idByKey: Map<string, string>;
}

let built: Built;

beforeAll(() => {
  const harness = createHarness();
  const store = new SqliteWorkspaceRelationStore(
    harness.db,
    (serviceId, wsId) => harness.workspaceStore.getWorkspaceById(serviceId, wsId)?.team_id ?? null,
  );
  const { row: workspace } = harness.service.createWorkspace({
    service_id: SERVICE_A,
    team_id: TEAM_A,
    name: "Phase 2D api",
  });

  const idByKey = new Map<string, string>();
  for (const key of FIXTURE_REPOSITORIES) {
    const { row } = harness.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: key,
    });
    idByKey.set(key, row.repository_id);
    harness.service.bindRepository(SERVICE_A, workspace.workspace_id, row.repository_id);
  }
  store.upsertMany(
    SERVICE_A,
    buildFixtureRelations({
      workspaceId: workspace.workspace_id,
      repositoryIdByKey: idByKey,
      relationIdFor: (r) => relationId({ workspaceId: workspace.workspace_id, ...r }),
    }),
  );

  const impactAnalysis = new WorkspaceImpactAnalysisService({
    workspaceService: harness.service,
    relationStore: store,
  });

  const app = new Hono();
  app.route("/workspace", createWorkspaceRoutes({ workspaceService: harness.service, impactAnalysis }));

  // `tools/call` guards on the wiki retriever before dispatching any workspace tool, so a
  // stub is needed even though the impact tool never touches it. Same shape the Phase 2C
  // path API test uses, so the two surfaces are exercised identically.
  const tools = new Hono();
  tools.route(
    "/tools",
    createToolsRoutes({
      wikiService: new WikiService({
        store: harness.assetStore,
        dataRoot: "/tmp/unused-impact-api",
        worker: async () => ({ pageCount: 0 }),
      }),
      wikiMgr: {} as WikiSourceManager,
      cgService: new CodeGraphService({
        store: harness.assetStore,
        dataRoot: "/tmp/unused-impact-api",
        worker: async () => ({}),
      }),
      instancePool: { get: () => undefined } as unknown as CodeGraphInstancePool,
      workspaceService: harness.service,
      workspaceRetriever: { search: async () => ({ kind: "workspace_not_found" as const }) } as never,
      impactAnalysis,
    }),
  );

  built = { harness, app, tools, workspaceId: workspace.workspace_id, idByKey };
});

const post = async (app: Hono, path: string, body: unknown, serviceId = SERVICE_A) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tdai-service-id": serviceId },
    body: JSON.stringify(body),
  });

const analyze = (body: Record<string, unknown>, serviceId = SERVICE_A) =>
  post(built.app, "/workspace/impact/analyze", { workspace_id: built.workspaceId, ...body }, serviceId);

const callTool = (params: Record<string, unknown>) =>
  post(built.tools, "/tools/call", {
    knowledge_id: built.workspaceId,
    tool_name: "analyze_cross_repository_impact",
    params,
  });

// ═══════════════════════════════════════════════════════════════════════
//  The route
// ═══════════════════════════════════════════════════════════════════════

describe("POST /workspace/impact/analyze", () => {
  it("propagates a symbol removal to the repository that imports it", async () => {
    const res = await analyze({
      repository_id: built.idByKey.get("auth-sdk"),
      change_type: "symbol_removed",
      symbol: "verify",
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as never as { code: number; data: Record<string, never> };
    expect(body.code).toBe(0);
    const data = body.data as unknown as {
      found: boolean;
      impacts: Array<{ impactedRepositoryName: string; level: string; explanation: string[] }>;
      summary: Record<string, number>;
      coverage: Record<string, unknown>;
    };
    expect(data.found).toBe(true);
    const gateway = data.impacts.find((i) => i.impactedRepositoryName === "gateway")!;
    expect(gateway.level).toBe("direct");
    expect(gateway.explanation[0]).toContain("verify");
    // reporting imports `sign`, not `verify` — it must not appear at all.
    expect(data.impacts.map((i) => i.impactedRepositoryName)).not.toContain("reporting");
    expect(data.summary.direct).toBe(1);
    expect(data.coverage.incomplete_static_graph).toBe(true);
  });

  it("returns found:false with the meaning attached, never a safety claim", async () => {
    const res = await analyze({
      repository_id: built.idByKey.get("island-alone"),
      change_type: "symbol_removed",
      symbol: "anything",
    });
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: Record<string, unknown> }).data as {
      found: boolean;
      impacts: unknown[];
      coverage: { no_impact_meaning: string; analysis_limits: string[] };
    };
    expect(data.found).toBe(false);
    expect(data.impacts).toEqual([]);
    expect(data.coverage.no_impact_meaning).toContain("not evidence that the change is safe");
    expect(data.coverage.analysis_limits.some((l) => /no 'safe' verdict/i.test(l))).toBe(true);
  });

  it("rejects an untyped change by name and says what to send instead", async () => {
    const res = await analyze({
      repository_id: built.idByKey.get("auth-sdk"),
      change_type: "repository_changed",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain("modelled but not implemented");
    expect(body.message).toContain("symbol_removed");
  });

  it("rejects a missing required field, naming it", async () => {
    const res = await analyze({
      repository_id: built.idByKey.get("users-api"),
      change_type: "http_endpoint_removed",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain("http_method");
    expect(body.message).toContain("http_path");
  });

  it("rejects a field that has no meaning for the type rather than ignoring it", async () => {
    const res = await analyze({
      repository_id: built.idByKey.get("users-api"),
      change_type: "http_endpoint_removed",
      http_method: "GET",
      http_path: "/users/:id",
      symbol: "verify",
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain("symbol");
    expect(body.message).toContain("must be omitted");
  });

  it("refuses a repository that is not a member of the workspace", async () => {
    const { row: outsider } = built.harness.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "outsider",
    });
    const res = await analyze({
      repository_id: outsider.repository_id,
      change_type: "package_api_changed",
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { message: string }).message).toContain("not in this workspace");
  });

  it("refuses another tenant entirely", async () => {
    const res = await analyze(
      { repository_id: built.idByKey.get("auth-sdk"), change_type: "package_api_changed" },
      SERVICE_B,
    );
    expect(res.status).toBe(404);
  });

  it("clamps max_hops rather than trusting it", async () => {
    const res = await analyze({
      repository_id: built.idByKey.get("logging-sdk"),
      change_type: "package_api_changed",
      max_hops: 99,
    });
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: Record<string, unknown> }).data as {
      impacts: Array<{ hops: number }>;
      stats: { max_hop_reached: number };
    };
    expect(Math.max(...data.impacts.map((i) => i.hops))).toBeLessThanOrEqual(IMPACT_BOUNDS.hardMaxHops);
  });

  it("returns rejections only when debug is asked for", async () => {
    const plain = await analyze({
      repository_id: built.idByKey.get("auth-sdk"),
      change_type: "symbol_removed",
      symbol: "verify",
    });
    expect(((await plain.json()) as { data: { debug?: unknown } }).data.debug).toBeUndefined();

    const debug = await analyze({
      repository_id: built.idByKey.get("auth-sdk"),
      change_type: "symbol_removed",
      symbol: "verify",
      debug: true,
    });
    const data = ((await debug.json()) as { data: { debug: { rejections: unknown[] } } }).data;
    expect(Array.isArray(data.debug.rejections)).toBe(true);
    // reporting's `sign` import was considered and declined — visible here and nowhere else.
    expect(data.debug.rejections.length).toBeGreaterThan(0);
  });

  it("answers 503 when impact analysis is not wired", async () => {
    const bare = new Hono();
    bare.route("/workspace", createWorkspaceRoutes({ workspaceService: built.harness.service }));
    const res = await post(bare, "/workspace/impact/analyze", {
      workspace_id: built.workspaceId,
      repository_id: built.idByKey.get("auth-sdk"),
      change_type: "package_api_changed",
    });
    expect(res.status).toBe(503);
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  Bounds and the matrix
// ═══════════════════════════════════════════════════════════════════════

describe("POST /workspace/impact/bounds", () => {
  it("publishes the bounds and the matrix rendered from the rules", async () => {
    const res = await post(built.app, "/workspace/impact/bounds", {});
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: Record<string, never> }).data as unknown as {
      max_hops: { default: number; hard_maximum: number };
      supported_change_types: string[];
      propagation_matrix: Array<{
        changeType: string;
        relationType: string;
        allowed: boolean;
        propagationDirection: string | null;
      }>;
    };
    expect(data.max_hops).toEqual({ default: 3, hard_maximum: 5 });
    expect(data.supported_change_types).toEqual([...PHASE_2D_CHANGE_TYPES]);

    const row = (c: string, r: string) =>
      data.propagation_matrix.find((e) => e.changeType === c && e.relationType === r)!;
    // The row every wrong implementation gets wrong, visible to an integrator.
    expect(row("symbol_removed", "package_dependency").allowed).toBe(false);
    expect(row("symbol_removed", "import_dependency").allowed).toBe(true);
    expect(row("http_endpoint_removed", "http_call").allowed).toBe(true);
    expect(row("http_endpoint_removed", "package_dependency").allowed).toBe(false);
    for (const entry of data.propagation_matrix) {
      if (entry.allowed) expect(entry.propagationDirection).toContain("against the stored arrow");
    }
  });
});

// ═══════════════════════════════════════════════════════════════════════
//  The Agent surface
// ═══════════════════════════════════════════════════════════════════════

describe("tools/call → analyze_cross_repository_impact", () => {
  it("advertises the tool with the claims it must not overstate", async () => {
    const res = await post(built.tools, "/tools/list", { knowledge_id: built.workspaceId });
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: { tools: Array<{ name: string; description: string }> } }).data;
    const tool = data.tools.find((t) => t.name === "analyze_cross_repository_impact");
    expect(tool).toBeDefined();
    expect(tool!.description).toContain("reachable ≠ affected");
    expect(tool!.description).toMatch(/不证明代码真的执行过/);
    expect(tool!.description).toMatch(/found=false/);
    expect(tool!.description).toMatch(/safe/);
  });

  it("answers, scoped to the workspace, with coverage attached", async () => {
    const res = await callTool({
      repository_id: built.idByKey.get("users-api"),
      change_type: "http_endpoint_removed",
      http_method: "GET",
      http_path: "/users/:id",
    });
    expect(res.status).toBe(200);
    const data = ((await res.json()) as { data: Record<string, unknown> }).data as {
      found: boolean;
      impacts: Array<{ impactedRepositoryName: string; level: string }>;
      coverage: Record<string, unknown>;
    };
    expect(data.found).toBe(true);
    expect(data.impacts.map((i) => i.impactedRepositoryName)).toEqual(["web-client"]);
    expect(data.coverage.no_impact_meaning).toBeTruthy();
  });

  it("gives the same 400 as the HTTP route for the same mistake", async () => {
    const res = await callTool({
      repository_id: built.idByKey.get("auth-sdk"),
      change_type: "symbol_removed",
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { message: string }).message).toContain("symbol");
  });

  it("does not let an Agent reach the operator knobs", async () => {
    // Passing them is not an error — they are simply not read, so an Agent cannot reshape
    // what "no impact" means. The proof is that the answer is identical either way.
    const plain = await callTool({
      repository_id: built.idByKey.get("auth-sdk"),
      change_type: "symbol_removed",
      symbol: "verify",
    });
    const knobbed = await callTool({
      repository_id: built.idByKey.get("auth-sdk"),
      change_type: "symbol_removed",
      symbol: "verify",
      debug: true,
      min_confidence: 0.99,
      max_expansions: 1,
      timeout_ms: 1,
    });
    const a = ((await plain.json()) as { data: unknown }).data;
    const b = ((await knobbed.json()) as { data: Record<string, unknown> }).data;
    expect(b.debug).toBeUndefined();
    expect(JSON.stringify(b.impacts)).toBe(JSON.stringify((a as { impacts: unknown }).impacts));
  });

  it("never leaks the rejected propagations into an Agent answer", async () => {
    const res = await callTool({
      repository_id: built.idByKey.get("auth-sdk"),
      change_type: "package_api_changed",
    });
    const body = (await res.json()) as { data: { debug?: unknown; stats: { rejections: number } } };
    // The debug BLOCK — a list of repositories the rules considered and declined — must
    // not be reachable from here: an Agent that saw it would read it as a list of maybes.
    expect(body.data.debug).toBeUndefined();
    const json = JSON.stringify(body);
    for (const reason of [
      "edge_cannot_name_change",
      "names_a_different_thing",
      "direction_not_supported",
      "indirect_hop_not_licensed",
      "mixed_semantic_chain",
    ]) {
      expect(json, `rejection reason "${reason}" leaked`).not.toContain(reason);
    }
    // `stats.rejections` stays: it is a COUNT, which tells an operator the engine did
    // consider and decline things, without naming any repository it declined.
    expect(typeof body.data.stats.rejections).toBe("number");
  });
});
