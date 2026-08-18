import { describe, it, expect, beforeEach } from "vitest";

import {
  createHarness,
  makeWiki,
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

describe("runtime migration", () => {
  it("is idempotent — running it twice keeps data and schema intact", () => {
    const { row: workspace } = h.workspaceStore.createWorkspace({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "RAG Related Work",
    });

    expect(() => h.remigrate()).not.toThrow();
    expect(() => h.remigrate()).not.toThrow();

    expect(h.workspaceStore.getWorkspaceById(SERVICE_A, workspace.workspace_id)).not.toBeNull();
  });

  it("adds the four composite-asset tables to a database that predates them", () => {
    // Simulate an old DB: drop the new tables, then re-run the migration.
    for (const t of [
      "knowledge_repository_asset",
      "knowledge_workspace_repository",
      "knowledge_repository",
      "knowledge_workspace",
    ]) {
      h.raw.exec(`DROP TABLE ${t};`);
    }
    // Pre-existing wiki data must survive the upgrade untouched.
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "Legacy Wiki");

    h.remigrate();

    const tables = h.raw
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all() as Array<{ name: string }>;
    const names = new Set(tables.map((t) => t.name));
    expect(names.has("knowledge_workspace")).toBe(true);
    expect(names.has("knowledge_repository")).toBe(true);
    expect(names.has("knowledge_workspace_repository")).toBe(true);
    expect(names.has("knowledge_repository_asset")).toBe(true);

    expect(h.assetStore.getWikiById(SERVICE_A, wiki.wiki_id)).not.toBeNull();
    // And the freshly created tables are usable.
    const { row } = h.workspaceStore.createWorkspace({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "After Upgrade",
    });
    expect(row.workspace_id).toMatch(/^ws-/);
  });
});

describe("workspace CRUD", () => {
  it("creates with a ws- id and is idempotent on (service, team, name)", () => {
    const first = h.workspaceStore.createWorkspace({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "RAG Related Work",
      description: "ten related works",
    });
    expect(first.existed).toBe(false);
    expect(first.row.workspace_id).toMatch(/^ws-[0-9a-z]{8}$/);

    const second = h.workspaceStore.createWorkspace({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "RAG Related Work",
    });
    expect(second.existed).toBe(true);
    expect(second.row.workspace_id).toBe(first.row.workspace_id);
    expect(h.workspaceStore.countWorkspaces(SERVICE_A, TEAM_A)).toBe(1);
  });

  it("allows the same name in a different team or a different service", () => {
    const a = h.workspaceStore.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "Shared" });
    const b = h.workspaceStore.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_B, name: "Shared" });
    const c = h.workspaceStore.createWorkspace({ service_id: SERVICE_B, team_id: TEAM_A, name: "Shared" });
    expect(new Set([a.row.workspace_id, b.row.workspace_id, c.row.workspace_id]).size).toBe(3);
  });

  it("never resolves another tenant's workspace by id", () => {
    const { row } = h.workspaceStore.createWorkspace({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "Private",
    });
    expect(h.workspaceStore.getWorkspaceById(SERVICE_B, row.workspace_id)).toBeNull();
    expect(h.workspaceStore.updateWorkspace(SERVICE_B, row.workspace_id, { name: "Hijacked" })).toBeNull();
    expect(h.workspaceStore.deleteWorkspace(SERVICE_B, row.workspace_id)).toBe(false);
    // Still intact for its real owner.
    expect(h.workspaceStore.getWorkspaceById(SERVICE_A, row.workspace_id)?.name).toBe("Private");
  });

  it("updates name/description/visibility", () => {
    const { row } = h.workspaceStore.createWorkspace({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "Old",
    });
    const updated = h.workspaceStore.updateWorkspace(SERVICE_A, row.workspace_id, {
      name: "New",
      description: "desc",
      visibility: "private",
    });
    expect(updated?.name).toBe("New");
    expect(updated?.description).toBe("desc");
    expect(updated?.visibility).toBe("private");
  });
});

