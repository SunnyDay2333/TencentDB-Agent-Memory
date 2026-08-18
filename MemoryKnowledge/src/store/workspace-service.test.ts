import { describe, it, expect, beforeEach } from "vitest";

import {
  createHarness,
  makeWiki,
  makeCodeGraph,
  seedTenRepositories,
  SERVICE_A,
  SERVICE_B,
  TEAM_A,
  TEAM_B,
  type TestHarness,
} from "./__fixtures__/workspace.js";

let h: TestHarness;

beforeEach(() => {
  h = createHarness();
});

describe("bindRepository tenancy rules", () => {
  it("binds when service and team match", () => {
    const { row: workspace } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "C" });
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });

    const first = h.service.bindRepository(SERVICE_A, workspace.workspace_id, repository.repository_id, TEAM_A);
    expect(first).toEqual({ kind: "ok", created: true });

    // Idempotent: second bind reports created=false, no duplicate.
    const second = h.service.bindRepository(SERVICE_A, workspace.workspace_id, repository.repository_id, TEAM_A);
    expect(second).toEqual({ kind: "ok", created: false });
    expect(h.service.listWorkspaceRepositories(SERVICE_A, workspace.workspace_id)).toHaveLength(1);
  });

  it("rejects a cross-team bind", () => {
    const { row: workspace } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "C" });
    const { row: foreign } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_B, name: "P" });

    expect(h.service.bindRepository(SERVICE_A, workspace.workspace_id, foreign.repository_id, TEAM_A))
      .toEqual({ kind: "team_mismatch" });
    expect(h.service.listWorkspaceRepositories(SERVICE_A, workspace.workspace_id)).toHaveLength(0);
  });

  it("rejects a cross-service bind without revealing the target", () => {
    const { row: workspace } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "C" });
    const { row: foreign } = h.service.createRepository({ service_id: SERVICE_B, team_id: TEAM_A, name: "P" });

    // From service A the foreign repository simply does not exist.
    expect(h.service.bindRepository(SERVICE_A, workspace.workspace_id, foreign.repository_id, TEAM_A))
      .toEqual({ kind: "repository_not_found" });
    // And the workspace is invisible from service B.
    expect(h.service.bindRepository(SERVICE_B, workspace.workspace_id, foreign.repository_id, TEAM_A))
      .toEqual({ kind: "workspace_not_found" });
  });

  it("rejects when the caller names a team the workspace does not belong to", () => {
    const { row: workspace } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "C" });
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });

    expect(h.service.bindRepository(SERVICE_A, workspace.workspace_id, repository.repository_id, TEAM_B))
      .toEqual({ kind: "team_mismatch" });
  });
});

