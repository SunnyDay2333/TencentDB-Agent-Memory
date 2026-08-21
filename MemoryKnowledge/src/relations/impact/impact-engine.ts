/**
 * The impact propagation engine.
 *
 * Takes a typed change and a set of verified relations, and returns the repositories the
 * change may propagate to, each with the derivation attached.
 *
 * Three structural decisions, each of which is the answer to a way this could have gone
 * wrong:
 *
 * **1. The adjacency is built reversed, here, and never read off a Phase 2C path.**
 * `VerifiedWorkspacePath.edges` is ordered depender → provider; impact runs the other way.
 * Reusing that order would have produced an engine that propagates changes *downstream*,
 * which is exactly backwards and would still have looked plausible in a demo. What is
 * reused from Phase 2C is the composition verdict (§5 below) and the evidence — never the
 * direction. See `PHASE_2D_STAGE_A_AUDIT.md` §2.
 *
 * **2. The frontier is seeded by RULE MATCHES, not by graph neighbours.** A breadth-first
 * walk from the changed repository would reach everything connected to it; that is
 * reachability, and reachability is not impact. Hop 1 admits a repository only if some
 * rule matched the change against that edge's own evidence.
 *
 * **3. A `potential` hop never licenses a further hop.** `potential` means "this edge is
 * real but cannot name what changed". Chaining an unnamed thing to another unnamed thing
 * is how a two-hop query returns the whole workspace. Transitive propagation requires the
 * first hop to have been `direct`.
 *
 * Everything is derived per query. There is no impact table, for the same reason there is
 * no path table: a stored impact is stale the moment a rebuild changes a relation beneath
 * it, and the invalidation problem is worse than the recomputation it saves.
 */

import type { CrossRepositoryRelationType, VerifiedCrossRepositoryRelation } from "../types.js";
import { STATIC_RELATION_TYPES } from "../path/composition.js";
import type {
  ChangeDescriptor,
  ImpactConfidenceBasis,
  ImpactGranularity,
  ImpactLevel,
  ImpactPropagationRule,
  ImpactRejection,
  ImpactResult,
  ImpactStep,
  ImpactWarning,
  ImpactedEndpoint,
} from "./types.js";
import {
  HOP_PENALTY,
  coarsestGranularity,
  defaultImpactRules,
} from "./propagation-rules.js";
import { impactId } from "./impact-id.js";

// ═══════════════════════════════════════════════════════════════════════
//  Bounds
// ═══════════════════════════════════════════════════════════════════════

/**
 * Every bound has a default a caller may lower and a hard maximum it can never raise.
 *
 * Deliberately tighter than `PATH_BOUNDS` in two places. `defaultMaxHops` is 3 as the
 * brief requires, but `hardMaxHops` is 5 and confidence at 5 hops is `0.6^4 ≈ 0.13` — low
 * enough that the number itself argues against reading much into it. And `defaultMaxResults`
 * is 50 rather than the path layer's 25 because an impact query is usually a fan-out from
 * one changed repository, where truncating early hides the answer rather than trimming it.
 */
export const IMPACT_BOUNDS = {
  defaultMaxHops: 3,
  hardMaxHops: 5,
  defaultMaxResults: 50,
  hardMaxResults: 500,
  /** One expansion = one (rule, relation) pair evaluated, whether or not it propagated. */
  defaultMaxExpansions: 20_000,
  hardMaxExpansions: 100_000,
  defaultTimeoutMs: 1_500,
  hardTimeoutMs: 5_000,
} as const;

export interface ImpactQueryOptions {
  maxHops?: number;
  maxResults?: number;
  maxExpansions?: number;
  timeoutMs?: number;
  /** Drop results below this confidence. Prunes during traversal, not after. */
  minConfidence?: number;
  /** Restrict which relation types may carry the change. */
  relationTypes?: CrossRepositoryRelationType[];
  /** Restrict which levels are returned. Pruning happens after derivation, never before. */
  levels?: ImpactLevel[];
  /** Operator affordance. Never forwarded from an Agent tool. */
  debug?: boolean;
}

