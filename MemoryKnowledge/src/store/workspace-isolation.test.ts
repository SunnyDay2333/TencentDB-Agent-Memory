/**
 * Tenant, team and relationship isolation for the Workspace model.
 *
 * These are the properties that, if they break, break quietly and badly: one tenant
 * reading or damaging another's assets, or one Workspace's cleanup tearing down a
 * Repository that other Workspaces still depend on.
 */

import { describe, it, expect, beforeEach } from "vitest";

import { SqliteRepositoryProfileStore } from "../retrieval/repository-profile-store.js";
import { RepositoryProfileService } from "../retrieval/repository-profile-service.js";
import { LexicalRepositoryRetriever } from "../retrieval/repository-retriever.js";
import { resolveWorkspaceRetrievalConfig } from "../retrieval/config.js";
import {
  createHarness,
  makeWiki,
  makeCodeGraph,
  SERVICE_A,
  SERVICE_B,
  TEAM_A,
  TEAM_B,
  type TestHarness,
} from "./__fixtures__/workspace.js";

const CONFIG = resolveWorkspaceRetrievalConfig({});
let h: TestHarness;

beforeEach(() => {
  h = createHarness();
});

describe("a Repository shared by several Workspaces", () => {
  /** One repository joined into two workspaces, plus a wiki and a code graph. */
  function seedShared() {
    const { row: wsA } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "Platform" });
    const { row: wsB } = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "Payments" });
    const { row: repo } = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "common-sdk" });
    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "SDK Wiki");
    const cg = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_A, "common-sdk");

    h.service.bindRepository(SERVICE_A, wsA.workspace_id, repo.repository_id, TEAM_A);
    h.service.bindRepository(SERVICE_A, wsB.workspace_id, repo.repository_id, TEAM_A);
    h.service.bindAsset(SERVICE_A, repo.repository_id, "wiki", wiki.wiki_id, TEAM_A);
    h.service.bindAsset(SERVICE_A, repo.repository_id, "code_graph", cg.code_graph_id, TEAM_A);
    return { wsA, wsB, repo, wiki, cg };
  }

  it("is reachable from both workspaces", () => {
    const { wsA, wsB, repo } = seedShared();
    for (const ws of [wsA, wsB]) {
      expect(
        h.service.listWorkspaceRepositories(SERVICE_A, ws.workspace_id).map((r) => r.repository_id),
      ).toEqual([repo.repository_id]);
    }
    expect(
      h.service.listRepositoryWorkspaces(SERVICE_A, repo.repository_id).map((w) => w.workspace_id).sort(),
    ).toEqual([wsA.workspace_id, wsB.workspace_id].sort());
  });

  it("deleting one Workspace leaves the other Workspace's relationship intact", () => {
    const { wsA, wsB, repo, wiki, cg } = seedShared();

    expect(h.service.deleteWorkspace(SERVICE_A, wsA.workspace_id)).toBe(true);

    // The other workspace still holds the repository...
    expect(
      h.service.listWorkspaceRepositories(SERVICE_A, wsB.workspace_id).map((r) => r.repository_id),
    ).toEqual([repo.repository_id]);
    // ...the repository itself survives...
    expect(h.service.getRepository(SERVICE_A, repo.repository_id)).not.toBeNull();
    // ...its asset bindings survive...
    expect(h.service.listRepositoryAssets(SERVICE_A, repo.repository_id)).toHaveLength(2);
    // ...and the underlying assets were never touched.
    expect(h.assetStore.getWikiById(SERVICE_A, wiki.wiki_id)).not.toBeNull();
    expect(h.assetStore.getCodeGraphById(SERVICE_A, cg.code_graph_id)).not.toBeNull();
  });

  it("unbinding from one Workspace does not unbind it from the other", () => {
    const { wsA, wsB, repo } = seedShared();

    expect(h.service.unbindRepository(SERVICE_A, wsA.workspace_id, repo.repository_id, TEAM_A)).toEqual({
      kind: "ok",
      removed: true,
    });

    expect(h.service.listWorkspaceRepositories(SERVICE_A, wsA.workspace_id)).toHaveLength(0);
    expect(h.service.listWorkspaceRepositories(SERVICE_A, wsB.workspace_id)).toHaveLength(1);
  });

  it("deleting the Repository clears it from every Workspace but keeps the assets", () => {
    const { wsA, wsB, repo, wiki, cg } = seedShared();

    expect(h.service.deleteRepository(SERVICE_A, repo.repository_id)).toBe(true);

    expect(h.service.listWorkspaceRepositories(SERVICE_A, wsA.workspace_id)).toHaveLength(0);
    expect(h.service.listWorkspaceRepositories(SERVICE_A, wsB.workspace_id)).toHaveLength(0);
    expect(h.assetStore.getWikiById(SERVICE_A, wiki.wiki_id)).not.toBeNull();
    expect(h.assetStore.getCodeGraphById(SERVICE_A, cg.code_graph_id)).not.toBeNull();
  });

  it("unbinding an asset never deletes the asset", () => {
    const { repo, wiki, cg } = seedShared();

    h.service.unbindAsset(SERVICE_A, repo.repository_id, "wiki", wiki.wiki_id, TEAM_A);
    h.service.unbindAsset(SERVICE_A, repo.repository_id, "code_graph", cg.code_graph_id, TEAM_A);

    expect(h.service.listRepositoryAssets(SERVICE_A, repo.repository_id)).toHaveLength(0);
    expect(h.assetStore.getWikiById(SERVICE_A, wiki.wiki_id)).not.toBeNull();
    expect(h.assetStore.getCodeGraphById(SERVICE_A, cg.code_graph_id)).not.toBeNull();
  });
});

