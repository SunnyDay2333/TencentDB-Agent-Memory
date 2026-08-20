/**
 * The composition matrix — the whole of Phase 2C's semantics, in one file.
 *
 * The rule this layer exists to enforce:
 *
 *     graph connectivity is not implication
 *
 * Two verified relations that share a repository can always be DRAWN as a chain. What
 * that chain MEANS depends entirely on the ordered pair of relation types, and there is
 * no meaning that is safe to assume. So every pair is stated explicitly below, including
 * the ones whose answer is "connectivity and nothing more", and traversal owns no
 * semantics at all — it asks this module and reports what it is told.
 *
 * Why the rules live behind an interface rather than in a `switch` inside the traversal:
 * a rule scattered through traversal control flow is a rule nobody can enumerate, test
 * in isolation, or disagree with. `COMPOSITION_RULES` is a list a reviewer can read in
 * one sitting and `compositionMatrix()` renders it as the table that goes in the
 * delivery report — generated from the code, so the document cannot drift from it.
 *
 * The forbidden joins matter more than the allowed ones, which is why they are written
 * as first-class rules with their own names and their own warnings rather than as a
 * default fall-through.
 */

import type { CrossRepositoryRelationType, VerifiedCrossRepositoryRelation } from "../types.js";
import { evaluateEndpointCompatibility, type EndpointCompatibility } from "./endpoint-compatibility.js";
import type { WorkspacePathSemantic, WorkspacePathWarning } from "./types.js";

/** Relation types whose meaning is a build-time or source-level reference. */
export const STATIC_RELATION_TYPES = new Set<CrossRepositoryRelationType>([
  "package_dependency",
  "import_dependency",
]);

/** Relation types whose meaning is a request that would be issued at runtime. */
export const REQUEST_RELATION_TYPES = new Set<CrossRepositoryRelationType>(["http_call"]);

/**
 * What ONE verified relation, on its own, is allowed to claim.
 *
 * A single-edge path applies no composition rule, so its meaning is exactly the meaning
 * Phase 2B verified for that edge. `http_call` is the only type that maps to
 * `request_flow`, and only here: two of them do not compose into one.
 */
export function baseSemantic(type: CrossRepositoryRelationType): WorkspacePathSemantic {
  if (STATIC_RELATION_TYPES.has(type)) return "static_dependency";
  if (REQUEST_RELATION_TYPES.has(type)) return "request_flow";
  // A type this build models but does not discover. Nothing is claimed for it.
  return "graph_connectivity";
}

/**
 * Greatest lower bound of two semantics.
 *
 * `graph_connectivity` is the bottom of the lattice and `static_dependency` /
 * `request_flow` are incomparable siblings above it — a path that is partly a build-time
 * inclusion and partly a runtime request is neither, so their meet is connectivity.
 *
 * Being a meet makes the fold order-independent and monotone: adding a hop can only ever
 * weaken a path's meaning, never strengthen it.
 */
export function meetSemantic(a: WorkspacePathSemantic, b: WorkspacePathSemantic): WorkspacePathSemantic {
  return a === b ? a : "graph_connectivity";
}

export function meetAll(semantics: WorkspacePathSemantic[]): WorkspacePathSemantic {
  if (semantics.length === 0) return "graph_connectivity";
  return semantics.reduce(meetSemantic);
}

/** What a rule decided about one adjacent pair. */
export interface CompositionResult {
  /** False only when the two relations do not meet at a repository at all. */
  allowed: boolean;

  semantic: WorkspacePathSemantic;

  /**
   * Multiplier this join contributes to the path confidence. Always in (0, 1].
   * A join can only reduce confidence — see `WorkspacePathConfidenceBasis`.
   */
  confidenceMultiplier: number;

  warnings: WorkspacePathWarning[];

  /** Which rule answered, so the verdict is traceable to a line in this file. */
  rule: string;

  /** The endpoint verdict the rule consulted, carried through for the path's `joins`. */
  compatibility: EndpointCompatibility;
}

export interface RelationCompositionRule {
  readonly name: string;
  /** One-line statement of what the rule licenses, rendered into the matrix table. */
  readonly rationale: string;