describe("bindAsset rules", () => {
  it("binds a wiki from the same service and team, idempotently", () => {
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");

    expect(h.service.bindAsset(SERVICE_A, repository.repository_id, "wiki", wiki.wiki_id, TEAM_A))
      .toEqual({ kind: "ok", created: true });
    expect(h.service.bindAsset(SERVICE_A, repository.repository_id, "wiki", wiki.wiki_id, TEAM_A))
      .toEqual({ kind: "ok", created: false });
    expect(h.service.listRepositoryAssets(SERVICE_A, repository.repository_id)).toHaveLength(1);
  });

  it("binds several wikis to one repository", () => {
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "LightRAG" });
    for (const name of ["paper", "readme", "docs"]) {
      const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, name);
      expect(h.service.bindAsset(SERVICE_A, repository.repository_id, "wiki", wiki.wiki_id, TEAM_A).kind).toBe("ok");
    }
    expect(h.service.listRepositoryAssets(SERVICE_A, repository.repository_id)).toHaveLength(3);
  });

  it("rejects a wiki owned by a different team", () => {
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    const foreignWiki = makeWiki(h.assetStore, SERVICE_A, TEAM_B, "W");

    expect(h.service.bindAsset(SERVICE_A, repository.repository_id, "wiki", foreignWiki.wiki_id, TEAM_A))
      .toEqual({ kind: "team_mismatch" });
    expect(h.service.listRepositoryAssets(SERVICE_A, repository.repository_id)).toHaveLength(0);
  });

  it("rejects a wiki owned by a different service", () => {
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    const foreignWiki = makeWiki(h.assetStore, SERVICE_B, TEAM_A, "W");

    expect(h.service.bindAsset(SERVICE_A, repository.repository_id, "wiki", foreignWiki.wiki_id, TEAM_A))
      .toEqual({ kind: "asset_not_found" });
  });

  it("rejects a wiki id that does not exist", () => {
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    expect(h.service.bindAsset(SERVICE_A, repository.repository_id, "wiki", "wiki-00000000", TEAM_A))
      .toEqual({ kind: "asset_not_found" });
  });

  it("binds a code_graph through the same abstraction as a wiki", () => {
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    const cg = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_A, "auth-service");

    expect(h.service.bindAsset(SERVICE_A, repository.repository_id, "code_graph", cg.code_graph_id, TEAM_A))
      .toEqual({ kind: "ok", created: true });
    // Idempotent, exactly like the wiki path.
    expect(h.service.bindAsset(SERVICE_A, repository.repository_id, "code_graph", cg.code_graph_id, TEAM_A))
      .toEqual({ kind: "ok", created: false });

    const assets = h.service.listRepositoryAssets(SERVICE_A, repository.repository_id)!;
    expect(assets).toHaveLength(1);
    expect(assets[0]).toMatchObject({ asset_type: "code_graph", asset_id: cg.code_graph_id });
  });

  it("carries a wiki and a code_graph on the same repository", () => {
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");
    const cg = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_A, "auth-service");

    h.service.bindAsset(SERVICE_A, repository.repository_id, "wiki", wiki.wiki_id, TEAM_A);
    h.service.bindAsset(SERVICE_A, repository.repository_id, "code_graph", cg.code_graph_id, TEAM_A);

    expect(h.service.listRepositoryAssets(SERVICE_A, repository.repository_id, "wiki")).toHaveLength(1);
    expect(h.service.listRepositoryAssets(SERVICE_A, repository.repository_id, "code_graph")).toHaveLength(1);
    expect(h.service.listRepositoryAssets(SERVICE_A, repository.repository_id)).toHaveLength(2);
  });

  it("applies the same tenancy rules to a code_graph binding", () => {
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });

    // Missing asset.
    expect(h.service.bindAsset(SERVICE_A, repository.repository_id, "code_graph", "cg-00000000", TEAM_A))
      .toEqual({ kind: "asset_not_found" });
    // Another team inside the same service.
    const otherTeam = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_B, "other-team-repo");
    expect(h.service.bindAsset(SERVICE_A, repository.repository_id, "code_graph", otherTeam.code_graph_id, TEAM_A))
      .toEqual({ kind: "team_mismatch" });
    // Another tenant entirely — resolves as if it did not exist.
    const otherService = makeCodeGraph(h.assetStore, SERVICE_B, TEAM_A, "other-tenant-repo");
    expect(h.service.bindAsset(SERVICE_A, repository.repository_id, "code_graph", otherService.code_graph_id, TEAM_A))
      .toEqual({ kind: "asset_not_found" });

    expect(h.service.listRepositoryAssets(SERVICE_A, repository.repository_id)).toHaveLength(0);
  });

  it("unbinding a code_graph leaves the original asset alive", () => {
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    const cg = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_A, "auth-service");
    h.service.bindAsset(SERVICE_A, repository.repository_id, "code_graph", cg.code_graph_id, TEAM_A);

    expect(h.service.unbindAsset(SERVICE_A, repository.repository_id, "code_graph", cg.code_graph_id, TEAM_A))
      .toEqual({ kind: "ok", removed: true });
    expect(h.service.listRepositoryAssets(SERVICE_A, repository.repository_id)).toHaveLength(0);
    expect(h.assetStore.getCodeGraphById(SERVICE_A, cg.code_graph_id)).not.toBeNull();
  });

  it("rejects an unknown asset type outright", () => {
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    expect(h.service.bindAsset(SERVICE_A, repository.repository_id, "vector_db", "x-1", TEAM_A))
      .toEqual({ kind: "unsupported_asset_type", assetType: "vector_db" });
    expect(h.service.unbindAsset(SERVICE_A, repository.repository_id, "vector_db", "x-1", TEAM_A))
      .toEqual({ kind: "unsupported_asset_type", assetType: "vector_db" });
  });

  it("unbinds a wiki without deleting it", () => {
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");
    h.service.bindAsset(SERVICE_A, repository.repository_id, "wiki", wiki.wiki_id, TEAM_A);

    expect(h.service.unbindAsset(SERVICE_A, repository.repository_id, "wiki", wiki.wiki_id, TEAM_A))
      .toEqual({ kind: "ok", removed: true });
    expect(h.service.listRepositoryAssets(SERVICE_A, repository.repository_id)).toHaveLength(0);
    expect(h.assetStore.getWikiById(SERVICE_A, wiki.wiki_id)).not.toBeNull();
    // Removing again is a no-op.
    expect(h.service.unbindAsset(SERVICE_A, repository.repository_id, "wiki", wiki.wiki_id, TEAM_A))
      .toEqual({ kind: "ok", removed: false });
  });

  it("hides another tenant's repository from every binding operation", () => {
    const { row: repository } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");
    expect(h.service.bindAsset(SERVICE_B, repository.repository_id, "wiki", wiki.wiki_id, TEAM_A))
      .toEqual({ kind: "repository_not_found" });
    expect(h.service.listRepositoryAssets(SERVICE_B, repository.repository_id)).toBeNull();
  });
});

