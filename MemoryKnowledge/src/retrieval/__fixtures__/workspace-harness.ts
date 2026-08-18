/**
 * Retrieval-side harness: a real SQLite Workspace wired to the real profile store,
 * profile service and router, seeded from the microservice fixture.
 *
 * Nothing here is mocked except the two things that would otherwise require an LLM or an
 * on-disk index: `wikiPageTitles` (fed from the fixture's declared page titles) and the
 * wiki search function (a deterministic title/keyword matcher). Everything else — schema,
 * migration, tenancy, bindings, FTS5 routing — is production code.
 */

import { createHarness, makeWiki, SERVICE_A, TEAM_A, type TestHarness } from "../../store/__fixtures__/workspace.js";
import type { SearchResponse } from "../../engines/wiki/types.js";
import { resolveWorkspaceRetrievalConfig, type WorkspaceRetrievalConfig } from "../config.js";
import { SqliteRepositoryProfileStore } from "../repository-profile-store.js";
import { RepositoryProfileService } from "../repository-profile-service.js";
import { LexicalRepositoryRetriever } from "../repository-retriever.js";
import { MICROSERVICE_REPOSITORIES, type RepositorySpec } from "./microservices.js";
import { tokenize } from "../../engines/wiki/index.js";

export interface MicroserviceWorkspace {
  h: TestHarness;
  config: WorkspaceRetrievalConfig;
  profileStore: SqliteRepositoryProfileStore;
  profileService: RepositoryProfileService;
  router: LexicalRepositoryRetriever;
  workspaceId: string;
  /** Fixture key → repository id, and back. */
  repositoryIdByKey: Map<string, string>;
  keyByRepositoryId: Map<string, string>;
  wikiIdByKey: Map<string, string>;
  /** Repository ids in workspace order. */
  repositoryIds: string[];
  repositoryNames: Map<string, string>;
  /** Deterministic wiki search over the fixture's page titles. */
  searchWiki: (wikiId: string, query: string, limit: number) => SearchResponse;
  /** Rebuild every profile (the harness does this once during seeding). */
  refreshAll(): Promise<void>;
}

/**
 * Deterministic stand-in for the wiki engine.
 *
 * Scores a page by how many query tokens its title contains, so hits are explainable and
 * stable. It intentionally does NOT model BM25: the point of these tests is the routing
 * and reranking layers, and a fake that pretended to be BM25 would only make failures
 * harder to read.
 */
function makeTitleSearch(
  pagesByWiki: Map<string, { specKey: string; titles: string[] }>,
): (wikiId: string, query: string, limit: number) => SearchResponse {
  return (wikiId, query, limit) => {
    const entry = pagesByWiki.get(wikiId);
    if (!entry) return { results: [], links: [], count: 0 };
    const queryTokens = new Set(tokenize(query));
    const scored = entry.titles
      .map((title) => {
        const titleTokens = tokenize(title);
        const overlap = titleTokens.filter((t) => queryTokens.has(t)).length;
        return { title, overlap };
      })
      .filter((s) => s.overlap > 0)
      .sort((a, b) => b.overlap - a.overlap || a.title.localeCompare(b.title))
      .slice(0, limit);

    return {
      results: scored.map((s) => ({
        path: `wiki/${s.title.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.md`,
        title: s.title,
        snippet: `${s.title} — ${entry.specKey} documentation.`,
        score: s.overlap,
        type: "concept",
      })),
      links: [],
      count: scored.length,
    };
  };
}

export async function createMicroserviceWorkspace(
  specs: RepositorySpec[] = MICROSERVICE_REPOSITORIES,
  configOverrides: Partial<WorkspaceRetrievalConfig> = {},
): Promise<MicroserviceWorkspace> {
  const config = { ...resolveWorkspaceRetrievalConfig({}), ...configOverrides };

  // Wired later — the harness needs the service, and the service needs the store, so the
  // listener closes over a mutable slot rather than forcing a construction cycle.
  let profileService: RepositoryProfileService | undefined;
  const h = createHarness({
    onRepositoryChanged: ({ serviceId, repositoryId, deleted }) => {
      if (deleted) profileService?.remove(serviceId, repositoryId);
      else profileService?.refreshQuietly(serviceId, repositoryId);
    },
  });

  const profileStore = new SqliteRepositoryProfileStore(h.db);
  const pagesByWiki = new Map<string, { specKey: string; titles: string[] }>();
  const titlesByWikiId = new Map<string, string[]>();

  profileService = new RepositoryProfileService({
    workspaceStore: h.workspaceStore,
    assetStore: h.assetStore,
    profileStore,
    config: config.profile,
    wikiPageTitles: (_serviceId, _teamId, wikiId) => titlesByWikiId.get(wikiId) ?? [],
    now: () => 1_700_000_000_000,
  });

  const { row: workspace } = h.service.createWorkspace({
    service_id: SERVICE_A,
    team_id: TEAM_A,
    name: "Payments Platform",
  });

  const repositoryIdByKey = new Map<string, string>();
  const keyByRepositoryId = new Map<string, string>();
  const wikiIdByKey = new Map<string, string>();
  const repositoryIds: string[] = [];
  const repositoryNames = new Map<string, string>();

  specs.forEach((spec, index) => {
    const { row: repository } = h.service.createRepository({
      service_id: SERVICE_A,
      team_id: TEAM_A,
      name: spec.name,
      description: spec.description,
      tags: spec.tags,
      repository_urls: [spec.repositoryUrl],
      default_branch: "main",
    });
    repositoryIdByKey.set(spec.key, repository.repository_id);
    keyByRepositoryId.set(repository.repository_id, spec.key);
    repositoryIds.push(repository.repository_id);
    repositoryNames.set(repository.repository_id, repository.name);

    const bind = h.service.bindRepository(
      SERVICE_A,
      workspace.workspace_id,
      repository.repository_id,
      TEAM_A,
      index,
    );
    if (bind.kind !== "ok") throw new Error(`fixture bindRepository failed: ${bind.kind}`);

    const wiki = makeWiki(h.assetStore, SERVICE_A, TEAM_A, spec.wikiName);
    wikiIdByKey.set(spec.key, wiki.wiki_id);
    titlesByWikiId.set(wiki.wiki_id, spec.pageTitles);
    pagesByWiki.set(wiki.wiki_id, { specKey: spec.key, titles: spec.pageTitles });

    const assetBind = h.service.bindAsset(
      SERVICE_A,
      repository.repository_id,
      "wiki",
      wiki.wiki_id,
      TEAM_A,
    );
    if (assetBind.kind !== "ok") throw new Error(`fixture bindAsset failed: ${assetBind.kind}`);
  });

  const refreshAll = async () => {
    for (const repositoryId of repositoryIds) {
      await profileService!.refresh(SERVICE_A, repositoryId);
    }
  };
  // The listener fires synchronously but refreshes asynchronously; seeding awaits a full
  // pass so every test starts from a complete, deterministic index.
  await refreshAll();

  return {
    h,
    config,
    profileStore,
    profileService: profileService!,
    router: new LexicalRepositoryRetriever({ profileStore, config: config.routing }),
    workspaceId: workspace.workspace_id,
    repositoryIdByKey,
    keyByRepositoryId,
    wikiIdByKey,
    repositoryIds,
    repositoryNames,
    searchWiki: makeTitleSearch(pagesByWiki),
    refreshAll,
  };
}
