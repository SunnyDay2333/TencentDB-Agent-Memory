/**
 * WorkspaceCodeSearchService — the code half of Workspace retrieval.
 *
 *     query
 *       → routeWorkspace()            SHARED with wiki search: one router, one ranking
 *       → Top-K repositories
 *       → resolve their bound CodeGraphs
 *       → CodeRetriever               bounded parallel, per-graph timeout, partial failure
 *       → evidence normalisation
 *       → optional rerank
 *       → Top-N evidence
 *
 * Why this is a separate service rather than a branch inside `WorkspaceRetriever`:
 * the two modalities share the front half (routing) and the back half (evidence,
 * reranking, stats) but nothing in the middle — resolving wikis and resolving graphs have
 * different assets, different readiness rules and different failure modes. Sharing the
 * halves that are genuinely the same and separating the part that is not keeps both
 * readable, and keeps `search_wikis` / `search_code` independently explainable to an Agent.
 *
 * What this service does NOT do: join graphs. See `CodeRetriever` for why that matters.
 */

import type { IKnowledgeStore } from "../store/types.js";
import type { WorkspaceService } from "../store/workspace-service.js";
import type { RetrievalMode, WorkspaceRetrievalConfig } from "./config.js";
import type { CodeRetrievalOperation, KnowledgeEvidence } from "./evidence.js";
import type { EvidenceReranker } from "./reranker.js";
import { rankByFallback } from "./reranker.js";
import type { RepositoryRetriever } from "./repository-retriever.js";
import { CodeRetriever, type CodeGraphFailure, type LoadCodeGraphFn } from "./code-retriever.js";
import {
  routeWorkspace,
  toSelectedRepositories,
  clampInt,
  type SelectedRepository,
} from "./workspace-routing.js";

/**
 * True when the query is a single identifier rather than a phrase — `LRUCache`,
 * `createCommand`, `reserve_inventory`. Multi-word input is already routable as prose and
 * must be left alone, or its own words get duplicated into the routing query.
 */
export function looksLikeIdentifier(query: string): boolean {
  const trimmed = query.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  return /^[A-Za-z_$][A-Za-z0-9_$.:]*$/.test(trimmed);
}

/**
 * Turn an identifier into words a topical router can match.
 *
 *   `initiateOrderRefund` → "initiateOrderRefund initiate Order Refund"
 *   `reserve_inventory`   → "reserve_inventory reserve inventory"
 *
 * The original is kept first so an exact repository/tag name still wins, and the parts
 * are appended so a symbol whose words appear in a repository's description or tags can
 * be found at all. Purely a routing aid — it never changes which symbol is looked up.
 */
export function identifierToRoutingQuery(identifier: string): string {
  const parts = identifier
    .split(/[^A-Za-z0-9]+/)
    .flatMap((chunk) => chunk.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/))
    .map((p) => p.trim())
    .filter((p) => p.length > 2);
  const unique = [...new Set(parts)].filter((p) => p !== identifier);
  return unique.length > 0 ? `${identifier} ${unique.join(" ")}` : identifier;
}

/** Per-repository view; `result_indexes` point into the global `results` array. */
export interface CodeRepositoryGroup {
  repository_id: string;
  repository_name: string;
  result_count: number;
  result_indexes: number[];
}

export interface WorkspaceCodeSearchStats {
  workspace_repository_count: number;
  repository_candidate_count: number;
  selected_repository_count: number;

  /** Repository↔CodeGraph binding rows inside the SELECTED repositories. */
  code_graph_binding_count: number;
  /** Distinct code-graph assets behind those bindings. */
  unique_code_graph_count: number;
  /** Distinct graphs actually queried — a graph shared by N repositories counts once. */
  searched_code_graph_count: number;
  /** Distinct graphs that could not be queried. */
  failed_code_graph_count: number;
  /** `failures[]` length: one entry per (repository, graph). */
  attribution_failure_count: number;

  candidate_count: number;
  reranked_candidate_count: number;
  returned_count: number;
  partial: boolean;

  routing_fallback: boolean;
  retrieval_mode: RetrievalMode;
  ranking_source: "llm" | "fallback";
  /** Which code operation ran. */
  operation: CodeRetrievalOperation;

  routing_latency_ms: number;
  code_retrieval_latency_ms: number;
  rerank_latency_ms: number;
  total_latency_ms: number;
}

export interface WorkspaceCodeSearchDebug {
  selected_repositories: Array<SelectedRepository & { code_graph_ids: string[] }>;
}

