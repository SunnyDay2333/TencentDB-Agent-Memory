/**
 * `POST /v3/workspace/repository/profile/refresh`.
 *
 * The automatic refresh points cover create / update / bind / unbind. This endpoint is
 * the escape hatch for what they cannot see — a wiki re-ingested behind the Workspace
 * layer — and the repair path for a profile that drifted, so it needs to work on both a
 * repository id and a wiki id, and to fail safely when the retrieval layer is absent.
 */

import { describe, it, expect, beforeEach } from "vitest";
import { Hono } from "hono";

import { createWorkspaceRoutes } from "./workspace.js";
import { SqliteRepositoryProfileStore } from "../retrieval/repository-profile-store.js";
import { RepositoryProfileService } from "../retrieval/repository-profile-service.js";
import { resolveWorkspaceRetrievalConfig } from "../retrieval/config.js";
import {
  createHarness,
  makeWiki,
  SERVICE_A,
  SERVICE_B,
  TEAM_A,
  type TestHarness,
} from "../store/__fixtures__/workspace.js";

let h: TestHarness;
let app: Hono;
let profileStore: SqliteRepositoryProfileStore;
let pageTitles: string[];

function build(withProfileService: boolean): Hono {
  const app = new Hono();
  const api = new Hono();
  api.route(
    "/workspace",
    createWorkspaceRoutes({
      workspaceService: h.service,
      ...(withProfileService
        ? {
            repositoryProfileService: new RepositoryProfileService({
              workspaceStore: h.workspaceStore,
              assetStore: h.assetStore,
              profileStore,
              config: resolveWorkspaceRetrievalConfig({}).profile,
              wikiPageTitles: () => pageTitles,
            }),
          }
        : {}),
    }),
  );
  app.route("/v3", api);
  return app;
}

function post(path: string, body: unknown, serviceId: string | null = SERVICE_A) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (serviceId) headers["x-tdai-service-id"] = serviceId;
  return app.request(`/v3/workspace${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}

async function json(res: Response): Promise<{ code: number; message: string; data: any }> {
  return (await res.json()) as { code: number; message: string; data: any };
}

beforeEach(() => {
  h = createHarness();
  profileStore = new SqliteRepositoryProfileStore(h.db);
  pageTitles = ["JWT token validation", "Refresh token rotation"];
  app = build(true);
});

async function seedRepository(name = "auth-service"): Promise<{ repositoryId: string; wikiId: string }> {
  const { row } = h.service.createRepository({
    service_id: SERVICE_A,
    team_id: TEAM_A,
    name,
    description: "issues and validates access tokens",
    tags: ["auth", "jwt"],
  });
  const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, `${name} Wiki`);
  h.service.bindAsset(SERVICE_A, row.repository_id, "wiki", wiki.wiki_id, TEAM_A);
  return { repositoryId: row.repository_id, wikiId: wiki.wiki_id };
}

describe("POST /workspace/repository/profile/refresh", () => {
  it("rebuilds a repository profile and reports what it built", async () => {
    const { repositoryId } = await seedRepository();
    const res = await post("/repository/profile/refresh", { repository_id: repositoryId });
    expect(res.status).toBe(200);

    const body = await json(res);
    expect(body.data.repository_id).toBe(repositoryId);
    expect(body.data.name).toBe("auth-service");
    expect(body.data.tags).toEqual(["auth", "jwt"]);
    expect(body.data.wiki_titles).toEqual(["auth-service Wiki"]);
    expect(body.data.wiki_page_hint_count).toBe(2);
    expect(body.data.search_text_length).toBeGreaterThan(0);

    const profile = profileStore.get(SERVICE_A, repositoryId)!;
    expect(profile.wikiPageHints).toEqual(pageTitles);
  });

  it("picks up page titles that changed since the binding was made", async () => {
    const { repositoryId } = await seedRepository();
    await post("/repository/profile/refresh", { repository_id: repositoryId });
    expect(profileStore.get(SERVICE_A, repositoryId)!.searchText).not.toContain("Device binding");

    // A re-ingest changed the wiki's pages — an asset-side event the Workspace layer
    // cannot observe on its own.
    pageTitles = ["Device binding", "Passkey enrolment"];
    await post("/repository/profile/refresh", { repository_id: repositoryId });
    expect(profileStore.get(SERVICE_A, repositoryId)!.searchText).toContain("Device binding");
  });

  it("refreshes every repository that binds a given wiki", async () => {
    const first = await seedRepository("auth-service");
    const { row: second } = h.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "gateway",
    });
    h.service.bindAsset(SERVICE_A, second.repository_id, "wiki", first.wikiId, TEAM_A);

    const res = await post("/repository/profile/refresh", { wiki_id: first.wikiId });
    expect(res.status).toBe(200);
    const body = await json(res);
    expect(body.data.refreshed_repository_count).toBe(2);
    expect(profileStore.get(SERVICE_A, first.repositoryId)).not.toBeNull();
    expect(profileStore.get(SERVICE_A, second.repository_id)).not.toBeNull();
  });

  it("400s without an id, and on a wrong-prefix id", async () => {
    expect((await post("/repository/profile/refresh", {})).status).toBe(400);
    expect((await post("/repository/profile/refresh", { repository_id: "ws-12345678" })).status).toBe(400);
    expect((await post("/repository/profile/refresh", { wiki_id: "repo-12345678" })).status).toBe(400);
  });

  it("404s an unknown repository and one from another tenant identically", async () => {
    const { repositoryId } = await seedRepository();
    expect((await post("/repository/profile/refresh", { repository_id: "repo-00000000" })).status).toBe(404);
    expect(
      (await post("/repository/profile/refresh", { repository_id: repositoryId }, SERVICE_B)).status,
    ).toBe(404);
  });

  it("requires the service-id header", async () => {
    const { repositoryId } = await seedRepository();
    expect((await post("/repository/profile/refresh", { repository_id: repositoryId }, null)).status).toBe(400);
  });

  it("503s rather than pretending to succeed when the retrieval layer is absent", async () => {
    const { repositoryId } = await seedRepository();
    app = build(false);
    const res = await post("/repository/profile/refresh", { repository_id: repositoryId });
    expect(res.status).toBe(503);
  });

  it("drops the profile of a repository that no longer exists", async () => {
    const { repositoryId } = await seedRepository();
    await post("/repository/profile/refresh", { repository_id: repositoryId });
    expect(profileStore.get(SERVICE_A, repositoryId)).not.toBeNull();

    h.workspaceStore.deleteRepository(SERVICE_A, repositoryId);
    const res = await post("/repository/profile/refresh", { repository_id: repositoryId });
    expect(res.status).toBe(404);
    expect(profileStore.get(SERVICE_A, repositoryId)).toBeNull();
  });
});
