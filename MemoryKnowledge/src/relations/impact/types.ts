/**
 * Cross-repository IMPACT domain model (Phase 2D).
 *
 * Phase 2B answered "are these two repositories related?". Phase 2C answered "when may
 * two relations be joined, and what does the join mean?". This layer answers the one
 * they both deliberately stopped in front of:
 *
 *     given a SPECIFIC change, which other repositories may it propagate to, through
 *     which relation semantics, and on what evidence?
 *
 * The distinction the whole layer is built around, and the reason it is a separate
 * module rather than a flag on the path finder:
 *
 *     GraphPath      the edges are connected                          Phase 2C
 *     SemanticPath   ...and a composition rule licensed the join      Phase 2C
 *     ImpactResult   ...and a TYPED change can travel that join       ← here
 *
 *     reachable  ≠  affected
 *
 * Three things follow from that inequality, and they are enforced by the types below
 * rather than left to the engine's good behaviour:
 *
 *   1. A change has a TYPE. "Something in repository B changed" is not an input this
 *      layer accepts, because the only thing that could be done with it is to walk every
 *      edge — which is reachability.
 *   2. Impact travels AGAINST the stored relation arrow, and the arrow is not reused:
 *      `VerifiedWorkspacePath.edges` is ordered depender → provider, and propagation runs
 *      the other way. See `PHASE_2D_STAGE_A_AUDIT.md` §2.
 *   3. A change is answered at its own granularity by the finest edge that can name it.
 *      A package edge does not get to answer a symbol question. See the audit §4.
 *
 * Nothing here consults an LLM. An impact's meaning, its confidence and its explanation
 * are deterministic functions of the change, the edge evidence and the rule that matched,
 * reproducible by hand from the propagation matrix in `propagation-rules.ts`.
 *
 * And nothing here can say a change is SAFE. There is no `safe` field, no `unaffected`
 * list and no `impacted: false` — see `ImpactCoverageMetadata`.
 */

import type {
  CrossRepositoryRelationType,
  RelationEvidence,
  VerifiedCrossRepositoryRelation,
} from "../types.js";
import type { RelationCoverageLevel } from "../path/types.js";

// ═══════════════════════════════════════════════════════════════════════
//  What changed
// ═══════════════════════════════════════════════════════════════════════

/**
 * The kinds of change the model can express.
 *
 * The union is the FULL vocabulary, not the implemented subset — the same pattern as
 * `CROSS_REPOSITORY_RELATION_TYPES`, so a value written by a later phase still parses.
 * `PHASE_2D_CHANGE_TYPES` below is what this build actually propagates and what the API
 * accepts.
 *
 * Each name states a change to an OBSERVABLE surface. That is the whole selection rule:
 * a change type earns its place only if some evidence kind in Phase 2B can name the thing
 * it talks about. `repository_changed` is in the union to be rejected by name rather than
 * silently coerced into something narrower.
 */
export const CHANGE_TYPES = [
  /** An exported symbol no longer exists. The most precisely answerable change there is. */
  "symbol_removed",
  /** An exported symbol still exists and its signature is different. */
  "symbol_signature_changed",
  /** A published package's public API changed, without naming which symbol. */
  "package_api_changed",
  /** A published package's version changed. Modelled, NOT implemented — see below. */
  "package_version_changed",
  /** A served route no longer exists at that method and path. */
  "http_endpoint_removed",
  /** A served route still exists and its behaviour or shape changed. */
  "http_endpoint_changed",
  /** A served route's request/response contract changed. Degrades — no schema evidence. */
  "http_contract_changed",
  /** A file's contents changed. Cross-repository only where an edge names that file. */
  "file_changed",
  /** Untyped. Modelled so it parses, rejected so it cannot become a graph walk. */
  "repository_changed",
] as const;

export type ChangeType = (typeof CHANGE_TYPES)[number];

export function isChangeType(v: unknown): v is ChangeType {
  return typeof v === "string" && (CHANGE_TYPES as readonly string[]).includes(v);
}

/**
 * The change types this build propagates.
 *
 * Two are deliberately excluded, and the exclusions are the interesting part:
 *
 * `package_version_changed` — the evidence carries the consumer's declared `version_range`
 *     and the provider's `package_version`, but nothing in this system evaluates semver
 *     satisfaction. Phase 2C already warns `package_version_not_verified` on every package
 *     edge for exactly this reason. Propagating a version change would mean answering
 *     "does A's range admit B's new version?" by guessing.
 *
 * `repository_changed` — this is the untyped input the phase exists to refuse. The only
 *     implementation is "walk every edge out of B", which is reachability. Rejected at the
 *     API boundary with a message naming the implemented set, so a caller learns what to
 *     send instead of receiving a plausible wrong answer.
 */