  matches(left: VerifiedCrossRepositoryRelation, right: VerifiedCrossRepositoryRelation): boolean;

  compose(
    left: VerifiedCrossRepositoryRelation,
    right: VerifiedCrossRepositoryRelation,
    compatibility: EndpointCompatibility,
  ): CompositionResult;
}

/**
 * Type-pair base factors.
 *
 * `package ∘ package` is the only join that costs nothing: both halves are manifest
 * declarations and npm's dependency closure is transitive by definition, so the join
 * adds no assumption. Every other static join needs the middle repository to actually
 * ship the file that carries the second reference — an `import_dependency` does not
 * require the importing repository's manifest to declare the package — so it pays a
 * small, fixed cost.
 */
const STATIC_PAIR_FACTOR: Record<string, number> = {
  "package_dependency>package_dependency": 1.0,
  "package_dependency>import_dependency": 0.95,
  "import_dependency>package_dependency": 0.95,
  "import_dependency>import_dependency": 0.95,
};

/**
 * Endpoint modifier.
 *
 * Deliberately NOT a penalty for being repository-level. `package_dependency` can never
 * name a file on either side, and every live `import_dependency` target is
 * repository-level because the engine does not mark CommonJS `module.exports` as an
 * export. Charging those a penalty would punish an edge for a granularity its evidence
 * type cannot express, and would make the common case on real code look weak.
 *
 * What IS charged: a join where both ends named a file, in the same code graph, and the
 * files disagreed. There the finer evidence was available and it did not corroborate the
 * join. That is the "same repository bridge" case, and it is the one worth pricing.
 */
const FILES_DIFFER_FACTOR = 0.95;

function endpointModifier(compatibility: EndpointCompatibility): number {
  return compatibility.filesDiffered ? FILES_DIFFER_FACTOR : 1.0;
}

function endpointWarnings(compatibility: EndpointCompatibility): WorkspacePathWarning[] {
  if (compatibility.filesDiffered) return ["join_files_differ"];
  if (compatibility.finerCheckUnavailable) return ["join_repository_level_only"];
  return [];
}

function incompatible(rule: string, compatibility: EndpointCompatibility): CompositionResult {
  return {
    allowed: false,
    semantic: "graph_connectivity",
    confidenceMultiplier: 0,
    warnings: [],
    rule,
    compatibility,
  };
}

/** Round like `computeConfidence` does, so every number in this layer reads the same. */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

// ═══════════════════════════════════════════════════════════════════════
//  The rules
// ═══════════════════════════════════════════════════════════════════════

/**
 * static ∘ static → `static_dependency`.
 *
 * Both halves are build-time or source-level references, so the source repository's
 * static closure reaches the target repository. What this does NOT say, ever:
 *   - that any particular symbol in A reaches any particular symbol in C;
 *   - that the code runs;
 *   - that the version of C that A resolves is the one the middle repository declares
 *     (a package edge is a NAME-level dependency — Phase 2B.5 P2 debt #6).
 */
const STATIC_COMPOSITION: RelationCompositionRule = {
  name: "static∘static",
  rationale:
    "both edges are build-time or source-level references, so the static closure is transitive at repository granularity",

  matches: (left, right) => STATIC_RELATION_TYPES.has(left.type) && STATIC_RELATION_TYPES.has(right.type),

  compose: (left, right, compatibility) => {
    if (!compatibility.compatible) return incompatible("static∘static", compatibility);

    const pairFactor = STATIC_PAIR_FACTOR[`${left.type}>${right.type}`] ?? 0.9;
    const warnings: WorkspacePathWarning[] = [...endpointWarnings(compatibility)];
    if (left.type === "package_dependency" || right.type === "package_dependency") {
      warnings.push("package_version_not_verified");
    }

    return {
      allowed: true,
      semantic: "static_dependency",
      confidenceMultiplier: round2(pairFactor * endpointModifier(compatibility)),
      warnings,
      rule: "static∘static",
      compatibility,
    };
  },
};