describe("repository CRUD", () => {
  it("creates with a repo- id, persists arrays and is idempotent on name", () => {
    const first = h.workspaceStore.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "LightRAG",
      repository_urls: ["https://example.com/lightrag"],
      tags: ["rag", "graph"],
    });
    expect(first.existed).toBe(false);
    expect(first.row.repository_id).toMatch(/^repo-[0-9a-z]{8}$/);
    expect(first.row.repository_urls).toEqual(["https://example.com/lightrag"]);
    expect(first.row.tags).toEqual(["rag", "graph"]);

    const again = h.workspaceStore.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "LightRAG",
    });
    expect(again.existed).toBe(true);
    expect(again.row.repository_id).toBe(first.row.repository_id);
  });

  it("lists well past ten repositories (10 is not a cap)", () => {
    for (let i = 0; i < 120; i++) {
      h.workspaceStore.createRepository({
        service_id: SERVICE_A,
        team_id: TEAM_A,
        name: `P${String(i).padStart(3, "0")}`,
      });
    }
    expect(h.workspaceStore.countRepositories(SERVICE_A, TEAM_A)).toBe(120);
    expect(h.workspaceStore.listRepositories(SERVICE_A, TEAM_A, { limit: 200 })).toHaveLength(120);
    const page2 = h.workspaceStore.listRepositories(SERVICE_A, TEAM_A, { limit: 50, offset: 100 });
    expect(page2).toHaveLength(20);
  });

  it("never resolves another tenant's repository by id", () => {
    const { row } = h.workspaceStore.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "Private",
    });
    expect(h.workspaceStore.getRepositoryById(SERVICE_B, row.repository_id)).toBeNull();
    expect(h.workspaceStore.deleteRepository(SERVICE_B, row.repository_id)).toBe(false);
  });
});

describe("workspace ↔ repository binding", () => {
  it("binds ten repositories into one workspace in a stable order", () => {
    const fixture = seedTenRepositories(h);
    const members = h.workspaceStore.listWorkspaceRepositories(SERVICE_A, fixture.workspaceId);
    expect(members).toHaveLength(10);
    expect(members.map((p) => p.name)).toEqual(
      Array.from({ length: 10 }, (_, i) => `Repository ${String(i + 1).padStart(2, "0")}`),
    );
    // Repeated reads keep the same order.
    expect(h.workspaceStore.listWorkspaceRepositories(SERVICE_A, fixture.workspaceId).map((p) => p.repository_id))
      .toEqual(members.map((p) => p.repository_id));
  });

  it("is idempotent — re-binding creates no duplicate row", () => {
    const fixture = seedTenRepositories(h);
    const repositoryId = fixture.repositoryIds[0];

    const again = h.workspaceStore.bindRepository(fixture.workspaceId, repositoryId);
    expect(again.existed).toBe(true);
    expect(h.workspaceStore.listWorkspaceRepositories(SERVICE_A, fixture.workspaceId)).toHaveLength(10);

    const rows = h.raw
      .prepare("SELECT COUNT(*) AS n FROM knowledge_workspace_repository WHERE workspace_id = ? AND repository_id = ?")
      .get(fixture.workspaceId, repositoryId) as { n: number };
    expect(rows.n).toBe(1);
  });

  it("lets one repository belong to several workspaces", () => {
    const { row: repository } = h.workspaceStore.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "GraphRAG",
    });
    const names = ["RAG Related Work", "Graph Methods", "Baselines"];
    const workspaceIds = names.map((name) => {
      const { row } = h.workspaceStore.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name });
      h.workspaceStore.bindRepository(row.workspace_id, repository.repository_id);
      return row.workspace_id;
    });

    const belongs = h.workspaceStore.listRepositoryWorkspaces(SERVICE_A, repository.repository_id);
    expect(belongs.map((c) => c.workspace_id).sort()).toEqual([...workspaceIds].sort());
    for (const id of workspaceIds) {
      expect(h.workspaceStore.listWorkspaceRepositories(SERVICE_A, id)).toHaveLength(1);
    }
  });

  it("unbinds without deleting the repository", () => {
    const fixture = seedTenRepositories(h);
    const repositoryId = fixture.repositoryIds[3];
    expect(h.workspaceStore.unbindRepository(fixture.workspaceId, repositoryId)).toBe(true);
    expect(h.workspaceStore.listWorkspaceRepositories(SERVICE_A, fixture.workspaceId)).toHaveLength(9);
    expect(h.workspaceStore.getRepositoryById(SERVICE_A, repositoryId)).not.toBeNull();
    // Second unbind is a no-op, not an error.
    expect(h.workspaceStore.unbindRepository(fixture.workspaceId, repositoryId)).toBe(false);
  });
});

