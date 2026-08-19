/**
 * Knowledge store contract — storage-agnostic interface + row/input/aux types.
 *
 * ZERO third-party dependencies (no drizzle, no better-sqlite3). This is the
 * abstraction seam (001 Q6): `IKnowledgeStore` lets us swap the SQLite backend
 * for e.g. a MySQL implementation without touching service/route code.
 *
 * Multi-tenancy (001, phase 5): every resource is scoped by `service_id`.
 *   - Main tables (code_graph / wiki) carry `service_id` NOT NULL.
 *   - Read/write methods take `serviceId` as their FIRST parameter (compile-time
 *     guard against forgetting the tenant filter), INCLUDING id-only lookups
 *     (getCodeGraphById / getWikiById / update*Status / update*Meta). A resource
 *     whose service_id does not match returns null/false → 404 at the route layer.
 *     This closes the cross-Memory leak risk (001 §2.4 / R1).
 *   - Create/audit inputs carry `service_id` on the input object itself.
 */

export type SyncStatus = "pending" | "processing" | "ready" | "failed";

/**
 * Wiki 专属状态：在 SyncStatus 基础上多一个 `draft`——create 建壳时的初始态，
 * 表示"从未加工过、无内容、可被 ingest"。一旦 ingest 成功变 ready、失败变 failed，
 * 之后重跑 ingest 只会进 pending/processing，永远不再回 draft。
 * code-graph 不使用 draft（其 create 即入队建图，初始 pending 是真 in-flight）。
 */
export type WikiStatus = SyncStatus | "draft";

// ───────────────────────── Code-Graph ─────────────────────────