export interface ImpactTraversalStats {
  relations_considered: number;
  rules_evaluated: number;
  edges_expanded: number;
  impacts_found: number;
  rejections: number;
  max_hop_reached: number;
  bounded_out: boolean;
  timeout: boolean;
  expansions_truncated: boolean;
  results_truncated: boolean;
  total_latency_ms: number;
}

export interface ImpactAnalysisOutcome {
  found: boolean;
  impacts: ImpactResult[];
  /** Propagations the rules considered and declined. Populated only when `debug`. */
  rejections: ImpactRejection[];
  stats: ImpactTraversalStats;
}

// ═══════════════════════════════════════════════════════════════════════
//  Reverse adjacency
// ═══════════════════════════════════════════════════════════════════════

/**
 * One propagation edge: a group of relations that all say the same thing, indexed by the
 * repository a change would travel FROM.
 *
 * Grouped by (relation source, relation target, type) for the same reason Phase 2C groups
 * path edges: seven import statements in seven files of A, all naming B's package, are one
 * fact at the granularity an impact speaks at. But — and this is the difference from the
 * path layer — symbol-resolved `import_dependency` relations are NOT collapsed together,
 * because their whole value is that they name *different symbols*. Collapsing them would
 * throw away the one thing that makes `symbol_removed` answerable.
 */
interface PropagationEdge {
  /** Where the change comes from: the relation's TARGET repository. */
  fromRepositoryId: string;
  /** Where it may propagate to: the relation's SOURCE repository. */
  toRepositoryId: string;
  type: CrossRepositoryRelationType;
  /** Representative relation — highest confidence, ties broken by id. */
  relation: VerifiedCrossRepositoryRelation;
  /** Every relation in this group, representative first. */
  relationIds: string[];
}

/**
 * Build the reversed adjacency, keyed by the repository a change would travel FROM.
 *
 * The key is `relation.target.repositoryId`. That single choice is what makes this an
 * impact engine: the stored arrow says "A depends on B", and the index says "a change in B
 * may reach A".
 */
export function buildPropagationAdjacency(
  relations: VerifiedCrossRepositoryRelation[],
): Map<string, PropagationEdge[]> {
  const groups = new Map<string, PropagationEdge>();

  for (const relation of relations) {
    if (relation.status !== "verified") continue;
    if (relation.source.repositoryId === relation.target.repositoryId) continue;

    // Symbol-resolved imports are kept apart by symbol: the whole point of that edge is
    // that it names one export, and merging two of them loses which is which.
    const discriminator =
      relation.type === "import_dependency" && relation.target.symbol !== undefined
        ? `symbol:${relation.target.qualifiedName ?? relation.target.symbol}`
        : relation.type === "http_call"
          ? `route:${relation.target.qualifiedName ?? relation.target.symbol ?? ""}`
          : "group";

    const key = `${relation.target.repositoryId}<-${relation.source.repositoryId}:${relation.type}:${discriminator}`;
    const existing = groups.get(key);

    if (!existing) {
      groups.set(key, {
        fromRepositoryId: relation.target.repositoryId,
        toRepositoryId: relation.source.repositoryId,
        type: relation.type,
        relation,
        relationIds: [relation.relationId],
      });
      continue;
    }

    existing.relationIds.push(relation.relationId);
    // Deterministic representative: highest confidence, ties broken by relation id.
    const better =
      relation.confidence > existing.relation.confidence ||
      (relation.confidence === existing.relation.confidence &&
        relation.relationId < existing.relation.relationId);
    if (better) existing.relation = relation;
  }

  const bySource = new Map<string, PropagationEdge[]>();
  for (const edge of groups.values()) {
    edge.relationIds.sort();
    // Representative first, then the rest — mirrors `WorkspacePathEdge.relationIds`.
    edge.relationIds = [
      edge.relation.relationId,
      ...edge.relationIds.filter((id) => id !== edge.relation.relationId),
    ];
    const list = bySource.get(edge.fromRepositoryId);
    if (list) list.push(edge);
    else bySource.set(edge.fromRepositoryId, [edge]);
  }

  // Stable ordering so identical inputs produce identical outputs.
  for (const list of bySource.values()) {
    list.sort((a, b) => a.relation.relationId.localeCompare(b.relation.relationId));
  }
  return bySource;
}

