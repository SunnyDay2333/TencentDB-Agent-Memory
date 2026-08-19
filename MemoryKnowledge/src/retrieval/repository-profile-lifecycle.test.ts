/**
 * RepositoryProfile lifecycle: the paths that keep the routing index from going stale.
 *
 * A stale routing index is worse than a missing feature, because it fails silently — the
 * search still returns evidence, just from the wrong repositories, and the only outward
 * sign is `stats.routing_fallback`. These tests pin the two repair mechanisms:
 *
 *   1. startup backfill  — a database that predates the profile tables
 *   2. re-ingest refresh — a wiki whose pages changed underneath a live profile
 */

import { describe, it, expect, beforeEach } from "vitest";

import { SqliteRepositoryProfileStore } from "./repository-profile-store.js";
import { RepositoryProfileService } from "./repository-profile-service.js";
import { resolveWorkspaceRetrievalConfig } from "./config.js";
import { LexicalRepositoryRetriever } from "./repository-retriever.js";
import { WikiService } from "../store/wiki-service.js";
import {
  createHarness,
  makeWiki,
  SERVICE_A,
  SERVICE_B,
  TEAM_A,
  type TestHarness,
} from "../store/__fixtures__/workspace.js";

const CONFIG = resolveWorkspaceRetrievalConfig({});

let h: TestHarness;
let profileStore: SqliteRepositoryProfileStore;
let pageTitles: Map<string, string[]>;

/** Build a profile service over the harness, reading page titles from a mutable map. */
function makeProfileService(): RepositoryProfileService {
  return new RepositoryProfileService({
    workspaceStore: h.workspaceStore,
    assetStore: h.assetStore,
    profileStore,
    config: CONFIG.profile,
    wikiPageTitles: (_s, _t, wikiId) => pageTitles.get(wikiId) ?? [],
  });
}

beforeEach(() => {
  h = createHarness();
  profileStore = new SqliteRepositoryProfileStore(h.db);
  pageTitles = new Map();
});

/** Create a repository + a ready wiki bound to it. No profile is built. */
function seedRepository(name: string, titles: string[] = [], serviceId = SERVICE_A) {
  const { row } = h.service.createRepository({
    service_id: serviceId,
    team_id: TEAM_A,
    name,
    description: `${name} service`,
    tags: [name.split("-")[0]],
  });
  const wiki = makeWiki(h.assetStore, serviceId, TEAM_A, `${name} Wiki`);
  h.service.bindAsset(serviceId, row.repository_id, "wiki", wiki.wiki_id, TEAM_A);
  pageTitles.set(wiki.wiki_id, titles);
  return { repositoryId: row.repository_id, wikiId: wiki.wiki_id };
}

