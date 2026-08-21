/**
 * Knowledge Module Factory — assembles store / services / engines / workers / restart recovery.
 *
 * Outputs `KnowledgeModule` with all dependencies wired up for the Hono server.
 * Real code-graph worker: git clone/fetch + codegraph indexing.
 * Real wiki worker: LLM ingest via wiki engine.
 */

import { join } from "node:path";
import { mkdirSync, existsSync, rmSync } from "node:fs";
import pLimit from "p-limit";

import type { Db } from "./db/client.js";
import { SqliteKnowledgeStore, type IKnowledgeStore } from "./store/index.js";
import { WikiService, type WikiWorker } from "./store/index.js";
import { CodeGraphService, type CodeGraphWorker } from "./store/index.js";
import { BuildQueue } from "./store/index.js";
import {
  SqliteWorkspaceStore,
  WorkspaceService,
  type IWorkspaceStore,
} from "./store/index.js";
import {
  createLlmBindingStore,
  resolveLlmConfig,
  type ILlmBindingStore,
} from "./store/llm-binding-store.js";
import { createWikiSourceManager, type WikiSourceManager } from "./engines/wiki/index.js";
import { createLlmClient } from "./engines/wiki/ingest-v2/llm.js";
import {
  resolveWorkspaceRetrievalConfig,
  SqliteRepositoryProfileStore,
  RepositoryProfileService,
  LexicalRepositoryRetriever,
  LlmEvidenceReranker,
  WorkspaceRetriever,
  WorkspaceCodeSearchService,
  createInstancePoolLoader,
  type EvidenceReranker,
  type WorkspaceRetrievalConfig,
} from "./retrieval/index.js";
import { indexProject, openIndex, syncIndex, getStats, closeIndex, type CodeGraphInstance } from "./engines/code/index.js";
import { SourceFetcherRegistry } from "./source-fetcher/index.js";
import { createLogger } from "./logger.js";
import type { LlmConfig } from "./config.js";
import { getGlobalLlmConcurrency } from "./config.js";
import { buildProgressFn } from "./callback.js";
import { AutoSyncScheduler, resolveAutoSyncConfig, type AutoSyncConfig } from "./store/auto-sync-scheduler.js";

import {
  CrossRepositoryRelationManager,
  SqliteWorkspaceRelationStore,
  WorkspaceRelationSearchService,
  WorkspacePathSearchService,
  WorkspaceImpactAnalysisService,
} from "./relations/index.js";

const log = createLogger("knowledge-module");

/** 进程级全局 LLM 并发信号量（跨所有 wiki 的 extract + merge）。 */
export const globalLlmLimit = pLimit(getGlobalLlmConcurrency());

// ───────────────────────── Module Config ─────────────────────────

export interface KnowledgeModuleConfig {
  dataDir: string;
  db: Db;
  /** LLM configuration for wiki ingest. */
  llmConfig: LlmConfig;
  /** TMC callback URL for status notifications (empty = no callback). */
  tmcCallbackUrl?: string;
  /** Optional: externally injected wiki worker (for testing). */
  wikiWorker?: WikiWorker;
  /** Optional: externally injected code worker (for testing). */
  codeWorker?: CodeGraphWorker;
}

export interface CodeGraphInstancePool {
  get(codeGraphId: string): CodeGraphInstance | undefined;
  set(codeGraphId: string, instance: CodeGraphInstance): void;
  delete(codeGraphId: string): void;
  loadIfMissing?(codeGraphId: string, dir: string): Promise<CodeGraphInstance | undefined>;
}

