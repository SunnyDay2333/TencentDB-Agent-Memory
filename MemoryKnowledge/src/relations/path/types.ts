/**
 * Cross-repository PATH domain model (Phase 2C).
 *
 * Phase 2B answered "are these two repositories related?". This layer answers a
 * strictly harder question:
 *
 *     when may two verified relations be JOINED into one path with a stated meaning?
 *
 * The distinction the whole layer is built around is the one Phase 2B's
 * `workspace-relation-graph.ts` refused to cross:
 *
 *     GraphPath      the edges are connected in the relation graph
 *     SemanticPath   the edges are connected AND a composition rule licensed the join
 *     ImpactPath     a change at one end propagates to the other      ← NOT this phase
 *
 * Connectivity is not implication. `A --package_dependency--> B --http_call--> C` is a
 * real, evidence-backed chain and it means neither "A calls C" nor "changing C breaks
 * A". It means: A ships B's code, and B sends requests to C. The honest label for that
 * pair is `graph_connectivity`, and refusing to say more is the point.
 *
 * Nothing here performs impact analysis, change propagation, blast-radius scoring,
 * data-flow or runtime tracing, and nothing here consults an LLM. A path's meaning is
 * a deterministic function of its edges' types and endpoints, reproducible by hand from
 * the composition matrix in `composition.ts`.
 */

import type {
  CrossRepositoryRelationType,
  RelationEvidence,
  RelationEndpoint,
  RelationSignal,
} from "../types.js";

/**
 * What a path is allowed to claim.
 *
 * Ordered as a lattice for composition, weakest first — `meet()` in `composition.ts`
 * is what turns a list of per-join verdicts into the path's single semantic.
 *
 * `graph_connectivity`
 *     The edges connect. Nothing more is claimed. This is the answer whenever a join
 *     crosses between kinds of claim (build-time inclusion vs runtime request), and it
 *     is a real answer rather than a failure — the chain is still evidenced end to end.
 *
 * `static_dependency`
 *     Every edge is a build-time or source-level reference, so the source repository's
 *     static closure reaches the target repository. Repository granularity, always:
 *     it does NOT say which symbol, which file, or which call.
 *
 * `request_flow`
 *     A client call site issues a request to a served route. Phase 2C produces this for
 *     a SINGLE verified `http_call` edge only. Two chained HTTP edges do NOT compose
 *     into a request flow — that needs an intra-repository control-flow fact (does the
 *     first route's handler reach the second call site?) which no relation records.
 *     See `PHASE_2C_PATH_SEMANTICS` and `MULTI_HOP_REQUEST_FLOW_IMPLEMENTED`.
 */
export const WORKSPACE_PATH_SEMANTICS = [
  "graph_connectivity",
  "static_dependency",
  "request_flow",
] as const;

export type WorkspacePathSemantic = (typeof WORKSPACE_PATH_SEMANTICS)[number];

export function isWorkspacePathSemantic(v: unknown): v is WorkspacePathSemantic {
  return typeof v === "string" && (WORKSPACE_PATH_SEMANTICS as readonly string[]).includes(v);
}

/**
 * The semantics Phase 2C can actually produce, and at what hop counts.
 *
 * Same idea as `PHASE_2B_RELATION_TYPES`: the union above is the full vocabulary so a
 * value from a later phase still parses; this is what the API advertises.
 */
export const PHASE_2C_PATH_SEMANTICS = [
  "graph_connectivity",
  "static_dependency",
  "request_flow",
] as const satisfies readonly WorkspacePathSemantic[];

/**
 * Stated as a constant so the claim is testable rather than only documented.
 *
 * `request_flow` is reachable at exactly one hop — a single `http_call` edge, whose
 * meaning is the edge's own verified meaning and involves no composition at all.
 * At two or more hops it is NOT IMPLEMENTED, and the acceptance suite asserts that no
 * composed path ever carries it.
 */
export const MULTI_HOP_REQUEST_FLOW_IMPLEMENTED = false as const;

/**
 * How specific a path's claim is.
 *
 * Any path that applied a composition rule is `repository`, without exception: no join
 * this phase can verify establishes that a particular symbol in A reaches a particular
 * symbol in C. A one-edge path may be finer, because then the "path" is just the
 * relation, and the relation's own endpoints were verified at that granularity.
 */
