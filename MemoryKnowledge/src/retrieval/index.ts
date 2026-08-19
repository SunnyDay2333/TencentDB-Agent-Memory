/**
 * Workspace retrieval barrel — the "retrieval brain" that sits behind
 * `POST /v3/workspace/wiki/search`.
 *
 *     query
 *       → WorkspaceRetriever          (orchestration, failure isolation, stats)
 *          → RepositoryRetriever      (which repositories?)
 *          → wiki search per asset    (the EXISTING single-wiki engine, reused as-is)
 *          → Evidence normalisation
 *          → EvidenceReranker         (one comparable ordering across repositories)
 *
 * Each stage is a separate module with one job. The surrounding pipeline — tenancy,
 * bindings, partial failure, telemetry — is the pre-existing machinery and is reused
 * rather than rebuilt.
 */

export { resolveWorkspaceRetrievalConfig, WORKSPACE_RETRIEVAL_DEFAULTS } from "./config.js";
export type {
  WorkspaceRetrievalConfig,
  RepositoryRoutingConfig,
  WikiRetrievalConfig,
  RerankConfig,
  RepositoryProfileConfig,
  CodeRetrievalConfig,
  RetrievalMode,
} from "./config.js";

export { buildRepositoryProfile, profileFieldTexts, PROFILE_MATCH_FIELDS } from "./repository-profile.js";
export type {
  RepositoryProfile,
  RepositoryProfileInput,
  ProfileMatchField,
} from "./repository-profile.js";

export { SqliteRepositoryProfileStore, buildMatchExpression } from "./repository-profile-store.js";
export type { IRepositoryProfileStore, ProfileLexicalHit } from "./repository-profile-store.js";

export { RepositoryProfileService } from "./repository-profile-service.js";
export type {
  RepositoryProfileServiceOptions,
  WikiPageTitlesFn,
} from "./repository-profile-service.js";

export { LexicalRepositoryRetriever, ExhaustiveRepositoryRetriever } from "./repository-retriever.js";
export type {
  RepositoryRetriever,
  RepositoryCandidate,
  RepositoryRetrieveParams,
  RoutingSource,
} from "./repository-retriever.js";

export { candidateId } from "./evidence.js";
export { routeWorkspace, toSelectedRepositories } from "./workspace-routing.js";
export type { WorkspaceRouting, WorkspaceRoutingOutcome } from "./workspace-routing.js";

export { CodeRetriever, createInstancePoolLoader } from "./code-retriever.js";
export type {
  CodeRetrievalRequest,
  CodeRetrievalResult,
  CodeRetrieverOptions,
  CodeGraphFailure,
  CodeGraphFailureReason,
  LoadCodeGraphFn,
} from "./code-retriever.js";

export { WorkspaceCodeSearchService } from "./workspace-code-search.js";
export type {
  WorkspaceCodeSearchParams,
  WorkspaceCodeSearchOutcome,
  WorkspaceCodeSearchResponse,
  WorkspaceCodeSearchStats,
  WorkspaceCodeSearchDebug,
  WorkspaceCodeSearchOptions,
  CodeRepositoryGroup,
} from "./workspace-code-search.js";
export type {
  KnowledgeEvidence,
  KnowledgeEvidenceSourceType,
  EvidenceRankingSource,
  WikiEvidenceMetadata,
  CodeEvidenceMetadata,
  CodeRetrievalOperation,
} from "./evidence.js";

export {
  FallbackEvidenceReranker,
  LlmEvidenceReranker,
  rankByFallback,
  parseRerankResponse,
  buildRerankBatches,
} from "./reranker.js";
export type {
  EvidenceReranker,
  RerankParams,
  RerankChatFn,
  LlmEvidenceRerankerOptions,
} from "./reranker.js";

export { WorkspaceRetriever } from "./workspace-retriever.js";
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
} from "./workspace-retriever.js";