export const PHASE_2D_CHANGE_TYPES = [
  "symbol_removed",
  "symbol_signature_changed",
  "package_api_changed",
  "http_endpoint_removed",
  "http_endpoint_changed",
  "http_contract_changed",
  "file_changed",
] as const satisfies readonly ChangeType[];

export type ImplementedChangeType = (typeof PHASE_2D_CHANGE_TYPES)[number];

export function isImplementedChangeType(v: unknown): v is ImplementedChangeType {
  return typeof v === "string" && (PHASE_2D_CHANGE_TYPES as readonly string[]).includes(v);
}

/**
 * What the caller says changed.
 *
 * Every optional field is optional because some change types do not use it — NOT because
 * it may be omitted for the type that does. `validateChangeDescriptor` enforces the
 * per-type requirements, and it is the only way a descriptor reaches the engine.
 *
 * `description` is free text for a human reading the result. It is never parsed, never
 * matched against evidence, and never contributes to a propagation decision. A change
 * that can only be expressed in prose is a change this layer cannot analyse, and saying
 * so is better than pattern-matching English.
 */
export interface ChangeDescriptor {
  workspaceId: string;

  /** The repository the change happened IN. Impact travels outward from here. */
  repositoryId: string;

  changeType: ImplementedChangeType;

  /** Exported symbol name, e.g. `verify`. Required for symbol-scoped changes. */
  symbol?: string;
  /** Fully-qualified form when the caller has it, e.g. `auth/index.ts::verify`. */
  qualifiedName?: string;

  /** Repository-relative path. Required for `file_changed`. */
  file?: string;

  /** Upper-cased by validation, e.g. `GET`. Required with `httpPath`. */
  httpMethod?: string;
  /** Route path as served, e.g. `/users/:id`. Required for route-scoped changes. */
  httpPath?: string;

  /** npm package name. Optional for `package_api_changed` — see the validator. */
  packageName?: string;

  /** Human-facing only. Never parsed. */
  description?: string;
}

// ═══════════════════════════════════════════════════════════════════════
//  Validation
// ═══════════════════════════════════════════════════════════════════════

export interface ChangeDescriptorProblem {
  field: string;
  message: string;
}

export type ChangeDescriptorValidation =
  | { ok: true; change: ChangeDescriptor }
  | { ok: false; problems: ChangeDescriptorProblem[] };

/** Which fields each implemented change type REQUIRES. The audit §4 match column. */
const REQUIRED_FIELDS: Record<ImplementedChangeType, readonly (keyof ChangeDescriptor)[]> = {
  symbol_removed: ["symbol"],
  symbol_signature_changed: ["symbol"],
  // Not `packageName`: a repository publishes exactly one package name in this build, and
  // the provider-side evidence already carries it. Supplying it narrows the match; omitting
  // it means "whatever package this repository publishes".
  package_api_changed: [],
  http_endpoint_removed: ["httpMethod", "httpPath"],
  http_endpoint_changed: ["httpMethod", "httpPath"],
  http_contract_changed: ["httpMethod", "httpPath"],
  file_changed: ["file"],
};

/** Fields that are MEANINGLESS for a type. Present ones are rejected, not ignored. */
const FORBIDDEN_FIELDS: Record<ImplementedChangeType, readonly (keyof ChangeDescriptor)[]> = {
  symbol_removed: ["httpMethod", "httpPath"],
  symbol_signature_changed: ["httpMethod", "httpPath"],
  package_api_changed: ["httpMethod", "httpPath", "symbol"],
  http_endpoint_removed: ["symbol", "packageName"],
  http_endpoint_changed: ["symbol", "packageName"],
  http_contract_changed: ["symbol", "packageName"],
  file_changed: ["httpMethod", "httpPath", "packageName"],
};

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/**
 * Turn an untrusted request body into a `ChangeDescriptor`, or say exactly what is wrong.
 *
 * Rejecting a *forbidden* field rather than dropping it is deliberate. A caller who sends
 * `{changeType: "http_endpoint_removed", symbol: "verify", httpMethod: "GET", httpPath: "/u"}`
 * has a bug or a wrong mental model; silently ignoring `symbol` would answer a question
 * they did not ask and looks correct until it matters.
 */
