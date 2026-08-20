/**
 * WorkspacePathFinder — bounded traversal over verified relations.
 *
 *     query
 *       ↓
 *     verified relations (workspace-scoped, `verified` only)
 *       ↓
 *     adjacency: one edge per (source, target, relation type)
 *       ↓
 *     bounded DFS, cycle-free by repository
 *       ↓
 *     composition rules, applied to every adjacent pair
 *       ↓
 *     ranked semantic paths, with evidence
 *
 * Three decisions worth stating before the code.
 *
 * **Paths are derived, never stored.** There is no path table and no second graph
 * store. A workspace of R repositories and E edges has O(E^h) paths at depth h, so
 * pre-computing them is a combinatorial problem; and every one of them would have to be
 * invalidated whenever a relation is rebuilt, a Repository leaves the Workspace or a
 * CodeGraph is re-indexed. Deriving on demand from the relation store makes all four
 * lifecycle events free: the relations move, the paths follow, and nothing can be stale
 * because nothing was kept.
 *
 * **An edge is a (source, target, type) group, not a single relation.** A workspace
 * routinely holds several relations that say the same thing at the granularity a path
 * speaks at — seven import statements in seven files of A, all naming B's package.
 * Enumerating every combination would multiply otherwise-identical paths by 7 and add no
 * information. The group is represented by its highest-confidence member (ties broken by
 * relation id, so the choice is deterministic) and every member's id is listed on the
 * edge, so nothing is hidden.
 *
 * **Traversal owns no semantics.** It walks, it bounds, it detects cycles; every
 * question of meaning goes to `composition.ts`. That is what keeps the rules
 * enumerable — see the module comment there.
 */

import type {
  CrossRepositoryRelationType,
  VerifiedCrossRepositoryRelation,
} from "../types.js";
import { baseSemantic, composeRelations, meetSemantic, type CompositionResult } from "./composition.js";
import { targetSymbolIsCodeSymbol } from "./endpoint-compatibility.js";
import { workspacePathId, type LogicalPathEdge } from "./path-id.js";
import { comparePaths } from "./path-ranking.js";
import {
  WORKSPACE_PATH_WARNINGS,
  type VerifiedWorkspacePath,
  type WorkspacePathEdge,
  type WorkspacePathEndpoint,
  type WorkspacePathGranularity,
  type WorkspacePathJoin,
  type WorkspacePathSemantic,
  type WorkspacePathWarning,
} from "./types.js";

// ═══════════════════════════════════════════════════════════════════════
//  Bounds — server-side, not negotiable by a caller
// ═══════════════════════════════════════════════════════════════════════

/**
 * Every bound has a default and a hard maximum, and a request may only lower the
 * effective value. An unbounded traversal on a dense workspace is a denial-of-service
 * primitive an Agent could trigger by accident, and a query that returns ten thousand
 * paths has not answered anything anyway.
 */
export const PATH_BOUNDS = {
  /** Three hops covers A → B → C → D, which is already at the edge of interpretable. */
  defaultMaxHops: 3,
  hardMaxHops: 5,
  defaultMaxPaths: 25,
  hardMaxPaths: 200,
  /** One expansion = one edge considered, whether or not it was taken. */
  defaultMaxExpansions: 10_000,
  hardMaxExpansions: 50_000,
  defaultTimeoutMs: 1_500,
  hardTimeoutMs: 5_000,
} as const;

export interface WorkspacePathQueryOptions {
  maxHops?: number;
  maxPaths?: number;
  maxExpansions?: number;
  timeoutMs?: number;
  /** Drop paths whose composed confidence falls below this. Prunes during traversal. */
  minConfidence?: number;
}

export interface WorkspacePathQuery extends WorkspacePathQueryOptions {
  workspaceId: string;
  fromRepositoryId: string;
  /** Omit for source expansion: "what can A reach in <= maxHops?". */
  toRepositoryId?: string;
  relationTypes?: CrossRepositoryRelationType[];
  /** Keep only paths whose final semantic is in this set. */
  semantics?: WorkspacePathSemantic[];
  /** Include the rejected-composition log. Operator affordance, never Agent-facing. */
  debug?: boolean;
}