describe("repository ↔ asset binding", () => {
  it("binds several wikis to one repository and is idempotent", () => {
    const { row: repository } = h.workspaceStore.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "LightRAG",
    });
    const w1 = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "paper");
    const w2 = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "readme");
    const w3 = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "docs");

    for (const w of [w1, w2, w3]) h.workspaceStore.bindAsset(repository.repository_id, "wiki", w.wiki_id);
    expect(h.workspaceStore.listRepositoryAssets(repository.repository_id)).toHaveLength(3);

    const dup = h.workspaceStore.bindAsset(repository.repository_id, "wiki", w2.wiki_id);
    expect(dup.existed).toBe(true);
    expect(h.workspaceStore.listRepositoryAssets(repository.repository_id)).toHaveLength(3);
  });

  it("filters by asset type and supports the reserved code_graph type at the storage layer", () => {
    const { row: repository } = h.workspaceStore.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "P",
    });
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "w");
    h.workspaceStore.bindAsset(repository.repository_id, "wiki", wiki.wiki_id);
    h.workspaceStore.bindAsset(repository.repository_id, "code_graph", "cg-abcdefgh");

    expect(h.workspaceStore.listRepositoryAssets(repository.repository_id)).toHaveLength(2);
    expect(h.workspaceStore.listRepositoryAssets(repository.repository_id, "wiki")).toHaveLength(1);
    expect(h.workspaceStore.listRepositoryAssets(repository.repository_id, "code_graph")).toHaveLength(1);
  });

  it("batch-loads assets for many repositories at once", () => {
    const fixture = seedTenRepositories(h);
    const rows = h.workspaceStore.listAssetsForRepositories(fixture.repositoryIds, "wiki");
    expect(rows).toHaveLength(10);
    expect(new Set(rows.map((r) => r.repository_id)).size).toBe(10);
    expect(h.workspaceStore.listAssetsForRepositories([])).toEqual([]);
  });
});

describe("deletion never cascades into wiki assets", () => {
  it("deleting a workspace keeps repositories and wikis alive", () => {
    const fixture = seedTenRepositories(h);
    const wikiIds = [...fixture.wikiIdsByRepository.values()].flat();

    expect(h.workspaceStore.deleteWorkspace(SERVICE_A, fixture.workspaceId)).toBe(true);
    expect(h.workspaceStore.getWorkspaceById(SERVICE_A, fixture.workspaceId)).toBeNull();

    for (const repositoryId of fixture.repositoryIds) {
      expect(h.workspaceStore.getRepositoryById(SERVICE_A, repositoryId)).not.toBeNull();
      expect(h.workspaceStore.listRepositoryAssets(repositoryId)).toHaveLength(1);
    }
    for (const wikiId of wikiIds) {
      expect(h.assetStore.getWikiById(SERVICE_A, wikiId)).not.toBeNull();
    }
    // Binding rows are cleaned up, no orphans left behind.
    const orphans = h.raw
      .prepare("SELECT COUNT(*) AS n FROM knowledge_workspace_repository WHERE workspace_id = ?")
      .get(fixture.workspaceId) as { n: number };
    expect(orphans.n).toBe(0);
  });

  it("deleting a repository keeps its wikis alive and drops only its bindings", () => {
    const fixture = seedTenRepositories(h);
    const repositoryId = fixture.repositoryIds[0];
    const wikiId = fixture.wikiIdsByRepository.get(repositoryId)![0];

    expect(h.workspaceStore.deleteRepository(SERVICE_A, repositoryId)).toBe(true);
    expect(h.workspaceStore.getRepositoryById(SERVICE_A, repositoryId)).toBeNull();
    expect(h.assetStore.getWikiById(SERVICE_A, wikiId)).not.toBeNull();
    expect(h.workspaceStore.listRepositoryAssets(repositoryId)).toHaveLength(0);
    expect(h.workspaceStore.listWorkspaceRepositories(SERVICE_A, fixture.workspaceId)).toHaveLength(9);
  });
});
