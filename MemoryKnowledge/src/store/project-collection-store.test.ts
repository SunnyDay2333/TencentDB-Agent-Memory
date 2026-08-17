import { describe, it, expect, beforeEach } from "vitest";

import {
  createHarness,
  makeWiki,
  seedTenProjects,
  SERVICE_A,
  SERVICE_B,
  TEAM_A,
  TEAM_B,
  type TestHarness,
} from "./__fixtures__/project-collection.js";

let h: TestHarness;

beforeEach(() => {
  h = createHarness();
});

describe("runtime migration", () => {
  it("is idempotent — running it twice keeps data and schema intact", () => {
    const { row: collection } = h.collectionStore.createCollection({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "RAG Related Work",
    });

    expect(() => h.remigrate()).not.toThrow();
    expect(() => h.remigrate()).not.toThrow();

    expect(h.collectionStore.getCollectionById(SERVICE_A, collection.collection_id)).not.toBeNull();
  });

  it("adds the four composite-asset tables to a database that predates them", () => {
    // Simulate an old DB: drop the new tables, then re-run the migration.
    for (const t of [
      "knowledge_project_asset",
      "knowledge_collection_project",
      "knowledge_project",
      "knowledge_project_collection",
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
    expect(names.has("knowledge_project_collection")).toBe(true);
    expect(names.has("knowledge_project")).toBe(true);
    expect(names.has("knowledge_collection_project")).toBe(true);
    expect(names.has("knowledge_project_asset")).toBe(true);

    expect(h.assetStore.getWikiById(SERVICE_A, wiki.wiki_id)).not.toBeNull();
    // And the freshly created tables are usable.
    const { row } = h.collectionStore.createCollection({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "After Upgrade",
    });
    expect(row.collection_id).toMatch(/^pc-/);
  });
});

describe("collection CRUD", () => {
  it("creates with a pc- id and is idempotent on (service, team, name)", () => {
    const first = h.collectionStore.createCollection({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "RAG Related Work",
      description: "ten related works",
    });
    expect(first.existed).toBe(false);
    expect(first.row.collection_id).toMatch(/^pc-[0-9a-z]{8}$/);

    const second = h.collectionStore.createCollection({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "RAG Related Work",
    });
    expect(second.existed).toBe(true);
    expect(second.row.collection_id).toBe(first.row.collection_id);
    expect(h.collectionStore.countCollections(SERVICE_A, TEAM_A)).toBe(1);
  });

  it("allows the same name in a different team or a different service", () => {
    const a = h.collectionStore.createCollection({ service_id: SERVICE_A, team_id: TEAM_A, name: "Shared" });
    const b = h.collectionStore.createCollection({ service_id: SERVICE_A, team_id: TEAM_B, name: "Shared" });
    const c = h.collectionStore.createCollection({ service_id: SERVICE_B, team_id: TEAM_A, name: "Shared" });
    expect(new Set([a.row.collection_id, b.row.collection_id, c.row.collection_id]).size).toBe(3);
  });

  it("never resolves another tenant's collection by id", () => {
    const { row } = h.collectionStore.createCollection({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "Private",
    });
    expect(h.collectionStore.getCollectionById(SERVICE_B, row.collection_id)).toBeNull();
    expect(h.collectionStore.updateCollection(SERVICE_B, row.collection_id, { name: "Hijacked" })).toBeNull();
    expect(h.collectionStore.deleteCollection(SERVICE_B, row.collection_id)).toBe(false);
    // Still intact for its real owner.
    expect(h.collectionStore.getCollectionById(SERVICE_A, row.collection_id)?.name).toBe("Private");
  });

  it("updates name/description/visibility", () => {
    const { row } = h.collectionStore.createCollection({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "Old",
    });
    const updated = h.collectionStore.updateCollection(SERVICE_A, row.collection_id, {
      name: "New",
      description: "desc",
      visibility: "private",
    });
    expect(updated?.name).toBe("New");
    expect(updated?.description).toBe("desc");
    expect(updated?.visibility).toBe("private");
  });
});

describe("project CRUD", () => {
  it("creates with a proj- id, persists arrays and is idempotent on name", () => {
    const first = h.collectionStore.createProject({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "LightRAG",
      repository_urls: ["https://example.com/lightrag"],
      tags: ["rag", "graph"],
    });
    expect(first.existed).toBe(false);
    expect(first.row.project_id).toMatch(/^proj-[0-9a-z]{8}$/);
    expect(first.row.repository_urls).toEqual(["https://example.com/lightrag"]);
    expect(first.row.tags).toEqual(["rag", "graph"]);

    const again = h.collectionStore.createProject({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "LightRAG",
    });
    expect(again.existed).toBe(true);
    expect(again.row.project_id).toBe(first.row.project_id);
  });

  it("lists well past ten projects (10 is not a cap)", () => {
    for (let i = 0; i < 120; i++) {
      h.collectionStore.createProject({
        service_id: SERVICE_A,
        team_id: TEAM_A,
        name: `P${String(i).padStart(3, "0")}`,
      });
    }
    expect(h.collectionStore.countProjects(SERVICE_A, TEAM_A)).toBe(120);
    expect(h.collectionStore.listProjects(SERVICE_A, TEAM_A, { limit: 200 })).toHaveLength(120);
    const page2 = h.collectionStore.listProjects(SERVICE_A, TEAM_A, { limit: 50, offset: 100 });
    expect(page2).toHaveLength(20);
  });

  it("never resolves another tenant's project by id", () => {
    const { row } = h.collectionStore.createProject({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "Private",
    });
    expect(h.collectionStore.getProjectById(SERVICE_B, row.project_id)).toBeNull();
    expect(h.collectionStore.deleteProject(SERVICE_B, row.project_id)).toBe(false);
  });
});

describe("collection ↔ project binding", () => {
  it("binds ten projects into one collection in a stable order", () => {
    const fixture = seedTenProjects(h);
    const members = h.collectionStore.listCollectionProjects(SERVICE_A, fixture.collectionId);
    expect(members).toHaveLength(10);
    expect(members.map((p) => p.name)).toEqual(
      Array.from({ length: 10 }, (_, i) => `Project ${String(i + 1).padStart(2, "0")}`),
    );
    // Repeated reads keep the same order.
    expect(h.collectionStore.listCollectionProjects(SERVICE_A, fixture.collectionId).map((p) => p.project_id))
      .toEqual(members.map((p) => p.project_id));
  });

  it("is idempotent — re-binding creates no duplicate row", () => {
    const fixture = seedTenProjects(h);
    const projectId = fixture.projectIds[0];

    const again = h.collectionStore.bindProject(fixture.collectionId, projectId);
    expect(again.existed).toBe(true);
    expect(h.collectionStore.listCollectionProjects(SERVICE_A, fixture.collectionId)).toHaveLength(10);

    const rows = h.raw
      .prepare("SELECT COUNT(*) AS n FROM knowledge_collection_project WHERE collection_id = ? AND project_id = ?")
      .get(fixture.collectionId, projectId) as { n: number };
    expect(rows.n).toBe(1);
  });

  it("lets one project belong to several collections", () => {
    const { row: project } = h.collectionStore.createProject({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "GraphRAG",
    });
    const names = ["RAG Related Work", "Graph Methods", "Baselines"];
    const collectionIds = names.map((name) => {
      const { row } = h.collectionStore.createCollection({ service_id: SERVICE_A, team_id: TEAM_A, name });
      h.collectionStore.bindProject(row.collection_id, project.project_id);
      return row.collection_id;
    });

    const belongs = h.collectionStore.listProjectCollections(SERVICE_A, project.project_id);
    expect(belongs.map((c) => c.collection_id).sort()).toEqual([...collectionIds].sort());
    for (const id of collectionIds) {
      expect(h.collectionStore.listCollectionProjects(SERVICE_A, id)).toHaveLength(1);
    }
  });

  it("unbinds without deleting the project", () => {
    const fixture = seedTenProjects(h);
    const projectId = fixture.projectIds[3];
    expect(h.collectionStore.unbindProject(fixture.collectionId, projectId)).toBe(true);
    expect(h.collectionStore.listCollectionProjects(SERVICE_A, fixture.collectionId)).toHaveLength(9);
    expect(h.collectionStore.getProjectById(SERVICE_A, projectId)).not.toBeNull();
    // Second unbind is a no-op, not an error.
    expect(h.collectionStore.unbindProject(fixture.collectionId, projectId)).toBe(false);
  });
});

describe("project ↔ asset binding", () => {
  it("binds several wikis to one project and is idempotent", () => {
    const { row: project } = h.collectionStore.createProject({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "LightRAG",
    });
    const w1 = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "paper");
    const w2 = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "readme");
    const w3 = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "docs");

    for (const w of [w1, w2, w3]) h.collectionStore.bindAsset(project.project_id, "wiki", w.wiki_id);
    expect(h.collectionStore.listProjectAssets(project.project_id)).toHaveLength(3);

    const dup = h.collectionStore.bindAsset(project.project_id, "wiki", w2.wiki_id);
    expect(dup.existed).toBe(true);
    expect(h.collectionStore.listProjectAssets(project.project_id)).toHaveLength(3);
  });

  it("filters by asset type and supports the reserved code_graph type at the storage layer", () => {
    const { row: project } = h.collectionStore.createProject({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "P",
    });
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "w");
    h.collectionStore.bindAsset(project.project_id, "wiki", wiki.wiki_id);
    h.collectionStore.bindAsset(project.project_id, "code_graph", "cg-abcdefgh");

    expect(h.collectionStore.listProjectAssets(project.project_id)).toHaveLength(2);
    expect(h.collectionStore.listProjectAssets(project.project_id, "wiki")).toHaveLength(1);
    expect(h.collectionStore.listProjectAssets(project.project_id, "code_graph")).toHaveLength(1);
  });

  it("batch-loads assets for many projects at once", () => {
    const fixture = seedTenProjects(h);
    const rows = h.collectionStore.listAssetsForProjects(fixture.projectIds, "wiki");
    expect(rows).toHaveLength(10);
    expect(new Set(rows.map((r) => r.project_id)).size).toBe(10);
    expect(h.collectionStore.listAssetsForProjects([])).toEqual([]);
  });
});

