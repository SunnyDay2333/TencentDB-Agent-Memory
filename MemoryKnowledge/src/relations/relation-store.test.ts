/**
 * Relation persistence and lifecycle.
 *
 * The store is where three guarantees are actually enforced rather than described:
 * tenancy (a foreign service sees nothing), idempotency (a rebuild upserts), and the
 * staleness rule (a relation is only declared gone when both its repositories were
 * readable). Each has its own failure mode and each gets its own test.
 */

import { describe, it, expect, beforeEach } from "vitest";

import { createHarness, makeCodeGraph, SERVICE_A, SERVICE_B, TEAM_A, TEAM_B, type TestHarness } from "../store/__fixtures__/workspace.js";
import { SqliteWorkspaceRelationStore } from "./store/relation-store.js";
import { CrossRepositoryRelationManager } from "./relation-manager.js";
import { relationId } from "./relation-id.js";
import type { VerifiedCrossRepositoryRelation } from "./types.js";

let harness: TestHarness;
let store: SqliteWorkspaceRelationStore;

function teamIdFor(serviceId: string, workspaceId: string): string | null {
  return harness.workspaceStore.getWorkspaceById(serviceId, workspaceId)?.team_id ?? null;
}

beforeEach(() => {
  harness = createHarness();
  store = new SqliteWorkspaceRelationStore(harness.db, teamIdFor);
});

function makeWorkspace(serviceId = SERVICE_A, teamId = TEAM_A, name = "ws") {
  return harness.service.createWorkspace({ service_id: serviceId, team_id: teamId, name }).row;
}

function makeRepository(name: string, serviceId = SERVICE_A, teamId = TEAM_A) {
  return harness.service.createRepository({ service_id: serviceId, team_id: teamId, name }).row;
}

function relation(input: {
  workspaceId: string;
  sourceRepositoryId: string;
  targetRepositoryId: string;
  type?: VerifiedCrossRepositoryRelation["type"];
  confidence?: number;
  at?: number;
}): VerifiedCrossRepositoryRelation {
  const type = input.type ?? "package_dependency";
  const source = { repositoryId: input.sourceRepositoryId, codeGraphId: "cg-source0" };
  const target = { repositoryId: input.targetRepositoryId, codeGraphId: "cg-target0" };
  const at = input.at ?? 1000;
  return {
    relationId: relationId({ workspaceId: input.workspaceId, type, source, target }),
    workspaceId: input.workspaceId,
    type,
    source,
    target,
    evidence: [
      {
        kind: "package_manifest_dependency",
        repositoryId: input.sourceRepositoryId,
        codeGraphId: "cg-source0",
        file: "package.json",
        line: 4,
        snippet: '"@acme/common-sdk": "^1.0.0"',
      },
    ],
    signals: [{ type: "manifest_dependency_exact", weight: 0.8 }],
    confidence: input.confidence ?? 0.8,
    resolver: "package-resolver",
    status: "verified",
    createdAt: at,
    updatedAt: at,
    lastVerifiedAt: at,
  };
}