export type WorkspacePathGranularity = "repository" | "file" | "symbol";

/** One end of a path. Repository-level for every composed path — see the type above. */
export interface WorkspacePathEndpoint {
  repositoryId: string;
  repositoryName?: string;
  codeGraphId?: string;

  symbol?: string;
  qualifiedName?: string;

  file?: string;
  line?: number;
}

/**
 * How strongly the two endpoints of a join were shown to meet.
 *
 * `repository`  the two edges name the same repository, and nothing finer was checkable
 *               or nothing finer agreed
 * `file`        both endpoints name the SAME FILE of the same code graph — the module
 *               that provides the left edge's target is the module that carries the
 *               right edge's source. Module-level co-location, NOT a call
 * `symbol`      both endpoints name the same CODE SYMBOL of the same code graph. Only
 *               reachable for `import_dependency → http_call`; see the Stage A audit
 */
export type EndpointLinkStrength = "repository" | "file" | "symbol";

/**
 * One edge of a path.
 *
 * An edge is a (source repository, target repository, relation type) group rather than
 * a single relation, because a workspace routinely holds several relations that say the
 * same thing at the repository granularity a path speaks at — seven import statements in
 * seven files of A, all naming B's package. Enumerating every combination would multiply
 * identical paths and say nothing new.
 *
 * The group is represented by its highest-confidence member (ties broken by relation id,
 * so the choice is deterministic), and `relationIds` lists every member, so nothing is
 * hidden: a consumer can expand any edge to all of its underlying relations through
 * `find_cross_repository_relations`.
 */
export interface WorkspacePathEdge {
  /** The representative relation's id. */
  relationId: string;
  relationType: CrossRepositoryRelationType;

  source: RelationEndpoint;
  target: RelationEndpoint;

  sourceRepositoryName?: string;
  targetRepositoryName?: string;

  /** The representative relation's own confidence. */
  confidence: number;
  resolver: string;

  /** The representative relation's evidence, verbatim from Phase 2B. */
  evidence: RelationEvidence[];
  /** The signals behind `confidence`, so the number stays hand-checkable. */
  signals: RelationSignal[];

  /**
   * Every relation in this (source, target, type) group, representative first.
   * `relationIds.length > 1` means the same repository-level fact is evidenced several
   * times over; it is never a sign that information was dropped.
   */
  relationIds: string[];

  /** Always `"workspace"` — a path is built only from crossing edges. */
  scope: "workspace";
}

/**
 * One join between two adjacent edges, and why it was allowed.
 *
 * Present on every path with two or more edges, one entry per adjacent pair, in order.
 * Without these a path is an assertion; with them it is a derivation a reader can
 * re-check against the composition matrix.
 */
export interface WorkspacePathJoin {
  /** Index of the left edge in `edges`; the right edge is `leftEdgeIndex + 1`. */
  leftEdgeIndex: number;

  leftRelationType: CrossRepositoryRelationType;
  rightRelationType: CrossRepositoryRelationType;

  /** The rule that licensed (or limited) this join, e.g. `static∘static`. */
  rule: string;
  /** The strongest semantic this single join supports. */
  semantic: WorkspacePathSemantic;

  linkStrength: EndpointLinkStrength;
  /** Deterministic sentence explaining the strength, quoting the fields compared. */
  linkReason: string;

  /** Multiplier this join contributed to the path confidence. Always ≤ 1. */
  confidenceFactor: number;

  /** Populated when the join is sound but narrower than it looks. */
  warnings: WorkspacePathWarning[];
}

/**
 * Warnings a path may carry. A closed set, so a consumer can branch on them.
 *
 * These are not error conditions — a warned path is still evidence-backed. They mark
 * the difference between what the path shows and what a reader might assume it shows.
 */