describe("deletion never cascades into wiki assets", () => {
  it("deleting a collection keeps projects and wikis alive", () => {
    const fixture = seedTenProjects(h);
    const wikiIds = [...fixture.wikiIdByProject.values()].flat();

    expect(h.collectionStore.deleteCollection(SERVICE_A, fixture.collectionId)).toBe(true);
    expect(h.collectionStore.getCollectionById(SERVICE_A, fixture.collectionId)).toBeNull();

    for (const projectId of fixture.projectIds) {
      expect(h.collectionStore.getProjectById(SERVICE_A, projectId)).not.toBeNull();
      expect(h.collectionStore.listProjectAssets(projectId)).toHaveLength(1);
    }
    for (const wikiId of wikiIds) {
      expect(h.assetStore.getWikiById(SERVICE_A, wikiId)).not.toBeNull();
    }
    // Binding rows are cleaned up, no orphans left behind.
    const orphans = h.raw
      .prepare("SELECT COUNT(*) AS n FROM knowledge_collection_project WHERE collection_id = ?")
      .get(fixture.collectionId) as { n: number };
    expect(orphans.n).toBe(0);
  });

  it("deleting a project keeps its wikis alive and drops only its bindings", () => {
    const fixture = seedTenProjects(h);
    const projectId = fixture.projectIds[0];
    const wikiId = fixture.wikiIdByProject.get(projectId)![0];

    expect(h.collectionStore.deleteProject(SERVICE_A, projectId)).toBe(true);
    expect(h.collectionStore.getProjectById(SERVICE_A, projectId)).toBeNull();
    expect(h.assetStore.getWikiById(SERVICE_A, wikiId)).not.toBeNull();
    expect(h.collectionStore.listProjectAssets(projectId)).toHaveLength(0);
    expect(h.collectionStore.listCollectionProjects(SERVICE_A, fixture.collectionId)).toHaveLength(9);
  });
});