export interface RejectedComposition {
  at_repository_id: string;
  left_relation_type: CrossRepositoryRelationType;
  right_relation_type: CrossRepositoryRelationType;
  rule: string;
  reason: string;
}

export interface WorkspacePathSearchStats {
  /** Verified relations loaded for this workspace, before any filter. */
  workspace_relation_count: number;
  /** Relations left after the relation-type filter. */
  filtered_relation_count: number;
  /** Adjacency edges after collapsing parallel relations. */
  candidate_edge_count: number;
  /** Relations folded into an edge that already existed. Never silently dropped. */
  parallel_relations_collapsed: number;

  expanded_nodes: number;
  expanded_edges: number;

  paths_found: number;
  paths_returned: number;

  max_hops_requested: number;
  /** Longest path actually returned. */
  max_hops_used: number;

  cycles_skipped: number;
  /** Joins a composition rule refused outright. */
  composition_rejections: number;
  /** Branches abandoned because the semantic filter could no longer be satisfied. */
  semantic_filter_prunes: number;
  /** Branches abandoned because confidence had already fallen below the floor. */
  min_confidence_prunes: number;
  /** Complete paths dropped by the semantic filter at emission time. */
  semantic_filter_drops: number;

  /** A bound was hit — the answer is a valid subset, not the whole answer. */
  paths_truncated: boolean;
  expansions_truncated: boolean;
  timeout: boolean;

  adjacency_build_ms: number;
  traversal_ms: number;
  total_latency_ms: number;

  relation_types_considered: CrossRepositoryRelationType[];

  /** Only when `debug` was set. */
  rejected_compositions?: RejectedComposition[];
}

export interface WorkspacePathSearchResult {
  paths: VerifiedWorkspacePath[];
  /** `false` means: no path in the currently indexed static relation graph. */
  found: boolean;
  stats: WorkspacePathSearchStats;
}

// ═══════════════════════════════════════════════════════════════════════
//  Adjacency
// ═══════════════════════════════════════════════════════════════════════

/** One (source, target, type) group of relations, as traversal sees it. */
interface AdjacencyEdge {
  sourceRepositoryId: string;
  targetRepositoryId: string;
  relationType: CrossRepositoryRelationType;
  /** Highest-confidence member; ties broken by relation id. */
  representative: VerifiedCrossRepositoryRelation;
  /** Every member's id, representative first, then sorted. */
  relationIds: string[];
}

export interface Adjacency {
  bySource: Map<string, AdjacencyEdge[]>;
  edgeCount: number;
  collapsed: number;
}

function groupKey(relation: VerifiedCrossRepositoryRelation): string {
  return `${relation.source.repositoryId}>${relation.target.repositoryId}:${relation.type}`;
}

/**
 * Group relations into adjacency edges.
 *
 * Self-edges are dropped: a `VerifiedCrossRepositoryRelation` can never have equal
 * endpoints (every resolver checks), but a defensive filter here means a corrupt row
 * cannot introduce a zero-length cycle into the traversal.
 */
export function buildAdjacency(relations: VerifiedCrossRepositoryRelation[]): Adjacency {
  const groups = new Map<string, VerifiedCrossRepositoryRelation[]>();

  for (const relation of relations) {
    if (relation.source.repositoryId === relation.target.repositoryId) continue;
    const key = groupKey(relation);
    const existing = groups.get(key);
    if (existing) existing.push(relation);
    else groups.set(key, [relation]);
  }

  const bySource = new Map<string, AdjacencyEdge[]>();
  let edgeCount = 0;
  let collapsed = 0;

  for (const members of groups.values()) {
    const sorted = [...members].sort(
      (a, b) => b.confidence - a.confidence || a.relationId.localeCompare(b.relationId),
    );
    const representative = sorted[0];
    const edge: AdjacencyEdge = {
      sourceRepositoryId: representative.source.repositoryId,
      targetRepositoryId: representative.target.repositoryId,
      relationType: representative.type,
      representative,
      relationIds: sorted.map((r) => r.relationId),
    };
    collapsed += sorted.length - 1;
    edgeCount++;

    const list = bySource.get(edge.sourceRepositoryId);
    if (list) list.push(edge);
    else bySource.set(edge.sourceRepositoryId, [edge]);
  }

  // Deterministic expansion order, so two identical queries walk the graph identically
  // and truncation cuts the same tail.
  for (const list of bySource.values()) {
    list.sort(
      (a, b) =>
        a.targetRepositoryId.localeCompare(b.targetRepositoryId) ||
        a.relationType.localeCompare(b.relationType),
    );
  }

  return { bySource, edgeCount, collapsed };
}

