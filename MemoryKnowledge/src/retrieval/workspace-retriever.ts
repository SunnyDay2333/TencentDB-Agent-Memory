/**
 * WorkspaceRetriever — one query across the right subset of a Workspace's wikis.
 *
 *     query
 *       → load Workspace
 *       → RepositoryRetriever              (which repositories?)
 *       → Top-K repositories
 *       → resolve their wiki assets
 *       → parallel wiki search             (the EXISTING single-wiki engine)
 *       → evidence normalisation
 *       → global reranker                  (one comparable ordering)
 *       → Top-N evidence
 *
 * What changed from the prototype, and why:
 *
 *   - It no longer fans out to every wiki in the Workspace. A ten-repository Workspace
 *     used to cost ten index queries per question regardless of what was asked. Routing
 *     opens the few repositories that plausibly hold the answer. Exhaustive fan-out is
 *     kept, but only as an explicit `retrieval_mode: "exhaustive"` baseline for
 *     benchmarking and debugging — never as a silent shortcut for "small workspace".
 *   - Cross-wiki RRF is gone. See `evidence.ts` for why it was never a relevance signal.
 *     Ordering now comes from the reranker, and every item says which one ranked it.
 *   - Concurrency is server configuration, not a request parameter.
 *
 * What deliberately did NOT change: the wiki engine is called through the same
 * `wikiMgr.search` as a single-wiki query (indexes are never merged), every wiki keeps
 * its own error boundary, partial results are always returned with an explicit
 * `failures[]`, and attribution back to the owning repository survives everything.
 */

import pLimit from "p-limit";

import type { SearchResponse } from "../engines/wiki/types.js";
import type { IKnowledgeStore } from "../store/types.js";
import type { WorkspaceService } from "../store/workspace-service.js";
import type { KnowledgeEvidence, WikiEvidenceMetadata } from "./evidence.js";
import type { RetrievalMode, WorkspaceRetrievalConfig } from "./config.js";
import type { EvidenceReranker } from "./reranker.js";
import { FallbackEvidenceReranker } from "./reranker.js";
import type { RepositoryCandidate, RepositoryRetriever } from "./repository-retriever.js";
import { ExhaustiveRepositoryRetriever } from "./repository-retriever.js";

/** Why one wiki produced no evidence. Never silently dropped. */
export type WikiFailureReason = "not_found" | "not_ready" | "error" | "timeout";

export interface WikiFailure {
  repository_id: string;
  repository_name: string;
  asset_id: string;
  reason: WikiFailureReason;
  /** Present for `reason: "error"`; truncated engine message. */
  message?: string;
  /** Present for `reason: "not_ready"`; the status that blocked the query. */
  status?: string;
}

export interface RepositoryGroup {
  repository_id: string;
  repository_name: string;
  result_count: number;
  /** Indexes into the global `results` array — no duplication of evidence bodies. */
  result_indexes: number[];
}

/** One selected repository, echoed back under `debug` so a routing decision is auditable. */
export interface SelectedRepository {
  repository_id: string;
  repository_name: string;
  routing_score: number;
  matched_fields?: string[];
}

/**
 * Search statistics.
 *
 * The binding graph is many-to-many: one wiki can be bound by several repositories, and
 * one repository can bind several wikis. "How many wikis" is ambiguous without saying
 * which count, so each dimension is named:
 *
 *   workspace_repository_count  repositories in the Workspace (the routing universe)
 *   repository_candidate_count  repositories the router scored
 *   selected_repository_count   repositories actually opened (≤ candidate count)
 *   wiki_binding_count          Repository↔Wiki binding rows inside the SELECTED set
 *   unique_wiki_count           distinct wiki assets behind those bindings
 *   searched_wiki_count         distinct wikis the engine actually queried — a wiki
 *                               shared by N repositories is searched ONCE
 *   failed_wiki_count           distinct wikis that could not be queried
 *   attribution_failure_count   `failures[]` length: one entry per (repository, wiki)
 */
export interface WorkspaceSearchStats {
  workspace_repository_count: number;
  repository_candidate_count: number;
  selected_repository_count: number;
  wiki_binding_count: number;
  unique_wiki_count: number;
  searched_wiki_count: number;
  failed_wiki_count: number;
  attribution_failure_count: number;
  candidate_count: number;
  reranked_candidate_count: number;
  returned_count: number;
  partial: boolean;