describe("startup backfill for databases with no profiles", () => {
  it("builds a profile for every repository that has none", async () => {
    const a = seedRepository("auth-service", ["JWT token validation"]);
    const b = seedRepository("order-service", ["Order cancellation flow"]);
    // Simulates an upgrade: the rows exist, the profile tables are empty.
    expect(profileStore.listProfiledRepositoryIds().size).toBe(0);

    const report = await makeProfileService().backfillMissingProfiles();

    expect(report).toEqual({ scanned: 2, built: 2, failed: 0 });
    expect(profileStore.get(SERVICE_A, a.repositoryId)).not.toBeNull();
    expect(profileStore.get(SERVICE_A, b.repositoryId)).not.toBeNull();
  });

  it("makes routing work again — without it every query falls back", async () => {
    const auth = seedRepository("auth-service", ["JWT token validation"]);
    const admin = seedRepository("admin-web", ["Dashboard layout"]);
    const repositoryIds = [auth.repositoryId, admin.repositoryId];
    const repositoryNames = new Map(repositoryIds.map((id) => [id, id]));
    const router = new LexicalRepositoryRetriever({ profileStore, config: CONFIG.routing });

    const route = () =>
      router.retrieve({
        serviceId: SERVICE_A,
        workspaceId: "ws-11111111",
        query: "JWT token validation",
        limit: 2,
        repositoryIds,
        repositoryNames,
      });

    // Before: no profile can match, so routing degrades to workspace order.
    const before = await route();
    expect(before.every((c) => c.routingSource === "fallback")).toBe(true);

    await makeProfileService().backfillMissingProfiles();

    // After: the query routes to the repository that actually holds the answer.
    const after = await route();
    expect(after[0].repositoryId).toBe(auth.repositoryId);
    expect(after[0].routingSource).toBe("lexical");
  });

  it("is idempotent — a second run rebuilds nothing", async () => {
    seedRepository("auth-service", ["JWT token validation"]);
    const service = makeProfileService();

    expect((await service.backfillMissingProfiles()).built).toBe(1);
    expect(await service.backfillMissingProfiles()).toEqual({ scanned: 1, built: 0, failed: 0 });
  });

  it("leaves an already-profiled repository untouched", async () => {
    const a = seedRepository("auth-service", ["JWT token validation"]);
    const service = makeProfileService();
    await service.refresh(SERVICE_A, a.repositoryId);
    const before = profileStore.get(SERVICE_A, a.repositoryId)!;

    // Change the underlying pages but do NOT refresh: backfill must not "repair" a
    // profile that already exists, or it would silently become a full reindex.
    pageTitles.set(a.wikiId, ["Something completely different"]);
    expect((await service.backfillMissingProfiles()).built).toBe(0);

    expect(profileStore.get(SERVICE_A, a.repositoryId)!.searchText).toBe(before.searchText);
  });

  it("backfills across tenants, keeping each profile in its own service", async () => {
    const a = seedRepository("auth-service", ["JWT token validation"], SERVICE_A);
    const b = seedRepository("billing-service", ["Invoice generation"], SERVICE_B);

    expect((await makeProfileService().backfillMissingProfiles()).built).toBe(2);

    expect(profileStore.get(SERVICE_A, a.repositoryId)).not.toBeNull();
    expect(profileStore.get(SERVICE_B, a.repositoryId)).toBeNull();
    expect(profileStore.get(SERVICE_B, b.repositoryId)).not.toBeNull();
    expect(profileStore.get(SERVICE_A, b.repositoryId)).toBeNull();
  });

  it("one broken repository does not abort the whole backfill", async () => {
    const good = seedRepository("auth-service", ["JWT token validation"]);
    const bad = seedRepository("order-service", ["Order cancellation flow"]);

    const service = new RepositoryProfileService({
      workspaceStore: h.workspaceStore,
      assetStore: h.assetStore,
      profileStore,
      config: CONFIG.profile,
      wikiPageTitles: (_s, _t, wikiId) => {
        if (wikiId === bad.wikiId) throw new Error("wiki index unreadable");
        return pageTitles.get(wikiId) ?? [];
      },
    });

    const report = await service.backfillMissingProfiles();
    expect(report.scanned).toBe(2);
    // The page-title read has its own error boundary, so the profile is still built —
    // just without hints. Either way the healthy repository must not be lost.
    expect(profileStore.get(SERVICE_A, good.repositoryId)).not.toBeNull();
    expect(report.built + report.failed).toBe(2);
  });
});

describe("wiki re-ingest refreshes every binding repository", () => {
  it("refreshForWiki picks up changed page titles", async () => {
    const a = seedRepository("auth-service", ["JWT token validation"]);
    const service = makeProfileService();
    await service.refresh(SERVICE_A, a.repositoryId);
    expect(profileStore.get(SERVICE_A, a.repositoryId)!.searchText).toContain("JWT token validation");

    // A re-ingest replaced the wiki's pages.
    pageTitles.set(a.wikiId, ["Passkey enrolment", "Device binding"]);
    expect(await service.refreshForWiki(SERVICE_A, a.wikiId)).toBe(1);

    const profile = profileStore.get(SERVICE_A, a.repositoryId)!;
    expect(profile.wikiPageHints).toEqual(["Passkey enrolment", "Device binding"]);
    expect(profile.searchText).not.toContain("JWT token validation");
  });

  it("fans out to every repository binding the wiki, once each", async () => {
    const a = seedRepository("auth-service", ["JWT token validation"]);
    const { row: second } = h.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: "gateway",
    });
    h.service.bindAsset(SERVICE_A, second.repository_id, "wiki", a.wikiId, TEAM_A);

    const service = makeProfileService();
    await service.backfillMissingProfiles();

    pageTitles.set(a.wikiId, ["Edge JWT verification"]);
    expect(await service.refreshForWiki(SERVICE_A, a.wikiId)).toBe(2);

    for (const id of [a.repositoryId, second.repository_id]) {
      expect(profileStore.get(SERVICE_A, id)!.wikiPageHints).toEqual(["Edge JWT verification"]);
    }
  });

  it("does not reach across tenants", async () => {
    const a = seedRepository("auth-service", ["JWT token validation"], SERVICE_A);
    const service = makeProfileService();
    await service.refresh(SERVICE_A, a.repositoryId);

    // Same wiki id, wrong service → nothing to refresh, and nothing damaged.
    expect(await service.refreshForWiki(SERVICE_B, a.wikiId)).toBe(0);
    expect(profileStore.get(SERVICE_A, a.repositoryId)).not.toBeNull();
  });

  it("a wiki bound to no repository is a no-op", async () => {
    const orphan = makeWiki(h.assetStore, SERVICE_A, TEAM_A, "Unbound Wiki");
    expect(await makeProfileService().refreshForWiki(SERVICE_A, orphan.wiki_id)).toBe(0);
  });
});