export interface WorkspaceCodeSearchResponse {
  workspace: { workspace_id: string; name: string };
  query: string;
  operation: CodeRetrievalOperation;
  results: KnowledgeEvidence[];
  groups: CodeRepositoryGroup[];
  failures: CodeGraphFailure[];
  stats: WorkspaceCodeSearchStats;
  debug?: WorkspaceCodeSearchDebug;
}

export type WorkspaceCodeSearchOutcome =
  | { kind: "ok"; response: WorkspaceCodeSearchResponse }
  | { kind: "workspace_not_found" }
  | { kind: "invalid_repository_ids"; repositoryIds: string[] }
  | { kind: "symbol_required" };

export interface WorkspaceCodeSearchParams {
  serviceId: string;
  workspaceId: string;
  /** Free text for `search`. For relations, used as the symbol when `symbol` is absent. */
  query: string;
  /** Required for `callers` / `callees`. */
  symbol?: string;
  operation?: CodeRetrievalOperation;
  repositoryIds?: string[];
  limit?: number;
  /** Internal/debug override of the routing Top-K. Clamped to server config. */
  repositoryLimit?: number;
  /** Internal/debug override of the per-graph candidate count. Clamped. */
  perGraphLimit?: number;
  /** `exhaustive` bypasses routing — benchmark/debug only. */
  retrievalMode?: RetrievalMode;
  debug?: boolean;
}

export interface WorkspaceCodeSearchOptions {
  workspaceService: WorkspaceService;
  assetStore: IKnowledgeStore;
  repositoryRetriever: RepositoryRetriever;
  loadCodeGraph: LoadCodeGraphFn;
  config: WorkspaceRetrievalConfig;
  /** Per-tenant reranker. Only consulted when `config.code.rerankEnabled`. */
  rerankerFor?: (serviceId: string) => EvidenceReranker;
  now?: () => number;
}

export class WorkspaceCodeSearchService {
  private readonly workspaceService: WorkspaceService;
  private readonly repositoryRetriever: RepositoryRetriever;
  private readonly codeRetriever: CodeRetriever;
  private readonly config: WorkspaceRetrievalConfig;
  private readonly rerankerFor?: (serviceId: string) => EvidenceReranker;
  private readonly now: () => number;

  constructor(opts: WorkspaceCodeSearchOptions) {
    this.workspaceService = opts.workspaceService;
    this.repositoryRetriever = opts.repositoryRetriever;
    this.config = opts.config;
    this.codeRetriever = new CodeRetriever({
      assetStore: opts.assetStore,
      loadCodeGraph: opts.loadCodeGraph,
      config: opts.config.code,
    });
    if (opts.rerankerFor) this.rerankerFor = opts.rerankerFor;
    this.now = opts.now ?? (() => Date.now());
  }