export interface CodeGraphRow {
  code_graph_id: string;
  service_id: string;
  team_id: string;
  repo_name: string;
  repo_url: string;
  branch: string;
  commit_hash: string | null;
  owner_user_id: string | null;
  user_id: string | null;
  agent_id: string | null;
  task_id: string | null;
  visibility: string;
  status: SyncStatus;
  internal_status: string | null;
  sync_error: string | null;
  stats_json: string | null;
  service_url: string | null;
  summary: string | null;
  version: number;
  last_sync_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface CreateCodeGraphInput {
  service_id: string;
  team_id: string;
  repo_url: string;
  branch: string;
  repo_name?: string;
  owner_user_id?: string;
  user_id?: string;
  agent_id?: string;
  task_id?: string;
  visibility?: string;
  service_url?: string;
}

export interface CodeGraphStatusPatch {
  status?: SyncStatus;
  internal_status?: string | null;
  sync_error?: string | null;
  commit_hash?: string | null;
  last_sync_at?: string | null;
  stats_json?: string | null;
  service_url?: string | null;
  summary?: string | null;
  version?: number;
}

export interface CodeGraphMetaPatch {
  repo_name?: string;
  summary?: string | null;
}

// ───────────────────────── Wiki ─────────────────────────

export interface WikiRow {
  wiki_id: string;
  service_id: string;
  team_id: string;
  name: string;
  source_type: string | null;
  source_url: string | null;
  owner_user_id: string | null;
  user_id: string | null;
  agent_id: string | null;
  task_id: string | null;
  visibility: string;
  status: WikiStatus;
  internal_status: string | null;
  sync_error: string | null;
  page_count: number | null;
  service_url: string | null;
  summary: string | null;
  version: number;
  last_sync_at: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface CreateWikiInput {
  service_id: string;
  team_id: string;
  name: string;
  source_type?: string;
  source_url?: string;
  owner_user_id?: string;
  user_id?: string;
  agent_id?: string;
  task_id?: string;
  visibility?: string;
  service_url?: string;
}

export interface WikiStatusPatch {
  status?: WikiStatus;
  internal_status?: string | null;
  sync_error?: string | null;
  page_count?: number | null;
  last_sync_at?: string | null;
  service_url?: string | null;
  summary?: string | null;
  version?: number;
}

export interface WikiMetaPatch {
  name?: string;
  summary?: string | null;
}

// ───────────────────────── Audit ─────────────────────────

export type AuditAction = "ingest" | "ready" | "failed" | "delete" | "create";

export interface AuditLogInput {
  service_id?: string | null;
  asset_id: string;
  version: number;
  action: AuditAction;
  user_id?: string | null;
  agent_id?: string | null;
  detail?: string | null;
}

export interface AuditLogRow {
  id: number;
  service_id: string | null;
  asset_id: string;
  version: number;
  action: AuditAction;
  user_id: string | null;
  agent_id: string | null;
  detail: string | null;
  created_at: string;
}

// ───────────────────────── Shared ─────────────────────────

export interface CreateResult<T> {
  row: T;
  existed: boolean;
}

export interface ListOpts {
  // Wiki 用 WikiStatus（含 draft）；code-graph 只用 SyncStatus，传 draft 会得到空集（无副作用）。
  syncStatus?: WikiStatus;
  limit?: number;
  offset?: number;
}

export interface CountOpts {
  syncStatus?: WikiStatus;
}

/** Restart-recovery projection — carries service_id so dirs can be rebuilt per-tenant. */
export interface SyncedCodeGraphRef {
  code_graph_id: string;
  service_id: string;
  team_id: string;
}

export interface SyncedWikiRef {
  wiki_id: string;
  service_id: string;
  team_id: string;
}

// ───────────────────────── Workspace / Repository ─────────────────────────
// Composite knowledge assets (Team → Workspace → Repository). Same tenancy contract
// as the asset tables: `serviceId` is always the FIRST parameter, id-only reads
// included, so a foreign tenant can never resolve another tenant's row.

/**
 * Visibility values, aligned with MemoryCore's `AssetVisibility`
 * (`MemoryCore/src/metadata/types.ts`). Kept as a closed union so a Workspace
 * registered as a `workspace` meta asset can never carry a value the
 * control plane would reject.
 */
export const ASSET_VISIBILITIES = ["private", "team", "restricted", "agent", "task"] as const;
export type AssetVisibility = (typeof ASSET_VISIBILITIES)[number];
export const DEFAULT_ASSET_VISIBILITY: AssetVisibility = "team";

export function isAssetVisibility(value: unknown): value is AssetVisibility {
  return typeof value === "string" && (ASSET_VISIBILITIES as readonly string[]).includes(value);
}

export interface WorkspaceRow {
  workspace_id: string;
  service_id: string;
  team_id: string;
  name: string;
  description: string | null;
  owner_user_id: string | null;
  visibility: AssetVisibility;
  /** Tools self-discovery base (e.g. `http://host:8421/v3`), same shape as wiki/code-graph. */
  service_url: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface CreateWorkspaceInput {
  service_id: string;
  team_id: string;
  name: string;
  description?: string | null;
  owner_user_id?: string | null;
  visibility?: AssetVisibility;
  service_url?: string | null;
}

export interface WorkspacePatch {
  name?: string;
  description?: string | null;
  visibility?: AssetVisibility;
  service_url?: string | null;
}

export interface WorkspaceRepositoryRow {
  repository_id: string;
  service_id: string;
  team_id: string;
  name: string;
  description: string | null;
  repository_urls: string[];
  tags: string[];
  /** Primary branch the repository's knowledge describes. Metadata only. */
  default_branch: string | null;
  owner_user_id: string | null;
  visibility: AssetVisibility;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface CreateWorkspaceRepositoryInput {
  service_id: string;
  team_id: string;
  name: string;
  description?: string | null;
  repository_urls?: string[];
  tags?: string[];
  default_branch?: string | null;
  owner_user_id?: string | null;
  visibility?: AssetVisibility;
}

export interface WorkspaceRepositoryPatch {
  name?: string;
  description?: string | null;
  repository_urls?: string[];
  tags?: string[];
  default_branch?: string | null;
  visibility?: AssetVisibility;
}

/**
 * Asset kinds a Repository can bind. Both are bindable; only `wiki` is queried in
 * this phase — cross-repository CodeGraph reasoning lands later.
 */
export type RepositoryAssetType = "wiki" | "code_graph";

export interface RepositoryAssetBindingRow {
  repository_id: string;
  asset_type: RepositoryAssetType;
  asset_id: string;
  created_at: string;
}

export interface WorkspaceRepositoryBindingRow {
  workspace_id: string;
  repository_id: string;
  position: number;
  created_at: string;
}

/** Pagination for workspace/repository listings. Defaults deliberately allow >10 repositories. */
export interface PageOpts {
  limit?: number;
  offset?: number;
}

/**
 * Composite-asset metadata store. Kept separate from `IKnowledgeStore` so the
 * wiki/code-graph contract stays untouched, but it follows the same rules:
 * service-scoped everywhere, storage details never leak past this interface.
 */
export interface IWorkspaceStore {
  // ── Workspace ──
  createWorkspace(input: CreateWorkspaceInput): CreateResult<WorkspaceRow>;
  getWorkspaceById(serviceId: string, workspaceId: string): WorkspaceRow | null;
  listWorkspaces(serviceId: string, teamId: string, opts?: PageOpts): WorkspaceRow[];
  countWorkspaces(serviceId: string, teamId: string): number;
  updateWorkspace(
    serviceId: string,
    workspaceId: string,
    patch: WorkspacePatch,
  ): WorkspaceRow | null;
  /** Hard-deletes the workspace row and its repository bindings. Bound wikis are untouched. */
  deleteWorkspace(serviceId: string, workspaceId: string): boolean;

  // ── Repository ──
  createRepository(input: CreateWorkspaceRepositoryInput): CreateResult<WorkspaceRepositoryRow>;
  getRepositoryById(serviceId: string, repositoryId: string): WorkspaceRepositoryRow | null;
  listRepositories(serviceId: string, teamId: string, opts?: PageOpts): WorkspaceRepositoryRow[];
  countRepositories(serviceId: string, teamId: string): number;
  updateRepository(
    serviceId: string,
    repositoryId: string,
    patch: WorkspaceRepositoryPatch,
  ): WorkspaceRepositoryRow | null;
  /** Hard-deletes the repository row, its workspace bindings and its asset bindings. */
  deleteRepository(serviceId: string, repositoryId: string): boolean;