  /** True when routing found no lexical signal and fell back to a deterministic pick. */
  routing_fallback: boolean;
  /** Which strategy ran. `exhaustive` means routing was bypassed on purpose. */
  retrieval_mode: RetrievalMode;
  /** Which component produced the final ordering. */
  ranking_source: "llm" | "fallback";

  routing_latency_ms: number;
  retrieval_latency_ms: number;
  rerank_latency_ms: number;
  total_latency_ms: number;
}

/** Extra detail for operators. Never returned to a plain Agent request. */
export interface WorkspaceSearchDebug {
  selected_repositories: SelectedRepository[];
}

export interface WorkspaceSearchResponse {
  workspace: { workspace_id: string; name: string };
  query: string;
  results: KnowledgeEvidence[];
  groups: RepositoryGroup[];
  failures: WikiFailure[];
  stats: WorkspaceSearchStats;
  debug?: WorkspaceSearchDebug;
}

export type WorkspaceSearchOutcome =
  | { kind: "ok"; response: WorkspaceSearchResponse }
  | { kind: "workspace_not_found" }
  | { kind: "invalid_repository_ids"; repositoryIds: string[] };

export interface WorkspaceSearchParams {
  serviceId: string;
  workspaceId: string;
  query: string;
  /**
   * Caller-pinned repository subset. Narrows the routing universe BEFORE routing runs,
   * so an explicit choice is respected but still ranked. Members must belong to the
   * Workspace.
   */
  repositoryIds?: string[];
  limit?: number;
  /** Internal/debug override of the routing Top-K. Clamped to server config. */
  repositoryLimit?: number;
  /** Internal/debug override of the per-wiki candidate count. Clamped. */
  perWikiLimit?: number;
  /** `exhaustive` bypasses routing — benchmark/debug only. */
  retrievalMode?: RetrievalMode;
  /** Attach `debug.selected_repositories` to the response. */
  debug?: boolean;
}

/** Injected wiki query — the existing `wikiMgr.search`, or a fixture in tests. */
export type WikiSearchFn = (
  wikiId: string,
  query: string,
  limit: number,
) => SearchResponse | Promise<SearchResponse>;