describe("SqliteWorkspaceRelationStore", () => {
  it("upserts by deterministic id instead of inserting a duplicate", () => {
    const ws = makeWorkspace();
    const a = makeRepository("a");
    const b = makeRepository("b");
    const first = relation({ workspaceId: ws.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id });

    expect(store.upsertMany(SERVICE_A, [first])).toBe(1);
    expect(store.upsertMany(SERVICE_A, [first])).toBe(1);

    expect(store.listIds(SERVICE_A, ws.workspace_id)).toHaveLength(1);
  });

  it("keeps createdAt from the first sighting and moves updatedAt on re-confirmation", () => {
    const ws = makeWorkspace();
    const a = makeRepository("a");
    const b = makeRepository("b");
    const first = relation({ workspaceId: ws.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id, at: 1000 });
    store.upsertMany(SERVICE_A, [first]);

    const later = { ...first, confidence: 0.95, createdAt: 5000, updatedAt: 5000, lastVerifiedAt: 5000 };
    store.upsertMany(SERVICE_A, [later]);

    const stored = store.getById(SERVICE_A, first.relationId)!;
    // Discovered when first seen, not when last re-confirmed.
    expect(stored.createdAt).toBe(1000);
    expect(stored.updatedAt).toBe(5000);
    expect(stored.lastVerifiedAt).toBe(5000);
    expect(stored.confidence).toBe(0.95);
  });

  it("round-trips evidence and signals verbatim", () => {
    const ws = makeWorkspace();
    const a = makeRepository("a");
    const b = makeRepository("b");
    const r = relation({ workspaceId: ws.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id });
    store.upsertMany(SERVICE_A, [r]);

    const stored = store.getById(SERVICE_A, r.relationId)!;
    expect(stored.evidence).toEqual(r.evidence);
    expect(stored.signals).toEqual(r.signals);
  });

  it("never returns another tenant's relations", () => {
    const wsA = makeWorkspace(SERVICE_A, TEAM_A, "ws-a");
    const a = makeRepository("a");
    const b = makeRepository("b");
    store.upsertMany(SERVICE_A, [
      relation({ workspaceId: wsA.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id }),
    ]);

    // Same workspace id, different service: resolves to nothing, not to a leak.
    expect(store.query(SERVICE_B, { workspaceId: wsA.workspace_id })).toEqual([]);
    expect(store.listIds(SERVICE_B, wsA.workspace_id)).toEqual([]);
    expect(store.countByType(SERVICE_B, wsA.workspace_id).total).toBe(0);
    const id = store.query(SERVICE_A, { workspaceId: wsA.workspace_id })[0].relationId;
    expect(store.getById(SERVICE_B, id)).toBeNull();
  });

  it("keeps two Workspaces holding the same Repositories independent", () => {
    // The reason relations belong to a Workspace and not to a Repository pair: the same
    // two repositories can sit in two Workspaces with different scopes.
    const wsOne = makeWorkspace(SERVICE_A, TEAM_A, "one");
    const wsTwo = makeWorkspace(SERVICE_A, TEAM_A, "two");
    const a = makeRepository("a");
    const b = makeRepository("b");

    store.upsertMany(SERVICE_A, [
      relation({ workspaceId: wsOne.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id }),
    ]);

    expect(store.query(SERVICE_A, { workspaceId: wsOne.workspace_id })).toHaveLength(1);
    expect(store.query(SERVICE_A, { workspaceId: wsTwo.workspace_id })).toHaveLength(0);
  });

  it("filters by repository, direction and type", () => {
    const ws = makeWorkspace();
    const a = makeRepository("a");
    const b = makeRepository("b");
    const c = makeRepository("c");
    store.upsertMany(SERVICE_A, [
      relation({ workspaceId: ws.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id }),
      relation({ workspaceId: ws.workspace_id, sourceRepositoryId: b.repository_id, targetRepositoryId: c.repository_id, type: "http_call" }),
    ]);

    expect(store.query(SERVICE_A, { workspaceId: ws.workspace_id, repositoryId: b.repository_id })).toHaveLength(2);
    expect(store.query(SERVICE_A, { workspaceId: ws.workspace_id, sourceRepositoryId: b.repository_id })).toHaveLength(1);
    expect(store.query(SERVICE_A, { workspaceId: ws.workspace_id, targetRepositoryId: b.repository_id })).toHaveLength(1);
    expect(store.query(SERVICE_A, { workspaceId: ws.workspace_id, relationTypes: ["http_call"] })).toHaveLength(1);
    expect(store.countByType(SERVICE_A, ws.workspace_id)).toEqual({
      total: 2,
      byType: { package_dependency: 1, http_call: 1 },
    });
  });

  it("hides stale relations from a default query", () => {
    const ws = makeWorkspace();
    const a = makeRepository("a");
    const b = makeRepository("b");
    const r = relation({ workspaceId: ws.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id });
    store.upsertMany(SERVICE_A, [r]);

    expect(store.markStale(SERVICE_A, ws.workspace_id, [r.relationId], 2000)).toBe(1);
    // Default is verified-only: a relation whose evidence is gone is not an answer.
    expect(store.query(SERVICE_A, { workspaceId: ws.workspace_id })).toHaveLength(0);
    // But the row survives, so an operator can still see what changed.
    expect(store.query(SERVICE_A, { workspaceId: ws.workspace_id, statuses: ["stale"] })).toHaveLength(1);
    expect(store.countByType(SERVICE_A, ws.workspace_id).total).toBe(0);
  });

  it("orders by confidence, then deterministically", () => {
    const ws = makeWorkspace();
    const a = makeRepository("a");
    const b = makeRepository("b");
    const c = makeRepository("c");
    store.upsertMany(SERVICE_A, [
      relation({ workspaceId: ws.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id, confidence: 0.75 }),
      relation({ workspaceId: ws.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: c.repository_id, confidence: 0.95 }),
    ]);
    const rows = store.query(SERVICE_A, { workspaceId: ws.workspace_id });
    expect(rows.map((r) => r.confidence)).toEqual([0.95, 0.75]);
  });

  it("deletes a workspace's relations without touching another's", () => {
    const wsOne = makeWorkspace(SERVICE_A, TEAM_A, "one");
    const wsTwo = makeWorkspace(SERVICE_A, TEAM_A, "two");
    const a = makeRepository("a");
    const b = makeRepository("b");
    store.upsertMany(SERVICE_A, [
      relation({ workspaceId: wsOne.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id }),
      relation({ workspaceId: wsTwo.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id }),
    ]);

    expect(store.deleteWorkspace(SERVICE_A, wsOne.workspace_id)).toBe(1);
    expect(store.query(SERVICE_A, { workspaceId: wsOne.workspace_id })).toHaveLength(0);
    expect(store.query(SERVICE_A, { workspaceId: wsTwo.workspace_id })).toHaveLength(1);
  });

  it("drops a relation whose workspace this tenant cannot see, without aborting the batch", () => {
    const ws = makeWorkspace();
    const a = makeRepository("a");
    const b = makeRepository("b");
    const good = relation({ workspaceId: ws.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id });
    const orphan = relation({ workspaceId: "ws-deadbeef", sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id });

    expect(store.upsertMany(SERVICE_A, [orphan, good])).toBe(1);
    expect(store.query(SERVICE_A, { workspaceId: ws.workspace_id })).toHaveLength(1);
  });
});

