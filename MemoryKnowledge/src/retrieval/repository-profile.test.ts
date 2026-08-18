/**
 * RepositoryProfile generation + the refresh points that keep it honest.
 *
 * A profile that goes stale is worse than no profile: routing keeps confidently sending
 * queries to the wrong repository. So every metadata or binding change has to move it.
 */

import { describe, it, expect, beforeEach } from "vitest";

import { buildRepositoryProfile } from "./repository-profile.js";
import { WORKSPACE_RETRIEVAL_DEFAULTS, resolveWorkspaceRetrievalConfig } from "./config.js";
import {
  createMicroserviceWorkspace,
  type MicroserviceWorkspace,
} from "./__fixtures__/workspace-harness.js";
import { SERVICE_A, TEAM_A, createHarness, makeWiki } from "../store/__fixtures__/workspace.js";

const PROFILE_CONFIG = resolveWorkspaceRetrievalConfig({}).profile;

describe("buildRepositoryProfile", () => {
  it("is deterministic for identical input", () => {
    const input = {
      repositoryId: "repo-11111111",
      serviceId: SERVICE_A,
      teamId: TEAM_A,
      name: "auth-service",
      description: "JWT issuing",
      tags: ["auth", "jwt"],
      repositoryUrls: ["https://example.com/a.git"],
      wikiNames: ["Auth Design"],
      wikiPageTitles: ["JWT token validation"],
      now: 1,
    };
    expect(buildRepositoryProfile(input, PROFILE_CONFIG)).toEqual(
      buildRepositoryProfile(input, PROFILE_CONFIG),
    );
  });

  it("collapses the URL list to one canonical location", () => {
    const p = buildRepositoryProfile(
      {
        repositoryId: "repo-11111111",
        serviceId: SERVICE_A,
        teamId: TEAM_A,
        name: "a",
        repositoryUrls: ["", "  ", "https://example.com/a.git", "https://example.com/b.git"],
        now: 1,
      },
      PROFILE_CONFIG,
    );
    expect(p.repositoryUrl).toBe("https://example.com/a.git");
  });

  it("de-duplicates and caps list fields", () => {
    const p = buildRepositoryProfile(
      {
        repositoryId: "repo-11111111",
        serviceId: SERVICE_A,
        teamId: TEAM_A,
        name: "a",
        wikiNames: ["W", "w", " W ", "X"],
        wikiPageTitles: Array.from({ length: 500 }, (_, i) => `Page ${i}`),
        now: 1,
      },
      PROFILE_CONFIG,
    );
    expect(p.wikiTitles).toEqual(["W", "X"]);
    expect(p.wikiPageHints).toHaveLength(WORKSPACE_RETRIEVAL_DEFAULTS.profileMaxPageHints);
  });

  it("caps search_text so a profile can never grow into a knowledge base", () => {
    const p = buildRepositoryProfile(
      {
        repositoryId: "repo-11111111",
        serviceId: SERVICE_A,
        teamId: TEAM_A,
        name: "a",
        description: "d".repeat(50_000),
        wikiPageTitles: Array.from({ length: 200 }, (_, i) => `Page title number ${i}`),
        now: 1,
      },
      PROFILE_CONFIG,
    );
    expect(p.searchText.length).toBeLessThanOrEqual(PROFILE_CONFIG.maxSearchTextChars);
  });

  it("keeps the strongest signals when it truncates", () => {
    const p = buildRepositoryProfile(
      {
        repositoryId: "repo-11111111",
        serviceId: SERVICE_A,
        teamId: TEAM_A,
        name: "auth-service",
        tags: ["jwt"],
        description: "d".repeat(50_000),
        wikiPageTitles: ["should be dropped"],
        now: 1,
      },
      PROFILE_CONFIG,
    );
    // Name and tags come first, so they survive; the page hint is what gets cut.
    expect(p.searchText).toContain("auth-service");
    expect(p.searchText).toContain("jwt");
    expect(p.searchText).not.toContain("should be dropped");
  });

  it("never carries wiki page content — only titles", () => {
    const p = buildRepositoryProfile(
      {
        repositoryId: "repo-11111111",
        serviceId: SERVICE_A,
        teamId: TEAM_A,
        name: "a",
        wikiPageTitles: ["JWT token validation"],
        now: 1,
      },
      PROFILE_CONFIG,
    );
    expect(p.wikiPageHints).toEqual(["JWT token validation"]);
    expect(JSON.stringify(p)).not.toContain("documentation.");
  });
});