// ═══════════════════════════════════════════════════════════════════════
//  Engine
// ═══════════════════════════════════════════════════════════════════════

interface Frontier {
  repositoryId: string;
  /** The steps taken to get here, in propagation order. */
  steps: ImpactStep[];
  /** Repositories already on this chain. Cycle guard. */
  visited: Set<string>;
  /** Whether hop 1 was `direct`. A chain seeded by `potential` may not extend. */
  seededDirect: boolean;
  /**
   * Whether EVERY hop so far was static.
   *
   * Checking only the incoming edge is not enough, and the difference is the whole
   * `shop-web --package--> cart-sdk --http--> pricing-service` case: hop 2's edge is a
   * perfectly static package dependency, so an incoming-edge-only guard lets the chain
   * extend and reports shop-web. But hop 1 was an `http_call`, so the chain is already
   * `static ∘ request`, which composes to `graph_connectivity` and licenses nothing.
   */
  chainAllStatic: boolean;
  minEdgeConfidence: number;
  ruleConfidence: number;
  changeSpecificity: number;
  granularities: ImpactGranularity[];
  warnings: Set<ImpactWarning>;
  explain: string[];
}

export interface ImpactEngineOptions {
  rules?: ImpactPropagationRule[];
  repositoryNames?: Map<string, string>;
  now?: () => number;
}

export class ImpactPropagationEngine {
  private readonly rules: ImpactPropagationRule[];
  private readonly names: Map<string, string>;
  private readonly now: () => number;

  constructor(opts: ImpactEngineOptions = {}) {
    this.rules = opts.rules ?? defaultImpactRules();
    this.names = opts.repositoryNames ?? new Map();
    this.now = opts.now ?? (() => Date.now());
  }

  analyze(
    change: ChangeDescriptor,
    relations: VerifiedCrossRepositoryRelation[],
    options: ImpactQueryOptions = {},
  ): ImpactAnalysisOutcome {
    const started = this.now();
    const maxHops = clamp(options.maxHops, IMPACT_BOUNDS.defaultMaxHops, IMPACT_BOUNDS.hardMaxHops);
    const maxResults = clamp(
      options.maxResults,
      IMPACT_BOUNDS.defaultMaxResults,
      IMPACT_BOUNDS.hardMaxResults,
    );
    const maxExpansions = clamp(
      options.maxExpansions,
      IMPACT_BOUNDS.defaultMaxExpansions,
      IMPACT_BOUNDS.hardMaxExpansions,
    );
    const timeoutMs = clamp(
      options.timeoutMs,
      IMPACT_BOUNDS.defaultTimeoutMs,
      IMPACT_BOUNDS.hardTimeoutMs,
    );
    const typeFilter = options.relationTypes ? new Set(options.relationTypes) : null;

    const usable = typeFilter ? relations.filter((r) => typeFilter.has(r.type)) : relations;
    const adjacency = buildPropagationAdjacency(usable);

    const stats = {
      relations_considered: usable.length,
      rules_evaluated: 0,
      edges_expanded: 0,
      rejections: 0,
      max_hop_reached: 0,
      timeout: false,
      expansions_truncated: false,
      results_truncated: false,
    };
    const rejections: ImpactRejection[] = [];

    /** Best result per impacted repository. An impact is about a repository, not a route. */
    const best = new Map<string, ImpactResult>();

    let queue: Frontier[] = [
      {
        repositoryId: change.repositoryId,
        steps: [],
        visited: new Set([change.repositoryId]),
        seededDirect: false,
        chainAllStatic: true,
        minEdgeConfidence: 1,
        ruleConfidence: 1,
        changeSpecificity: 1,
        granularities: [],
        warnings: new Set(),
        explain: [],
      },
    ];

    while (queue.length > 0) {
      const next: Frontier[] = [];

      for (const frontier of queue) {
        if (frontier.steps.length >= maxHops) continue;
        if (this.now() - started > timeoutMs) {
          stats.timeout = true;
          break;
        }
        if (stats.edges_expanded >= maxExpansions) {
          stats.expansions_truncated = true;
          break;
        }

        // A chain may only be extended past hop 1 when hop 1 was `direct`. See §3 of the
        // file comment: this is the gate that separates transitive impact from BFS.
        if (frontier.steps.length > 0 && !frontier.seededDirect) continue;

        for (const edge of adjacency.get(frontier.repositoryId) ?? []) {
          stats.edges_expanded += 1;

          if (frontier.visited.has(edge.toRepositoryId)) {
            stats.rejections += 1;
            if (options.debug) {
              rejections.push({
                repositoryId: edge.toRepositoryId,
                relationId: edge.relation.relationId,
                relationType: edge.type,
                reason: "cycle",
                detail: `${edge.toRepositoryId} is already on this propagation chain`,
              });
            }
            continue;
          }

          const outcome = this.evaluateEdge(change, edge, frontier, stats);
          if (outcome === null) continue;
          if (outcome.kind === "reject") {
            stats.rejections += 1;
            if (options.debug) {
              rejections.push({
                repositoryId: edge.toRepositoryId,
                relationId: edge.relation.relationId,
                relationType: edge.type,
                reason: outcome.reason,
                detail: outcome.detail,
              });
            }
            continue;
          }

          const { frontier: extended, result } = outcome;
          stats.max_hop_reached = Math.max(stats.max_hop_reached, extended.steps.length);

          if (
            options.minConfidence === undefined ||
            result.confidence >= options.minConfidence
          ) {
            const incumbent = best.get(result.impactedRepositoryId);
            if (!incumbent || betterThan(result, incumbent)) {
              best.set(result.impactedRepositoryId, result);
            }
          }

          next.push(extended);
        }
      }

      if (stats.timeout || stats.expansions_truncated) break;
      queue = next;
    }

    let impacts = [...best.values()];
    if (options.levels && options.levels.length > 0) {
      const wanted = new Set(options.levels);
      impacts = impacts.filter((i) => wanted.has(i.level));
    }
    impacts.sort(compareImpacts);
    if (impacts.length > maxResults) {
      impacts = impacts.slice(0, maxResults);
      stats.results_truncated = true;
    }

    return {
      found: impacts.length > 0,
      impacts,
      rejections,
      stats: {
        ...stats,
        impacts_found: impacts.length,
        bounded_out: stats.timeout || stats.expansions_truncated || stats.results_truncated,
        total_latency_ms: this.now() - started,
      },
    };
  }

