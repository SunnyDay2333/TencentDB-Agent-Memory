/**
 * Cross-repository path barrel (Phase 2C).
 *
 *     VerifiedCrossRepositoryRelation (Phase 2B, unchanged)
 *       → buildAdjacency               one edge per (source, target, type)
 *       → composeRelations             the composition matrix, per ordered type pair
 *       → evaluateEndpointCompatibility how firmly two edges actually meet
 *       → WorkspacePathFinder          bounded, cycle-free traversal
 *       → rankPaths                    deterministic ordering
 *       → WorkspacePathSearchService   workspace scoping + coverage metadata
 *       → find_cross_repository_paths
 *
 * What this layer does NOT do, stated where a reader will see it before using it:
 * impact analysis, change propagation, blast radius, runtime tracing, data flow,
 * LLM-inferred or LLM-ranked paths, and any path that is not backed end to end by the
 * evidence of every edge it contains.
 */

export {
  WORKSPACE_PATH_SEMANTICS,
  PHASE_2C_PATH_SEMANTICS,
  MULTI_HOP_REQUEST_FLOW_IMPLEMENTED,
  WORKSPACE_PATH_WARNINGS,
  isWorkspacePathSemantic,
} from "./types.js";
export type {
  EndpointLinkStrength,
  PathCoverageMetadata,
  RelationCoverageLevel,
  VerifiedWorkspacePath,
  WorkspacePathConfidenceBasis,
  WorkspacePathEdge,
  WorkspacePathEndpoint,
  WorkspacePathGranularity,
  WorkspacePathJoin,
  WorkspacePathSemantic,
  WorkspacePathWarning,
} from "./types.js";

export {
  COMPOSITION_RULES,
  REQUEST_RELATION_TYPES,
  STATIC_RELATION_TYPES,
  baseSemantic,
  composeRelations,
  compositionMatrix,
  meetAll,
  meetSemantic,
} from "./composition.js";
export type {
  CompositionMatrixEntry,
  CompositionResult,
  RelationCompositionRule,
} from "./composition.js";

export {
  evaluateEndpointCompatibility,
  sourceSymbolIsCodeSymbol,
  targetSymbolIsCodeSymbol,
} from "./endpoint-compatibility.js";
export type { EndpointCompatibility } from "./endpoint-compatibility.js";

export { PATH_ID_PREFIX, isWorkspacePathId, logicalEdgeKey, workspacePathId } from "./path-id.js";
export type { LogicalPathEdge } from "./path-id.js";

export { PATH_BOUNDS, WorkspacePathFinder, buildAdjacency } from "./path-finder.js";
export type {
  Adjacency,
  RejectedComposition,
  WorkspacePathFinderOptions,
  WorkspacePathQuery,
  WorkspacePathQueryOptions,
  WorkspacePathSearchResult,
  WorkspacePathSearchStats,
} from "./path-finder.js";

export { comparePaths, rankPaths, semanticSpecificity } from "./path-ranking.js";

export { PATH_RELATION_TYPES, WorkspacePathSearchService, pathCoverageMetadata } from "./path-search.js";
export type {
  WorkspacePathSearchOptions,
  WorkspacePathSearchOutcome,
  WorkspacePathSearchParams,
  WorkspacePathSearchResponse,
} from "./path-search.js";
