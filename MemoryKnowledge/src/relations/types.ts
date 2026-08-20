/**
 * Cross-repository relation domain model.
 *
 * The one distinction this whole layer is built around:
 *
 *     RelationCandidate            "these two repositories MIGHT be related, here is why"
 *     VerifiedCrossRepositoryRelation  "these two repositories ARE related, here is the code"
 *
 * A candidate is cheap and allowed to be wrong. A verified relation is a claim the
 * service makes to an Agent, so it must be reconstructible from source: every one
 * carries the file, the line and the text that justified it.
 *
 * The rule that motivates the split: two repositories both exporting `parse` is a
 * candidate-generation signal and NOTHING else. Name equality, path similarity and
 * route-path similarity may propose an edge; only observable code may confirm one.
 * Nothing in this layer may promote a candidate to a relation on similarity alone —
 * see each resolver's `verify()` for the specific evidence it demands.
 *
 * Also deliberate: an LLM may explain or triage a candidate, but no code path here
 * accepts an LLM judgement as the evidence for a verified relation.
 */

/**
 * Relation kinds the model can express.
 *
 * The union is the FULL vocabulary, not the implemented subset — a stored relation
 * from a later phase must still parse. `implementedRelationTypes()` below is what
 * Phase 2B actually produces, and it is what the API advertises.
 */
export const CROSS_REPOSITORY_RELATION_TYPES = [
  "package_dependency",
  "import_dependency",
  "http_call",
  "rpc_call",
  "grpc_call",
  "event_relation",
  "schema_relation",
] as const;

export type CrossRepositoryRelationType = (typeof CROSS_REPOSITORY_RELATION_TYPES)[number];

export function isCrossRepositoryRelationType(v: unknown): v is CrossRepositoryRelationType {
  return typeof v === "string" && (CROSS_REPOSITORY_RELATION_TYPES as readonly string[]).includes(v);
}

/**
 * The relation kinds Phase 2B resolvers actually produce.
 *
 * `rpc_call`, `grpc_call`, `event_relation` and `schema_relation` are modelled but
 * NOT discovered: the CodeGraph engine stores no IDL, no string literals and no
 * broker topics, so producing them would mean guessing. See the Stage A audit.
 */
export const PHASE_2B_RELATION_TYPES = [
  "package_dependency",
  "import_dependency",
  "http_call",
] as const satisfies readonly CrossRepositoryRelationType[];

/** Lifecycle state of a stored relation. Kept to three states on purpose. */
export type RelationStatus =
  /** Re-confirmed by the most recent rebuild that covered both of its repositories. */
  | "verified"
  /**
   * Both endpoints were covered by a rebuild and the evidence was NOT found again —
   * the dependency is gone. Never set for a relation whose repository could not be
   * read: an unreadable graph proves nothing.
   */
  | "stale";

/**
 * One end of a relation.
 *
 * `repositoryId` and `codeGraphId` are always present — an endpoint that cannot name
 * the repository it lives in is not usable as evidence. Everything below them is
 * optional and gets MORE specific as the evidence allows:
 *
 *   repository-level   only the two ids           (`package_dependency`)
 *   file-level         + `file`                   (`import_dependency`, unresolved symbol)
 *   symbol-level       + `symbol` / `qualifiedName` (`import_dependency` resolved, `http_call`)
 *
 * Refusing to fill `symbol` is a valid, meaningful answer — it says "the dependency is
 * real, which symbol it lands on is not determined by the evidence".
 */
export interface RelationEndpoint {
  repositoryId: string;
  codeGraphId: string;

  symbol?: string;
  qualifiedName?: string;

  file?: string;
  line?: number;
  endLine?: number;
}

/**
 * A single observable fact that supports (or would support) a relation.
 *
 * `weight` is a contribution to confidence, not a probability. Weights are constants
 * declared by the resolver that emits them, so a confidence value can always be
 * explained by listing the signals that produced it — there is no opaque model here.
 * A negative weight is allowed and is how a counter-indication is expressed.
 */
export interface RelationSignal {
  /** Stable machine-readable kind, e.g. `manifest_dependency_exact`. */
  type: string;
  weight: number;
  description?: string;
}

