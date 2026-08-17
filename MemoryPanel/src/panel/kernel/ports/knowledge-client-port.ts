/**
 * Knowledge RPC 端口 — Wiki（15 端点）+ Code-Graph（13 端点）。
 *
 * 对齐 docs/knowledge/knowledge-api.yaml（07/08/11 定稿）。管控对
 * wiki/code-graph 不持久化；UI 触发的操作通过该端口直连 core。
 *
 * 寻址规则（与 yaml 严格一致）：
 *  - create / list / *write / *rm 携带 IdFields（team_id 必传，user_id 可选）；
 *  - get / ingest / delete / *ls / *read / graph / search 及全部 code-graph
 *    查询端点仅以资产 id（wiki_id / code_graph_id）寻址，不再传
 *    team/agent/user/task ID（归属由内核侧通过复合键解析）。
 */

// ── Wiki ──

export interface WikiDetail {
  wiki_id: string;
  team_id: string;
  name: string;
  service_url: string | null;
  summary: string | null;
  status: 'draft' | 'pending' | 'processing' | 'ready' | 'failed';
  internal_status?: string | null;
  sync_error: string | null;
  version: string;
  owner_user_id: string | null;
  page_count: number | null;
  last_sync_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface WikiListResult {
  items: WikiDetail[];
  total: number;
}

export interface WikiIngestResult {
  wiki_id: string;
  status: string;
}

/** raw 素材文件项（来自 `raw/sources/` 文件系统 stat）。 */
export interface RawFileEntry {
  filename: string;
  size: number;
  uploaded_at: string;
}

/** processed page 项（来自 `wiki/` 下 ingest 生成的页面）。 */
export interface PageEntry {
  id: string;
  title: string;
  type: string;
  path: string;
  locked?: boolean;
}

export interface WikiRawReadItem {
  filename: string;
  content?: string;
  not_found?: boolean;
}

export interface WikiRawWriteFile {
  filename: string;
  content: string;
}

export interface WikiRawWriteItem {
  filename: string;
  size: number;
}

export interface WikiRawRmResult {
  deleted_files: string[];
  deleted_pages: string[];
  rewritten_pages: number;
}

export interface WikiPageReadItem {
  ref: string;
  content?: string;
  not_found?: boolean;
}

export interface WikiPageWriteItem {
  ref: string;
  content: string;
}

export interface WikiPageWriteResultItem {
  ref: string;
  locked_injected?: boolean;
}

export interface WikiPageRmResult {
  deleted_pages: string[];
  rewritten_files: number;
}

export interface WikiGraphData {
  nodes: any[];
  edges: any[];
  communities?: any[];
}

export interface WikiSearchResult {
  results: Array<{ path: string; title: string; snippet: string; score: number; type: string }>;
  count: number;
}

export interface BatchDeleteResult {
  deleted_ids: string[];
  failed: Array<{ id: string; reason: string }>;
}

// ── Code-Graph ──

export interface CodeGraphDetail {
  code_graph_id: string;
  team_id: string;
  repo_name: string;
  repo_url: string;
  branch: string;
  commit_hash: string | null;
  service_url: string | null;
  summary: string | null;
  status: 'pending' | 'processing' | 'ready' | 'failed';
  sync_error: string | null;
  version: string;
  owner_user_id: string | null;
  stats: { files: number; nodes: number; edges: number } | null;
  last_sync_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CodeGraphListResult {
  items: CodeGraphDetail[];
  total: number;
}

export interface CodeGraphSyncResult {
  code_graph_id: string;
  status: string;
}

export interface CodeGraphToolResult {
  text: string;
  isError: boolean;
}

// ── Project Collection（项目知识集）──
// 复合知识资产：Collection(pc-) → Project(proj-) → Wiki(wiki-)。
// 对齐 KS /v3/project-collection/*（见 MemoryKnowledge/openapi.yaml）。

export type AssetVisibility = 'private' | 'team' | 'restricted' | 'agent' | 'task';

export interface ProjectCollectionDetail {
  collection_id: string;
  team_id: string;
  name: string;
  description: string | null;
  /** `description` 的别名，对齐 knowledge entity 字段名。 */
  summary: string | null;
  owner_user_id: string | null;
  visibility: AssetVisibility;
  /** 工具自发现基址（含 /v3），供 Agent 调 tools/list|call。 */
  service_url: string | null;
  status: 'ready';
  type: 'project-collection';
  created_at: string;
  updated_at: string;
}

export interface KnowledgeProjectDetail {
  project_id: string;
  team_id: string;
  name: string;
  description: string | null;
  /** 仅元数据，本服务不克隆仓库。 */
  repository_urls: string[];
  tags: string[];
  owner_user_id: string | null;
  visibility: AssetVisibility;
  created_at: string;
  updated_at: string;
}

export interface ProjectAssetBinding {
  asset_type: 'wiki' | 'code_graph';
  asset_id: string;
  created_at: string;
}

/** `/project-collection/get` 返回：Collection 详情 + 其 Project 列表。 */
export interface ProjectCollectionWithProjects extends ProjectCollectionDetail {
  project_count: number;
  wiki_binding_count: number;
  unique_wiki_count: number;
  projects: KnowledgeProjectDetail[];
}

/** `/project-collection/project/get` 返回：Project 详情 + 绑定资产 + 所属集合。 */
export interface KnowledgeProjectWithBindings extends KnowledgeProjectDetail {
  assets: ProjectAssetBinding[];
  collection_ids: string[];
}

export interface ProjectCollectionListResult {
  items: ProjectCollectionDetail[];
  total: number;
}

export interface KnowledgeProjectListResult {
  items: KnowledgeProjectDetail[];
  total: number;
  /** 仅按 collection_id 查询时返回。 */
  collection?: { collection_id: string; name: string };
}

export interface ProjectBindResult {
  collection_id: string;
  project_id: string;
  created?: boolean;
  removed?: boolean;
}

export interface AssetBindResult {
  project_id: string;
  asset_type: string;
  asset_id: string;
  created?: boolean;
  removed?: boolean;
}

/** 一条可追溯证据（跨项目搜索结果项）。 */
export interface KnowledgeEvidence {
  project_id: string;
  project_name: string;
  source_type: 'wiki' | 'code';
  asset_id: string;
  title: string;
  location: string;
  snippet: string;
  local_rank: number;
  /** 本 Wiki 内 BM25 分——不可跨 Wiki 比较。 */
  raw_score: number | null;
  /** 唯一可用于跨 Wiki 全局排序的分数（RRF）。 */
  fusion_score: number;
  metadata: Record<string, unknown>;
}

export interface CrossWikiSearchStats {
  project_count: number;
  wiki_binding_count: number;
  unique_wiki_count: number;
  /** @deprecated `wiki_binding_count` 的别名。 */
  wiki_count: number;
  searched_wiki_count: number;
  failed_wiki_count: number;
  attribution_failure_count: number;
  candidate_count: number;
  returned_count: number;
  partial: boolean;
}

export interface CrossWikiSearchResult {
  collection: { collection_id: string; name: string };
  query: string;
  results: KnowledgeEvidence[];
  groups: Array<{
    project_id: string;
    project_name: string;
    result_count: number;
    result_indexes: number[];
  }>;
  failures: Array<{
    project_id: string;
    project_name: string;
    asset_id: string;
    reason: 'not_found' | 'not_ready' | 'error';
    message?: string;
    status?: string;
  }>;
  stats: CrossWikiSearchStats;
}

export interface ProjectCollectionCreateInput {
  name: string;
  description?: string | null;
  visibility?: AssetVisibility;
}

export interface KnowledgeProjectCreateInput {
  name: string;
  description?: string | null;
  repository_urls?: string[];
  tags?: string[];
  visibility?: AssetVisibility;
}

export interface CrossWikiSearchInput {
  query: string;
  project_ids?: string[];
  limit?: number;
  per_wiki_limit?: number;
}

// ── Port ──

export interface KnowledgeClientPort {
  // Wiki — 资产层（create/list 带 IdFields；get/ingest/delete 仅资产 id 寻址）
  wikiCreate(teamId: string, name: string, userId?: string): Promise<WikiDetail>;
  wikiGet(wikiId: string): Promise<WikiDetail>;
  wikiIngest(wikiId: string): Promise<WikiIngestResult>;
  wikiDelete(wikiIds: string[]): Promise<BatchDeleteResult>;
  wikiList(teamId: string, opts?: { status?: string; limit?: number; offset?: number }): Promise<WikiListResult>;
  wikiUpdateMeta(wikiId: string, patch: { name?: string; summary?: string | null }): Promise<WikiDetail>;