  /**
   * Ask every rule that supports this pair, and fold the winner into a new frontier.
   *
   * Returns `null` when no rule supports the pair at all — which is the audit's forbidden
   * rows firing. That is not a rejection to report: the engine was never entitled to ask,
   * so there is nothing to explain.
   */
  private evaluateEdge(
    change: ChangeDescriptor,
    edge: PropagationEdge,
    frontier: Frontier,
    stats: { rules_evaluated: number },
  ):
    | null
    | { kind: "reject"; reason: ImpactRejection["reason"]; detail: string }
    | { kind: "ok"; frontier: Frontier; result: ImpactResult } {
    const hop = frontier.steps.length + 1;

    // ── Hops beyond the first: the chain must stay static ──
    // A mixed static/runtime chain composes to `graph_connectivity` under Phase 2C's
    // matrix, and connectivity licenses nothing. `MULTI_HOP_REQUEST_FLOW_IMPLEMENTED` is
    // false for the same reason: no relation records whether a route handler reaches the
    // next call site.
    if (hop > 1 && !STATIC_RELATION_TYPES.has(edge.type)) {
      return {
        kind: "reject",
        reason: "mixed_semantic_chain",
        detail:
          `extending a ${hop - 1}-hop chain through a ${edge.type} edge would mix static and ` +
          `runtime relations, which composes to graph_connectivity and licenses no impact`,
      };
    }
    if (hop > 1 && !frontier.chainAllStatic) {
      return {
        kind: "reject",
        reason: "mixed_semantic_chain",
        detail:
          `this chain already crossed a runtime edge, so extending it — even through a ` +
          `static ${edge.type} edge — composes to graph_connectivity and licenses no impact`,
      };
    }

    // ── What is still travelling at THIS hop ──
    // At hop 1 it is the change the caller described. Past hop 1 it is not: nothing in this
    // system knows whether the intermediate repository's own surface changed as a result.
    // What survives is npm's own guarantee — the downstream build closure contains the
    // changed code — which is a PACKAGE-scoped claim about the intermediate repository.
    // So the change is re-expressed, deliberately coarser, and the symbol / route / file
    // that made hop 1 precise is dropped rather than carried forward as if it still
    // applied. Carrying it would claim that the intermediate repository re-exports the
    // changed symbol, which no evidence here establishes. See the audit §5.
    const travelling = hop === 1 ? change : derivedChange(change, frontier.repositoryId);

    const applicable = this.rules.filter((r) => r.supports(travelling, edge.relation));
    if (applicable.length === 0) return null;

    let chosen: ReturnType<ImpactPropagationRule["evaluate"]> | null = null;
    let chosenRule: ImpactPropagationRule | null = null;
    let lastReject: { reason: ImpactRejection["reason"]; detail: string } | null = null;

    for (const rule of applicable) {
      stats.rules_evaluated += 1;
      const outcome = rule.evaluate(travelling, edge.relation);
      if (outcome.kind === "reject") {
        lastReject = { reason: outcome.reason, detail: outcome.detail };
        continue;
      }
      // Prefer the strongest claim any rule can justify for this edge.
      if (!chosen || (chosen.kind === "propagate" && outcome.level === "direct" && chosen.level === "potential")) {
        chosen = outcome;
        chosenRule = rule;
      }
    }

    if (!chosen || chosen.kind !== "propagate" || !chosenRule) {
      return lastReject
        ? { kind: "reject", ...lastReject }
        : { kind: "reject", reason: "edge_cannot_name_change", detail: "no rule licensed this edge" };
    }

    // ── Hops beyond the first re-express the change, and it degrades ──
    // After hop 1, nothing in this system knows whether the intermediate repository's own
    // surface changed. What survives is npm's own guarantee: the downstream build closure
    // contains the changed code. That is repository-granular and it is `transitive`.
    const level: ImpactLevel = hop === 1 ? chosen.level : "transitive";
    const granularity: ImpactGranularity = hop === 1 ? chosen.granularity : "repository";

    const step: ImpactStep = {
      from: this.endpointOf(edge.relation.target, edge.fromRepositoryId),
      to: this.endpointOf(edge.relation.source, edge.toRepositoryId),
      relationId: edge.relation.relationId,
      relationType: edge.type,
      relationIds: [...edge.relationIds],
      propagationRule: `${chosenRule.name}::${travelling.changeType}`,
      matchReason: chosen.matchReason,
      evidence: edge.relation.evidence,
      relationConfidence: edge.relation.confidence,
      confidence: 0, // filled below, once the fold is known
      granularity,
      hop,
    };

    const minEdgeConfidence = Math.min(frontier.minEdgeConfidence, edge.relation.confidence);
    const ruleConfidence = Math.min(frontier.ruleConfidence, chosen.ruleConfidence);
    const changeSpecificity = Math.min(frontier.changeSpecificity, chosen.changeSpecificity);
    const confidence = foldConfidence({
      minEdgeConfidence,
      ruleConfidence,
      changeSpecificity,
      hops: hop,
    });
    step.confidence = confidence;

    const warnings = new Set(frontier.warnings);
    for (const w of chosen.warnings) warnings.add(w);
    if (hop > 1) {
      warnings.add("repository_granularity");
      warnings.add("transitive_use_unproven");
    }

    const explain = [...frontier.explain, this.explainStep(step, chosen.explain)];
    const granularities = [...frontier.granularities, granularity];

    const extended: Frontier = {
      repositoryId: edge.toRepositoryId,
      steps: [...frontier.steps, step],
      visited: new Set([...frontier.visited, edge.toRepositoryId]),
      // Only a `direct` first hop opens the chain. A `potential` seed stops at one hop.
      seededDirect: hop === 1 ? chosen.level === "direct" : frontier.seededDirect,
      chainAllStatic: frontier.chainAllStatic && STATIC_RELATION_TYPES.has(edge.type),
      minEdgeConfidence,
      ruleConfidence,
      changeSpecificity,
      granularities,
      warnings,
      explain,
    };

    const result = this.buildResult(change, extended, {
      level,
      confidence,
      minEdgeConfidence,
      ruleConfidence,
      changeSpecificity,
    });

    return { kind: "ok", frontier: extended, result };
  }

