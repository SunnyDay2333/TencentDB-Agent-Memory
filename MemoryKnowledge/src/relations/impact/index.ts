/**
 * Cross-repository impact barrel (Phase 2D).
 *
 *     VerifiedCrossRepositoryRelation (Phase 2B, unchanged)
 *       → ChangeDescriptor              a TYPED change, validated per type
 *       → buildPropagationAdjacency     the relation graph, REVERSED
 *       → ImpactPropagationRule[]       one per relation type; `supports()` is the gate
 *       → ImpactPropagationEngine       bounded, cycle-free, direct-seeded traversal
 *       → WorkspaceImpactAnalysisService  workspace scoping + coverage metadata
 *       → analyze_cross_repository_impact
 *
 * The one-line summary of the whole layer:
 *
 *     reachable ≠ affected
 *
 * What this layer does NOT do, stated where a reader will see it before using it: it does
 * not prove that any code executed, does not trace runtime behaviour, does not analyse
 * data flow, does not score blast radius, does not consult an LLM, and — most importantly
 * — **never says a change is safe**. There is no `safe` field anywhere in the model, and
 * `found: false` means "no verified impact in the currently indexed graph", which is a
 * statement about the index and not about the code.
 */

export {
  CHANGE_TYPES,
  PHASE_2D_CHANGE_TYPES,
  IMPACT_LEVELS,
  IMPACT_WARNINGS,
  isChangeType,
  isImplementedChangeType,
  isImpactLevel,
  validateChangeDescriptor,
} from "./types.js";
export type {
  ChangeDescriptor,
  ChangeDescriptorProblem,
  ChangeDescriptorValidation,
  ChangeType,
  ImpactConfidenceBasis,
  ImpactCoverageMetadata,
  ImpactGranularity,
  ImpactLevel,
  ImpactPropagationOutcome,
  ImpactPropagationRule,
  ImpactRejection,
  ImpactRejectionReason,
  ImpactResult,
  ImpactStep,
  ImpactWarning,
  ImpactedEndpoint,
  ImplementedChangeType,
} from "./types.js";

export {
  CHANGE_SPECIFICITY,
  HOP_PENALTY,
  HttpImpactRule,
  ImportImpactRule,
  PackageImpactRule,
  RULE_CONFIDENCE,
  defaultImpactRules,
  impactPropagationMatrix,
  routePathsEqual,
} from "./propagation-rules.js";
export type { ImpactPropagationMatrixEntry } from "./propagation-rules.js";

export {
  IMPACT_BOUNDS,
  ImpactPropagationEngine,
  buildPropagationAdjacency,
  foldConfidence,
} from "./impact-engine.js";
export type {
  ImpactAnalysisOutcome,
  ImpactEngineOptions,
  ImpactQueryOptions,
  ImpactTraversalStats,
} from "./impact-engine.js";

export { IMPACT_ID_PREFIX, changeIdentity, impactId, isImpactId, logicalStepKey } from "./impact-id.js";

export { WorkspaceImpactAnalysisService, impactCoverageMetadata } from "./impact-service.js";
export type {
  ImpactAnalysisOutcomeKind,
  ImpactAnalysisParams,
  ImpactAnalysisResponse,
  ImpactAnalysisServiceOptions,
} from "./impact-service.js";
