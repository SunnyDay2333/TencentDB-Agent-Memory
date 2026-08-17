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

describe("bindProject tenancy rules", () => {
  it("binds when service and team match", () => {
    const { row: collection } = h.service.createCollection({ service_id: SERVICE_A, team_id: TEAM_A, name: "C" });
    const { row: project } = h.service.createProject({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });

    const first = h.service.bindProject(SERVICE_A, collection.collection_id, project.project_id, TEAM_A);
    expect(first).toEqual({ kind: "ok", created: true });

    // Idempotent: second bind reports created=false, no duplicate.
    const second = h.service.bindProject(SERVICE_A, collection.collection_id, project.project_id, TEAM_A);
    expect(second).toEqual({ kind: "ok", created: false });
    expect(h.service.listCollectionProjects(SERVICE_A, collection.collection_id)).toHaveLength(1);
  });

  it("rejects a cross-team bind", () => {
    const { row: collection } = h.service.createCollection({ service_id: SERVICE_A, team_id: TEAM_A, name: "C" });
    const { row: foreign } = h.service.createProject({ service_id: SERVICE_A, team_id: TEAM_B, name: "P" });

    expect(h.service.bindProject(SERVICE_A, collection.collection_id, foreign.project_id, TEAM_A))
      .toEqual({ kind: "team_mismatch" });
    expect(h.service.listCollectionProjects(SERVICE_A, collection.collection_id)).toHaveLength(0);
  });

  it("rejects a cross-service bind without revealing the target", () => {
    const { row: collection } = h.service.createCollection({ service_id: SERVICE_A, team_id: TEAM_A, name: "C" });
    const { row: foreign } = h.service.createProject({ service_id: SERVICE_B, team_id: TEAM_A, name: "P" });

    // From service A the foreign project simply does not exist.
    expect(h.service.bindProject(SERVICE_A, collection.collection_id, foreign.project_id, TEAM_A))
      .toEqual({ kind: "project_not_found" });
    // And the collection is invisible from service B.
    expect(h.service.bindProject(SERVICE_B, collection.collection_id, foreign.project_id, TEAM_A))
      .toEqual({ kind: "collection_not_found" });
  });

  it("rejects when the caller names a team the collection does not belong to", () => {
    const { row: collection } = h.service.createCollection({ service_id: SERVICE_A, team_id: TEAM_A, name: "C" });
    const { row: project } = h.service.createProject({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });

    expect(h.service.bindProject(SERVICE_A, collection.collection_id, project.project_id, TEAM_B))
      .toEqual({ kind: "team_mismatch" });
  });
});