  private buildResult(
    change: ChangeDescriptor,
    frontier: Frontier,
    fold: {
      level: ImpactLevel;
      confidence: number;
      minEdgeConfidence: number;
      ruleConfidence: number;
      changeSpecificity: number;
    },
  ): ImpactResult {
    const hops = frontier.steps.length;
    const granularity = coarsestGranularity(frontier.granularities);
    const basis: ImpactConfidenceBasis = {
      minEdgeConfidence: fold.minEdgeConfidence,
      ruleConfidence: fold.ruleConfidence,
      changeSpecificity: fold.changeSpecificity,
      hopPenalty: HOP_PENALTY,
      hops,
      formula:
        `min(edge) ${fold.minEdgeConfidence} x rule ${fold.ruleConfidence} ` +
        `x specificity ${fold.changeSpecificity} x hop ${HOP_PENALTY}^${hops - 1} = ${fold.confidence}`,
    };

    return {
      impactId: impactId({
        workspaceId: change.workspaceId,
        change,
        steps: frontier.steps,
        level: fold.level,
      }),
      workspaceId: change.workspaceId,
      change,
      impactedRepositoryId: frontier.repositoryId,
      ...(this.names.get(frontier.repositoryId)
        ? { impactedRepositoryName: this.names.get(frontier.repositoryId)! }
        : {}),
      level: fold.level,
      granularity,
      steps: frontier.steps,
      hops,
      confidence: fold.confidence,
      confidenceBasis: basis,
      evidenceCount: frontier.steps.reduce((n, s) => n + s.evidence.length, 0),
      incompleteStaticGraph: true,
      warnings: [...frontier.warnings].sort(),
      explanation: this.conclude(change, frontier, fold.level),
    };
  }

