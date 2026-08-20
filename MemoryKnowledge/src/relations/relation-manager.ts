/**
 * CrossRepositoryRelationManager — one rebuild, start to finish.
 *
 *     Workspace
 *       → load every bound CodeGraph            (partial failure isolated here)
 *       → build the three indexes               package / symbol / route+client
 *       → each resolver discovers candidates    independent, no shared state
 *       → each resolver verifies its own        the only promotion path
 *       → upsert verified relations             deterministic ids ⇒ idempotent
 *       → mark unproduced relations stale       ONLY where the evidence was readable
 *
 * This class is deliberately thin. It owns sequencing, failure isolation and the
 * staleness rule; it owns no relation logic at all. Every rule about what makes an edge
 * real lives inside a resolver, which is what keeps "add a relation type" from meaning
 * "edit the orchestrator".
 *
 * The staleness rule is the subtle part and it is stated once, here:
 *
 *     A relation may be marked stale ONLY if BOTH of its repositories were successfully
 *     read during this rebuild and the relation was not re-produced.
 *
 * A repository whose graph failed to open proves nothing about its dependencies. Marking
 * its relations stale would let one transient index failure erase a workspace's graph —
 * exactly the outcome §29 forbids.
 *
 * MEMBERSHIP is a different question and gets a different answer. "This repository's
 * index would not open" is uncertainty; "this repository is no longer in the Workspace"
 * is a fact the caller just asserted. A relation with an endpoint outside the current
 * membership is not a weaker claim about this Workspace's graph — it is not part of it
 * at all, so it is DELETED rather than marked stale. Deleting is safe precisely because
 * relation ids are deterministic: re-bind the repository, rebuild, and the identical row
 * comes back.
 */

import { createLogger } from "../logger.js";
import type { IKnowledgeStore } from "../store/types.js";
import type { WorkspaceService } from "../store/workspace-service.js";
import type {
  CrossRepositoryRelationResolver,
  RelationDiscoveryContext,
} from "./context.js";
import { buildHttpClientIndex } from "./indexes/http-client-index.js";
import { buildPackageIndex } from "./indexes/package-index.js";
import { buildRouteIndex } from "./indexes/route-index.js";
import { buildSymbolIndex } from "./indexes/symbol-index.js";
import { loadWorkspaceGraphs, type GraphLoadFailure, type LoadCodeGraphFn } from "./graph-loader.js";
import { HttpRelationResolver } from "./resolvers/http-resolver.js";
import { ImportRelationResolver } from "./resolvers/import-resolver.js";
import { PackageDependencyResolver } from "./resolvers/package-resolver.js";
import type { IWorkspaceRelationStore } from "./store/relation-store.js";
import {
  isCrossRepositoryRelationType,
  PHASE_2B_RELATION_TYPES,
  type CrossRepositoryRelationType,
  type RelationRejectionReason,
  type VerifiedCrossRepositoryRelation,
} from "./types.js";

const log = createLogger("relation-manager");

/** Per-type counters, so a report can say what each resolver actually did. */
export interface RelationTypeStats {
  candidates: number;
  verified: number;
  rejected: number;
  rejectionsByReason: Partial<Record<RelationRejectionReason, number>>;
}

export interface RelationRebuildStats {
  workspace_repository_count: number;
  /** Repositories with at least one readable code graph. */
  covered_repository_count: number;
  /** Repositories bound to a graph that could not be read. */
  failed_repository_count: number;
  code_graph_binding_count: number;

  manifest_count: number;
  exported_symbol_count: number;
  route_count: number;
  /** `app.use("/prefix", …)` statements seen, and how many named a router we could follow. */
  route_mount_count: number;
  route_mount_resolved_count: number;
  /** Routes whose served path differs from the path their handler declares. */
  route_prefixed_count: number;
  /** Handlers dropped because their router is never mounted at a readable prefix. */
  route_unmounted_count: number;
  http_client_call_count: number;
  scanned_file_count: number;
  /** True when an index hit a cap, so a missing relation can be explained. */
  index_truncated: boolean;