export interface WorkspaceRetrieverOptions {
  workspaceService: WorkspaceService;
  /** Wiki metadata store — resolves existence, tenancy and readiness. */
  assetStore: IKnowledgeStore;
  searchWiki: WikiSearchFn;
  repositoryRetriever: RepositoryRetriever;
  config: WorkspaceRetrievalConfig;
  /**
   * Per-tenant reranker factory. Returning the deterministic reranker is a valid
   * answer — search must work on a deployment with no LLM configured.
   */
  rerankerFor?: (serviceId: string) => EvidenceReranker;
  /** Injected in tests so latency fields are deterministic. */
  now?: () => number;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/** Run `task`, resolving to a timeout marker if it outlives `ms`. */
async function withTimeout<T>(
  task: () => Promise<T>,
  ms: number,
): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean; error?: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<{ ok: false; timedOut: true }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, timedOut: true }), ms);
    });
    const result = await Promise.race([
      task().then((value) => ({ ok: true as const, value })),
      timeout,
    ]);
    return result;
  } catch (err) {
    return { ok: false, timedOut: false, error: err instanceof Error ? err.message : String(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** One (repository, wiki) pair that passed validation and is worth querying. */
interface SearchTarget {
  repositoryId: string;
  repositoryName: string;
  repositoryOrder: number;
  repositoryScore: number | null;
  wikiId: string;
  wikiName: string;
}

export class WorkspaceRetriever {
  private readonly workspaceService: WorkspaceService;
  private readonly assetStore: IKnowledgeStore;
  private readonly searchWiki: WikiSearchFn;
  private readonly repositoryRetriever: RepositoryRetriever;
  private readonly exhaustiveRetriever = new ExhaustiveRepositoryRetriever();
  private readonly config: WorkspaceRetrievalConfig;
  private readonly rerankerFor: (serviceId: string) => EvidenceReranker;
  private readonly now: () => number;

  constructor(opts: WorkspaceRetrieverOptions) {
    this.workspaceService = opts.workspaceService;
    this.assetStore = opts.assetStore;
    this.searchWiki = opts.searchWiki;
    this.repositoryRetriever = opts.repositoryRetriever;
    this.config = opts.config;
    const fallback = new FallbackEvidenceReranker();
    this.rerankerFor = opts.rerankerFor ?? (() => fallback);
    this.now = opts.now ?? (() => Date.now());
  }

  async search(params: WorkspaceSearchParams): Promise<WorkspaceSearchOutcome> {
    const startedAt = this.now();
    const wikiCfg = this.config.wiki;
    const limit = clampInt(params.limit, wikiCfg.defaultLimit, 1, wikiCfg.maxLimit);
    const perWikiLimit = clampInt(params.perWikiLimit, wikiCfg.perWikiLimit, 1, 50);
    const repositoryLimit = clampInt(
      params.repositoryLimit,
      this.config.routing.topK,
      1,
      this.config.routing.maxCandidates,
    );
    const mode: RetrievalMode = params.retrievalMode ?? this.config.defaultMode;

    const expanded = this.workspaceService.expandWorkspace(
      params.serviceId,
      params.workspaceId,
      params.repositoryIds,
    );
    if (!expanded) return { kind: "workspace_not_found" };
    if (expanded.unknownRepositoryIds.length > 0) {
      // Searching a smaller set than asked for would look like "no evidence exists".
      return { kind: "invalid_repository_ids", repositoryIds: expanded.unknownRepositoryIds };
    }

    const { workspace, repositories } = expanded;
    const workspaceRepositoryCount = repositories.length;
    const repositoryIds = repositories.map((r) => r.repository.repository_id);
    const repositoryNames = new Map(
      repositories.map((r) => [r.repository.repository_id, r.repository.name]),
    );

    // ── 1. Routing ──
    const routingStart = this.now();
    const retriever = mode === "exhaustive" ? this.exhaustiveRetriever : this.repositoryRetriever;
    const candidates = await retriever.retrieve({
      serviceId: params.serviceId,
      workspaceId: params.workspaceId,
      query: params.query,
      limit: repositoryLimit,
      repositoryIds,
      repositoryNames,
    });
    const routingLatencyMs = this.now() - routingStart;

    const selected =
      mode === "exhaustive" ? candidates : candidates.slice(0, repositoryLimit);
    const routingFallback =
      mode === "routed" && selected.length > 0 && selected.every((c) => c.routingSource === "fallback");
    const scoreByRepository = new Map(
      selected.map((c) => [
        c.repositoryId,
        // In exhaustive mode no routing happened, so there is no routing score to report.
        mode === "exhaustive" ? null : c.routingScore,
      ]),
    );
    const selectedIds = new Set(selected.map((c) => c.repositoryId));

    // ── 2. Resolve wiki assets of the selected repositories ──
    const targets: SearchTarget[] = [];
    const failures: WikiFailure[] = [];
    const scopedWikiIds = new Set<string>();
    const failedWikiIds = new Set<string>();
    let wikiBindingCount = 0;

    repositories.forEach((entry, repositoryOrder) => {
      const repositoryId = entry.repository.repository_id;
      if (!selectedIds.has(repositoryId)) return;

      for (const asset of entry.assets) {
        // A `code_graph` binding is skipped silently: it is a different modality, not a
        // failure of this wiki query.
        if (asset.asset_type !== "wiki") continue;
        wikiBindingCount++;
        scopedWikiIds.add(asset.asset_id);

        const base = {
          repository_id: repositoryId,
          repository_name: entry.repository.name,
          asset_id: asset.asset_id,
        };
        // Service-scoped lookup: a wiki deleted or belonging elsewhere resolves to null.
        const wiki = this.assetStore.getWikiById(params.serviceId, asset.asset_id);
        if (!wiki) {
          failures.push({ ...base, reason: "not_found" });
          failedWikiIds.add(asset.asset_id);
          continue;
        }
        if (wiki.status !== "ready") {
          failures.push({ ...base, reason: "not_ready", status: wiki.status });
          failedWikiIds.add(asset.asset_id);
          continue;
        }
        targets.push({
          repositoryId,
          repositoryName: entry.repository.name,
          repositoryOrder,
          repositoryScore: scoreByRepository.get(repositoryId) ?? null,
          wikiId: wiki.wiki_id,
          wikiName: wiki.name,
        });
      }
    });

    // ── 3. Parallel wiki search, bounded and individually timed out ──
    const retrievalStart = this.now();
    const uniqueWikiIds = [...new Set(targets.map((t) => t.wikiId))];
    const limitFn = pLimit(wikiCfg.concurrency);
    const outcomes = await Promise.all(
      uniqueWikiIds.map((wikiId) =>
        limitFn(async () => {
          const result = await withTimeout(
            async () => this.searchWiki(wikiId, params.query, perWikiLimit),
            wikiCfg.timeoutMs,
          );
          return { wikiId, result };
        }),
      ),
    );
    const retrievalLatencyMs = this.now() - retrievalStart;

    const responseByWiki = new Map<string, SearchResponse>();
    const failureByWiki = new Map<string, { reason: "error" | "timeout"; message?: string }>();
    for (const { wikiId, result } of outcomes) {
      if (result.ok) responseByWiki.set(wikiId, result.value);
      else if (result.timedOut) {
        failureByWiki.set(wikiId, {
          reason: "timeout",
          message: `wiki search exceeded ${wikiCfg.timeoutMs}ms`,
        });
      } else failureByWiki.set(wikiId, { reason: "error", message: result.error });
    }

    // ── 4. Evidence normalisation ──
    const evidence: KnowledgeEvidence[] = [];
    const searchedWikiIds = new Set<string>();

    for (const target of targets) {
      const failure = failureByWiki.get(target.wikiId);
      if (failure) {
        // One entry per (repository, wiki) so attribution survives, but the wiki itself
        // is only counted once in `failed_wiki_count`.
        failures.push({
          repository_id: target.repositoryId,
          repository_name: target.repositoryName,
          asset_id: target.wikiId,
          reason: failure.reason,
          ...(failure.message ? { message: failure.message.slice(0, 500) } : {}),
        });
        failedWikiIds.add(target.wikiId);
        continue;
      }
      searchedWikiIds.add(target.wikiId);
      const response = responseByWiki.get(target.wikiId);
      if (!response) continue;

      response.results.forEach((hit, index) => {
        const pageRef = hit.path;
        const metadata: WikiEvidenceMetadata = {
          wiki_id: target.wikiId,
          wiki_name: target.wikiName,
          page_ref: pageRef,
          page_type: hit.type,
          ...(hit.hop !== undefined ? { hop: hit.hop } : {}),
        };
        evidence.push({
          repository_id: target.repositoryId,
          repository_name: target.repositoryName,
          source_type: "wiki",
          asset_id: target.wikiId,
          title: hit.title,
          location: pageRef,
          // Verbatim from the engine — never rewritten or LLM-generated.
          snippet: hit.snippet,
          repository_score: target.repositoryScore,
          local_rank: index + 1,
          raw_score: typeof hit.score === "number" ? hit.score : null,
          // Filled in by the reranker below; no ordering signal exists yet.
          rerank_score: null,
          ranking_score: 0,
          ranking_source: "fallback",
          metadata,
        });
      });
    }

    // ── 5. Global rerank ──
    const rerankStart = this.now();
    const results =
      evidence.length > 0
        ? await this.rerankerFor(params.serviceId).rerank({
            query: params.query,
            candidates: evidence,
            limit,
          })
        : [];
    const rerankLatencyMs = this.now() - rerankStart;

    // Groups reference global indexes so evidence bodies are never duplicated.
    const groups: RepositoryGroup[] = [];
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

    const response: WorkspaceSearchResponse = {
      workspace: { workspace_id: workspace.workspace_id, name: workspace.name },
      query: params.query,
      results,
      groups,
      failures,
      stats: {
        workspace_repository_count: workspaceRepositoryCount,
        repository_candidate_count: candidates.length,
        selected_repository_count: selected.length,
        wiki_binding_count: wikiBindingCount,
        unique_wiki_count: scopedWikiIds.size,
        searched_wiki_count: searchedWikiIds.size,
        failed_wiki_count: failedWikiIds.size,
        attribution_failure_count: failures.length,
        candidate_count: evidence.length,
        reranked_candidate_count: results.length,
        returned_count: results.length,
        partial: failures.length > 0,
        routing_fallback: routingFallback,
        retrieval_mode: mode,
        ranking_source: results.some((r) => r.ranking_source === "llm") ? "llm" : "fallback",
        routing_latency_ms: routingLatencyMs,
        retrieval_latency_ms: retrievalLatencyMs,
        rerank_latency_ms: rerankLatencyMs,
        total_latency_ms: this.now() - startedAt,
      },
      ...(params.debug ? { debug: { selected_repositories: toSelected(selected, mode) } } : {}),
    };

    return { kind: "ok", response };
  }
}

function toSelected(candidates: RepositoryCandidate[], mode: RetrievalMode): SelectedRepository[] {
  return candidates.map((c) => ({
    repository_id: c.repositoryId,
    repository_name: c.repositoryName,
    // Exhaustive mode ran no routing, so reporting a score would be a fiction.
    routing_score: mode === "exhaustive" ? 0 : c.routingScore,
    ...(c.matchedFields && c.matchedFields.length > 0 ? { matched_fields: c.matchedFields } : {}),
  }));
}