describe("acceptance: one workspace, ten repositories", () => {
  it("organises ten repositories with one wiki each", () => {
    const fixture = seedTenRepositories(h);
    const members = h.service.listWorkspaceRepositories(SERVICE_A, fixture.workspaceId);
    expect(members).toHaveLength(10);
    for (const repository of members) {
      expect(h.service.listRepositoryAssets(SERVICE_A, repository.repository_id, "wiki")).toHaveLength(1);
    }
  });

  it("supports a repository with multiple wikis inside the workspace", () => {
    const fixture = seedTenRepositories(h);
    const repositoryId = fixture.repositoryIds[0];
    const extra = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "Extra Wiki");
    h.service.bindAsset(SERVICE_A, repositoryId, "wiki", extra.wiki_id, TEAM_A);

    const expanded = h.service.expandWorkspace(SERVICE_A, fixture.workspaceId)!;
    expect(expanded.repositories).toHaveLength(10);
    expect(expanded.repositories[0].assets).toHaveLength(2);
    expect(expanded.repositories.reduce((n, p) => n + p.assets.length, 0)).toBe(11);
  });
});

describe("expandWorkspace", () => {
  it("returns null for a workspace outside the service", () => {
    const fixture = seedTenRepositories(h);
    expect(h.service.expandWorkspace(SERVICE_B, fixture.workspaceId)).toBeNull();
  });

  it("narrows to a repository subset and preserves workspace order", () => {
    const fixture = seedTenRepositories(h);
    const subset = [fixture.repositoryIds[4], fixture.repositoryIds[1]];
    const expanded = h.service.expandWorkspace(SERVICE_A, fixture.workspaceId, subset)!;

    expect(expanded.repositories.map((p) => p.repository.repository_id)).toEqual([
      fixture.repositoryIds[1],
      fixture.repositoryIds[4],
    ]);
    expect(expanded.unknownRepositoryIds).toEqual([]);
  });

  it("collapses duplicate repository_ids to a single repository", () => {
    const fixture = seedTenRepositories(h);
    const expanded = h.service.expandWorkspace(SERVICE_A, fixture.workspaceId, [
      fixture.repositoryIds[2],
      fixture.repositoryIds[2],
    ])!;
    expect(expanded.repositories).toHaveLength(1);
  });

  it("reports repository_ids that are not members instead of silently ignoring them", () => {
    const fixture = seedTenRepositories(h);
    const { row: outsider } = h.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "Outsider",
    });
    const expanded = h.service.expandWorkspace(SERVICE_A, fixture.workspaceId, [
      fixture.repositoryIds[0],
      outsider.repository_id,
      "repo-00000000",
    ])!;
    expect(expanded.repositories).toHaveLength(1);
    expect(expanded.unknownRepositoryIds).toEqual([outsider.repository_id, "repo-00000000"]);
  });

  it("returns an empty expansion for an empty workspace", () => {
    const { row } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "Empty" });
    const expanded = h.service.expandWorkspace(SERVICE_A, row.workspace_id)!;
    expect(expanded.repositories).toEqual([]);
    expect(expanded.workspace.workspace_id).toBe(row.workspace_id);
  });
});