describe("cross-tenant and cross-team boundaries", () => {
  /** The same logical setup in two different services. */
  function seedTwoTenants() {
    const a = h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "Shared Name" }).row;
    const b = h.service.createWorkspace({ service_id: SERVICE_B, team_id: TEAM_A, name: "Shared Name" }).row;
    const repoA = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "auth" }).row;
    const repoB = h.service.createRepository({ service_id: SERVICE_B, team_id: TEAM_A, name: "auth" }).row;
    return { a, b, repoA, repoB };
  }

  it("an id from another tenant reads as absent, not as forbidden", () => {
    const { a, repoA } = seedTwoTenants();
    expect(h.service.getWorkspace(SERVICE_B, a.workspace_id)).toBeNull();
    expect(h.service.getRepository(SERVICE_B, repoA.repository_id)).toBeNull();
    // Identical to a genuinely unknown id — existence cannot be probed.
    expect(h.service.getWorkspace(SERVICE_B, "ws-00000000")).toBeNull();
    expect(h.service.getRepository(SERVICE_B, "repo-00000000")).toBeNull();
  });

  it("cannot bind another tenant's Repository into your Workspace", () => {
    const { b, repoA } = seedTwoTenants();
    expect(h.service.bindRepository(SERVICE_B, b.workspace_id, repoA.repository_id, TEAM_A)).toEqual({
      kind: "repository_not_found",
    });
  });

  it("cannot bind another tenant's or another team's asset", () => {
    const { repoA } = seedTwoTenants();
    const foreignTenantWiki = makeWiki(h.assetStore, SERVICE_B, TEAM_A, "Foreign Tenant Wiki");
    const foreignTeamWiki = makeWiki(h.assetStore, SERVICE_A, TEAM_B, "Foreign Team Wiki");
    const foreignTeamCg = makeCodeGraph(h.assetStore, SERVICE_A, TEAM_B, "foreign");

    expect(h.service.bindAsset(SERVICE_A, repoA.repository_id, "wiki", foreignTenantWiki.wiki_id, TEAM_A))
      .toEqual({ kind: "asset_not_found" });
    expect(h.service.bindAsset(SERVICE_A, repoA.repository_id, "wiki", foreignTeamWiki.wiki_id, TEAM_A))
      .toEqual({ kind: "team_mismatch" });
    expect(h.service.bindAsset(SERVICE_A, repoA.repository_id, "code_graph", foreignTeamCg.code_graph_id, TEAM_A))
      .toEqual({ kind: "team_mismatch" });
    expect(h.service.listRepositoryAssets(SERVICE_A, repoA.repository_id)).toHaveLength(0);
  });

  it("a caller cannot act on a Workspace of a team it did not name", () => {
    const { a } = seedTwoTenants();
    const repo = h.service.createRepository({ service_id: SERVICE_A, team_id: TEAM_A, name: "r" }).row;
    // Declared team B, but the workspace belongs to team A.
    expect(h.service.bindRepository(SERVICE_A, a.workspace_id, repo.repository_id, TEAM_B)).toEqual({
      kind: "team_mismatch",
    });
  });

  it("listing is scoped to one team", () => {
    h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_A, name: "A-only" });
    h.service.createWorkspace({ service_id: SERVICE_A, team_id: TEAM_B, name: "B-only" });

    expect(h.service.listWorkspaces(SERVICE_A, TEAM_A).map((w) => w.name)).toEqual(["A-only"]);
    expect(h.service.listWorkspaces(SERVICE_A, TEAM_B).map((w) => w.name)).toEqual(["B-only"]);
  });
});

describe("routing profiles are tenant-scoped", () => {
  it("a lexical search never returns another tenant's repository", async () => {
    const profileStore = new SqliteRepositoryProfileStore(h.db);
    const profileService = new RepositoryProfileService({
      workspaceStore: h.workspaceStore,
      assetStore: h.assetStore,
      profileStore,
      config: CONFIG.profile,
    });

    const mine = h.service.createRepository({
      service_id: SERVICE_A, team_id: TEAM_A, name: "auth-service", description: "jwt tokens",
    }).row;
    const theirs = h.service.createRepository({
      service_id: SERVICE_B, team_id: TEAM_A, name: "auth-service", description: "jwt tokens",
    }).row;
    await profileService.refresh(SERVICE_A, mine.repository_id);
    await profileService.refresh(SERVICE_B, theirs.repository_id);

    // Even when a caller supplies the other tenant's id, the service filter excludes it.
    const hits = profileStore.search({
      serviceId: SERVICE_A,
      repositoryIds: [mine.repository_id, theirs.repository_id],
      query: "jwt tokens",
      limit: 10,
    });
    expect(hits.map((hit) => hit.repositoryId)).toEqual([mine.repository_id]);

    const router = new LexicalRepositoryRetriever({ profileStore, config: CONFIG.routing });
    const routed = await router.retrieve({
      serviceId: SERVICE_A,
      workspaceId: "ws-11111111",
      query: "jwt tokens",
      limit: 10,
      repositoryIds: [mine.repository_id, theirs.repository_id],
      repositoryNames: new Map(),
    });
    expect(routed.filter((c) => c.routingSource === "lexical").map((c) => c.repositoryId)).toEqual([
      mine.repository_id,
    ]);
  });
});