export function validateChangeDescriptor(input: {
  workspaceId?: unknown;
  repositoryId?: unknown;
  changeType?: unknown;
  symbol?: unknown;
  qualifiedName?: unknown;
  file?: unknown;
  httpMethod?: unknown;
  httpPath?: unknown;
  packageName?: unknown;
  description?: unknown;
}): ChangeDescriptorValidation {
  const problems: ChangeDescriptorProblem[] = [];
  const str = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;

  const workspaceId = str(input.workspaceId);
  if (!workspaceId) problems.push({ field: "workspace_id", message: "workspace_id is required" });

  const repositoryId = str(input.repositoryId);
  if (!repositoryId) problems.push({ field: "repository_id", message: "repository_id is required" });

  const rawType = input.changeType;
  if (!isImplementedChangeType(rawType)) {
    problems.push({
      field: "change_type",
      message: isChangeType(rawType)
        ? `change_type "${rawType}" is modelled but not implemented in Phase 2D. ` +
          `Supported: ${PHASE_2D_CHANGE_TYPES.join(", ")}`
        : `unknown change_type. Supported: ${PHASE_2D_CHANGE_TYPES.join(", ")}`,
    });
    return { ok: false, problems };
  }
  const changeType = rawType;

  const fields = {
    symbol: str(input.symbol),
    qualifiedName: str(input.qualifiedName),
    file: str(input.file),
    httpMethod: str(input.httpMethod)?.toUpperCase(),
    httpPath: str(input.httpPath),
    packageName: str(input.packageName),
    description: str(input.description),
  };

  for (const field of REQUIRED_FIELDS[changeType]) {
    if (fields[field as keyof typeof fields] === undefined) {
      problems.push({
        field: snakeCase(field),
        message: `${snakeCase(field)} is required for change_type "${changeType}"`,
      });
    }
  }

  for (const field of FORBIDDEN_FIELDS[changeType]) {
    if (fields[field as keyof typeof fields] !== undefined) {
      problems.push({
        field: snakeCase(field),
        message: `${snakeCase(field)} has no meaning for change_type "${changeType}" and must be omitted`,
      });
    }
  }

  if (fields.httpMethod !== undefined && !HTTP_METHODS.has(fields.httpMethod)) {
    problems.push({
      field: "http_method",
      message: `unknown http_method "${fields.httpMethod}". Supported: ${[...HTTP_METHODS].join(", ")}`,
    });
  }
  if (fields.httpPath !== undefined && !fields.httpPath.startsWith("/")) {
    problems.push({ field: "http_path", message: 'http_path must start with "/"' });
  }

  if (problems.length > 0 || !workspaceId || !repositoryId) {
    return { ok: false, problems };
  }

  return {
    ok: true,
    change: {
      workspaceId,
      repositoryId,
      changeType,
      ...(fields.symbol !== undefined ? { symbol: fields.symbol } : {}),
      ...(fields.qualifiedName !== undefined ? { qualifiedName: fields.qualifiedName } : {}),
      ...(fields.file !== undefined ? { file: fields.file } : {}),
      ...(fields.httpMethod !== undefined ? { httpMethod: fields.httpMethod } : {}),
      ...(fields.httpPath !== undefined ? { httpPath: fields.httpPath } : {}),
      ...(fields.packageName !== undefined ? { packageName: fields.packageName } : {}),
      ...(fields.description !== undefined ? { description: fields.description } : {}),
    },
  };
}