describe("bindAsset rules", () => {
  it("binds a wiki from the same service and team, idempotently", () => {
    const { row: project } = h.service.createProject({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");

    expect(h.service.bindAsset(SERVICE_A, project.project_id, "wiki", wiki.wiki_id, TEAM_A))
      .toEqual({ kind: "ok", created: true });
    expect(h.service.bindAsset(SERVICE_A, project.project_id, "wiki", wiki.wiki_id, TEAM_A))
      .toEqual({ kind: "ok", created: false });
    expect(h.service.listProjectAssets(SERVICE_A, project.project_id)).toHaveLength(1);
  });

  it("binds several wikis to one project", () => {
    const { row: project } = h.service.createProject({ service_id: SERVICE_A, team_id: TEAM_A, name: "LightRAG" });
    for (const name of ["paper", "readme", "docs"]) {
      const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, name);
      expect(h.service.bindAsset(SERVICE_A, project.project_id, "wiki", wiki.wiki_id, TEAM_A).kind).toBe("ok");
    }
    expect(h.service.listProjectAssets(SERVICE_A, project.project_id)).toHaveLength(3);
  });

  it("rejects a wiki owned by a different team", () => {
    const { row: project } = h.service.createProject({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    const foreignWiki = makeWiki(h.assetStore, SERVICE_A, TEAM_B, "W");

    expect(h.service.bindAsset(SERVICE_A, project.project_id, "wiki", foreignWiki.wiki_id, TEAM_A))
      .toEqual({ kind: "team_mismatch" });
    expect(h.service.listProjectAssets(SERVICE_A, project.project_id)).toHaveLength(0);
  });

  it("rejects a wiki owned by a different service", () => {
    const { row: project } = h.service.createProject({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    const foreignWiki = makeWiki(h.assetStore, SERVICE_B, TEAM_A, "W");

    expect(h.service.bindAsset(SERVICE_A, project.project_id, "wiki", foreignWiki.wiki_id, TEAM_A))
      .toEqual({ kind: "asset_not_found" });
  });

  it("rejects a wiki id that does not exist", () => {
    const { row: project } = h.service.createProject({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    expect(h.service.bindAsset(SERVICE_A, project.project_id, "wiki", "wiki-00000000", TEAM_A))
      .toEqual({ kind: "asset_not_found" });
  });

  it("keeps code_graph reserved — modelled but not bindable in this phase", () => {
    const { row: project } = h.service.createProject({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    expect(h.service.bindAsset(SERVICE_A, project.project_id, "code_graph", "cg-abcdefgh", TEAM_A))
      .toEqual({ kind: "unsupported_asset_type", assetType: "code_graph" });
    expect(h.service.listProjectAssets(SERVICE_A, project.project_id)).toHaveLength(0);
  });

  it("rejects an unknown asset type outright", () => {
    const { row: project } = h.service.createProject({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    expect(h.service.bindAsset(SERVICE_A, project.project_id, "vector_db", "x-1", TEAM_A))
      .toEqual({ kind: "unsupported_asset_type", assetType: "vector_db" });
    expect(h.service.unbindAsset(SERVICE_A, project.project_id, "vector_db", "x-1", TEAM_A))
      .toEqual({ kind: "unsupported_asset_type", assetType: "vector_db" });
  });

  it("unbinds a wiki without deleting it", () => {
    const { row: project } = h.service.createProject({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");
    h.service.bindAsset(SERVICE_A, project.project_id, "wiki", wiki.wiki_id, TEAM_A);

    expect(h.service.unbindAsset(SERVICE_A, project.project_id, "wiki", wiki.wiki_id, TEAM_A))
      .toEqual({ kind: "ok", removed: true });
    expect(h.service.listProjectAssets(SERVICE_A, project.project_id)).toHaveLength(0);
    expect(h.assetStore.getWikiById(SERVICE_A, wiki.wiki_id)).not.toBeNull();
    // Removing again is a no-op.
    expect(h.service.unbindAsset(SERVICE_A, project.project_id, "wiki", wiki.wiki_id, TEAM_A))
      .toEqual({ kind: "ok", removed: false });
  });

  it("hides another tenant's project from every binding operation", () => {
    const { row: project } = h.service.createProject({ service_id: SERVICE_A, team_id: TEAM_A, name: "P" });
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "W");
    expect(h.service.bindAsset(SERVICE_B, project.project_id, "wiki", wiki.wiki_id, TEAM_A))
      .toEqual({ kind: "project_not_found" });
    expect(h.service.listProjectAssets(SERVICE_B, project.project_id)).toBeNull();
  });
});

describe("acceptance: one collection, ten projects", () => {
  it("organises ten projects with one wiki each", () => {
    const fixture = seedTenProjects(h);
    const members = h.service.listCollectionProjects(SERVICE_A, fixture.collectionId);
    expect(members).toHaveLength(10);
    for (const project of members) {
      expect(h.service.listProjectAssets(SERVICE_A, project.project_id, "wiki")).toHaveLength(1);
    }
  });

  it("supports a project with multiple wikis inside the collection", () => {
    const fixture = seedTenProjects(h);
    const projectId = fixture.projectIds[0];
    const extra = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "Extra Wiki");
    h.service.bindAsset(SERVICE_A, projectId, "wiki", extra.wiki_id, TEAM_A);

    const expanded = h.service.expandCollection(SERVICE_A, fixture.collectionId)!;
    expect(expanded.projects).toHaveLength(10);
    expect(expanded.projects[0].assets).toHaveLength(2);
    expect(expanded.projects.reduce((n, p) => n + p.assets.length, 0)).toBe(11);
  });
});

describe("expandCollection", () => {
  it("returns null for a collection outside the service", () => {
    const fixture = seedTenProjects(h);
    expect(h.service.expandCollection(SERVICE_B, fixture.collectionId)).toBeNull();
  });

  it("narrows to a project subset and preserves collection order", () => {
    const fixture = seedTenProjects(h);
    const subset = [fixture.projectIds[4], fixture.projectIds[1]];
    const expanded = h.service.expandCollection(SERVICE_A, fixture.collectionId, subset)!;

    expect(expanded.projects.map((p) => p.project.project_id)).toEqual([
      fixture.projectIds[1],
      fixture.projectIds[4],
    ]);
    expect(expanded.unknownProjectIds).toEqual([]);
  });

  it("collapses duplicate project_ids to a single project", () => {
    const fixture = seedTenProjects(h);
    const expanded = h.service.expandCollection(SERVICE_A, fixture.collectionId, [
      fixture.projectIds[2],
      fixture.projectIds[2],
    ])!;
    expect(expanded.projects).toHaveLength(1);
  });

  it("reports project_ids that are not members instead of silently ignoring them", () => {
    const fixture = seedTenProjects(h);
    const { row: outsider } = h.service.createProject({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "Outsider",
    });
    const expanded = h.service.expandCollection(SERVICE_A, fixture.collectionId, [
      fixture.projectIds[0],
      outsider.project_id,
      "proj-00000000",
    ])!;
    expect(expanded.projects).toHaveLength(1);
    expect(expanded.unknownProjectIds).toEqual([outsider.project_id, "proj-00000000"]);
  });

  it("returns an empty expansion for an empty collection", () => {
    const { row } = h.service.createCollection({ service_id: SERVICE_A, team_id: TEAM_A, name: "Empty" });
    const expanded = h.service.expandCollection(SERVICE_A, row.collection_id)!;
    expect(expanded.projects).toEqual([]);
    expect(expanded.collection.collection_id).toBe(row.collection_id);
  });
});
