/**
 * Cross-repository relations barrel (Phase 2B).
 *
 *     Workspace
 *       → loadWorkspaceGraphs             per-repository CodeGraphs, failures isolated
 *       → package / symbol / route / client indexes
 *       → PackageDependencyResolver       manifest ↔ manifest
 *       → ImportRelationResolver          import statement ↔ exported symbol
 *       → HttpRelationResolver            client call ↔ route, target NAMED
 *       → verify()                        the only path from candidate to relation
 *       → WorkspaceCrossRepositoryRelationStore
 *       → WorkspaceRelationGraph          crossing edges only
 *
 * Phase 2C adds a strictly derived layer on top, in `path/`:
 *
 *     VerifiedRelation
 *       → composition rules            may these two edges be joined, and what does it mean
 *       → WorkspacePathFinder          bounded traversal, cycle-free
 *       → VerifiedWorkspacePath        GraphPath vs SemanticPath, with evidence
 *
 * What this layer does NOT do, stated where a reader will see it before using it:
 * impact analysis, change propagation, blast radius, LLM-inferred edges, and any edge
 * founded on name or path similarity alone.
 */

export {
  CROSS_REPOSITORY_RELATION_TYPES,
  PHASE_2B_RELATION_TYPES,
  VERIFY_MIN_CONFIDENCE,
  computeConfidence,
  isCrossRepositoryRelationType,
} from "./types.js";
export type {
  CrossRepositoryRelationType,
  RelationCandidate,
  RelationEndpoint,
  RelationEvidence,
  RelationRejection,
  RelationRejectionReason,
  RelationSignal,
  RelationStatus,
  VerifiedCrossRepositoryRelation,
} from "./types.js";

export { relationId, candidateRelationId, isRelationId, RELATION_ID_PREFIX } from "./relation-id.js";

export type {
  CodeGraphHandle,
  CrossRepositoryRelationResolver,
  RelationDiscoveryContext,
  RelationRepository,
} from "./context.js";

export { parseImportStatement } from "./import-statement.js";
export type { ImportBinding, ParsedImportStatement } from "./import-statement.js";

export {
  buildRepositoryIdentity,
  distinctiveTokens,
  identityTokens,
  matchIdentity,
} from "./service-identity.js";
export type { IdentityMatch, RepositoryIdentity } from "./service-identity.js";

export { buildPackageIndex, packageNameFromSpecifier, providersOf } from "./indexes/package-index.js";
export type {
  DeclaredDependency,
  DependencyKind,
  PackageIndex,
  ProvidedPackage,
} from "./indexes/package-index.js";

export {
  buildSymbolIndex,
  exportedSymbols,
  isTestFile,
  uniqueExportedSymbol,
} from "./indexes/symbol-index.js";
export type { ExportedSymbol, WorkspaceSymbolIndex } from "./indexes/symbol-index.js";

export { buildRouteIndex, normalizePath, parseRouteNode, routeKey, routesMatching } from "./indexes/route-index.js";
export type { RouteEndpoint, RouteIndex } from "./indexes/route-index.js";

export { buildHttpClientIndex, parseUrlExpression } from "./indexes/http-client-index.js";
export type { HttpClientCall, HttpClientIndex, ParsedUrlExpression } from "./indexes/http-client-index.js";

export { PackageDependencyResolver, PACKAGE_RESOLVER_NAME } from "./resolvers/package-resolver.js";
export { ImportRelationResolver, IMPORT_RESOLVER_NAME } from "./resolvers/import-resolver.js";
export { HttpRelationResolver, HTTP_RESOLVER_NAME } from "./resolvers/http-resolver.js";

export { SqliteWorkspaceRelationStore } from "./store/relation-store.js";
export type {
  IWorkspaceRelationStore,
  RelationQuery,
  RelationStoreCounts,
  StoredRelationRef,
} from "./store/relation-store.js";

export { createGraphHandle, loadWorkspaceGraphs } from "./graph-loader.js";
export type {
  GraphLoadFailure,
  GraphLoadFailureReason,
  LoadCodeGraphFn,
  LoadedWorkspaceGraphs,
} from "./graph-loader.js";

export { CrossRepositoryRelationManager } from "./relation-manager.js";
export type {
  RebuildParams,
  RelationManagerOptions,
  RelationRebuildOutcome,
  RelationRebuildResponse,
  RelationRebuildStats,
  RelationTypeStats,
} from "./relation-manager.js";

export { WorkspaceRelationSearchService } from "./relation-search.js";
export type {
  RelationGraphOutcome,
  RelationSearchOptions,
  RelationSearchOutcome,
  RelationSearchParams,
  RelationSearchResponse,
  RelationSearchStats,
} from "./relation-search.js";

export { buildRelationGraphView, neighbours } from "./workspace-relation-graph.js";
export type {
  RelationGraphEdge,
  RelationGraphNode,
  WorkspaceRelationGraphView,
} from "./workspace-relation-graph.js";

// ── Phase 2C: path semantics and relation composition ──
export * from "./path/index.js";

// ── Phase 2D: impact semantics and change propagation ──
export * from "./impact/index.js";
