/**
 * Knowledge HTTP 客户端 — 调 core 的 /v3/wiki/* 和 /v3/code-graph/*.
 *
 * 路径与请求体严格对齐 docs/knowledge/knowledge-api.yaml（07/08/11 定稿）。
 * 注：core router 实际监听 `/v3/wiki/*`、`/v3/code-graph/*`，
 * 故此处 baseUrl 不含 /v3，路径带 /v3 前缀。
 *
 * 与 HttpSkillClient 同模式：Bearer + service-id + envelope 解析。
 */
import { CoreUpstreamError } from '../../domain/errors.js';
import type {
  KnowledgeClientPort,
  WikiDetail,
  WikiListResult,
  WikiIngestResult,
  WikiGraphData,
  WikiSearchResult,
  BatchDeleteResult,
  RawFileEntry,
  PageEntry,
  WikiRawReadItem,
  WikiRawWriteFile,
  WikiRawWriteItem,
  WikiRawRmResult,
  WikiPageReadItem,
  WikiPageWriteItem,
  WikiPageWriteResultItem,
  WikiPageRmResult,
  CodeGraphDetail,
  CodeGraphListResult,
  CodeGraphSyncResult,
  CodeGraphToolResult,
  AssetVisibility,
  WorkspaceDetail,
  WorkspaceWithRepositories,
  WorkspaceListResult,
  WorkspaceCreateInput,
  WorkspaceRepositoryDetail,
  WorkspaceRepositoryWithBindings,
  WorkspaceRepositoryListResult,
  WorkspaceRepositoryCreateInput,
  RepositoryBindResult,
  AssetBindResult,
  WorkspaceSearchInput,
  WorkspaceSearchResult,
} from '../ports/knowledge-client-port.js';

export interface KnowledgeClientConfig {
  baseUrl: string;
  authToken: string;
  serviceId?: string;
  timeoutMs?: number;
}

/**
 * Default budget for a Knowledge Service call. Fine for metadata: those are local SQLite
 * reads that answer in milliseconds.
 */
const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Budget for a Workspace search.
 *
 * This is the one call that contains an LLM round trip — the global reranker — so it is
 * not comparable to the metadata calls. It must be at least the Knowledge Service's own
 * rerank budget (`KNOWLEDGE_WORKSPACE_RERANK_TIMEOUT_MS`, 45s by default) plus routing,
 * retrieval and transport, or the Panel aborts a search the Knowledge Service is still
 * legitimately working on and reports it upstream as a 502. Keeping the two numbers
 * consistent is the point: the shorter one silently wins otherwise.
 */
const SEARCH_TIMEOUT_MS = 90_000;

interface CoreEnvelope<T> {
  code: number;
  message?: string;
  request_id?: string;
  data?: T;
}

export class HttpKnowledgeClient implements KnowledgeClientPort {
  constructor(private readonly cfg: KnowledgeClientConfig) {}