  candidate_count: number;
  verified_count: number;
  rejected_count: number;
  /** Verified relations actually written (equals `verified_count` on success). */
  upserted_count: number;
  stale_marked_count: number;
  /** Relations deleted because an endpoint is no longer a member of the Workspace. */
  removed_count: number;

  by_type: Record<string, RelationTypeStats>;

  /** True when any graph failed. Staleness is then restricted accordingly. */
  partial: boolean;

  load_latency_ms: number;
  index_latency_ms: number;
  discovery_latency_ms: number;
  verification_latency_ms: number;
  persist_latency_ms: number;
  total_latency_ms: number;
}

export interface RelationRebuildResponse {
  workspace: { workspace_id: string; name: string };
  relations: VerifiedCrossRepositoryRelation[];
  failures: GraphLoadFailure[];
  stats: RelationRebuildStats;
  /** Relation types this build can actually produce. Advertised, never inferred. */
  supported_relation_types: CrossRepositoryRelationType[];
}

export type RelationRebuildOutcome =
  | { kind: "ok"; response: RelationRebuildResponse }
  | { kind: "workspace_not_found" };

export interface RelationManagerOptions {
  workspaceService: WorkspaceService;
  assetStore: IKnowledgeStore;
  relationStore: IWorkspaceRelationStore;
  loadCodeGraph: LoadCodeGraphFn;
  now?: () => number;
}

export interface RebuildParams {
  serviceId: string;
  workspaceId: string;
  /** Restrict which resolvers run. Omit for all. Debug/benchmark aid. */
  relationTypes?: CrossRepositoryRelationType[];
  /**
   * Skip the staleness pass. For a caller that wants to add relations from a partial
   * view without expressing any opinion about what is gone.
   */
  skipStale?: boolean;
}

function emptyTypeStats(): RelationTypeStats {
  return { candidates: 0, verified: 0, rejected: 0, rejectionsByReason: {} };
}

export class CrossRepositoryRelationManager {
  private readonly workspaceService: WorkspaceService;
  private readonly assetStore: IKnowledgeStore;
  private readonly relationStore: IWorkspaceRelationStore;
  private readonly loadCodeGraph: LoadCodeGraphFn;
  private readonly now: () => number;

  constructor(opts: RelationManagerOptions) {
    this.workspaceService = opts.workspaceService;
    this.assetStore = opts.assetStore;
    this.relationStore = opts.relationStore;
    this.loadCodeGraph = opts.loadCodeGraph;
    this.now = opts.now ?? (() => Date.now());
  }

  /** The relation types this build produces. Not a config knob — a statement of fact. */
  supportedRelationTypes(): CrossRepositoryRelationType[] {
    return [...PHASE_2B_RELATION_TYPES];
  }

