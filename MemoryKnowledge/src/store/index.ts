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
  IProjectCollectionStore,
  ProjectCollectionRow,
  CreateProjectCollectionInput,
  ProjectCollectionPatch,
  KnowledgeProjectRow,
  CreateKnowledgeProjectInput,
  KnowledgeProjectPatch,
  ProjectAssetType,
  ProjectAssetBindingRow,
  CollectionProjectBindingRow,
  PageOpts,
} from "./types.js";

export {
  genWikiId,
  genCodeGraphId,
  genProjectCollectionId,
  genKnowledgeProjectId,
  isWikiId,
  isCodeGraphId,
  isProjectCollectionId,
  isKnowledgeProjectId,
  WIKI_ID_PREFIX,
  CODE_GRAPH_ID_PREFIX,
  PROJECT_COLLECTION_ID_PREFIX,
  KNOWLEDGE_PROJECT_ID_PREFIX,
} from "./ids.js";

export { SqliteProjectCollectionStore } from "./project-collection-store.js";
export { ProjectCollectionService, PROJECT_ASSET_TYPES } from "./project-collection-service.js";
export type {
  ProjectCollectionServiceOptions,
  BindOutcome,
  UnbindOutcome,
  AssetUnbindOutcome,
  ProjectWithAssets,
} from "./project-collection-service.js";

export type {
  KnowledgeEvidence,
  KnowledgeEvidenceSourceType,
  WikiEvidenceMetadata,
} from "./evidence.js";

export { RRF_K, fuseByRrf, rrfContribution } from "./rrf.js";
export type { RankedCandidate, FusedResult } from "./rrf.js";

export { ProjectCollectionSearchService } from "./project-collection-search.js";
export type {
  ProjectCollectionSearchOptions,
  CrossWikiSearchParams,
  CrossWikiSearchOutcome,
  CrossWikiSearchResponse,
  CrossWikiSearchStats,
  ProjectGroup,
  WikiFailure,
  WikiFailureReason,
  WikiSearchFn,
} from "./project-collection-search.js";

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