/**
 * static ∘ request → `graph_connectivity` only.
 *
 * `A --package_dependency--> B --http_call--> C` says A ships B's code AND B sends
 * requests to C. Those are two different kinds of claim and there is no operation that
 * turns them into one:
 *
 *   - it is NOT a static dependency of A on C — nothing of C's code enters A's build;
 *   - it is NOT a request flow from A to C — A is not the party issuing the request.
 *
 * The chain is real and every edge is evidenced. Connectivity is what it supports.
 */
const STATIC_THEN_REQUEST: RelationCompositionRule = {
  name: "static∘request",
  rationale:
    "a build-time inclusion followed by a runtime request composes into neither — A does not build C and A does not call C",

  matches: (left, right) => STATIC_RELATION_TYPES.has(left.type) && REQUEST_RELATION_TYPES.has(right.type),

  compose: (_left, _right, compatibility) => {
    if (!compatibility.compatible) return incompatible("static∘request", compatibility);
    return {
      allowed: true,
      semantic: "graph_connectivity",
      confidenceMultiplier: round2(0.7 * endpointModifier(compatibility)),
      warnings: [
        ...endpointWarnings(compatibility),
        "mixed_static_and_runtime",
        "http_edge_partial_coverage",
      ],
      rule: "static∘request",
      compatibility,
    };
  },
};

/**
 * request ∘ static → `graph_connectivity` only.
 *
 * `A --http_call--> B --package_dependency--> C` says A talks to B at runtime and B is
 * built against C. A's request does not reach C, and A's build does not include C.
 */
const REQUEST_THEN_STATIC: RelationCompositionRule = {
  name: "request∘static",
  rationale:
    "a runtime request followed by a build-time inclusion composes into neither — the caller neither builds nor calls the far end",

  matches: (left, right) => REQUEST_RELATION_TYPES.has(left.type) && STATIC_RELATION_TYPES.has(right.type),

  compose: (_left, _right, compatibility) => {
    if (!compatibility.compatible) return incompatible("request∘static", compatibility);
    return {
      allowed: true,
      semantic: "graph_connectivity",
      confidenceMultiplier: round2(0.7 * endpointModifier(compatibility)),
      warnings: [
        ...endpointWarnings(compatibility),
        "mixed_static_and_runtime",
        "http_edge_partial_coverage",
      ],
      rule: "request∘static",
      compatibility,
    };
  },
};

/**
 * request ∘ request → `graph_connectivity`. The most dangerous rule in the phase.
 *
 * The tempting reading is a request flow: A calls B, B calls C, therefore A's request
 * reaches C. That requires a fact NOTHING in the relation graph records — that B's
 * handler for the first route reaches the second call site. Edge 1's target names a
 * route (file, line, label); edge 2's source names a call site (file, line, enclosing
 * symbol). Even when both are in the same file, that is co-location in one module, not
 * control flow: a module can serve `GET /a` and, from an unrelated function, call C.
 *
 * The fact that would license `request_flow` lives inside B's CodeGraph, and this layer
 * consumes verified relations — it does not open code graphs. So it refuses, and says
 * why in the warning rather than silently returning a weaker label.
 *
 * `MULTI_HOP_REQUEST_FLOW_IMPLEMENTED === false` in `types.ts` states the same thing as
 * a constant the acceptance suite asserts against.
 */
const REQUEST_THEN_REQUEST: RelationCompositionRule = {
  name: "request∘request",
  rationale:
    "chaining two HTTP calls needs the first route's handler to reach the second call site — an intra-repository control-flow fact no relation records",

  matches: (left, right) => REQUEST_RELATION_TYPES.has(left.type) && REQUEST_RELATION_TYPES.has(right.type),

  compose: (_left, _right, compatibility) => {
    if (!compatibility.compatible) return incompatible("request∘request", compatibility);
    return {
      allowed: true,
      // NOT `request_flow`, at any endpoint strength. Even a symbol-level match would
      // only say the route and the outbound call sit in one symbol, which is still not
      // "the handler issues this request".
      semantic: "graph_connectivity",
      confidenceMultiplier: round2(0.6 * endpointModifier(compatibility)),
      warnings: [...endpointWarnings(compatibility), "http_edge_partial_coverage"],
      rule: "request∘request",
      compatibility,
    };
  },
};