export const WORKSPACE_PATH_WARNINGS = [
  /** Any composed path. The claim holds between REPOSITORIES, not between symbols. */
  "repository_granularity",
  /** The path connects but no rule licensed a stronger meaning than connectivity. */
  "graph_connectivity_only",
  /** The path mixes build-time/static edges with runtime-request edges. */
  "mixed_static_and_runtime",
  /** A join could have been checked at file level and the files disagreed. */
  "join_files_differ",
  /** A join could not be checked below repository level at all. */
  "join_repository_level_only",
  /**
   * The path contains an `http_call` edge. Route recall is 0.338 on real applications
   * and `http_call` has no live external validation (Phase 2B.5 P1 #1, #2).
   */
  "http_edge_partial_coverage",
  /** A package edge asserts a NAME-level dependency, not a satisfied version range. */
  "package_version_not_verified",
] as const;

export type WorkspacePathWarning = (typeof WORKSPACE_PATH_WARNINGS)[number];

/**
 * How the path's confidence was arrived at, in pieces.
 *
 * The rule, stated once: **a path is never more confident than its weakest edge, and
 * every composition can only reduce it.**
 *
 *     confidence = min(edge confidences) × Π(join confidence factors)
 *
 * Not a product of edge confidences: two independent 0.9 edges do not make a 0.81 path
 * in any useful sense, and that rule would make a long chain of certainties look like a
 * guess. Not an average either — an average lets a strong edge cover for a weak one,
 * which is exactly backwards for a chain. The minimum is the honest bound, and the
 * composition factors express the only thing that genuinely degrades with length: the
 * confidence that the JOINS mean what they appear to mean.
 */
export interface WorkspacePathConfidenceBasis {
  /** The weakest edge in the path. The upper bound on the result. */
  minEdgeConfidence: number;
  /** Π of every join's `confidenceFactor`. 1 for a single-edge path. */
  compositionFactor: number;
  /** Literal formula, for a reader checking the arithmetic by hand. */
  formula: string;
}

/**
 * A path the service is willing to state, with its meaning attached.
 *
 * Every one is DERIVED at query time from verified relations. Paths are not stored:
 * see `path-finder.ts` for why a persistent path table would be both a combinatorial
 * problem and a staleness problem.
 */
export interface VerifiedWorkspacePath {
  /**
   * Deterministic, and built from LOGICAL edge identities (`sourceRepo>targetRepo:type`)
   * rather than relation ids — so it survives a CodeGraph asset being recreated, which
   * is known to churn relation ids (Phase 2B.5 P2 debt #5).
   */
  pathId: string;

  workspaceId: string;

  source: WorkspacePathEndpoint;
  target: WorkspacePathEndpoint;

  edges: WorkspacePathEdge[];
  /** One entry per adjacent edge pair. Empty for a single-edge path. */
  joins: WorkspacePathJoin[];

  hops: number;

  semantic: WorkspacePathSemantic;
  granularity: WorkspacePathGranularity;

  confidence: number;
  confidenceBasis: WorkspacePathConfidenceBasis;

  /** Total evidence entries across every edge. Zero is impossible by construction. */
  evidenceCount: number;

  /**
   * ALWAYS true. The relation graph this path was drawn from is high-precision and
   * deliberately incomplete — see `PathCoverageMetadata`. The field is on every path,
   * not only on empty results, because a path that WAS found still comes from a partial
   * graph and may not be the only one, or the shortest one, that really exists.
   */
  incompleteStaticGraph: true;

  warnings: WorkspacePathWarning[];

  /** Deterministic, template-built sentence per edge. Never LLM-authored. */
  explanation: string[];
}

/** How well each relation type covers the real world. Measured, not asserted. */
export type RelationCoverageLevel = "strong" | "partial" | "unmeasured";

/**
 * What the answer does NOT cover, returned with every path query.
 *
 * The single most important thing this layer publishes. `found: false` means
 * "no verified path in the currently indexed static relation graph" and never
 * "no dependency exists" — and a consumer that cannot see the coverage numbers has no
 * way to know the difference.
 */
export interface PathCoverageMetadata {
  incompleteStaticGraph: true;

  relationCoverage: Record<CrossRepositoryRelationType, RelationCoverageLevel>;

  /**
   * Machine-readable statement of what absence means, so an Agent forwarding this to a
   * user cannot turn it into the wrong sentence.
   */
  noPathMeaning: string;

  /** Known limits behind the levels above, each traceable to a recorded defect. */
  notes: string[];
}