function snakeCase(field: string | number | symbol): string {
  return String(field).replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

// ═══════════════════════════════════════════════════════════════════════
//  What impact is
// ═══════════════════════════════════════════════════════════════════════

/**
 * How the impact reached this repository. **Propagation status, not severity.**
 *
 * Nothing here says how bad the impact is — this layer has no way to know that and no
 * business guessing. A `direct` impact on a test fixture and a `direct` impact on a
 * payment path are the same word. Severity would need a notion of what the code is for,
 * which is not in the graph.
 *
 * `direct`
 *     One hop, and the edge's own evidence NAMES the thing that changed: the imported
 *     symbol is the removed symbol, the served route is the removed route, the declared
 *     package is the changed package.
 *
 * `transitive`
 *     Two or more hops, every hop static, the composed chain is `static_dependency` under
 *     Phase 2C's matrix, and hop 1 was `direct`. It claims that the target's build closure
 *     contains the changed code — not that the target uses it.
 *
 * `potential`
 *     One hop, and the edge is real but CANNOT name what changed: an import that resolved
 *     to no symbol, a contract change with no schema evidence, a file edit on a file some
 *     edge happens to name. A `potential` never licenses a further hop.
 */
export const IMPACT_LEVELS = ["direct", "transitive", "potential"] as const;

export type ImpactLevel = (typeof IMPACT_LEVELS)[number];

export function isImpactLevel(v: unknown): v is ImpactLevel {
  return typeof v === "string" && (IMPACT_LEVELS as readonly string[]).includes(v);
}

/** One end of a propagation step. As specific as the edge's evidence allowed. */
export interface ImpactedEndpoint {
  repositoryId: string;
  repositoryName?: string;
  codeGraphId?: string;

  symbol?: string;
  qualifiedName?: string;

  file?: string;
  line?: number;
}

/**
 * How specific this step's claim is. Mirrors `WorkspacePathGranularity` on purpose:
 * a consumer that already branches on a path's granularity can branch on this the same way.
 *
 * `symbol` is reachable only at hop 1 through a symbol-resolved `import_dependency` or an
 * `http_call` route match. Every step of a transitive chain after the first is
 * `repository`, without exception.
 */
export type ImpactGranularity = "repository" | "file" | "symbol";

/**
 * One hop of propagation, from the changed side toward the affected side.
 *
 * `from` / `to` are in PROPAGATION order, which is the reverse of the stored relation's
 * direction. `relationId` names the relation traversed; reading its `source` / `target`
 * will show the opposite arrow, and that is correct rather than a bug — see the audit §2.
 */
export interface ImpactStep {
  /** The changed / upstream side of this hop. Corresponds to the relation's TARGET. */
  from: ImpactedEndpoint;
  /** The affected / downstream side. Corresponds to the relation's SOURCE. */
  to: ImpactedEndpoint;

  relationId: string;
  relationType: CrossRepositoryRelationType;
  /** Every relation in this (source, target, type) group. Nothing is hidden. */
  relationIds: string[];

  /** The rule that licensed this hop, e.g. `import::symbol_removed`. */
  propagationRule: string;
  /** Deterministic sentence naming the fields that were compared and matched. */
  matchReason: string;

  /** Verbatim Phase 2B evidence from the traversed relation. Never summarised. */
  evidence: RelationEvidence[];

  /** The traversed relation's own confidence. The upper bound this hop contributes. */
  relationConfidence: number;
  /** Confidence of the impact AS OF this hop. Never rises along a chain. */
  confidence: number;

  granularity: ImpactGranularity;
  hop: number;
}

/**
 * How an impact confidence was arrived at, in pieces a reader can multiply by hand.
 *
 * Same discipline as `WorkspacePathConfidenceBasis`, with the two factors a path never
 * needed: how exactly the change was named, and how far it travelled.
 *
 *     confidence = min(edge) × rule × specificity × hopPenalty^(hops-1)
 */
export interface ImpactConfidenceBasis {
  minEdgeConfidence: number;
  ruleConfidence: number;
  changeSpecificity: number;
  hopPenalty: number;
  hops: number;
  /** Literal formula with the numbers substituted. */
  formula: string;
}

/** Warnings an impact may carry. A closed set, so a consumer can branch on them. */
export const IMPACT_WARNINGS = [
  /** The claim holds between REPOSITORIES. It does not name a symbol in the target. */
  "repository_granularity",
  /** The edge names the package but not which of its symbols the target uses. */
  "used_surface_unknown",
  /** The import resolved to no symbol (default / namespace / side-effect import). */
  "import_symbol_unresolved",
  /** No schema evidence exists, so contract compatibility was not evaluated. */
  "contract_not_evaluated",
  /** A file edit was matched; whether the exported contract moved is unknown. */
  "file_change_contract_unknown",
  /** Transitive: the target's build closure contains the change; its USE is unproven. */
  "transitive_use_unproven",
  /** Route recall is 0.338 and `http_call` has no live external validation. */
  "http_edge_partial_coverage",
  /** A package edge asserts a NAME-level dependency, not a satisfied version range. */
  "package_version_not_verified",
] as const;

export type ImpactWarning = (typeof IMPACT_WARNINGS)[number];

/**
 * One repository the change may propagate to, with the derivation attached.
 *
 * Derived per query and never stored — same as a path, for the same reason: a stored
 * impact would be stale the moment a rebuild changed a relation under it. See
 * `impact-engine.ts`.
 */
export interface ImpactResult {
  /**
   * Deterministic, built from the change identity plus the LOGICAL step chain
   * (`repoA>repoB:type`), so it survives the relation-id churn a CodeGraph recreation
   * causes (Phase 2B.5 P2 #5) and changes when a propagation rule is revised.
   */
  impactId: string;

  workspaceId: string;

  change: ChangeDescriptor;

  /** The repository that may be affected. */
  impactedRepositoryId: string;
  impactedRepositoryName?: string;

  level: ImpactLevel;
  granularity: ImpactGranularity;

  /** Ordered from the changed repository outward. Length === `hops`. */
  steps: ImpactStep[];
  hops: number;

  confidence: number;
  confidenceBasis: ImpactConfidenceBasis;

  /** Total evidence entries across every step. Zero is impossible by construction. */
  evidenceCount: number;

  /**
   * ALWAYS true. Present on every result, not only empty ones: an impact that WAS found
   * still comes from a partial graph, and may not be the only one that really exists.
   */
  incompleteStaticGraph: true;

  warnings: ImpactWarning[];

  /** Deterministic, template-built. Never LLM-authored. One sentence per step plus a conclusion. */
  explanation: string[];
}

/**
 * A propagation the rules proposed but the evidence did not license.
 *
 * Kept out of the results and reported separately, so "we considered this and declined"
 * is visible rather than indistinguishable from "we never looked". This is where the
 * audit's forbidden rows show up at runtime.
 */
export interface ImpactRejection {
  repositoryId: string;
  relationId: string;
  relationType: CrossRepositoryRelationType;
  reason: ImpactRejectionReason;
  detail: string;
}

export type ImpactRejectionReason =
  /** The change is finer than anything this edge can name. The audit §4 core rule. */
  | "edge_cannot_name_change"
  /** The edge names a symbol / route / package, and it is not the one that changed. */
  | "names_a_different_thing"
  /** Propagation in this direction is not supported for this relation type. */
  | "direction_not_supported"
  /** A further hop was refused because the previous hop was not `direct`. */
  | "indirect_hop_not_licensed"
  /** A further hop was refused because the chain would mix static and runtime edges. */
  | "mixed_semantic_chain"
  /** The chain would revisit a repository. */
  | "cycle";

// ═══════════════════════════════════════════════════════════════════════
//  What the answer does NOT cover
// ═══════════════════════════════════════════════════════════════════════

/**
 * Returned with EVERY impact response, found or not.
 *
 * Note what this interface does not have: no `safe`, no `unaffected`, no
 * `impacted: false`. A false *safe* is the worst error this layer can make — a person
 * reads it and ships — and the cheapest way to guarantee it never happens is to give the
 * schema nowhere to put it. The only outcomes are `found: true` and `found: false`, and
 * `noImpactMeaning` is what `found: false` means.
 */
export interface ImpactCoverageMetadata {
  incompleteStaticGraph: true;

  relationCoverage: Record<CrossRepositoryRelationType, RelationCoverageLevel>;

  /** Machine-readable statement of what an empty result means. Never omitted. */
  noImpactMeaning: string;

  /** What this analysis is not. Static, not runtime; candidate, not proof. */
  analysisLimits: string[];

  /** Known limits behind the coverage levels, each traceable to a recorded defect. */
  notes: string[];
}

// ═══════════════════════════════════════════════════════════════════════
//  The rule interface
// ═══════════════════════════════════════════════════════════════════════

/** What a rule concluded about one (change, relation) pair. */
export type ImpactPropagationOutcome =
  | {
      kind: "propagate";
      /** `direct` or `potential`. A rule never returns `transitive` — the engine derives that. */
      level: Exclude<ImpactLevel, "transitive">;
      granularity: ImpactGranularity;
      /** Deterministic sentence naming the compared fields. Becomes `ImpactStep.matchReason`. */
      matchReason: string;
      /** Per-rule constant, ≤ 1. Declared, not tuned. */
      ruleConfidence: number;
      /** How exactly the change was named. Declared constant per match quality. */
      changeSpecificity: number;
      warnings: ImpactWarning[];
      /** Sentence fragment for the explanation, e.g. `imports verify from auth-sdk`. */
      explain: string;
    }
  | { kind: "reject"; reason: ImpactRejectionReason; detail: string };

/**
 * One propagation rule, for one relation type.
 *
 * `supports()` is where the audit's forbidden rows live: a rule that cannot name the kind
 * of thing that changed must answer `false` there, so the engine never even asks it to
 * evaluate. That split is what keeps the "coarser edge answers a finer question" mistake
 * structurally impossible rather than merely avoided.
 *
 * There is no switch on `changeType` in the engine. It asks every registered rule whether
 * it supports the pair, and evaluates the ones that say yes.
 */
export interface ImpactPropagationRule {
  /** Stable id, e.g. `import-impact-rule`. Appears in `ImpactStep.propagationRule`. */
  readonly name: string;
  /** The relation type this rule reasons about. One rule class per type. */
  readonly relationType: CrossRepositoryRelationType;

  supports(change: ChangeDescriptor, relation: VerifiedCrossRepositoryRelation): boolean;

  evaluate(
    change: ChangeDescriptor,
    relation: VerifiedCrossRepositoryRelation,
  ): ImpactPropagationOutcome;
}