/**
 * Anything involving a relation type this phase has no semantics for.
 *
 * `rpc_call`, `grpc_call`, `event_relation` and `schema_relation` are modelled but not
 * discovered. A row of one of those types can only come from a build newer than this
 * one; joining it under a guessed meaning would be exactly the failure this layer
 * exists to prevent, so it degrades to connectivity and stays there.
 */
const UNKNOWN_TYPE_COMPOSITION: RelationCompositionRule = {
  name: "unknown∘*",
  rationale: "a relation type this build has no semantics for is joined as connectivity and nothing more",

  matches: () => true,

  compose: (_left, _right, compatibility) => {
    if (!compatibility.compatible) return incompatible("unknown∘*", compatibility);
    return {
      allowed: true,
      semantic: "graph_connectivity",
      confidenceMultiplier: round2(0.5 * endpointModifier(compatibility)),
      warnings: [...endpointWarnings(compatibility)],
      rule: "unknown∘*",
      compatibility,
    };
  },
};

/**
 * Rules in priority order. The first match wins, and the last one matches everything —
 * so there is no unhandled pair and no implicit default hiding in the traversal.
 */
export const COMPOSITION_RULES: readonly RelationCompositionRule[] = [
  STATIC_COMPOSITION,
  STATIC_THEN_REQUEST,
  REQUEST_THEN_STATIC,
  REQUEST_THEN_REQUEST,
  UNKNOWN_TYPE_COMPOSITION,
];

/**
 * Compose one adjacent pair.
 *
 * The only entry point traversal uses. It evaluates endpoint compatibility first,
 * because a rule must never decide a semantic before knowing how firmly the two edges
 * actually meet.
 */
export function composeRelations(
  left: VerifiedCrossRepositoryRelation,
  right: VerifiedCrossRepositoryRelation,
): CompositionResult {
  const compatibility = evaluateEndpointCompatibility(left, right);
  const rule = COMPOSITION_RULES.find((r) => r.matches(left, right)) ?? UNKNOWN_TYPE_COMPOSITION;
  return rule.compose(left, right, compatibility);
}

/**
 * The matrix as data, for the delivery report and for the tests that pin it.
 *
 * Generated by asking the rules rather than by re-listing them, so a rule change shows
 * up in the document and in the assertions at the same time.
 */
export interface CompositionMatrixEntry {
  left: CrossRepositoryRelationType;
  right: CrossRepositoryRelationType;
  rule: string;
  semantic: WorkspacePathSemantic;
  /** Factor for a join where nothing finer than the repository was checkable. */
  baseFactor: number;
  rationale: string;
}

const MATRIX_TYPES: CrossRepositoryRelationType[] = [
  "package_dependency",
  "import_dependency",
  "http_call",
];

/** A minimal relation shell, used only to interrogate the rules. Never stored. */
function probeRelation(
  type: CrossRepositoryRelationType,
  repositoryId: string,
): VerifiedCrossRepositoryRelation {
  const endpoint = { repositoryId, codeGraphId: `cg-${repositoryId}` };
  return {
    relationId: `rel-probe-${type}`,
    workspaceId: "ws-probe",
    type,
    source: { ...endpoint },
    target: { ...endpoint },
    evidence: [],
    confidence: 1,
    signals: [],
    resolver: "probe",
    status: "verified",
    createdAt: 0,
    updatedAt: 0,
    lastVerifiedAt: 0,
  };
}

export function compositionMatrix(): CompositionMatrixEntry[] {
  const out: CompositionMatrixEntry[] = [];
  for (const left of MATRIX_TYPES) {
    for (const right of MATRIX_TYPES) {
      // Both probes share a repository id so the pair is compatible and the rule's own
      // verdict — not an endpoint mismatch — is what the matrix records.
      const l = probeRelation(left, "repo-probe");
      const r = probeRelation(right, "repo-probe");
      const rule = COMPOSITION_RULES.find((x) => x.matches(l, r)) ?? UNKNOWN_TYPE_COMPOSITION;
      const result = rule.compose(l, r, evaluateEndpointCompatibility(l, r));
      out.push({
        left,
        right,
        rule: rule.name,
        semantic: result.semantic,
        baseFactor: result.confidenceMultiplier,
        rationale: rule.rationale,
      });
    }
  }
  return out;
}