/**
 * A pointer back into real source.
 *
 * `snippet` is verbatim text from the file or from the graph's own record of it —
 * never a summary, never LLM-authored. Without `file` + `line` + `snippet` a
 * consumer cannot check the claim, and an unverifiable claim is not evidence.
 */
export interface RelationEvidence {
  /** e.g. `package_manifest_dependency`, `import_statement`, `http_route_definition`. */
  kind: string;

  repositoryId: string;
  codeGraphId: string;

  file?: string;
  line?: number;
  endLine?: number;

  snippet?: string;

  metadata?: Record<string, unknown>;
}

/**
 * A proposed relation. Produced by `discover()`, consumed by `verify()`.
 *
 * `targetRepositoryId` is optional because discovery legitimately finds
 * "this repository depends on package X" before knowing whether any repository in the
 * workspace provides X. Such a candidate simply never verifies.
 */
export interface RelationCandidate {
  candidateId: string;

  workspaceId: string;

  sourceRepositoryId: string;
  targetRepositoryId?: string;

  sourceCodeGraphId: string;
  targetCodeGraphId?: string;

  sourceNode?: RelationEndpoint;
  targetNode?: RelationEndpoint;

  proposedType: CrossRepositoryRelationType;

  signals: RelationSignal[];

  /** Confidence of the CANDIDATE. Says nothing about whether it will verify. */
  confidence: number;

  resolver: string;

  /** Evidence gathered during discovery, carried so `verify()` need not re-read files. */
  evidence: RelationEvidence[];

  /**
   * Why this candidate cannot become a relation, when discovery already knows.
   * Set for the cases worth reporting rather than silently dropping — most
   * importantly `ambiguous_target`: several repositories match and picking one
   * would be a guess.
   */
  rejection?: RelationRejection;
}

export type RelationRejectionReason =
  /** No repository in this workspace provides the thing the source depends on. */
  | "no_target_in_workspace"
  /** Several repositories match equally well. Picking one would be invention. */
  | "ambiguous_target"
  /** The evidence identifies a repository but not which symbol inside it. */
  | "symbol_unresolved"
  /** Signals present, but not the ones this relation type requires. */
  | "insufficient_evidence"
  /** Source and target resolved to the same repository — not a cross-repo relation. */
  | "self_reference";

export interface RelationRejection {
  reason: RelationRejectionReason;
  detail?: string;
  /** For `ambiguous_target`: every repository that matched. */
  candidateRepositoryIds?: string[];
}

/**
 * A relation the service is willing to state as fact.
 *
 * Reaching this type requires, without exception:
 *   - both endpoints naming a real repository AND a real code graph;
 *   - at least one `RelationEvidence` pointing at a file the graph indexed;
 *   - the resolver's own required signals (see each resolver);
 *   - `sourceRepositoryId !== targetRepositoryId`.
 */
export interface VerifiedCrossRepositoryRelation {
  relationId: string;

  workspaceId: string;

  type: CrossRepositoryRelationType;

  source: RelationEndpoint;
  target: RelationEndpoint;

  evidence: RelationEvidence[];

  /** Deterministic function of `signals`. See `computeConfidence`. */
  confidence: number;

  signals: RelationSignal[];

  /** Which resolver produced it, e.g. `package-resolver`. Provenance, not decoration. */
  resolver: string;

  status: RelationStatus;

  createdAt: number;
  updatedAt: number;
  /** Last rebuild that re-observed the evidence. */
  lastVerifiedAt: number;
}

/**
 * Confidence from signals: clamped sum of weights.
 *
 * Deliberately the simplest rule that is fully explainable. A consumer can add the
 * listed weights by hand and get the same number, which is the whole point — the
 * alternative (a tuned blend) buys nothing here and makes every value unarguable.
 */
export function computeConfidence(signals: RelationSignal[]): number {
  const sum = signals.reduce((acc, s) => acc + s.weight, 0);
  const clamped = Math.max(0, Math.min(1, sum));
  // Two decimals: the weights are hand-set constants, so more precision is noise.
  return Math.round(clamped * 100) / 100;
}

/**
 * Floor a candidate must clear to be stored as verified.
 *
 * This is a FLOOR, not the rule. Every resolver additionally requires specific
 * signals to be present; confidence alone can never promote a candidate, because a
 * pile of weak signals is not the same as one conclusive one.
 */
export const VERIFY_MIN_CONFIDENCE = 0.7;