// ═══════════════════════════════════════════════════════════════════════
//  Finder
// ═══════════════════════════════════════════════════════════════════════

function clamp(value: number | undefined, fallback: number, hardMax: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(Math.floor(value), hardMax));
}

export interface WorkspacePathFinderOptions {
  /** `repositoryId` -> name, for explanations. Missing names fall back to the id. */
  repositoryNames?: Map<string, string>;
  /** Injected so tests are deterministic and the timeout is testable. */
  now?: () => number;
}

/** How often the wall clock is consulted: frequent enough to bound, rare enough to be free. */
const TIMEOUT_CHECK_EVERY = 128;

export class WorkspacePathFinder {
  private readonly names: Map<string, string>;
  private readonly now: () => number;

  constructor(opts: WorkspacePathFinderOptions = {}) {
    this.names = opts.repositoryNames ?? new Map();
    this.now = opts.now ?? (() => Date.now());
  }

  find(
    relations: VerifiedCrossRepositoryRelation[],
    query: WorkspacePathQuery,
  ): WorkspacePathSearchResult {
    const startedAt = this.now();

    const maxHops = clamp(query.maxHops, PATH_BOUNDS.defaultMaxHops, PATH_BOUNDS.hardMaxHops);
    const maxPaths = clamp(query.maxPaths, PATH_BOUNDS.defaultMaxPaths, PATH_BOUNDS.hardMaxPaths);
    const maxExpansions = clamp(
      query.maxExpansions,
      PATH_BOUNDS.defaultMaxExpansions,
      PATH_BOUNDS.hardMaxExpansions,
    );
    const timeoutMs = clamp(query.timeoutMs, PATH_BOUNDS.defaultTimeoutMs, PATH_BOUNDS.hardTimeoutMs);
    const deadline = startedAt + timeoutMs;

    const typeFilter =
      query.relationTypes && query.relationTypes.length > 0 ? new Set(query.relationTypes) : null;
    const filtered = typeFilter ? relations.filter((r) => typeFilter.has(r.type)) : relations;

    const adjacencyStartedAt = this.now();
    const adjacency = buildAdjacency(filtered);
    const adjacencyBuildMs = this.now() - adjacencyStartedAt;

    const wantedSemantics =
      query.semantics && query.semantics.length > 0 ? new Set(query.semantics) : null;
    const minConfidence = typeof query.minConfidence === "number" ? query.minConfidence : null;

    const counters = {
      expandedNodes: 0,
      expandedEdges: 0,
      cyclesSkipped: 0,
      compositionRejections: 0,
      semanticFilterPrunes: 0,
      minConfidencePrunes: 0,
      semanticFilterDrops: 0,
      pathsTruncated: false,
      expansionsTruncated: false,
      timedOut: false,
    };
    const rejected: RejectedComposition[] = [];

    /**
     * Best-of-explored, not first-of-explored.
     *
     * `maxPaths` bounds what is RETURNED; `maxExpansions` and `timeoutMs` bound the
     * work. Stopping traversal the moment `maxPaths` complete paths existed would make
     * the answer depend on depth-first visit order — a caller asking for the 5 best
     * paths would get the first 5 the walk happened to build, which on a wide graph is
     * an arbitrary 5. So every complete path is offered to a ranked buffer of size
     * `maxPaths` and the weakest is evicted, with `paths_truncated` reporting that more
     * existed.
     */
    const found: VerifiedWorkspacePath[] = [];
    let totalFound = 0;

    const emit = (path: VerifiedWorkspacePath): void => {
      totalFound++;
      if (found.length < maxPaths) {
        insertRanked(found, path);
        return;
      }
      counters.pathsTruncated = true;
      const worst = found[found.length - 1];
      if (comparePaths(path, worst) < 0) {
        found.pop();
        insertRanked(found, path);
      }
    };

    const edgeStack: AdjacencyEdge[] = [];
    const joinStack: CompositionResult[] = [];
    const visited = new Set<string>([query.fromRepositoryId]);

    const traversalStartedAt = this.now();

    /**
     * Cycle rule, stated once: a path may not visit the same REPOSITORY twice.
     *
     * The visited key is the repository id because that is the granularity a path
     * speaks at — every composed path is `granularity: "repository"`, so re-entering a
     * repository through a different relation would produce a path making the same
     * repository-level claim twice. It also makes termination structural rather than
     * dependent on the hop bound: A -> B -> A -> B cannot be built at all.
     */
    const walk = (current: string, depth: number): void => {
      if (counters.timedOut || counters.expansionsTruncated) return;
      counters.expandedNodes++;
      if (depth >= maxHops) return;

      const outgoing = adjacency.bySource.get(current);
      if (!outgoing) return;

      for (const edge of outgoing) {
        if (counters.timedOut || counters.expansionsTruncated) return;

        // Checked BEFORE the increment, so `expanded_edges` never reports more work
        // than the bound allowed. An off-by-one here is harmless to the traversal and
        // corrosive to a stats table nobody can reconcile with the limit they set.
        if (counters.expandedEdges >= maxExpansions) {
          counters.expansionsTruncated = true;
          return;
        }
        counters.expandedEdges++;
        if (counters.expandedEdges % TIMEOUT_CHECK_EVERY === 0 && this.now() > deadline) {
          counters.timedOut = true;
          return;
        }

        if (visited.has(edge.targetRepositoryId)) {
          counters.cyclesSkipped++;
          continue;
        }

        // ── Compose with the edge we arrived on ──
        let join: CompositionResult | null = null;
        if (edgeStack.length > 0) {
          const left = edgeStack[edgeStack.length - 1].representative;
          join = composeRelations(left, edge.representative);
          if (!join.allowed) {
            counters.compositionRejections++;
            if (query.debug) {
              rejected.push({
                at_repository_id: current,
                left_relation_type: left.type,
                right_relation_type: edge.relationType,
                rule: join.rule,
                reason: join.compatibility.reason,
              });
            }
            continue;
          }
        }

        edgeStack.push(edge);
        if (join) joinStack.push(join);
        visited.add(edge.targetRepositoryId);

        const running = runningState(edgeStack, joinStack);

        // ── Prunes. Both are sound because both quantities are monotone: the semantic
        //    meet can only weaken with length, and the confidence can only fall. ──
        const semanticDead =
          wantedSemantics !== null &&
          running.semantic === "graph_connectivity" &&
          !wantedSemantics.has("graph_connectivity");
        const confidenceDead = minConfidence !== null && running.confidence < minConfidence;

        if (semanticDead) counters.semanticFilterPrunes++;
        if (confidenceDead) counters.minConfidencePrunes++;

        if (!semanticDead && !confidenceDead) {
          const isTarget =
            query.toRepositoryId === undefined || edge.targetRepositoryId === query.toRepositoryId;

          if (isTarget) {
            if (wantedSemantics !== null && !wantedSemantics.has(running.semantic)) {
              counters.semanticFilterDrops++;
            } else {
              emit(this.materialise(query.workspaceId, edgeStack, joinStack, running));
            }
          }

          walk(edge.targetRepositoryId, depth + 1);
        }

        visited.delete(edge.targetRepositoryId);
        if (join) joinStack.pop();
        edgeStack.pop();
      }
    };

    walk(query.fromRepositoryId, 0);

    const traversalMs = this.now() - traversalStartedAt;
    // `found` is kept in rank order by `insertRanked`, so no final sort is needed.
    const ranked = found;

    return {
      paths: ranked,
      found: ranked.length > 0,
      stats: {
        workspace_relation_count: relations.length,
        filtered_relation_count: filtered.length,
        candidate_edge_count: adjacency.edgeCount,
        parallel_relations_collapsed: adjacency.collapsed,
        expanded_nodes: counters.expandedNodes,
        expanded_edges: counters.expandedEdges,
        paths_found: totalFound,
        paths_returned: ranked.length,
        max_hops_requested: maxHops,
        max_hops_used: ranked.reduce((max, p) => Math.max(max, p.hops), 0),
        cycles_skipped: counters.cyclesSkipped,
        composition_rejections: counters.compositionRejections,
        semantic_filter_prunes: counters.semanticFilterPrunes,
        min_confidence_prunes: counters.minConfidencePrunes,
        semantic_filter_drops: counters.semanticFilterDrops,
        paths_truncated: counters.pathsTruncated,
        expansions_truncated: counters.expansionsTruncated,
        timeout: counters.timedOut,
        adjacency_build_ms: adjacencyBuildMs,
        traversal_ms: traversalMs,
        total_latency_ms: this.now() - startedAt,
        relation_types_considered: typeFilter
          ? [...typeFilter].sort()
          : [...new Set(relations.map((r) => r.type))].sort(),
        ...(query.debug ? { rejected_compositions: rejected } : {}),
      },
    };
  }