  async search(params: WorkspaceCodeSearchParams): Promise<WorkspaceCodeSearchOutcome> {
    const startedAt = this.now();
    const codeCfg = this.config.code;
    const operation: CodeRetrievalOperation = params.operation ?? "search";

    // A relation query without a symbol would silently become a text search over the
    // whole graph, which is a different question with a different answer.
    const symbol = params.symbol?.trim() || undefined;
    if (operation !== "search" && !symbol) return { kind: "symbol_required" };

    const limit = clampInt(params.limit, codeCfg.defaultLimit, 1, codeCfg.maxLimit);
    const perGraphLimit = clampInt(params.perGraphLimit, codeCfg.perGraphLimit, 1, 100);
    const repositoryLimit = clampInt(
      params.repositoryLimit,
      this.config.routing.topK,
      1,
      this.config.routing.maxCandidates,
    );
    const mode: RetrievalMode = params.retrievalMode ?? this.config.defaultMode;
    /**
     * Repository profiles are TOPICAL — name, description, tags, wiki titles. Nothing in
     * them is called `LRUCache`, so a bare identifier matches no profile and routing
     * degrades to the deterministic fallback: measured live, `LRUCache` and
     * `createCommand` both fell back and missed their repository, while the split forms
     * "LRU Cache" and "create Command" routed correctly first try.
     *
     * So any single-identifier query — whichever operation asked — is expanded into its
     * words for ROUTING only. Phrases are left untouched, and the symbol lookup always
     * uses the exact name the caller gave.
     */
    const routingSubject = operation === "search" ? params.query : (symbol ?? params.query);
    const routingQuery = looksLikeIdentifier(routingSubject)
      ? identifierToRoutingQuery(routingSubject)
      : routingSubject;

    // ── 1. Route. Identical call to the wiki path: one router, one ranking. ──
    const routed = await routeWorkspace(
      {
        serviceId: params.serviceId,
        workspaceId: params.workspaceId,
        query: routingQuery,
        ...(params.repositoryIds ? { repositoryIds: params.repositoryIds } : {}),
        repositoryLimit,
        mode,
      },
      {
        workspaceService: this.workspaceService,
        repositoryRetriever: this.repositoryRetriever,
        config: this.config,
        now: this.now,
      },
    );
    if (routed.kind === "workspace_not_found") return { kind: "workspace_not_found" };
    if (routed.kind === "invalid_repository_ids") {
      return { kind: "invalid_repository_ids", repositoryIds: routed.repositoryIds };
    }
    const {
      workspace,
      repositories,
      candidates,
      selected,
      selectedIds,
      scoreByRepository,
      routingFallback,
      routingLatencyMs,
    } = routed.routing;

    // Keep workspace order among the selected repositories so ties resolve deterministically.
    const selectedRepositories = repositories.filter((r) =>
      selectedIds.has(r.repository.repository_id),
    );

    // ── 2. Query the selected repositories' graphs ──
    const retrievalStart = this.now();
    const retrieved = await this.codeRetriever.retrieve({
      serviceId: params.serviceId,
      query: params.query,
      ...(symbol ? { symbol } : {}),
      operation,
      repositories: selectedRepositories,
      scoreByRepository,
      perGraphLimit,
    });
    const codeRetrievalLatencyMs = this.now() - retrievalStart;

    // ── 3. Ranking ──
    const rerankStart = this.now();
    let results: KnowledgeEvidence[];
    if (retrieved.evidence.length === 0) {
      results = [];
    } else if (codeCfg.rerankEnabled && this.rerankerFor) {
      results = await this.rerankerFor(params.serviceId).rerank({
        query: operation === "search" ? params.query : `${operation} of ${symbol}`,
        candidates: retrieved.evidence,
        limit,
      });
    } else {
      // Deterministic by default: repository routing score blended with a local-rank
      // prior. `ranking_source` says `fallback`, and `rerank_score` stays null, so this
      // is never mistaken for a semantic judgement.
      results = rankByFallback(retrieved.evidence).slice(0, limit);
    }
    const rerankLatencyMs = this.now() - rerankStart;

    const groups: CodeRepositoryGroup[] = [];
    const groupIndexById = new Map<string, number>();
    results.forEach((item, index) => {
      let groupIndex = groupIndexById.get(item.repository_id);
      if (groupIndex === undefined) {
        groupIndex = groups.length;
        groupIndexById.set(item.repository_id, groupIndex);
        groups.push({
          repository_id: item.repository_id,
          repository_name: item.repository_name,
          result_count: 0,
          result_indexes: [],
        });
      }
      const group = groups[groupIndex];
      group.result_count++;
      group.result_indexes.push(index);
    });

    const graphIdsByRepository = new Map<string, string[]>(
      selectedRepositories.map((r) => [
        r.repository.repository_id,
        r.assets.filter((a) => a.asset_type === "code_graph").map((a) => a.asset_id),
      ]),
    );

    return {
      kind: "ok",
      response: {
        workspace: { workspace_id: workspace.workspace_id, name: workspace.name },
        query: params.query,
        operation,
        results,
        groups,
        failures: retrieved.failures,
        stats: {
          workspace_repository_count: repositories.length,
          repository_candidate_count: candidates.length,
          selected_repository_count: selected.length,
          code_graph_binding_count: retrieved.bindingCount,
          unique_code_graph_count: retrieved.uniqueGraphCount,
          searched_code_graph_count: retrieved.searchedGraphCount,
          failed_code_graph_count: retrieved.failedGraphCount,
          attribution_failure_count: retrieved.failures.length,
          candidate_count: retrieved.evidence.length,
          reranked_candidate_count: results.length,
          returned_count: results.length,
          partial: retrieved.failures.length > 0,
          routing_fallback: routingFallback,
          retrieval_mode: mode,
          ranking_source: results.some((r) => r.ranking_source === "llm") ? "llm" : "fallback",
          operation,
          routing_latency_ms: routingLatencyMs,
          code_retrieval_latency_ms: codeRetrievalLatencyMs,
          rerank_latency_ms: rerankLatencyMs,
          total_latency_ms: this.now() - startedAt,
        },
        ...(params.debug
          ? {
              debug: {
                selected_repositories: toSelectedRepositories(selected, mode).map((r) => ({
                  ...r,
                  code_graph_ids: graphIdsByRepository.get(r.repository_id) ?? [],
                })),
              },
            }
          : {}),
      },
    };
  }
}