  private async post<T>(path: string, body: unknown, timeoutMs?: number): Promise<T> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs ?? this.cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (this.cfg.authToken) headers.Authorization = `Bearer ${this.cfg.authToken}`;
      if (this.cfg.serviceId) headers['x-tdai-service-id'] = this.cfg.serviceId;
      const resp = await fetch(`${this.cfg.baseUrl}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      const json = (await resp.json()) as CoreEnvelope<T>;
      if (json.code !== undefined && json.code !== 0) {
        throw new CoreUpstreamError(
          'CORE_UPSTREAM_ERROR',
          resp.status >= 400 ? resp.status : 502,
          json.message || `core error code ${json.code}`,
          json.code,
        );
      }
      if (!resp.ok) {
        throw new CoreUpstreamError('CORE_UPSTREAM_ERROR', resp.status, json.message || `HTTP ${resp.status}`, 0);
      }
      return json.data as T;
    } finally {
      clearTimeout(timer);
    }
  }

  // ═══════════════ Wiki · 资产层 ═══════════════

  async wikiCreate(teamId: string, name: string, userId?: string): Promise<WikiDetail> {
    return this.post('/v3/wiki/create', { team_id: teamId, name, user_id: userId });
  }

  async wikiGet(wikiId: string): Promise<WikiDetail> {
    return this.post('/v3/wiki/get', { wiki_id: wikiId });
  }

  async wikiIngest(wikiId: string): Promise<WikiIngestResult> {
    return this.post('/v3/wiki/ingest', { wiki_id: wikiId });
  }

  async wikiDelete(wikiIds: string[]): Promise<BatchDeleteResult> {
    return this.post('/v3/wiki/delete', { wiki_ids: wikiIds });
  }

  async wikiList(teamId: string, opts?: { status?: string; limit?: number; offset?: number }): Promise<WikiListResult> {
    return this.post('/v3/wiki/list', { team_id: teamId, ...opts });
  }

  // ═══════════════ Wiki · raw 文件层 ═══════════════

  async wikiRawLs(wikiId: string): Promise<{ items: RawFileEntry[] }> {
    return this.post('/v3/wiki/raw/ls', { wiki_id: wikiId });
  }

  async wikiRawRead(wikiId: string, filenames: string[]): Promise<{ items: WikiRawReadItem[] }> {
    return this.post('/v3/wiki/raw/read', { wiki_id: wikiId, filenames });
  }

  async wikiRawWrite(teamId: string, wikiId: string, files: WikiRawWriteFile[], userId?: string): Promise<{ items: WikiRawWriteItem[] }> {
    return this.post('/v3/wiki/raw/write', { team_id: teamId, user_id: userId, wiki_id: wikiId, files });
  }

  async wikiRawRm(teamId: string, wikiId: string, filenames: string[], userId?: string): Promise<WikiRawRmResult> {
    return this.post('/v3/wiki/raw/rm', { team_id: teamId, user_id: userId, wiki_id: wikiId, filenames });
  }

  // ═══════════════ Wiki · page 文件层 ═══════════════

  async wikiPageLs(wikiId: string): Promise<{ items: PageEntry[] }> {
    return this.post('/v3/wiki/page/ls', { wiki_id: wikiId });
  }

  async wikiPageRead(wikiId: string, refs: string[]): Promise<{ items: WikiPageReadItem[] }> {
    return this.post('/v3/wiki/page/read', { wiki_id: wikiId, refs });
  }

  async wikiPageWrite(teamId: string, wikiId: string, pages: WikiPageWriteItem[], userId?: string): Promise<{ items: WikiPageWriteResultItem[] }> {
    return this.post('/v3/wiki/page/write', { team_id: teamId, user_id: userId, wiki_id: wikiId, pages });
  }

  async wikiPageRm(teamId: string, wikiId: string, refs: string[], userId?: string): Promise<WikiPageRmResult> {
    return this.post('/v3/wiki/page/rm', { team_id: teamId, user_id: userId, wiki_id: wikiId, refs });
  }

  // ═══════════════ Wiki · 派生视图 ═══════════════

  async wikiGraph(wikiId: string): Promise<WikiGraphData> {
    return this.post('/v3/wiki/graph', { wiki_id: wikiId });
  }

  async wikiSearch(wikiId: string, query: string, limit?: number, graph?: { hop?: number; decay?: number; minScore?: number }): Promise<WikiSearchResult> {
    return this.post('/v3/wiki/search', { wiki_id: wikiId, query, limit: limit ?? 20, ...(graph && Object.keys(graph).length > 0 ? { graph } : {}) });
  }

  async wikiUpdateMeta(wikiId: string, patch: { name?: string; summary?: string | null }): Promise<WikiDetail> {
    return this.post('/v3/wiki/update-meta', { wiki_id: wikiId, ...patch });
  }

  // ═══════════════ Code-Graph ═══════════════

  async codeGraphCreate(teamId: string, repoUrl: string, branch?: string, userId?: string, repoName?: string): Promise<CodeGraphDetail> {
    return this.post('/v3/code-graph/create', {
      team_id: teamId,
      user_id: userId,
      repo_url: repoUrl,
      branch: branch ?? 'main',
      repo_name: repoName,
    });
  }

  async codeGraphList(teamId: string, opts?: { status?: string; limit?: number; offset?: number }): Promise<CodeGraphListResult> {
    return this.post('/v3/code-graph/list', { team_id: teamId, ...opts });
  }

  async codeGraphGet(codeGraphId: string): Promise<CodeGraphDetail> {
    return this.post('/v3/code-graph/get', { code_graph_id: codeGraphId });
  }

  async codeGraphSync(codeGraphId: string): Promise<CodeGraphSyncResult> {
    return this.post('/v3/code-graph/sync', { code_graph_id: codeGraphId });
  }

  async codeGraphDelete(codeGraphIds: string[]): Promise<BatchDeleteResult> {
    return this.post('/v3/code-graph/delete', { code_graph_ids: codeGraphIds });
  }

  async codeGraphUpdateMeta(codeGraphId: string, patch: { repo_name?: string; summary?: string | null }): Promise<CodeGraphDetail> {
    return this.post('/v3/code-graph/update-meta', { code_graph_id: codeGraphId, ...patch });
  }

  async codeGraphQuery(codeGraphId: string, tool: string, params: Record<string, unknown>): Promise<CodeGraphToolResult> {
    return this.post(`/v3/code-graph/${tool}`, { code_graph_id: codeGraphId, ...params });
  }

  // ── Repository Workspace（KS /v3/workspace/*）──

  async workspaceCreate(
    teamId: string,
    input: WorkspaceCreateInput,
    userId?: string,
  ): Promise<WorkspaceDetail> {
    return this.post('/v3/workspace/create', {
      team_id: teamId,
      name: input.name,
      description: input.description,
      visibility: input.visibility,
      user_id: userId,
    });
  }

  async workspaceGet(workspaceId: string): Promise<WorkspaceWithRepositories> {
    return this.post('/v3/workspace/get', { workspace_id: workspaceId });
  }

  async workspaceList(
    teamId: string,
    opts?: { limit?: number; offset?: number },
  ): Promise<WorkspaceListResult> {
    return this.post('/v3/workspace/list', { team_id: teamId, ...opts });
  }

  async workspaceUpdate(
    workspaceId: string,
    patch: { name?: string; description?: string | null; visibility?: AssetVisibility },
  ): Promise<WorkspaceDetail> {
    return this.post('/v3/workspace/update', { workspace_id: workspaceId, ...patch });
  }

  async workspaceDelete(workspaceId: string): Promise<{ workspace_id: string; deleted: boolean }> {
    return this.post('/v3/workspace/delete', { workspace_id: workspaceId });
  }

  async workspaceRepositoryCreate(
    teamId: string,
    input: WorkspaceRepositoryCreateInput,
    userId?: string,
  ): Promise<WorkspaceRepositoryDetail> {
    return this.post('/v3/workspace/repository/create', {
      team_id: teamId,
      name: input.name,
      description: input.description,
      repository_urls: input.repository_urls,
      tags: input.tags,
      visibility: input.visibility,
      user_id: userId,
    });
  }

  async workspaceRepositoryGet(repositoryId: string): Promise<WorkspaceRepositoryWithBindings> {
    return this.post('/v3/workspace/repository/get', { repository_id: repositoryId });
  }

  async workspaceRepositoryList(params: {
    workspaceId?: string;
    teamId?: string;
    limit?: number;
    offset?: number;
  }): Promise<WorkspaceRepositoryListResult> {
    // workspace_id 优先：Agent / 集合详情页无需知道 team_id。
    const body = params.workspaceId
      ? { workspace_id: params.workspaceId }
      : { team_id: params.teamId, limit: params.limit, offset: params.offset };
    return this.post('/v3/workspace/repository/list', body);
  }

  async workspaceRepositoryUpdate(
    repositoryId: string,
    patch: {
      name?: string;
      description?: string | null;
      repository_urls?: string[];
      tags?: string[];
      visibility?: AssetVisibility;
    },
  ): Promise<WorkspaceRepositoryDetail> {
    return this.post('/v3/workspace/repository/update', { repository_id: repositoryId, ...patch });
  }

  async workspaceRepositoryDelete(repositoryId: string): Promise<{ repository_id: string; deleted: boolean }> {
    return this.post('/v3/workspace/repository/delete', { repository_id: repositoryId });
  }

  async workspaceBindRepository(
    teamId: string,
    workspaceId: string,
    repositoryId: string,
    position?: number,
  ): Promise<RepositoryBindResult> {
    return this.post('/v3/workspace/repository/bind', {
      team_id: teamId,
      workspace_id: workspaceId,
      repository_id: repositoryId,
      position,
    });
  }

  async workspaceUnbindRepository(
    teamId: string,
    workspaceId: string,
    repositoryId: string,
  ): Promise<RepositoryBindResult> {
    return this.post('/v3/workspace/repository/unbind', {
      team_id: teamId,
      workspace_id: workspaceId,
      repository_id: repositoryId,
    });
  }

  async workspaceBindAsset(
    teamId: string,
    repositoryId: string,
    assetId: string,
    assetType = 'wiki',
  ): Promise<AssetBindResult> {
    return this.post('/v3/workspace/asset/bind', {
      team_id: teamId,
      repository_id: repositoryId,
      asset_id: assetId,
      asset_type: assetType,
    });
  }

  async workspaceUnbindAsset(
    teamId: string,
    repositoryId: string,
    assetId: string,
    assetType = 'wiki',
  ): Promise<AssetBindResult> {
    return this.post('/v3/workspace/asset/unbind', {
      team_id: teamId,
      repository_id: repositoryId,
      asset_id: assetId,
      asset_type: assetType,
    });
  }

  async workspaceRefreshRepositoryProfile(
    target: { repositoryId: string } | { wikiId: string },
  ): Promise<Record<string, unknown>> {
    return this.post(
      '/v3/workspace/repository/profile/refresh',
      'repositoryId' in target ? { repository_id: target.repositoryId } : { wiki_id: target.wikiId },
    );
  }

  /**
   * Workspace 跨仓库 Wiki 检索。
   *
   * 只透传 query / repository_ids / limit / debug。并发、每 Wiki 候选数、路由宽度、
   * 检索模式都是 Knowledge Service 的服务端配置，不经 Panel 转发——否则同一个问题
   * 两次调用可能得到不同的排序。
   */
  async workspaceWikiSearch(
    workspaceId: string,
    input: WorkspaceSearchInput,
  ): Promise<WorkspaceSearchResult> {
    return this.post(
      '/v3/workspace/wiki/search',
      {
        workspace_id: workspaceId,
        query: input.query,
        repository_ids: input.repository_ids,
        limit: input.limit,
        ...(input.debug ? { debug: true } : {}),
      },
      SEARCH_TIMEOUT_MS,
    );
  }
}