  private name(repositoryId: string): string {
    return this.names.get(repositoryId) ?? repositoryId;
  }

  /** Turn the current stacks into a returnable path. Pure: it mutates neither stack. */
  private materialise(
    workspaceId: string,
    edgeStack: AdjacencyEdge[],
    joinStack: CompositionResult[],
    running: RunningState,
  ): VerifiedWorkspacePath {
    const edges: WorkspacePathEdge[] = edgeStack.map((edge) => {
      const relation = edge.representative;
      return {
        relationId: relation.relationId,
        relationType: relation.type,
        source: relation.source,
        target: relation.target,
        sourceRepositoryName: this.name(relation.source.repositoryId),
        targetRepositoryName: this.name(relation.target.repositoryId),
        confidence: relation.confidence,
        resolver: relation.resolver,
        evidence: relation.evidence,
        signals: relation.signals,
        relationIds: edge.relationIds,
        scope: "workspace",
      };
    });

    const joins: WorkspacePathJoin[] = joinStack.map((join, index) => ({
      leftEdgeIndex: index,
      leftRelationType: edgeStack[index].relationType,
      rightRelationType: edgeStack[index + 1].relationType,
      rule: join.rule,
      semantic: join.semantic,
      linkStrength: join.compatibility.strength,
      linkReason: join.compatibility.reason,
      confidenceFactor: join.confidenceMultiplier,
      warnings: join.warnings,
    }));

    const first = edgeStack[0].representative;
    const last = edgeStack[edgeStack.length - 1].representative;
    const hops = edgeStack.length;

    const logicalEdges: LogicalPathEdge[] = edgeStack.map((e) => ({
      sourceRepositoryId: e.sourceRepositoryId,
      targetRepositoryId: e.targetRepositoryId,
      relationType: e.relationType,
    }));

    const granularity = pathGranularity(edgeStack);
    const warnings = pathWarnings(edgeStack, joinStack, running.semantic, hops);
    const evidenceCount = edges.reduce((sum, e) => sum + e.evidence.length, 0);

    return {
      pathId: workspacePathId({ workspaceId, semantic: running.semantic, edges: logicalEdges }),
      workspaceId,
      source: endpointOf(first.source, this.name(first.source.repositoryId), hops > 1),
      target: endpointOf(last.target, this.name(last.target.repositoryId), hops > 1),
      edges,
      joins,
      hops,
      semantic: running.semantic,
      granularity,
      confidence: running.confidence,
      confidenceBasis: {
        minEdgeConfidence: running.minEdgeConfidence,
        compositionFactor: running.compositionFactor,
        formula: `min(edge confidences) ${running.minEdgeConfidence} x composition ${running.compositionFactor} = ${running.confidence}`,
      },
      evidenceCount,
      incompleteStaticGraph: true,
      warnings,
      explanation: explain(edgeStack, running.semantic, joinStack, (id) => this.name(id)),
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════
//  Semantic + confidence folding
// ═══════════════════════════════════════════════════════════════════════

interface RunningState {
  semantic: WorkspacePathSemantic;
  confidence: number;
  minEdgeConfidence: number;
  compositionFactor: number;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Insert into an already-ranked array. Linear, and deliberately so: the array is capped
 * at `maxPaths` (hard maximum 200), where a linear scan beats the bookkeeping of a heap
 * and keeps the ordering identical to `rankPaths`.
 */
function insertRanked(paths: VerifiedWorkspacePath[], path: VerifiedWorkspacePath): void {
  let i = 0;
  while (i < paths.length && comparePaths(paths[i], path) <= 0) i++;
  paths.splice(i, 0, path);
}

/**
 * The path's semantic and confidence, folded from the edges and the joins.
 *
 * Semantic is the MEET of every edge's own meaning and every join's verdict. Being a
 * meet is what makes it order-independent and monotone — a longer path can never mean
 * more than a shorter prefix of it.
 *
 * Confidence is `min(edge confidences) x PROD(join factors)`. The minimum, not the
 * product of confidences: a chain of three independent 0.9 edges is not a 0.73 claim,
 * and treating it as one would make well-evidenced long paths look like guesses. What
 * DOES degrade with length is the confidence that the joins mean what they appear to,
 * and that is exactly what the composition factors price.
 */
function runningState(edgeStack: AdjacencyEdge[], joinStack: CompositionResult[]): RunningState {
  let semantic: WorkspacePathSemantic = baseSemantic(edgeStack[0].relationType);
  let minEdgeConfidence = edgeStack[0].representative.confidence;

  for (let i = 1; i < edgeStack.length; i++) {
    semantic = meetSemantic(semantic, baseSemantic(edgeStack[i].relationType));
    minEdgeConfidence = Math.min(minEdgeConfidence, edgeStack[i].representative.confidence);
  }

  let compositionFactor = 1;
  for (const join of joinStack) {
    semantic = meetSemantic(semantic, join.semantic);
    compositionFactor *= join.confidenceMultiplier;
  }

  return {
    semantic,
    minEdgeConfidence: round2(minEdgeConfidence),
    compositionFactor: round2(compositionFactor),
    confidence: round2(minEdgeConfidence * compositionFactor),
  };
}

/**
 * How specific the path's claim is.
 *
 * Any composed path is `repository`, without exception — no join this phase can verify
 * establishes that a particular symbol in A reaches a particular symbol in C, and a
 * finer label would be the single most dangerous thing this layer could publish.
 *
 * A one-edge path applies no composition rule, so it inherits the granularity Phase 2B
 * verified for that relation. `http_call` reports `file` rather than `symbol`: its
 * target "symbol" is a route label, not a code symbol.
 */
function pathGranularity(edgeStack: AdjacencyEdge[]): WorkspacePathGranularity {
  if (edgeStack.length !== 1) return "repository";
  const relation = edgeStack[0].representative;
  if (relation.target.symbol && targetSymbolIsCodeSymbol(relation.type)) return "symbol";
  if (relation.source.file || relation.target.file) return "file";
  return "repository";
}

function endpointOf(
  endpoint: {
    repositoryId: string;
    codeGraphId: string;
    symbol?: string;
    qualifiedName?: string;
    file?: string;
    line?: number;
  },
  repositoryName: string,
  composed: boolean,
): WorkspacePathEndpoint {
  // A composed path speaks at repository granularity, so its endpoints must not carry a
  // symbol or a file: those belong to ONE edge and would read as a claim about the path.
  if (composed) {
    return { repositoryId: endpoint.repositoryId, repositoryName };
  }
  return {
    repositoryId: endpoint.repositoryId,
    repositoryName,
    codeGraphId: endpoint.codeGraphId,
    ...(endpoint.symbol !== undefined ? { symbol: endpoint.symbol } : {}),
    ...(endpoint.qualifiedName !== undefined ? { qualifiedName: endpoint.qualifiedName } : {}),
    ...(endpoint.file !== undefined ? { file: endpoint.file } : {}),
    ...(endpoint.line !== undefined ? { line: endpoint.line } : {}),
  };
}

function pathWarnings(
  edgeStack: AdjacencyEdge[],
  joinStack: CompositionResult[],
  semantic: WorkspacePathSemantic,
  hops: number,
): WorkspacePathWarning[] {
  const out = new Set<WorkspacePathWarning>();

  if (hops > 1) out.add("repository_granularity");
  if (semantic === "graph_connectivity") out.add("graph_connectivity_only");

  for (const join of joinStack) for (const warning of join.warnings) out.add(warning);

  const types = new Set(edgeStack.map((e) => e.relationType));
  if (types.has("http_call")) out.add("http_edge_partial_coverage");
  if (types.has("package_dependency")) out.add("package_version_not_verified");
  if (types.has("http_call") && (types.has("package_dependency") || types.has("import_dependency"))) {
    out.add("mixed_static_and_runtime");
  }

  // Declaration order, so two runs return the same list in the same order.
  return WORKSPACE_PATH_WARNINGS.filter((w) => out.has(w));
}

// ═══════════════════════════════════════════════════════════════════════
//  Explanation — deterministic templates, never an LLM
// ═══════════════════════════════════════════════════════════════════════

/**
 * One sentence per edge plus one conclusion.
 *
 * Built from the relation's own evidence metadata, so every noun in the sentence is a
 * string that came out of a real manifest, import statement or route node. An LLM could
 * write nicer prose and would be free to add an edge that is not there; that trade is
 * not available in a layer whose entire value is that its claims are checkable.
 */
function explain(
  edgeStack: AdjacencyEdge[],
  semantic: WorkspacePathSemantic,
  joinStack: CompositionResult[],
  name: (repositoryId: string) => string,
): string[] {
  const lines = edgeStack.map((edge) => explainEdge(edge, name));

  const from = name(edgeStack[0].sourceRepositoryId);
  const to = name(edgeStack[edgeStack.length - 1].targetRepositoryId);
  const hops = edgeStack.length;

  if (semantic === "static_dependency") {
    lines.push(
      hops === 1
        ? `Therefore ${from} has a static dependency on ${to}.`
        : `Therefore ${from} and ${to} are connected by a ${hops}-hop static dependency path, at repository granularity — this does not say which symbol of ${to} is reached.`,
    );
  } else if (semantic === "request_flow") {
    lines.push(
      `Therefore ${from} issues this request to ${to} when that call site executes. It is not evidence that the call site ran.`,
    );
  } else {
    const reason = joinStack.map((j) => j.rule).join(", ");
    lines.push(
      `Therefore ${from} and ${to} are connected in the verified relation graph over ${hops} hop(s). No stronger meaning is claimed: the chain composes as ${reason || "a single edge of a type this build has no semantics for"}.`,
    );
  }

  return lines;
}

function explainEdge(edge: AdjacencyEdge, name: (repositoryId: string) => string): string {
  const relation = edge.representative;
  const from = name(relation.source.repositoryId);
  const to = name(relation.target.repositoryId);
  const extra = edge.relationIds.length > 1 ? ` (${edge.relationIds.length} such relations)` : "";

  if (relation.type === "package_dependency") {
    const pkg = metadataString(relation, "package_manifest_dependency", "dependency_name");
    return pkg
      ? `${from} declares a dependency on the package "${pkg}" that ${to} publishes.${extra}`
      : `${from} declares a manifest dependency on a package ${to} publishes.${extra}`;
  }

  if (relation.type === "import_dependency") {
    const pkg = metadataString(relation, "import_statement", "package_name");
    const where = relation.source.file ? `${from}/${relation.source.file}` : from;
    const landing = relation.target.symbol
      ? `, resolving to ${to}'s exported "${relation.target.symbol}"`
      : ` (which symbol of ${to} it lands on is not determined by the evidence)`;
    return pkg
      ? `${where} imports the package "${pkg}" that ${to} publishes${landing}.${extra}`
      : `${where} imports a package ${to} publishes${landing}.${extra}`;
  }

  if (relation.type === "http_call") {
    const caller = relation.source.symbol ? `${from}::${relation.source.symbol}` : from;
    const route = relation.target.qualifiedName ?? relation.target.symbol ?? "a route";
    return `${caller} contains a client call to ${route}, which ${to} serves.${extra}`;
  }

  return `${from} is related to ${to} by a ${relation.type} edge.${extra}`;
}

function metadataString(
  relation: VerifiedCrossRepositoryRelation,
  evidenceKind: string,
  key: string,
): string | null {
  const entry = relation.evidence.find((e) => e.kind === evidenceKind);
  const value = entry?.metadata?.[key];
  return typeof value === "string" ? value : null;
}