  // Wiki — raw 文件层（ls/read 仅资产 id；write/rm 带 IdFields）
  wikiRawLs(wikiId: string): Promise<{ items: RawFileEntry[] }>;
  wikiRawRead(wikiId: string, filenames: string[]): Promise<{ items: WikiRawReadItem[] }>;
  wikiRawWrite(teamId: string, wikiId: string, files: WikiRawWriteFile[], userId?: string): Promise<{ items: WikiRawWriteItem[] }>;
  wikiRawRm(teamId: string, wikiId: string, filenames: string[], userId?: string): Promise<WikiRawRmResult>;

  // Wiki — page 文件层（ls/read 仅资产 id；write/rm 带 IdFields）
  wikiPageLs(wikiId: string): Promise<{ items: PageEntry[] }>;
  wikiPageRead(wikiId: string, refs: string[]): Promise<{ items: WikiPageReadItem[] }>;
  wikiPageWrite(teamId: string, wikiId: string, pages: WikiPageWriteItem[], userId?: string): Promise<{ items: WikiPageWriteResultItem[] }>;
  wikiPageRm(teamId: string, wikiId: string, refs: string[], userId?: string): Promise<WikiPageRmResult>;

  // Wiki — 派生视图（仅资产 id 寻址）
  wikiGraph(wikiId: string): Promise<WikiGraphData>;
  wikiSearch(wikiId: string, query: string, limit?: number, graph?: { hop?: number; decay?: number; minScore?: number }): Promise<WikiSearchResult>;