export interface KnowledgeModule {
  wikiService: WikiService;
  cgService: CodeGraphService;
  wikiMgr: WikiSourceManager;
  store: IKnowledgeStore;
  /** Composite-asset metadata store (workspaces / repositories / bindings). */
  workspaceStore: IWorkspaceStore;
  /** Composite-asset management service (CRUD + binding rules). */
  workspaceService: WorkspaceService;
  /** Routed cross-repository wiki search over a Workspace (routing → retrieval → rerank). */
  workspaceRetriever: WorkspaceRetriever;
  /** Routed cross-repository CODE search over a Workspace's bound CodeGraphs. */
  workspaceCodeSearch: WorkspaceCodeSearchService;
  /** Discovers and persists VERIFIED cross-repository relations for a Workspace. */
  relationManager: CrossRepositoryRelationManager;
  /** Read side of the relation layer: list / filter / graph view. */
  relationSearch: WorkspaceRelationSearchService;
  /**
   * Phase 2C: composes verified relations into evidence-backed paths, derived per
   * query. Reads the same relation store; writes nothing and stores no paths.
   */
  pathSearch: WorkspacePathSearchService;
  /**
   * Phase 2D: propagates a typed change across verified relations, derived per query.
   * Reads the same relation store; writes nothing and stores no impacts — so a rebuild,
   * an unbind or a sync changes the next answer with no invalidation step.
   */
  impactAnalysis: WorkspaceImpactAnalysisService;
  /** Repository routing profiles — the only writer of the profile / FTS tables. */
  repositoryProfileService: RepositoryProfileService;
  /** Resolved retrieval configuration (exposed so admin routes can report it). */
  retrievalConfig: WorkspaceRetrievalConfig;
  instancePool: CodeGraphInstancePool;
  /** Per-instance LLM routing binding (proxy/byo), keyed by service_id. */
  llmBindingStore: ILlmBindingStore;
  /** 定时自动同步调度器（需显式 start/stop）。 */
  autoSyncScheduler: AutoSyncScheduler;
  /** 定时自动同步的解析后配置（挂载 admin 路由时透出）。 */
  autoSyncConfig: AutoSyncConfig;
}

/**
 * Create Knowledge Module (assembly entry point).
 * - Initialize Store / Service / engines
 * - Mark interrupted tasks as failed
 * - Async restore synced instances
 */