  // ── Workspace ↔ Repository ──
  /** Idempotent: re-binding an existing pair returns `existed: true`, no duplicate row. */
  bindRepository(workspaceId: string, repositoryId: string, position?: number): CreateResult<WorkspaceRepositoryBindingRow>;
  unbindRepository(workspaceId: string, repositoryId: string): boolean;
  /** Repositories of a workspace, service-scoped through the repository rows. Stable order. */
  listWorkspaceRepositories(serviceId: string, workspaceId: string): WorkspaceRepositoryRow[];
  /** Workspaces a repository belongs to, service-scoped through the workspace rows. */
  listRepositoryWorkspaces(serviceId: string, repositoryId: string): WorkspaceRow[];
  isRepositoryInWorkspace(workspaceId: string, repositoryId: string): boolean;

  // ── Repository ↔ Asset ──
  /** Idempotent on (repository_id, asset_type, asset_id). */
  bindAsset(repositoryId: string, assetType: RepositoryAssetType, assetId: string): CreateResult<RepositoryAssetBindingRow>;
  unbindAsset(repositoryId: string, assetType: RepositoryAssetType, assetId: string): boolean;
  listRepositoryAssets(repositoryId: string, assetType?: RepositoryAssetType): RepositoryAssetBindingRow[];
  /**
   * Every live repository across ALL tenants, as (service_id, repository_id).
   *
   * Restart-time maintenance only — the same category as `listSyncedWikis()`. It exists
   * so a startup task can find repositories whose routing profile is missing (a database
   * that predates the profile feature has rows but no profiles) without a per-tenant
   * scan. Callers must re-scope by `service_id` before touching anything.
   */
  listAllRepositoryRefs(): Array<{ service_id: string; repository_id: string }>;

  /**
   * Reverse lookup: which repositories bind this asset. One wiki can be bound by many
   * repositories, so an asset-side change (ingest, delete) has to fan back out to all of
   * them. Service-scoped through the repository rows.
   */
  listRepositoriesByAsset(
    serviceId: string,
    assetType: RepositoryAssetType,
    assetId: string,
  ): string[];
}

// ───────────────────────── Store interface ─────────────────────────

/**
 * Storage-agnostic knowledge metadata store (001 Q6).
 *
 * Tenant isolation contract: every read/write method takes `serviceId` first and
 * filters on it. id-only accessors that do not match the given memory return
 * null/false (never a foreign tenant's row).
 */
export interface IKnowledgeStore {
  // ── Code-Graph ──
  createCodeGraph(input: CreateCodeGraphInput): CreateResult<CodeGraphRow>;
  getCodeGraph(serviceId: string, teamId: string, codeGraphId: string): CodeGraphRow | null;
  getCodeGraphById(serviceId: string, codeGraphId: string): CodeGraphRow | null;
  listCodeGraphs(serviceId: string, teamId: string, opts?: ListOpts): CodeGraphRow[];
  countCodeGraphs(serviceId: string, teamId: string, opts?: CountOpts): number;
  updateCodeGraphStatus(serviceId: string, codeGraphId: string, patch: CodeGraphStatusPatch): void;
  deleteCodeGraph(serviceId: string, teamId: string, codeGraphId: string): boolean;
  updateCodeGraphMeta(serviceId: string, codeGraphId: string, patch: CodeGraphMetaPatch): CodeGraphRow | null;

  // ── Wiki ──
  createWiki(input: CreateWikiInput): CreateResult<WikiRow>;
  getWiki(serviceId: string, teamId: string, wikiId: string): WikiRow | null;
  getWikiById(serviceId: string, wikiId: string): WikiRow | null;
  listWikis(serviceId: string, teamId: string, opts?: ListOpts): WikiRow[];
  countWikis(serviceId: string, teamId: string, opts?: CountOpts): number;
  updateWikiStatus(serviceId: string, wikiId: string, patch: WikiStatusPatch): void;
  deleteWiki(serviceId: string, teamId: string, wikiId: string): boolean;
  updateWikiMeta(serviceId: string, wikiId: string, patch: WikiMetaPatch): WikiRow | null;

  // ── Audit ──
  appendWikiAudit(input: AuditLogInput): void;
  appendCodeGraphAudit(input: AuditLogInput): void;
  listWikiAudit(serviceId: string, wikiId: string, limit?: number, offset?: number): AuditLogRow[];
  listCodeGraphAudit(serviceId: string, codeGraphId: string, limit?: number, offset?: number): AuditLogRow[];

  // ── Restart recovery ──
  /** Sweep all non-terminal (pending/processing) assets to failed, across all tenants. */
  markInterruptedAsFailed(reason?: string): number;
  /** All ready code-graphs (with service_id) so module.ts can rebuild per-tenant dirs. */
  listSyncedCodeGraphs(): SyncedCodeGraphRef[];
  listSyncedWikis(): SyncedWikiRef[];
}
