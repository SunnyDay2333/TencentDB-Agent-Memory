/**
 * Knowledge data layer barrel — metadata/status SQLite + async orchestration services.
 */

export { SqliteKnowledgeStore } from "./sqlite-store.js";
export type {
  IKnowledgeStore,
  SyncStatus,
  WikiStatus,
  CodeGraphRow,
  CreateCodeGraphInput,
  CodeGraphStatusPatch,
  CodeGraphMetaPatch,
  WikiRow,
  CreateWikiInput,
  WikiStatusPatch,
  WikiMetaPatch,
  CreateResult,
  ListOpts,
  CountOpts,
  AuditAction,
  AuditLogInput,
  AuditLogRow,
  SyncedCodeGraphRef,
  SyncedWikiRef,
} from "./types.js";

export {
  ASSET_VISIBILITIES,
  DEFAULT_ASSET_VISIBILITY,
  isAssetVisibility,
} from "./types.js";

export type {
  AssetVisibility,
  IWorkspaceStore,
  WorkspaceRow,
  CreateWorkspaceInput,
  WorkspacePatch,
  WorkspaceRepositoryRow,
  CreateWorkspaceRepositoryInput,
  WorkspaceRepositoryPatch,
  RepositoryAssetType,
  RepositoryAssetBindingRow,
  WorkspaceRepositoryBindingRow,
  PageOpts,
} from "./types.js";

export {
  genWikiId,
  genCodeGraphId,
  genWorkspaceId,
  genWorkspaceRepositoryId,
  isWikiId,
  isCodeGraphId,
  isWorkspaceId,
  isWorkspaceRepositoryId,
  WIKI_ID_PREFIX,
  CODE_GRAPH_ID_PREFIX,
  WORKSPACE_ID_PREFIX,
  WORKSPACE_REPOSITORY_ID_PREFIX,
} from "./ids.js";

export { SqliteWorkspaceStore } from "./workspace-store.js";
export { WorkspaceService, REPOSITORY_ASSET_TYPES, isRepositoryAssetType } from "./workspace-service.js";
export type {
  WorkspaceServiceOptions,
  BindOutcome,
  UnbindOutcome,
  AssetUnbindOutcome,
  RepositoryWithAssets,
} from "./workspace-service.js";

/**
 * Retrieval re-exports.
 *
 * The retrieval brain lives in `src/retrieval/` and is imported from there directly;
 * these two lines exist only so long-standing `store/index.js` importers (routes, MCP)
 * keep resolving. New code should import from `../retrieval/index.js`.
 */
export type {
  KnowledgeEvidence,
  KnowledgeEvidenceSourceType,
  WikiEvidenceMetadata,
} from "../retrieval/evidence.js";

export { WorkspaceRetriever } from "../retrieval/workspace-retriever.js";
export type {
  WorkspaceRetrieverOptions,
  WorkspaceSearchParams,
  WorkspaceSearchOutcome,
  WorkspaceSearchResponse,
  WorkspaceSearchStats,
  WorkspaceSearchDebug,
  RepositoryGroup,
  SelectedRepository,
  WikiFailure,
  WikiFailureReason,
  WikiSearchFn,
} from "../retrieval/workspace-retriever.js";

export { BuildQueue } from "./build-queue.js";
export { SerialQueue } from "./serial-queue.js";

export { createLlmBindingStore, resolveLlmConfig } from "./llm-binding-store.js";
export type {
  ILlmBindingStore,
  LlmBindingRow,
  LlmBindingInput,
  LlmBindingStatus,
  LlmBindingMode,
} from "./llm-binding-store.js";

export { CodeGraphService } from "./code-graph-service.js";
export type {
  CodeGraphWorker,
  CodeGraphBuildContext,
  CodeGraphBuildResult,
  CodeGraphServiceOptions,
  CreateCodeGraphParams,
  SyncResult,
} from "./code-graph-service.js";

export { WikiService } from "./wiki-service.js";
export type {
  WikiWorker,
  WikiBuildContext,
  WikiBuildResult,
  WikiServiceOptions,
  CreateWikiParams,
  IngestResult,
  RawFileEntry,
  RawWriteResult,
  RawReadItem,
  RawWriteManyItem,
  RawRmResult,
  PageWriteResult,
  PageReadItem,
  PageWriteManyItem,
  PageRmResult,
  WriteOutcome,
} from "./wiki-service.js";

export { AutoSyncScheduler, resolveAutoSyncConfig } from "./auto-sync-scheduler.js";
export type { AutoSyncConfig, AutoSyncSchedulerDeps } from "./auto-sync-scheduler.js";