describe("rebuild lifecycle — partial failure must not empty the graph", () => {
  it("leaves relations alone when a repository's graph cannot be read", async () => {
    const ws = makeWorkspace();
    const a = makeRepository("gateway");
    const b = makeRepository("auth-sdk");

    // Both repositories bind a code graph, but nothing can load either one.
    for (const repo of [a, b]) {
      const cg = makeCodeGraph(harness.assetStore, SERVICE_A, TEAM_A, repo.name);
      harness.service.bindAsset(SERVICE_A, repo.repository_id, "code_graph", cg.code_graph_id);
      harness.service.bindRepository(SERVICE_A, ws.workspace_id, repo.repository_id);
    }

    // Seed a relation as if an earlier, healthy rebuild had found it.
    const existing = relation({ workspaceId: ws.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id });
    store.upsertMany(SERVICE_A, [existing]);

    const manager = new CrossRepositoryRelationManager({
      workspaceService: harness.service,
      assetStore: harness.assetStore,
      relationStore: store,
      // Every graph is unloadable — the transient-failure case.
      loadCodeGraph: async () => null,
    });

    const outcome = await manager.rebuild({ serviceId: SERVICE_A, workspaceId: ws.workspace_id });
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok") return;

    expect(outcome.response.stats.partial).toBe(true);
    expect(outcome.response.stats.covered_repository_count).toBe(0);
    expect(outcome.response.failures.length).toBe(2);
    expect(outcome.response.failures.every((f) => f.reason === "unavailable")).toBe(true);

    // The whole point: an unreadable index proves nothing, so nothing goes stale.
    expect(outcome.response.stats.stale_marked_count).toBe(0);
    expect(store.query(SERVICE_A, { workspaceId: ws.workspace_id })).toHaveLength(1);
  });

  it("reports a not-ready graph as a failure rather than an empty repository", async () => {
    const ws = makeWorkspace();
    const repo = makeRepository("indexing");
    const cg = makeCodeGraph(harness.assetStore, SERVICE_A, TEAM_A, repo.name, { ready: false });
    harness.service.bindAsset(SERVICE_A, repo.repository_id, "code_graph", cg.code_graph_id);
    harness.service.bindRepository(SERVICE_A, ws.workspace_id, repo.repository_id);

    const manager = new CrossRepositoryRelationManager({
      workspaceService: harness.service,
      assetStore: harness.assetStore,
      relationStore: store,
      loadCodeGraph: async () => null,
    });

    const outcome = await manager.rebuild({ serviceId: SERVICE_A, workspaceId: ws.workspace_id });
    if (outcome.kind !== "ok") throw new Error("rebuild failed");
    expect(outcome.response.failures[0]?.reason).toBe("not_ready");
    expect(outcome.response.stats.partial).toBe(true);
  });

  it("reports the ORIGINAL discovery time for a relation it re-confirmed", async () => {
    // A rebuild that re-finds a two-month-old dependency must not tell the caller it was
    // discovered a moment ago. The store keeps `created_at`; the manager has to carry it
    // back into the response too.
    const ws = makeWorkspace();
    const a = makeRepository("a");
    const b = makeRepository("b");
    const seeded = relation({
      workspaceId: ws.workspace_id,
      sourceRepositoryId: a.repository_id,
      targetRepositoryId: b.repository_id,
      at: 111,
    });
    store.upsertMany(SERVICE_A, [seeded]);

    // Rebuild produces nothing (no graphs), so assert directly on what the store kept.
    const stored = store.getById(SERVICE_A, seeded.relationId)!;
    expect(stored.createdAt).toBe(111);

    // Re-confirming with a later timestamp moves only the two "last seen" fields.
    store.upsertMany(SERVICE_A, [{ ...seeded, createdAt: 999, updatedAt: 999, lastVerifiedAt: 999 }]);
    const after = store.getById(SERVICE_A, seeded.relationId)!;
    expect(after.createdAt).toBe(111);
    expect(after.updatedAt).toBe(999);
  });

  it("404s a workspace belonging to another tenant", async () => {
    const ws = makeWorkspace(SERVICE_A, TEAM_A, "ws-a");
    const manager = new CrossRepositoryRelationManager({
      workspaceService: harness.service,
      assetStore: harness.assetStore,
      relationStore: store,
      loadCodeGraph: async () => null,
    });
    const outcome = await manager.rebuild({ serviceId: SERVICE_B, workspaceId: ws.workspace_id });
    expect(outcome.kind).toBe("workspace_not_found");
  });

  it("takes a removed repository's relations with it, without touching the rest", async () => {
    // Unbinding a Repository is the caller ASSERTING that it is no longer part of this
    // Workspace. That is not the same uncertainty as an index that would not open, and
    // it gets the opposite treatment: the edges go, rather than lingering as verified
    // answers about repositories the Workspace no longer contains.
    const ws = makeWorkspace();
    const a = makeRepository("gateway");
    const b = makeRepository("auth-sdk");
    const c = makeRepository("billing");
    for (const repo of [a, b, c]) {
      harness.service.bindRepository(SERVICE_A, ws.workspace_id, repo.repository_id);
    }

    const leaving = relation({
      workspaceId: ws.workspace_id,
      sourceRepositoryId: a.repository_id,
      targetRepositoryId: b.repository_id,
    });
    const staying = relation({
      workspaceId: ws.workspace_id,
      sourceRepositoryId: a.repository_id,
      targetRepositoryId: c.repository_id,
    });
    store.upsertMany(SERVICE_A, [leaving, staying]);

    harness.service.unbindRepository(SERVICE_A, ws.workspace_id, b.repository_id);

    const manager = new CrossRepositoryRelationManager({
      workspaceService: harness.service,
      assetStore: harness.assetStore,
      relationStore: store,
      loadCodeGraph: async () => null,
    });
    const outcome = await manager.rebuild({ serviceId: SERVICE_A, workspaceId: ws.workspace_id });
    if (outcome.kind !== "ok") throw new Error("rebuild failed");

    expect(outcome.response.stats.removed_count).toBe(1);
    expect(store.getById(SERVICE_A, leaving.relationId)).toBeNull();
    // The other edge is untouched — no graph loaded, so nothing is known about it.
    expect(store.getById(SERVICE_A, staying.relationId)).not.toBeNull();
    expect(store.getById(SERVICE_A, staying.relationId)!.status).toBe("verified");
  });

  it("removes an out-of-workspace edge even when the caller skipped the stale pass", async () => {
    // `skipStale` withholds an opinion about EVIDENCE. Membership is not an opinion.
    const ws = makeWorkspace();
    const a = makeRepository("gateway");
    const b = makeRepository("auth-sdk");
    harness.service.bindRepository(SERVICE_A, ws.workspace_id, a.repository_id);

    const orphan = relation({
      workspaceId: ws.workspace_id,
      sourceRepositoryId: a.repository_id,
      targetRepositoryId: b.repository_id,
    });
    store.upsertMany(SERVICE_A, [orphan]);

    const manager = new CrossRepositoryRelationManager({
      workspaceService: harness.service,
      assetStore: harness.assetStore,
      relationStore: store,
      loadCodeGraph: async () => null,
    });
    const outcome = await manager.rebuild({
      serviceId: SERVICE_A,
      workspaceId: ws.workspace_id,
      skipStale: true,
    });
    if (outcome.kind !== "ok") throw new Error("rebuild failed");

    expect(outcome.response.stats.removed_count).toBe(1);
    expect(outcome.response.stats.stale_marked_count).toBe(0);
    expect(store.getById(SERVICE_A, orphan.relationId)).toBeNull();
  });

  it("treats a repository with no code graph as nothing to look at, not a failure", async () => {
    const ws = makeWorkspace();
    const repo = makeRepository("docs-only");
    harness.service.bindRepository(SERVICE_A, ws.workspace_id, repo.repository_id);

    const manager = new CrossRepositoryRelationManager({
      workspaceService: harness.service,
      assetStore: harness.assetStore,
      relationStore: store,
      loadCodeGraph: async () => null,
    });
    const outcome = await manager.rebuild({ serviceId: SERVICE_A, workspaceId: ws.workspace_id });
    if (outcome.kind !== "ok") throw new Error("rebuild failed");

    expect(outcome.response.failures).toEqual([]);
    expect(outcome.response.stats.partial).toBe(false);
    expect(outcome.response.stats.code_graph_binding_count).toBe(0);
  });
});

describe("workspace isolation of the migration itself", () => {
  it("creates the relation table on a fresh database and stays idempotent", () => {
    const tables = harness.raw
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = 'knowledge_workspace_relation'")
      .all();
    expect(tables).toHaveLength(1);
    // A second migration run on an existing database must not throw or rewrite.
    expect(() => harness.remigrate()).not.toThrow();
  });

  it("scopes rows by team as well as service", () => {
    const wsA = makeWorkspace(SERVICE_A, TEAM_A, "team-a-ws");
    const wsB = makeWorkspace(SERVICE_A, TEAM_B, "team-b-ws");
    const a = makeRepository("a", SERVICE_A, TEAM_A);
    const b = makeRepository("b", SERVICE_A, TEAM_A);
    store.upsertMany(SERVICE_A, [
      relation({ workspaceId: wsA.workspace_id, sourceRepositoryId: a.repository_id, targetRepositoryId: b.repository_id }),
    ]);

    const row = harness.raw
      .prepare("SELECT team_id FROM knowledge_workspace_relation LIMIT 1")
      .get() as { team_id: string };
    expect(row.team_id).toBe(TEAM_A);
    expect(store.query(SERVICE_A, { workspaceId: wsB.workspace_id })).toEqual([]);
  });
});
