/**
 * Shared test fixtures for composite knowledge assets.
 *
 * Everything runs against SQLite `:memory:` with the real runtime migration, so the
 * tests exercise the same DDL a deployed instance gets — no hand-written test schema.
 */

import { createDb, migrate, type Db } from "../../db/client.js";
import { SqliteKnowledgeStore } from "../sqlite-store.js";
import { SqliteWorkspaceStore } from "../workspace-store.js";
import { WorkspaceService, type RepositoryChangeListener } from "../workspace-service.js";
import type { WikiRow, CodeGraphRow } from "../types.js";
import {
  resolveWorkspaceRetrievalConfig,
  SqliteRepositoryProfileStore,
  LexicalRepositoryRetriever,
  type WorkspaceRetrievalConfig,
} from "../../retrieval/index.js";
import { WorkspaceRetriever, type WikiSearchFn } from "../../retrieval/workspace-retriever.js";

export const SERVICE_A = "mem-a";
export const SERVICE_B = "mem-b";
export const TEAM_A = "team-a";
export const TEAM_B = "team-b";

export interface TestHarness {
  db: Db;
  raw: import("better-sqlite3").Database;
  assetStore: SqliteKnowledgeStore;
  workspaceStore: SqliteWorkspaceStore;
  service: WorkspaceService;
  /** Re-run the runtime migration — used to prove idempotency. */
  remigrate(): void;
}

export interface HarnessOptions {
  /**
   * Retrieval-side hook, matching the production wiring. Left off by default so store /
   * service tests stay free of retrieval concerns.
   */
  onRepositoryChanged?: RepositoryChangeListener;
}

export function createHarness(opts: HarnessOptions = {}): TestHarness {
  const { db, raw } = createDb({ path: ":memory:" });
  const assetStore = new SqliteKnowledgeStore(db);
  const workspaceStore = new SqliteWorkspaceStore(db);
  const service = new WorkspaceService({
    store: workspaceStore,
    assetStore,
    ...(opts.onRepositoryChanged ? { onRepositoryChanged: opts.onRepositoryChanged } : {}),
  });
  return {
    db,
    raw,
    assetStore,
    workspaceStore,
    service,
    remigrate: () => migrate(db, raw),
  };
}

/** Create a wiki asset row and flip it to `ready` (search paths require ready). */
export function makeWiki(
  assetStore: SqliteKnowledgeStore,
  serviceId: string,
  teamId: string,
  name: string,
  opts: { ready?: boolean } = {},
): WikiRow {
  const { row } = assetStore.createWiki({ service_id: serviceId, team_id: teamId, name });
  if (opts.ready !== false) {
    assetStore.updateWikiStatus(serviceId, row.wiki_id, { status: "ready", page_count: 3 });
  }
  return assetStore.getWikiById(serviceId, row.wiki_id)!;
}

/** Create a code-graph asset row and flip it to `ready`. */
export function makeCodeGraph(
  assetStore: SqliteKnowledgeStore,
  serviceId: string,
  teamId: string,
  repoName: string,
  opts: { ready?: boolean } = {},
): CodeGraphRow {
  const { row } = assetStore.createCodeGraph({
    service_id: serviceId,
    team_id: teamId,
    repo_name: repoName,
    repo_url: `https://example.com/${repoName}.git`,
    branch: "main",
  });
  if (opts.ready !== false) {
    assetStore.updateCodeGraphStatus(serviceId, row.code_graph_id, { status: "ready" });
  }
  return assetStore.getCodeGraphById(serviceId, row.code_graph_id)!;
}

/**
 * The canonical acceptance fixture: one workspace, ten repositories, one ready wiki each.
 * Deterministic names (`Repository 01`..`Repository 10`) so ordering assertions are stable.
 */
export interface TenRepositoryFixture {
  workspaceId: string;
  repositoryIds: string[];
  wikiIdsByRepository: Map<string, string[]>;
}

export function seedTenRepositories(
  h: TestHarness,
  serviceId = SERVICE_A,
  teamId = TEAM_A,
  workspaceName = "RAG Related Work",
): TenRepositoryFixture {
  const { row: workspace } = h.service.createWorkspace({
    service_id: serviceId,
    team_id: teamId,
    name: workspaceName,
  });

  const repositoryIds: string[] = [];
  const wikiIdsByRepository = new Map<string, string[]>();

  for (let i = 1; i <= 10; i++) {
    const label = String(i).padStart(2, "0");
    const { row: repository } = h.service.createRepository({
      service_id: serviceId,
      team_id: teamId,
      name: `Repository ${label}`,
    });
    repositoryIds.push(repository.repository_id);

    const bind = h.service.bindRepository(serviceId, workspace.workspace_id, repository.repository_id, teamId, i);
    if (bind.kind !== "ok") throw new Error(`fixture bindRepository failed: ${bind.kind}`);

    const wiki = makeWiki(h.assetStore, serviceId, teamId, `Wiki ${label}`);
    const assetBind = h.service.bindAsset(serviceId, repository.repository_id, "wiki", wiki.wiki_id, teamId);
    if (assetBind.kind !== "ok") throw new Error(`fixture bindAsset failed: ${assetBind.kind}`);
    wikiIdsByRepository.set(repository.repository_id, [wiki.wiki_id]);
  }

  return { workspaceId: workspace.workspace_id, repositoryIds, wikiIdsByRepository };
}

/**
 * Wire a production-shaped WorkspaceRetriever onto a harness: real profile store, real
 * profile service, real lexical router, deterministic fallback reranker.
 *
 * Tests that only care about the surrounding pipeline (routes, tools, partial failure)
 * use this so they exercise the same construction the module factory does, instead of a
 * hand-rolled subset that could drift from it.
 */
export function createTestWorkspaceRetriever(
  h: TestHarness,
  searchWiki: WikiSearchFn,
  overrides: Partial<WorkspaceRetrievalConfig> = {},
): WorkspaceRetriever {
  const config = { ...resolveWorkspaceRetrievalConfig({}), ...overrides };
  const profileStore = new SqliteRepositoryProfileStore(h.db);
  return new WorkspaceRetriever({
    workspaceService: h.service,
    assetStore: h.assetStore,
    searchWiki,
    repositoryRetriever: new LexicalRepositoryRetriever({ profileStore, config: config.routing }),
    config,
  });
}