  private endpointOf(
    endpoint: { repositoryId: string; codeGraphId: string; symbol?: string; qualifiedName?: string; file?: string; line?: number },
    repositoryId: string,
  ): ImpactedEndpoint {
    const name = this.names.get(repositoryId);
    return {
      repositoryId,
      ...(name ? { repositoryName: name } : {}),
      codeGraphId: endpoint.codeGraphId,
      ...(endpoint.symbol !== undefined ? { symbol: endpoint.symbol } : {}),
      ...(endpoint.qualifiedName !== undefined ? { qualifiedName: endpoint.qualifiedName } : {}),
      ...(endpoint.file !== undefined ? { file: endpoint.file } : {}),
      ...(endpoint.line !== undefined ? { line: endpoint.line } : {}),
    };
  }

  /** One deterministic sentence per hop. Template-built; never LLM-authored. */
  private explainStep(step: ImpactStep, fragment: string): string {
    const from = step.from.repositoryName ?? step.from.repositoryId;
    const to = step.to.repositoryName ?? step.to.repositoryId;
    return `${to} ${fragment} of ${from}.`;
  }

  /**
   * The conclusion sentence, which is the one a person actually reads.
   *
   * Its job is to state the level in words that cannot be over-read: `potential` must not
   * sound like `direct`, and `transitive` must say what it does not claim.
   */
  private conclude(change: ChangeDescriptor, frontier: Frontier, level: ImpactLevel): string[] {
    const target = this.names.get(frontier.repositoryId) ?? frontier.repositoryId;
    const origin = this.names.get(change.repositoryId) ?? change.repositoryId;
    const what = describeChange(change, origin);

    const conclusion =
      level === "direct"
        ? `Therefore ${target} is directly affected: the evidence above names ${
            change.symbol ?? (change.httpPath ? `${change.httpMethod} ${change.httpPath}` : "the changed surface")
          } itself.`
        : level === "transitive"
          ? `Therefore ${target} is transitively affected across ${frontier.steps.length} hops: its build closure ` +
            `contains the changed code. This does NOT establish that ${target} uses it.`
          : `Therefore ${target} is potentially affected: the evidence establishes the dependency but ` +
            `does not name what changed, so whether the change reaches ${target} is not determined here.`;

    return [what, ...frontier.explain, conclusion];
  }
}

