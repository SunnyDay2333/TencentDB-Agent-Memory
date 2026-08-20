/**
 * Drizzle ORM schema — SQLite tables for knowledge metadata.
 *
 * Asset tables:
 *   knowledge_code_graph       — code repo index metadata + status
 *   knowledge_wiki             — wiki knowledge base metadata + status
 *   knowledge_wiki_audit       — wiki state-change audit log (append-only)
 *   knowledge_code_graph_audit — code-graph state-change audit log
 *
 * Composite-asset tables (Team → Workspace → Repository → Wiki/CodeGraph):
 *   knowledge_workspace            — `ws-...`   a Team's multi-repository knowledge scope
 *   knowledge_repository           — `repo-...` one software repository inside Workspaces
 *   knowledge_workspace_repository — Workspace ↔ Repository binding (many-to-many)
 *   knowledge_repository_asset     — Repository ↔ wiki/code_graph asset binding
 *   knowledge_workspace_relation   — `rel-...` verified cross-repository relations
 *
 * Soft-delete via `deleted_at` + partial unique index (WHERE deleted_at IS NULL).
 */

import { sqliteTable, text, integer, real, uniqueIndex, index, primaryKey } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

// ───────────────────────── knowledge_code_graph ─────────────────────────

export const knowledgeCodeGraph = sqliteTable(
  "knowledge_code_graph",
  {
    codeGraphId: text("code_graph_id").primaryKey(),
    serviceId: text("service_id").notNull(),
    teamId: text("team_id").notNull(),
    repoName: text("repo_name").notNull().default(""),
    repoUrl: text("repo_url").notNull(),
    branch: text("branch").notNull(),
    commitHash: text("commit_hash"),
    ownerUserId: text("owner_user_id"),
    userId: text("user_id"),
    agentId: text("agent_id"),
    taskId: text("task_id"),
    visibility: text("visibility").notNull().default("team"),
    status: text("status").notNull().default("pending"),
    internalStatus: text("internal_status"),
    syncError: text("sync_error"),
    statsJson: text("stats_json"),
    serviceUrl: text("service_url"),
    summary: text("summary"),
    version: integer("version").notNull().default(0),
    lastSyncAt: text("last_sync_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (table) => [
    uniqueIndex("idx_kcg_team_repo_branch")
      .on(table.serviceId, table.teamId, table.repoUrl, table.branch)
      .where(sql`deleted_at IS NULL`),
    index("idx_kcg_team_status").on(table.serviceId, table.teamId, table.status),
  ],
);

// ───────────────────────── knowledge_wiki ─────────────────────────

export const knowledgeWiki = sqliteTable(
  "knowledge_wiki",
  {
    wikiId: text("wiki_id").primaryKey(),
    serviceId: text("service_id").notNull(),
    teamId: text("team_id").notNull(),
    name: text("name").notNull(),
    sourceType: text("source_type"),
    sourceUrl: text("source_url"),
    ownerUserId: text("owner_user_id"),
    userId: text("user_id"),
    agentId: text("agent_id"),
    taskId: text("task_id"),
    visibility: text("visibility").notNull().default("team"),
    // draft = 建壳未加工（仅 create 一次性出现）；code-graph 仍用 pending（create 即建图）。
    status: text("status").notNull().default("draft"),
    internalStatus: text("internal_status"),
    syncError: text("sync_error"),
    pageCount: integer("page_count"),
    serviceUrl: text("service_url"),
    summary: text("summary"),
    version: integer("version").notNull().default(0),
    lastSyncAt: text("last_sync_at"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (table) => [
    uniqueIndex("idx_kwiki_team_name")
      .on(table.serviceId, table.teamId, table.name)
      .where(sql`deleted_at IS NULL`),
    index("idx_kwiki_team_status").on(table.serviceId, table.teamId, table.status),
  ],
);

// ───────────────────────── knowledge_wiki_audit ─────────────────────────

export const knowledgeWikiAudit = sqliteTable(
  "knowledge_wiki_audit",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    wikiId: text("wiki_id").notNull(),
    serviceId: text("service_id"),
    version: integer("version").notNull().default(0),
    action: text("action").notNull(),
    userId: text("user_id"),
    agentId: text("agent_id"),
    detail: text("detail"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("idx_kwa_wiki_version").on(table.wikiId, table.version)],
);

// ───────────────────────── knowledge_code_graph_audit ─────────────────────────

export const knowledgeCodeGraphAudit = sqliteTable(
  "knowledge_code_graph_audit",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    codeGraphId: text("code_graph_id").notNull(),
    serviceId: text("service_id"),
    version: integer("version").notNull().default(0),
    action: text("action").notNull(),
    userId: text("user_id"),
    agentId: text("agent_id"),
    detail: text("detail"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [index("idx_kcga_cg_version").on(table.codeGraphId, table.version)],
);

// ───────────────────────── llm_binding ─────────────────────────
// Per-instance (service_id) LLM routing for wiki ingest/summary.
// mode='proxy' → call context_proxy with a dedicated knowledge-service user_key;
// mode='byo'   → call a user-supplied OpenAI-compatible endpoint.

export const llmBinding = sqliteTable("llm_binding", {
  serviceId: text("service_id").primaryKey(),
  mode: text("mode").notNull().default("proxy"),
  proxyBaseUrl: text("proxy_base_url"),
  apiKey: text("api_key"),
  baseUrl: text("base_url"),
  enabled: integer("enabled").notNull().default(1),
  updatedAt: text("updated_at").notNull(),
});

// ───────────────────────── knowledge_workspace ─────────────────────────
// A Team's logical multi-repository knowledge workspace: a composite knowledge
// asset an Agent can bind and query. It is NOT a Harness execution workspace and
// not a working directory — only a knowledge organisation + retrieval scope.

export const knowledgeWorkspace = sqliteTable(
  "knowledge_workspace",
  {
    workspaceId: text("workspace_id").primaryKey(),
    serviceId: text("service_id").notNull(),
    teamId: text("team_id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    ownerUserId: text("owner_user_id"),
    visibility: text("visibility").notNull().default("team"),
    /**
     * Tools self-discovery base (already includes the API prefix, e.g.
     * `http://host:8421/v3`). Same contract as knowledge_wiki.service_url so the
     * control plane can register a Workspace as a first-class knowledge asset.
     */
    serviceUrl: text("service_url"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    // Reserved for a future soft-delete policy; MVP hard-deletes like wiki/code-graph.
    deletedAt: text("deleted_at"),
  },
  (table) => [
    uniqueIndex("idx_kws_team_name")
      .on(table.serviceId, table.teamId, table.name)
      .where(sql`deleted_at IS NULL`),
    index("idx_kws_team").on(table.serviceId, table.teamId),
  ],
);

// ───────────────────────── knowledge_repository ─────────────────────────
// One software repository managed by the Workspace system. Named
// `WorkspaceRepository` in TypeScript so it never collides with a git library's
// `Repository`; the UI/API calls it simply "Repository".

export const knowledgeRepository = sqliteTable(
  "knowledge_repository",
  {
    repositoryId: text("repository_id").primaryKey(),
    serviceId: text("service_id").notNull(),
    teamId: text("team_id").notNull(),
    name: text("name").notNull(),
    description: text("description"),
    /** JSON string array; metadata only in this phase (no cloning happens here). */
    repositoryUrlsJson: text("repository_urls_json"),
    /** JSON string array. */
    tagsJson: text("tags_json"),
    /** Primary branch the repository's knowledge describes. Metadata only. */
    defaultBranch: text("default_branch"),
    ownerUserId: text("owner_user_id"),
    visibility: text("visibility").notNull().default("team"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    deletedAt: text("deleted_at"),
  },
  (table) => [
    uniqueIndex("idx_krepo_team_name")
      .on(table.serviceId, table.teamId, table.name)
      .where(sql`deleted_at IS NULL`),
    index("idx_krepo_team").on(table.serviceId, table.teamId),
  ],
);

// ───────────────────────── knowledge_workspace_repository ─────────────────────────
// Normalised many-to-many: one Repository can join several Workspaces.
// No service_id column — tenancy is always resolved through the parent rows.

export const knowledgeWorkspaceRepository = sqliteTable(
  "knowledge_workspace_repository",
  {
    workspaceId: text("workspace_id").notNull(),
    repositoryId: text("repository_id").notNull(),
    position: integer("position").notNull().default(0),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.repositoryId] }),
    index("idx_kwsr_repository").on(table.repositoryId),
  ],
);

// ───────────────────────── knowledge_repository_asset ─────────────────────────
// asset_type: 'wiki' (queried today) | 'code_graph' (bindable now, cross-repository
// graph reasoning lands in a later phase).

export const knowledgeRepositoryAsset = sqliteTable(
  "knowledge_repository_asset",
  {
    repositoryId: text("repository_id").notNull(),
    assetType: text("asset_type").notNull(),
    assetId: text("asset_id").notNull(),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.repositoryId, table.assetType, table.assetId] }),
    index("idx_kra_asset").on(table.assetType, table.assetId),
  ],
);

// ───────────────────────── knowledge_repository_profile ─────────────────────────
// A small, deterministic routing document per Repository. NOT a second knowledge
// base: it holds names, tags and page TITLES — never wiki page content — and exists
// only to answer "which repositories should this query be sent to?".
//
// The searchable side lives in the FTS5 companion table created in db/client.ts
// (`knowledge_repository_profile_fts`); this table is the readable source of truth
// that the FTS rows are rebuilt from.

export const knowledgeRepositoryProfile = sqliteTable("knowledge_repository_profile", {
  repositoryId: text("repository_id").primaryKey(),
  serviceId: text("service_id").notNull(),
  teamId: text("team_id").notNull(),
  name: text("name").notNull(),
  description: text("description"),
  /** JSON string array. */
  tagsJson: text("tags_json"),
  repositoryUrl: text("repository_url"),
  defaultBranch: text("default_branch"),
  /** JSON string array of bound wiki names. */
  wikiTitlesJson: text("wiki_titles_json"),
  /** JSON string array of wiki page titles — lightweight metadata, never page bodies. */
  wikiPageHintsJson: text("wiki_page_hints_json"),
  /** Human-readable concatenation of everything above; capped by server config. */
  searchText: text("search_text").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

// ───────────────────────── knowledge_workspace_relation ─────────────────────────
// Verified cross-repository relations (Phase 2B).
//
// The row belongs to the WORKSPACE, not to either repository and not to either
// CodeGraph. Two Workspaces can hold the same pair of Repositories and legitimately
// disagree about which relations are in scope, so a relation discovered in one is not
// a fact about the other. Per-repository graphs stay untouched: this table holds ONLY
// edges that cross a repository boundary.
//
// `relation_id` is a deterministic hash of (workspace, type, both endpoints) — see
// relations/relation-id.ts — so a rebuild upserts instead of duplicating.

export const knowledgeWorkspaceRelation = sqliteTable(
  "knowledge_workspace_relation",
  {
    relationId: text("relation_id").primaryKey(),
    workspaceId: text("workspace_id").notNull(),
    /** Denormalised from the Workspace so every read can filter by tenant directly. */
    serviceId: text("service_id").notNull(),
    teamId: text("team_id").notNull(),

    relationType: text("relation_type").notNull(),

    sourceRepositoryId: text("source_repository_id").notNull(),
    sourceCodeGraphId: text("source_code_graph_id").notNull(),
    sourceSymbol: text("source_symbol"),
    sourceQualifiedName: text("source_qualified_name"),
    sourceFile: text("source_file"),
    sourceLine: integer("source_line"),
    sourceEndLine: integer("source_end_line"),

    targetRepositoryId: text("target_repository_id").notNull(),
    targetCodeGraphId: text("target_code_graph_id").notNull(),
    targetSymbol: text("target_symbol"),
    targetQualifiedName: text("target_qualified_name"),
    targetFile: text("target_file"),
    targetLine: integer("target_line"),
    targetEndLine: integer("target_end_line"),

    confidence: real("confidence").notNull(),
    resolver: text("resolver").notNull(),
    /** `verified` | `stale`. See relations/types.ts for why there is no third state. */
    status: text("status").notNull().default("verified"),

    /** JSON `RelationSignal[]` — what produced `confidence`, so it stays explainable. */
    signalsJson: text("signals_json").notNull(),
    /** JSON `RelationEvidence[]` — file/line/snippet. Rewritten on every rebuild. */
    evidenceJson: text("evidence_json").notNull(),

    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    lastVerifiedAt: integer("last_verified_at").notNull(),
  },
  (table) => [
    index("idx_kwrel_workspace").on(table.serviceId, table.workspaceId),
    index("idx_kwrel_source").on(table.workspaceId, table.sourceRepositoryId),
    index("idx_kwrel_target").on(table.workspaceId, table.targetRepositoryId),
    index("idx_kwrel_type").on(table.workspaceId, table.relationType),
  ],
);

// ───────────────────────── Type exports ─────────────────────────

export type KnowledgeCodeGraph = typeof knowledgeCodeGraph.$inferSelect;
export type KnowledgeWiki = typeof knowledgeWiki.$inferSelect;
export type KnowledgeWikiAudit = typeof knowledgeWikiAudit.$inferSelect;
export type KnowledgeCodeGraphAudit = typeof knowledgeCodeGraphAudit.$inferSelect;
export type LlmBinding = typeof llmBinding.$inferSelect;
export type KnowledgeWorkspace = typeof knowledgeWorkspace.$inferSelect;
export type KnowledgeRepository = typeof knowledgeRepository.$inferSelect;
export type KnowledgeWorkspaceRepository = typeof knowledgeWorkspaceRepository.$inferSelect;
export type KnowledgeRepositoryAsset = typeof knowledgeRepositoryAsset.$inferSelect;
export type KnowledgeRepositoryProfile = typeof knowledgeRepositoryProfile.$inferSelect;
export type KnowledgeWorkspaceRelation = typeof knowledgeWorkspaceRelation.$inferSelect;

/** Data format version constants (reserved field). */
export const CODE_DATA_VERSION = 0;
export const WIKI_DATA_VERSION = 0;