describe("WikiService announces an indexed wiki without knowing who listens", () => {
  /** Minimal WikiService whose worker succeeds immediately. */
  function buildWikiService(onWikiIndexed?: (serviceId: string, wikiId: string) => void) {
    return new WikiService({
      store: h.assetStore,
      dataRoot: "/tmp/ws-lifecycle-test",
      worker: async () => ({ pageCount: 2 }),
      ...(onWikiIndexed ? { onWikiIndexed } : {}),
    });
  }

  /**
   * `ingest()` enqueues and returns synchronously, so every assertion has to wait for the
   * build to actually finish rather than for a microtask to happen to have run.
   */
  async function ingestAndSettle(wikiService: WikiService, wikiId: string): Promise<string> {
    const result = wikiService.ingest(SERVICE_A, TEAM_A, wikiId);
    expect(result.kind).toBe("ok");
    for (let i = 0; i < 200; i++) {
      const status = h.assetStore.getWikiById(SERVICE_A, wikiId)?.status;
      if (status === "ready" || status === "failed") return status;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("wiki never left the build queue");
  }

  it("fires once a wiki reaches ready", async () => {
    const seen: Array<{ serviceId: string; wikiId: string }> = [];
    const wikiService = buildWikiService((serviceId, wikiId) => seen.push({ serviceId, wikiId }));
    const { row } = wikiService.create({ service_id: SERVICE_A, team_id: TEAM_A, name: "W" });

    expect(await ingestAndSettle(wikiService, row.wiki_id)).toBe("ready");
    expect(seen).toEqual([{ serviceId: SERVICE_A, wikiId: row.wiki_id }]);
  });

  it("a throwing listener cannot fail the ingest", async () => {
    const wikiService = buildWikiService(() => {
      throw new Error("profile store is down");
    });
    const { row } = wikiService.create({ service_id: SERVICE_A, team_id: TEAM_A, name: "W" });

    // The wiki still reaches ready — a broken downstream index does not roll back an
    // ingest the user already paid for.
    expect(await ingestAndSettle(wikiService, row.wiki_id)).toBe("ready");
  });

  it("works with no listener attached at all", async () => {
    const wikiService = buildWikiService();
    const { row } = wikiService.create({ service_id: SERVICE_A, team_id: TEAM_A, name: "W" });
    expect(await ingestAndSettle(wikiService, row.wiki_id)).toBe("ready");
  });

  it("does not fire when the build fails", async () => {
    const seen: string[] = [];
    const wikiService = new WikiService({
      store: h.assetStore,
      dataRoot: "/tmp/ws-lifecycle-test",
      worker: async () => {
        throw new Error("ingest exploded");
      },
      onWikiIndexed: (_s, wikiId) => seen.push(wikiId),
    });
    const { row } = wikiService.create({ service_id: SERVICE_A, team_id: TEAM_A, name: "W" });

    expect(await ingestAndSettle(wikiService, row.wiki_id)).toBe("failed");
    // A failed build leaves the old index in place, so nothing downstream should rebuild.
    expect(seen).toEqual([]);
  });
});