  async rebuild(params: RebuildParams): Promise<RelationRebuildOutcome> {
    const startedAt = this.now();

    const expanded = this.workspaceService.expandWorkspace(params.serviceId, params.workspaceId);
    if (!expanded) return { kind: "workspace_not_found" };
    const { workspace, repositories } = expanded;

    // ── 1. Load graphs. Everything after this sees only what was readable. ──
    const loadStart = this.now();
    const loaded = await loadWorkspaceGraphs({
      serviceId: params.serviceId,
      repositories,
      assetStore: this.assetStore,
      loadCodeGraph: this.loadCodeGraph,
    });
    const loadLatencyMs = this.now() - loadStart;

    // ── 2. Indexes. Built once, shared by every resolver. ──
    const indexStart = this.now();
    const packageIndex = buildPackageIndex(loaded.repositories);
    const symbolIndex = buildSymbolIndex(loaded.repositories);
    const routeIndex = buildRouteIndex(loaded.repositories);
    const clientIndex = buildHttpClientIndex(loaded.repositories);
    const indexLatencyMs = this.now() - indexStart;

    const context: RelationDiscoveryContext = {
      serviceId: params.serviceId,
      teamId: workspace.team_id,
      workspaceId: workspace.workspace_id,
      repositories: loaded.repositories,
      graphsByCodeGraphId: loaded.graphsByCodeGraphId,
      now: this.now,
    };

    const wanted = new Set(params.relationTypes ?? this.supportedRelationTypes());
    const resolvers: CrossRepositoryRelationResolver[] = [
      new PackageDependencyResolver(packageIndex),
      new ImportRelationResolver(packageIndex, symbolIndex),
      new HttpRelationResolver(routeIndex, clientIndex, packageIndex),
    ].filter((r) => wanted.has(r.type));

    // ── 3 & 4. Discover, then verify. Per resolver, isolated. ──
    const byType: Record<string, RelationTypeStats> = {};
    const verified: VerifiedCrossRepositoryRelation[] = [];
    let candidateCount = 0;
    let rejectedCount = 0;
    let discoveryLatencyMs = 0;
    let verificationLatencyMs = 0;

    for (const resolver of resolvers) {
      const stats = (byType[resolver.type] ??= emptyTypeStats());

      const discoverStart = this.now();
      let candidates;
      try {
        candidates = await resolver.discover(context);
      } catch (err) {
        // One resolver failing must not lose the others' work.
        log.warn(
          `resolver ${resolver.name} discover failed: ${err instanceof Error ? err.message : String(err)}`,
        );
        discoveryLatencyMs += this.now() - discoverStart;
        continue;
      }
      discoveryLatencyMs += this.now() - discoverStart;

      stats.candidates += candidates.length;
      candidateCount += candidates.length;

      const verifyStart = this.now();
      for (const candidate of candidates) {
        if (candidate.rejection) {
          stats.rejected++;
          rejectedCount++;
          const reason = candidate.rejection.reason;
          stats.rejectionsByReason[reason] = (stats.rejectionsByReason[reason] ?? 0) + 1;
          continue;
        }
        let relation: VerifiedCrossRepositoryRelation | null = null;
        try {
          relation = await resolver.verify(candidate, context);
        } catch (err) {
          log.warn(
            `resolver ${resolver.name} verify failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (relation) {
          verified.push(relation);
          stats.verified++;
        } else {
          // Verification declining is the normal outcome for weak evidence, not an error.
          stats.rejected++;
          rejectedCount++;
          stats.rejectionsByReason.insufficient_evidence =
            (stats.rejectionsByReason.insufficient_evidence ?? 0) + 1;
        }
      }
      verificationLatencyMs += this.now() - verifyStart;
    }

    // Two resolvers can legitimately reach the same relation id (the same import seen
    // through two graphs bound to one repository). Collapse to one row, keeping the
    // higher-confidence version, so the write below is a clean set.
    const deduped = new Map<string, VerifiedCrossRepositoryRelation>();
    for (const relation of verified) {
      const existing = deduped.get(relation.relationId);
      if (!existing || relation.confidence > existing.confidence) {
        deduped.set(relation.relationId, relation);
      }
    }
    const toWrite = [...deduped.values()];

    // ── 5. Persist, preserving createdAt for relations already known. ──
    const persistStart = this.now();
    const existing = this.relationStore.listIds(params.serviceId, workspace.workspace_id);
    const existingById = new Map(existing.map((e) => [e.relationId, e]));
    const now = this.now();
    for (const relation of toWrite) {
      const known = existingById.get(relation.relationId);
      if (!known) continue;
      // Discovered when FIRST seen, not when last re-confirmed. The store's upsert leaves
      // `created_at` alone; carrying it back here keeps the response honest too, rather
      // than telling a caller that a two-month-old dependency was found a moment ago.
      relation.createdAt = known.createdAt;
      relation.updatedAt = now;
      relation.lastVerifiedAt = now;
    }
    const upserted = this.relationStore.upsertMany(params.serviceId, toWrite);

    // ── 6a. Membership — a repository that left the Workspace takes its edges with it. ──
    // Runs regardless of `skipStale`: that flag withholds an opinion about evidence,
    // and this is not an opinion. An edge into a repository the Workspace no longer
    // contains is not a weaker claim, it is out of scope.
    const memberRepositoryIds = new Set(repositories.map((r) => r.repository.repository_id));
    const orphaned = existing
      .filter(
        (row) =>
          !memberRepositoryIds.has(row.sourceRepositoryId) ||
          !memberRepositoryIds.has(row.targetRepositoryId),
      )
      .map((row) => row.relationId);
    const removedCount = this.relationStore.deleteByIds(params.serviceId, orphaned);
    const orphanedIds = new Set(orphaned);

    // ── 6b. Staleness — only where this rebuild could actually see. ──
    let staleMarked = 0;
    if (!params.skipStale) {
      const produced = new Set(toWrite.map((r) => r.relationId));
      const stale: string[] = [];
      for (const row of existing) {
        if (produced.has(row.relationId)) continue;
        if (row.status === "stale") continue;
        // Already gone — deleting and then marking stale would double-count it.
        if (orphanedIds.has(row.relationId)) continue;
        // BOTH ends must have been read this run. Anything else and we are not entitled
        // to an opinion — see the class comment.
        const bothCovered =
          loaded.coveredRepositoryIds.has(row.sourceRepositoryId) &&
          loaded.coveredRepositoryIds.has(row.targetRepositoryId);
        if (!bothCovered) continue;
        // A resolver that did not run this time cannot have "failed to reproduce"
        // anything: a type-filtered rebuild must not stale the types it skipped.
        if (!isCrossRepositoryRelationType(row.relationType) || !wanted.has(row.relationType)) continue;
        stale.push(row.relationId);
      }
      staleMarked = this.relationStore.markStale(
        params.serviceId,
        workspace.workspace_id,
        stale,
        now,
      );
    }
    const persistLatencyMs = this.now() - persistStart;

    return {
      kind: "ok",
      response: {
        workspace: { workspace_id: workspace.workspace_id, name: workspace.name },
        relations: toWrite,
        failures: loaded.failures,
        supported_relation_types: this.supportedRelationTypes(),
        stats: {
          workspace_repository_count: repositories.length,
          covered_repository_count: loaded.coveredRepositoryIds.size,
          failed_repository_count: loaded.failedRepositoryIds.size,
          code_graph_binding_count: loaded.bindingCount,

          manifest_count: packageIndex.manifestCount,
          exported_symbol_count: symbolIndex.totalSymbols,
          route_count: routeIndex.totalRoutes,
          route_mount_count: routeIndex.mountCount,
          route_mount_resolved_count: routeIndex.mountResolvedCount,
          route_prefixed_count: routeIndex.prefixedRouteCount,
          route_unmounted_count: routeIndex.unmountedRouteCount,
          http_client_call_count: clientIndex.totalCalls,
          scanned_file_count: clientIndex.filesScanned,
          index_truncated: symbolIndex.truncated || clientIndex.truncated,

          candidate_count: candidateCount,
          verified_count: toWrite.length,
          rejected_count: rejectedCount,
          upserted_count: upserted,
          stale_marked_count: staleMarked,
          removed_count: removedCount,

          by_type: byType,

          partial: loaded.failures.length > 0,

          load_latency_ms: loadLatencyMs,
          index_latency_ms: indexLatencyMs,
          discovery_latency_ms: discoveryLatencyMs,
          verification_latency_ms: verificationLatencyMs,
          persist_latency_ms: persistLatencyMs,
          total_latency_ms: this.now() - startedAt,
        },
      },
    };
  }
}