// ═══════════════════════════════════════════════════════════════════════
//  Folding, ordering
// ═══════════════════════════════════════════════════════════════════════

/**
 * `min(edge) × rule × specificity × hopPenalty^(hops-1)`, rounded to two decimals.
 *
 * Two decimals for the same reason Phase 2B rounds `computeConfidence`: every input is a
 * hand-set constant, so more precision is noise that would make the published `formula`
 * fail to reproduce by hand.
 */
export function foldConfidence(input: {
  minEdgeConfidence: number;
  ruleConfidence: number;
  changeSpecificity: number;
  hops: number;
}): number {
  const raw =
    input.minEdgeConfidence *
    input.ruleConfidence *
    input.changeSpecificity *
    Math.pow(HOP_PENALTY, Math.max(0, input.hops - 1));
  return Math.round(Math.max(0, Math.min(1, raw)) * 100) / 100;
}

const LEVEL_RANK: Record<ImpactLevel, number> = { direct: 0, transitive: 1, potential: 2 };

/** Is `a` a better answer about the same repository than `b`? */
function betterThan(a: ImpactResult, b: ImpactResult): boolean {
  if (LEVEL_RANK[a.level] !== LEVEL_RANK[b.level]) return LEVEL_RANK[a.level] < LEVEL_RANK[b.level];
  if (a.confidence !== b.confidence) return a.confidence > b.confidence;
  if (a.hops !== b.hops) return a.hops < b.hops;
  return a.impactId < b.impactId;
}

/** Direct before transitive before potential; then confidence, hops, and id for stability. */
function compareImpacts(a: ImpactResult, b: ImpactResult): number {
  if (LEVEL_RANK[a.level] !== LEVEL_RANK[b.level]) return LEVEL_RANK[a.level] - LEVEL_RANK[b.level];
  if (a.confidence !== b.confidence) return b.confidence - a.confidence;
  if (a.hops !== b.hops) return a.hops - b.hops;
  return a.impactId.localeCompare(b.impactId);
}

/** The opening sentence: what the caller said changed, in words. */
function describeChange(change: ChangeDescriptor, origin: string): string {
  switch (change.changeType) {
    case "symbol_removed":
      return `${change.qualifiedName ?? change.symbol} was removed from ${origin}.`;
    case "symbol_signature_changed":
      return `The signature of ${change.qualifiedName ?? change.symbol} in ${origin} changed.`;
    case "package_api_changed":
      return `The public API of the package ${origin} publishes${
        change.packageName ? ` ("${change.packageName}")` : ""
      } changed.`;
    case "http_endpoint_removed":
      return `${origin} removed the endpoint ${change.httpMethod} ${change.httpPath}.`;
    case "http_endpoint_changed":
      return `${origin} changed the endpoint ${change.httpMethod} ${change.httpPath}.`;
    case "http_contract_changed":
      return `${origin} changed the request/response contract of ${change.httpMethod} ${change.httpPath}.`;
    case "file_changed":
      return `${change.file} changed in ${origin}.`;
  }
}

/**
 * The change as it exists after one hop of propagation.
 *
 * Everything that made the original precise is dropped: the symbol, the route, the file and
 * the package name. What is left is "the package this repository publishes may have
 * changed", which is the strongest claim the evidence supports about an intermediate
 * repository whose own source nobody described.
 *
 * `packageName` is dropped rather than carried because it named the ORIGINAL package, and
 * the intermediate repository publishes a different one. Keeping it would make every
 * second hop fail to match, which is a subtler bug than it sounds: the engine would look
 * like it was correctly refusing to propagate.
 */
function derivedChange(change: ChangeDescriptor, atRepositoryId: string): ChangeDescriptor {
  return {
    workspaceId: change.workspaceId,
    repositoryId: atRepositoryId,
    changeType: "package_api_changed",
    ...(change.description !== undefined ? { description: change.description } : {}),
  };
}

function clamp(value: number | undefined, fallback: number, hard: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(Math.floor(value), hard));
}