export function createKnowledgeModule(config: KnowledgeModuleConfig): KnowledgeModule {
  const { dataDir, db, llmConfig } = config;

  // Store
  const store = new SqliteKnowledgeStore(db);

  // Composite knowledge assets — a thin organisational layer over the same DB.
  // It reuses `store` for wiki lookups so binding validation shares one source of truth.
  const workspaceStore = new SqliteWorkspaceStore(db);
  // Retrieval configuration is read once at assembly time; nothing downstream reads
  // process.env again, so a request can never reshape ranking.
  const retrievalConfig = resolveWorkspaceRetrievalConfig();
  const profileStore = new SqliteRepositoryProfileStore(db);

  // The profile service needs the workspace store, and the workspace service needs to
  // notify the profile service. Declared here and assigned below so neither has to know
  // how the other is constructed.
  let repositoryProfileService: RepositoryProfileService | undefined;
  const workspaceService = new WorkspaceService({
    store: workspaceStore,
    assetStore: store,
    // Workspace CRUD stays ignorant of retrieval: it announces a change and the
    // retrieval side decides what to do with it. Best-effort by contract.
    onRepositoryChanged: ({ serviceId, repositoryId, deleted }) => {
      if (deleted) repositoryProfileService?.remove(serviceId, repositoryId);
      else repositoryProfileService?.refreshQuietly(serviceId, repositoryId);
    },
  });

  // Per-instance LLM routing binding + resolver (proxy/byo → effective LlmConfig).
  // No binding → global LLM_MODE decides: 'custom' uses global LLM_* direct,
  // 'proxy' (default) blanks creds so ingest fails loudly (no silent fallback).
  const llmBindingStore = createLlmBindingStore(db);
  const resolveLlm = (serviceId: string): LlmConfig =>
    resolveLlmConfig(serviceId, llmBindingStore.get(serviceId), llmConfig);

  // Instance pool (code-graph) — lazy loading
  const _poolMap = new Map<string, CodeGraphInstance>();
  const instancePool: CodeGraphInstancePool = {
    get(id: string) { return _poolMap.get(id); },
    set(id: string, inst: CodeGraphInstance) { _poolMap.set(id, inst); },
    delete(id: string) { _poolMap.delete(id); },
    async loadIfMissing(id: string, dir: string) {
      if (_poolMap.has(id)) return _poolMap.get(id);
      try {
        const instance = await openIndex(dir);
        _poolMap.set(id, instance);
        log.info(`[code-graph] lazy-loaded instance ${id}`);
        return instance;
      } catch (err) {
        log.warn(`[code-graph] lazy-load failed ${id}: ${err instanceof Error ? err.message : String(err)}`);
        return undefined;
      }
    },
  };

  // Wiki engine manager
  const wikiMgr = createWikiSourceManager(join(dataDir, "_wiki_engines"));

  // Source fetcher registry (git/local/ftp routing + security validation)
  const fetcherRegistry = new SourceFetcherRegistry();

  // ── Real code-graph worker: fetch/sync via SourceFetcher + index ──
  const realCodeWorker: CodeGraphWorker = async (ctx) => {
    const { dir, repoUrl, branch, codeGraphId, setInternalStatus } = ctx;

    // Resolve protocol-specific fetcher (validates url: https-only + SSRF blocklist).
    const fetcher = fetcherRegistry.resolve(repoUrl);

    const isExistingRepo = existsSync(join(dir, ".git"));
    let didIncrementalSync = false;
    let version: string | null = null;

    if (isExistingRepo) {
      try {
        setInternalStatus("fetching");
        const res = await fetcher.sync(repoUrl, branch, dir);
        version = res.version;

        setInternalStatus("indexing");
        let instance = instancePool.get(codeGraphId);
        if (!instance) {
          instance = await openIndex(dir);
        }
        await syncIndex(instance);
        instancePool.set(codeGraphId, instance);
        didIncrementalSync = true;
      } catch (err) {
        log.warn(
          `[code-graph] incremental sync failed for ${codeGraphId}, falling back to fresh clone: ${err instanceof Error ? err.message : String(err)}`,
        );
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }

    if (!didIncrementalSync) {
      mkdirSync(dir, { recursive: true });
      setInternalStatus("cloning");
      const res = await fetcher.fetch(repoUrl, branch, dir);
      version = res.version;

      setInternalStatus("indexing");
      const instance = await indexProject(dir);
      instancePool.set(codeGraphId, instance);
    }

    // commit hash comes from the fetcher's FetchResult (unified after clone / sync)
    const commitHash = version ?? undefined;

    const instance = instancePool.get(codeGraphId);
    const rawStats = instance ? getStats(instance) : undefined;
    const stats = rawStats
      ? { files: rawStats.fileCount ?? rawStats.files ?? 0, nodes: rawStats.nodeCount ?? rawStats.nodes ?? 0, edges: rawStats.edgeCount ?? rawStats.edges ?? 0 }
      : undefined;
    return { commitHash, stats };
  };

  // ── Real wiki worker: ingest via wiki engine ──
  const realWikiWorker: WikiWorker = async (ctx) => {
    const { wikiId, serviceId, teamId, dir, setInternalStatus, ingestRunId } = ctx;
    setInternalStatus("ingesting");

    // Per-instance LLM routing (proxy/byo/global fallback), keyed by service_id.
    const effectiveLlm = resolveLlm(serviceId);
    // 进度只推 Panel（Panel 内存 store + wiki/get 聚合）；KS 不落进度态
    const onProgress = config.tmcCallbackUrl
      ? buildProgressFn(config.tmcCallbackUrl, wikiId, serviceId, teamId, ingestRunId)
      : undefined;
    wikiMgr.init({ name: wikiId, path: dir });
    await wikiMgr.ingest(
      wikiId,
      {
        protocol: effectiveLlm.protocol,
        provider: effectiveLlm.provider,
        apiKey: effectiveLlm.apiKey,
        model: effectiveLlm.model,
        customEndpoint: effectiveLlm.baseUrl,
        maxContextSize: effectiveLlm.maxTokens,
        timeoutMs: effectiveLlm.timeoutMs,
      },
      { onProgress, globalLlmLimit },
    );
    setInternalStatus("rebuilding-index");

    const pages = wikiMgr.getPages(wikiId);
    return { pageCount: pages.length };
  };

  // Services (shared BuildQueue for serial wiki + code tasks)
  const callbackConfig = config.tmcCallbackUrl
    ? { tmcCallbackUrl: config.tmcCallbackUrl, resolveLlm }
    : undefined;

  const sharedQueue = new BuildQueue();
  const wikiService = new WikiService({
    store,
    dataRoot: dataDir,
    worker: config.wikiWorker ?? realWikiWorker,
    queue: sharedQueue,
    logger: { info: log.info.bind(log), warn: log.warn.bind(log), error: log.error.bind(log) },
    callbackConfig,
    // A completed ingest changes the page titles that repository routing is built from,
    // so every repository binding this wiki needs its profile rebuilt. Fire-and-forget:
    // the wiki is already `ready`, and a stale routing index must not fail an ingest.
    onWikiIndexed: (serviceId, wikiId) => {
      void repositoryProfileService?.refreshForWiki(serviceId, wikiId).catch((err: unknown) => {
        log.warn(
          `[workspace] profile refresh after ingest failed for ${wikiId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    },
  });
  const cgService = new CodeGraphService({
    store,
    dataRoot: dataDir,
    worker: config.codeWorker ?? realCodeWorker,
    queue: sharedQueue,
    logger: { info: log.info.bind(log), warn: log.warn.bind(log), error: log.error.bind(log) },
    callbackConfig,
    // 释放 code-graph 内存资源（008 delete 清理）：从 pool 移除并关闭索引句柄。幂等。
    releaseInstance: (codeGraphId: string) => {
      const inst = instancePool.get(codeGraphId);
      if (inst) closeIndex(inst);
      instancePool.delete(codeGraphId);
    },
  });

  // Repository routing profiles. Page titles come from WikiService (which owns the
  // on-disk layout) rather than the engine, so a profile refresh never has to know how a
  // wiki is stored.
  repositoryProfileService = new RepositoryProfileService({
    workspaceStore,
    assetStore: store,
    profileStore,
    config: retrievalConfig.profile,
    wikiPageTitles: (serviceId, teamId, wikiId) =>
      (wikiService.pageLs(serviceId, teamId, wikiId) ?? []).map((page) => page.title),
  });

  /**
   * Reranker LLM binding, resolved per tenant through the SAME `llm_binding` chain wiki
   * ingest uses — no second credential path. A tenant with no usable binding resolves to
   * null here and the reranker keeps its deterministic ranking instead of failing search.
   */
  const rerankLlm = new LlmEvidenceReranker({
    config: retrievalConfig.rerank,
    resolveChat: (serviceId: string) => {
      try {
        const client = createLlmClient(resolveLlm(serviceId));
        return (params) => client.chat(params);
      } catch {
        return null;
      }
    },
  });
  const rerankerFor = (serviceId: string): EvidenceReranker => rerankLlm.forService(serviceId);

  // Cross-repository wiki search. Reuses the single-wiki engine once per bound wiki —
  // indexes are never merged — and resolves readiness/tenancy through `store`.
  const workspaceRetriever = new WorkspaceRetriever({
    workspaceService,
    assetStore: store,
    searchWiki: (wikiId, query, limit) => wikiMgr.search(wikiId, query, limit),
    repositoryRetriever: new LexicalRepositoryRetriever({
      profileStore,
      config: retrievalConfig.routing,
    }),
    config: retrievalConfig,
    rerankerFor,
  });

  /**
   * Code search reuses the SAME repository router as wiki search — that is the whole
   * point of the shared `routeWorkspace`. It differs only in what it opens afterwards:
   * the selected repositories' code graphs, loaded lazily through the existing instance
   * pool so a cold graph is opened once and then shared with the single-graph tools.
   */
  const workspaceCodeSearch = new WorkspaceCodeSearchService({
    workspaceService,
    assetStore: store,
    repositoryRetriever: new LexicalRepositoryRetriever({
      profileStore,
      config: retrievalConfig.routing,
    }),
    loadCodeGraph: createInstancePoolLoader({
      dirFor: (serviceId, teamId, codeGraphId) => cgService.dirFor(serviceId, teamId, codeGraphId),
      get: (codeGraphId) => instancePool.get(codeGraphId),
      ...(instancePool.loadIfMissing
        ? { loadIfMissing: (id: string, dir: string) => instancePool.loadIfMissing!(id, dir) }
        : {}),
    }),
    config: retrievalConfig,
    rerankerFor,
  });

  /**
   * Cross-repository relations (Phase 2B).
   *
   * Shares the instance-pool loader with code search — a graph opened for a search is
   * reused by a rebuild and vice versa — and nothing else. The relation layer has its
   * own store and never writes through `workspaceStore` or a per-repository CodeGraph.
   */
  const relationCodeGraphLoader = createInstancePoolLoader({
    dirFor: (serviceId, teamId, codeGraphId) => cgService.dirFor(serviceId, teamId, codeGraphId),
    get: (codeGraphId) => instancePool.get(codeGraphId),
    ...(instancePool.loadIfMissing
      ? { loadIfMissing: (id: string, dir: string) => instancePool.loadIfMissing!(id, dir) }
      : {}),
  });
  const relationStore = new SqliteWorkspaceRelationStore(
    db,
    (serviceId, workspaceId) =>
      workspaceService.getWorkspace(serviceId, workspaceId)?.team_id ?? null,
  );
  const relationManager = new CrossRepositoryRelationManager({
    workspaceService,
    assetStore: store,
    relationStore,
    loadCodeGraph: relationCodeGraphLoader,
  });
  const relationSearch = new WorkspaceRelationSearchService({
    workspaceService,
    relationStore,
  });
  const pathSearch = new WorkspacePathSearchService({
    workspaceService,
    relationStore,
  });
  const impactAnalysis = new WorkspaceImpactAnalysisService({
    workspaceService,
    relationStore,
  });

  // Restart recovery: mark interrupted tasks as failed
  const interrupted = store.markInterruptedAsFailed();
  if (interrupted > 0) {
    log.info(`marked ${interrupted} interrupted tasks as failed`);
  }

  // Background restore of synced instances (non-blocking)
  void (async () => {
    // Code-graph: lazy loading, just fix stats on startup
    try {
      const allSynced = store.listSyncedCodeGraphs();
      for (const row of allSynced) {
        const dir = join(dataDir, row.service_id, row.team_id, row.code_graph_id);
        try {
          const instance = await openIndex(dir);
          instancePool.set(row.code_graph_id, instance);
          const rawStats = getStats(instance);
          if (rawStats) {
            const statsJson = JSON.stringify({
              files: rawStats.fileCount ?? rawStats.files ?? 0,
              nodes: rawStats.nodeCount ?? rawStats.nodes ?? 0,
              edges: rawStats.edgeCount ?? rawStats.edges ?? 0,
            });
            store.updateCodeGraphStatus(row.service_id, row.code_graph_id, { stats_json: statsJson });
          }
          log.info(`[code-graph] restored ${row.code_graph_id}`);
        } catch (err) {
          log.warn(`[code-graph] failed to restore ${row.code_graph_id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      log.info(`[code-graph] ${allSynced.length} synced instances restored`);
    } catch (err) {
      log.warn(`[code-graph] restore scan failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Wiki: register to engine manager
    try {
      const allSyncedWikis = store.listSyncedWikis();
      for (const row of allSyncedWikis) {
        const dir = join(dataDir, row.service_id, row.team_id, row.wiki_id);
        try {
          wikiMgr.init({ name: row.wiki_id, path: dir });
          const pages = wikiMgr.getPages(row.wiki_id);
          if (pages.length > 0) {
            store.updateWikiStatus(row.service_id, row.wiki_id, { page_count: pages.length });
          }
          log.info(`[wiki] restored index ${row.wiki_id} (${pages.length} pages)`);
        } catch (err) {
          log.warn(`[wiki] failed to restore ${row.wiki_id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      log.warn(`[wiki] restore scan failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Routing profiles: a database that predates the routing feature has repositories but
    // no profiles, and a repository with no profile can never win a lexical match — the
    // whole workspace would sit in permanent routing fallback. Backfill runs last so the
    // wiki indexes above are already registered and page titles are readable.
    try {
      const report = await repositoryProfileService.backfillMissingProfiles();
      if (report.built > 0 || report.failed > 0) {
        log.info(
          `[workspace] profile backfill: built ${report.built}, failed ${report.failed}, scanned ${report.scanned}`,
        );
      }
    } catch (err) {
      log.warn(
        `[workspace] profile backfill scan failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  })();

  // ── AutoSync Scheduler: 定时拉取 git 仓库并更新 codegraph 索引 ──
  const autoSyncConfig = resolveAutoSyncConfig();
  const autoSyncScheduler = new AutoSyncScheduler({
    store, cgService, config: autoSyncConfig,
  });
  autoSyncScheduler.start();

  return {
    wikiService,
    cgService,
    wikiMgr,
    store,
    workspaceStore,
    workspaceService,
    workspaceRetriever,
    workspaceCodeSearch,
    relationManager,
    relationSearch,
    pathSearch,
    impactAnalysis,
    repositoryProfileService,
    retrievalConfig,
    instancePool,
    llmBindingStore,
    autoSyncScheduler,
    autoSyncConfig,
  };
}