  // Code-Graph（create/list 带 IdFields；get/sync/delete/查询 仅资产 id 寻址）
  codeGraphCreate(teamId: string, repoUrl: string, branch?: string, userId?: string, repoName?: string): Promise<CodeGraphDetail>;
  codeGraphList(teamId: string, opts?: { status?: string; limit?: number; offset?: number }): Promise<CodeGraphListResult>;
  codeGraphGet(codeGraphId: string): Promise<CodeGraphDetail>;
  codeGraphSync(codeGraphId: string): Promise<CodeGraphSyncResult>;
  codeGraphDelete(codeGraphIds: string[]): Promise<BatchDeleteResult>;
  codeGraphUpdateMeta(codeGraphId: string, patch: { repo_name?: string; summary?: string | null }): Promise<CodeGraphDetail>;
  codeGraphQuery(codeGraphId: string, tool: string, params: Record<string, unknown>): Promise<CodeGraphToolResult>;

  // ── Project Collection ──
  // create/list 与绑定类带 team_id（KS 侧再校验归属）；其余 id-only 寻址，
  // 由 KS 按 service_id 收敛，Panel 侧另有 meta_asset 权限门控。
  projectCollectionCreate(teamId: string, input: ProjectCollectionCreateInput, userId?: string): Promise<ProjectCollectionDetail>;
  projectCollectionGet(collectionId: string): Promise<ProjectCollectionWithProjects>;
  projectCollectionList(teamId: string, opts?: { limit?: number; offset?: number }): Promise<ProjectCollectionListResult>;
  projectCollectionUpdate(collectionId: string, patch: { name?: string; description?: string | null; visibility?: AssetVisibility }): Promise<ProjectCollectionDetail>;
  projectCollectionDelete(collectionId: string): Promise<{ collection_id: string; deleted: boolean }>;

  knowledgeProjectCreate(teamId: string, input: KnowledgeProjectCreateInput, userId?: string): Promise<KnowledgeProjectDetail>;
  knowledgeProjectGet(projectId: string): Promise<KnowledgeProjectWithBindings>;
  /** 传 collectionId 列该集合成员；传 teamId 列团队全部。 */
  knowledgeProjectList(params: { collectionId?: string; teamId?: string; limit?: number; offset?: number }): Promise<KnowledgeProjectListResult>;
  knowledgeProjectUpdate(projectId: string, patch: { name?: string; description?: string | null; repository_urls?: string[]; tags?: string[]; visibility?: AssetVisibility }): Promise<KnowledgeProjectDetail>;
  knowledgeProjectDelete(projectId: string): Promise<{ project_id: string; deleted: boolean }>;

  projectCollectionBindProject(teamId: string, collectionId: string, projectId: string, position?: number): Promise<ProjectBindResult>;
  projectCollectionUnbindProject(teamId: string, collectionId: string, projectId: string): Promise<ProjectBindResult>;
  projectCollectionBindAsset(teamId: string, projectId: string, assetId: string, assetType?: string): Promise<AssetBindResult>;
  projectCollectionUnbindAsset(teamId: string, projectId: string, assetId: string, assetType?: string): Promise<AssetBindResult>;

  projectCollectionWikiSearch(collectionId: string, input: CrossWikiSearchInput): Promise<CrossWikiSearchResult>;
}