describe("profile refresh points", () => {
  let ws: MicroserviceWorkspace;

  beforeEach(async () => {
    ws = await createMicroserviceWorkspace();
  });

  /** Wait out `refreshQuietly`'s microtask so an assertion sees the settled index. */
  const settle = () => new Promise<void>((r) => setImmediate(r));

  it("creates a profile when the repository is created", async () => {
    const { row } = ws.h.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "brand-new-service",
      description: "handles widget assembly",
      tags: ["widget"],
    });
    await settle();

    const profile = ws.profileStore.get(SERVICE_A, row.repository_id);
    expect(profile).not.toBeNull();
    expect(profile!.name).toBe("brand-new-service");
    expect(profile!.tags).toEqual(["widget"]);
    expect(profile!.searchText).toContain("widget assembly");
  });

  it("refreshes when repository metadata is updated", async () => {
    const id = ws.repositoryIdByKey.get("common-sdk")!;
    expect(ws.profileStore.get(SERVICE_A, id)!.searchText).not.toContain("kafka");

    ws.h.service.updateRepository(SERVICE_A, id, {
      description: "shared client SDK with a kafka transport",
      tags: ["sdk", "kafka"],
    });
    await settle();

    const profile = ws.profileStore.get(SERVICE_A, id)!;
    expect(profile.tags).toEqual(["sdk", "kafka"]);
    expect(profile.searchText).toContain("kafka");

    // And routing follows the profile immediately.
    const routed = await ws.router.retrieve({
      serviceId: SERVICE_A,
      workspaceId: ws.workspaceId,
      query: "kafka transport",
      limit: 3,
      repositoryIds: ws.repositoryIds,
      repositoryNames: ws.repositoryNames,
    });
    expect(routed[0].repositoryId).toBe(id);
  });

  it("refreshes when a wiki is bound", async () => {
    const id = ws.repositoryIdByKey.get("admin-web")!;
    const wiki = makeWiki(ws.h.assetStore, SERVICE_A, TEAM_A, "Telemetry Dashboards");

    ws.h.service.bindAsset(SERVICE_A, id, "wiki", wiki.wiki_id, TEAM_A);
    await settle();

    const profile = ws.profileStore.get(SERVICE_A, id)!;
    expect(profile.wikiTitles).toContain("Telemetry Dashboards");
    expect(profile.searchText).toContain("Telemetry Dashboards");
  });

  it("refreshes when a wiki is unbound", async () => {
    const id = ws.repositoryIdByKey.get("notification-service")!;
    const wikiId = ws.wikiIdByKey.get("notification-service")!;
    expect(ws.profileStore.get(SERVICE_A, id)!.wikiTitles).toContain("Notification Delivery");

    ws.h.service.unbindAsset(SERVICE_A, id, "wiki", wikiId, TEAM_A);
    await settle();

    const profile = ws.profileStore.get(SERVICE_A, id)!;
    expect(profile.wikiTitles).toEqual([]);
    expect(profile.wikiPageHints).toEqual([]);
    // The repository's own name/description still route; only the wiki signal is gone.
    expect(profile.searchText).toContain("notification-service");
    expect(profile.searchText).not.toContain("Email template rendering");
  });

  it("supports an explicit refresh", async () => {
    const id = ws.repositoryIdByKey.get("gateway")!;
    // Simulate a profile that drifted (e.g. the process missed a change event).
    ws.profileStore.remove(SERVICE_A, id);
    expect(ws.profileStore.get(SERVICE_A, id)).toBeNull();

    const profile = await ws.profileService.refresh(SERVICE_A, id);
    expect(profile).not.toBeNull();
    expect(profile!.name).toBe("gateway");
    expect(ws.profileStore.get(SERVICE_A, id)).not.toBeNull();
  });

  it("refreshForWiki reaches every repository binding that wiki", async () => {
    const sharedWiki = makeWiki(ws.h.assetStore, SERVICE_A, TEAM_A, "Shared Platform Notes");
    const a = ws.repositoryIdByKey.get("user-service")!;
    const b = ws.repositoryIdByKey.get("admin-web")!;
    ws.h.service.bindAsset(SERVICE_A, a, "wiki", sharedWiki.wiki_id, TEAM_A);
    ws.h.service.bindAsset(SERVICE_A, b, "wiki", sharedWiki.wiki_id, TEAM_A);
    await settle();

    const refreshed = await ws.profileService.refreshForWiki(SERVICE_A, sharedWiki.wiki_id);
    expect(refreshed).toBe(2);
    expect(ws.profileStore.get(SERVICE_A, a)!.wikiTitles).toContain("Shared Platform Notes");
    expect(ws.profileStore.get(SERVICE_A, b)!.wikiTitles).toContain("Shared Platform Notes");
  });

  it("drops the profile when the repository is deleted", async () => {
    const id = ws.repositoryIdByKey.get("common-sdk")!;
    expect(ws.profileStore.get(SERVICE_A, id)).not.toBeNull();

    ws.h.service.deleteRepository(SERVICE_A, id);
    await settle();

    expect(ws.profileStore.get(SERVICE_A, id)).toBeNull();
    // And it can no longer be routed to.
    const routed = await ws.router.retrieve({
      serviceId: SERVICE_A,
      workspaceId: ws.workspaceId,
      query: "retry backoff serialization",
      limit: 3,
      repositoryIds: ws.repositoryIds.filter((r) => r !== id),
      repositoryNames: ws.repositoryNames,
    });
    expect(routed.map((c) => c.repositoryId)).not.toContain(id);
  });

  it("does not fail a repository operation when the refresh hook throws", () => {
    // The listener contract is best-effort: a broken retrieval side must never roll back
    // a user's successful write. Wire a listener that always throws and check the write
    // still lands.
    let calls = 0;
    const broken = createHarness({
      onRepositoryChanged: () => {
        calls++;
        throw new Error("profile store is down");
      },
    });

    let created: string | undefined;
    expect(() => {
      created = broken.service.createRepository({
        service_id: SERVICE_A,
        team_id: TEAM_A,
        name: "resilient-service",
      }).row.repository_id;
    }).not.toThrow();
    expect(calls).toBe(1);
    expect(broken.service.getRepository(SERVICE_A, created!)?.name).toBe("resilient-service");

    expect(() =>
      broken.service.updateRepository(SERVICE_A, created!, { description: "still updated" }),
    ).not.toThrow();
    expect(broken.service.getRepository(SERVICE_A, created!)?.description).toBe("still updated");
    expect(calls).toBe(2);
  });

  it("refreshing a repository from another tenant is a no-op, not a leak", async () => {
    const id = ws.repositoryIdByKey.get("gateway")!;
    expect(await ws.profileService.refresh("mem-other", id)).toBeNull();
    // And crucially it must not have DELETED this tenant's profile on the way out:
    // "not resolvable in your service" is not permission to remove someone else's row.
    expect(ws.profileStore.get(SERVICE_A, id)).not.toBeNull();

    const routed = await ws.router.retrieve({
      serviceId: SERVICE_A,
      workspaceId: ws.workspaceId,
      query: "rate limiting buckets",
      limit: 3,
      repositoryIds: ws.repositoryIds,
      repositoryNames: ws.repositoryNames,
    });
    expect(routed[0].repositoryId).toBe(id);
  });

  it("a foreign tenant cannot delete a profile by guessing the repository id", () => {
    const id = ws.repositoryIdByKey.get("gateway")!;
    ws.profileStore.remove("mem-other", id);
    expect(ws.profileStore.get(SERVICE_A, id)).not.toBeNull();

    // The owning tenant still can.
    ws.profileStore.remove(SERVICE_A, id);
    expect(ws.profileStore.get(SERVICE_A, id)).toBeNull();
  });
});
