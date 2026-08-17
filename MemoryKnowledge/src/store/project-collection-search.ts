/**
 * ProjectCollectionSearchService — one query across every wiki in a collection (design §8).
 *
 * What it does: expand Collection → Projects → bound wikis, query each wiki through the
 * EXISTING single-wiki engine under bounded concurrency, attribute every hit back to its
 * project, fuse the per-wiki rankings with RRF, and return evidence plus an explicit
 * failure report.
 *
 * What it deliberately does NOT do:
 *   - merge ten wiki indexes into one big index (each wiki keeps its own index.db);
 *   - compare raw BM25 scores across wikis (only `fusion_score` orders globally);
 *   - let one broken wiki fail the whole request (every wiki has its own error boundary);
 *   - draw conclusions. It returns evidence with locations; the Harness does the reasoning.
 *
 * The wiki engine is injected as `searchWiki` so the fusion/attribution/partial-failure
 * logic is testable without an LLM, a network, or a real index.
 */

import pLimit from "p-limit";

import type { SearchResponse } from "../engines/wiki/types.js";
import type { KnowledgeEvidence, WikiEvidenceMetadata } from "./evidence.js";
import type { IKnowledgeStore, ProjectCollectionRow } from "./types.js";
import type { ProjectCollectionService } from "./project-collection-service.js";
import { fuseByRrf, type RankedCandidate } from "./rrf.js";

// ── Server-side bounds. Client values are clamped, never trusted (design §8.1). ──

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 200;
export const DEFAULT_PER_WIKI_LIMIT = 10;
export const MAX_PER_WIKI_LIMIT = 50;
export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 10;

/** Why one wiki produced no evidence. Never silently dropped. */
export type WikiFailureReason = "not_found" | "not_ready" | "error";

export interface WikiFailure {
  project_id: string;
  project_name: string;
  asset_id: string;
  reason: WikiFailureReason;
  /** Present for `reason: "error"`; truncated engine message. */
  message?: string;
  /** Present for `reason: "not_ready"`; the status that blocked the query. */
  status?: string;
}

export interface ProjectGroup {
  project_id: string;
  project_name: string;
  result_count: number;
  /** Indexes into the global `results` array — no duplication of evidence bodies. */
  result_indexes: number[];
}

/**
 * Search statistics.
 *
 * The binding graph is many-to-many: one wiki can be bound by several projects, and
 * one project can bind several wikis. Counting "wikis" without saying *which* count
 * is ambiguous, so each dimension is named explicitly:
 *
 *   wiki_binding_count        — Project↔Wiki binding rows in scope (10 projects each
 *                               binding the same wiki → 10)
 *   unique_wiki_count         — distinct wiki assets behind those bindings (→ 1)
 *   searched_wiki_count       — distinct wikis the engine actually queried. A wiki
 *                               shared by N projects is searched ONCE and counted once.
 *   failed_wiki_count         — distinct wikis that could not be queried (counted once,
 *                               however many projects bind them)
 *   attribution_failure_count — `failures[]` length: one entry per (project, wiki), so
 *                               a Harness can see exactly which projects lost evidence
 *
 * `wiki_count` is kept as a backward-compatible alias of `wiki_binding_count`.
 */
export interface CrossWikiSearchStats {
  project_count: number;
  wiki_binding_count: number;
  unique_wiki_count: number;
  /** @deprecated Alias of `wiki_binding_count`; prefer the explicit field. */
  wiki_count: number;
  /** Distinct wikis successfully queried — NOT incremented per owning project. */
  searched_wiki_count: number;
  /** Distinct wikis that failed — NOT incremented per owning project. */
  failed_wiki_count: number;
  /** `failures[]` length: per-(project, wiki) attribution entries. */
  attribution_failure_count: number;
  candidate_count: number;
  returned_count: number;
  partial: boolean;
}

export interface CrossWikiSearchResponse {
  collection: { collection_id: string; name: string };
  query: string;
  results: KnowledgeEvidence[];
  groups: ProjectGroup[];
  failures: WikiFailure[];
  stats: CrossWikiSearchStats;
}

export type CrossWikiSearchOutcome =
  | { kind: "ok"; response: CrossWikiSearchResponse }
  | { kind: "collection_not_found" }
  | { kind: "invalid_project_ids"; projectIds: string[] };

export interface CrossWikiSearchParams {
  serviceId: string;
  collectionId: string;
  query: string;
  projectIds?: string[];
  limit?: number;
  perWikiLimit?: number;
  concurrency?: number;
}

/** Injected wiki query — the existing `wikiMgr.search`, or a fixture in tests. */
export type WikiSearchFn = (
  wikiId: string,
  query: string,
  limit: number,
) => SearchResponse | Promise<SearchResponse>;

export interface ProjectCollectionSearchOptions {
  collectionService: ProjectCollectionService;
  /** Wiki metadata store — resolves existence, tenancy and readiness. */
  assetStore: IKnowledgeStore;
  searchWiki: WikiSearchFn;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

/** One (project, wiki) pair that passed validation and is worth querying. */
interface SearchTarget {
  projectId: string;
  projectName: string;
  projectOrder: number;
  wikiId: string;
  wikiName: string;
}

export class ProjectCollectionSearchService {
  private readonly collectionService: ProjectCollectionService;
  private readonly assetStore: IKnowledgeStore;
  private readonly searchWiki: WikiSearchFn;

  constructor(opts: ProjectCollectionSearchOptions) {
    this.collectionService = opts.collectionService;
    this.assetStore = opts.assetStore;
    this.searchWiki = opts.searchWiki;
  }

  async search(params: CrossWikiSearchParams): Promise<CrossWikiSearchOutcome> {
    const limit = clampInt(params.limit, DEFAULT_LIMIT, 1, MAX_LIMIT);
    const perWikiLimit = clampInt(params.perWikiLimit, DEFAULT_PER_WIKI_LIMIT, 1, MAX_PER_WIKI_LIMIT);
    const concurrency = clampInt(params.concurrency, DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY);

    const expanded = this.collectionService.expandCollection(
      params.serviceId,
      params.collectionId,
      params.projectIds,
    );
    if (!expanded) return { kind: "collection_not_found" };
    if (expanded.unknownProjectIds.length > 0) {
      // Searching a smaller set than asked for would look like "no evidence exists".
      return { kind: "invalid_project_ids", projectIds: expanded.unknownProjectIds };
    }

    const { collection, projects } = expanded;
    const targets: SearchTarget[] = [];
    const failures: WikiFailure[] = [];
    let wikiBindingCount = 0;
    // Distinct wiki assets in scope, and the distinct ones that failed. Both are
    // counted per ASSET, never per binding, so a wiki shared by ten projects
    // contributes exactly one to each.
    const scopedWikiIds = new Set<string>();
    const failedWikiIds = new Set<string>();

    projects.forEach((entry, projectOrder) => {
      for (const asset of entry.assets) {
        // Phase 2 only queries wiki assets; a reserved `code_graph` binding is skipped
        // silently because it is not a failure of this query, just a different modality.
        if (asset.asset_type !== "wiki") continue;
        wikiBindingCount++;
        scopedWikiIds.add(asset.asset_id);

        const base = { project_id: entry.project.project_id, project_name: entry.project.name, asset_id: asset.asset_id };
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
          projectId: entry.project.project_id,
          projectName: entry.project.name,
          projectOrder,
          wikiId: wiki.wiki_id,
          wikiName: wiki.name,
        });
      }
    });

    // The same wiki can be bound by two projects. Query the index once and attribute the
    // hits to every owning project — one engine call, but no lost project semantics.
    const uniqueWikiIds = [...new Set(targets.map((t) => t.wikiId))];
    const limitFn = pLimit(concurrency);
    const outcomes = await Promise.all(
      uniqueWikiIds.map((wikiId) =>
        limitFn(async (): Promise<{ wikiId: string; response?: SearchResponse; error?: string }> => {
          try {
            // Each wiki gets its own error boundary; a throw here cannot reach the caller.
            const response = await this.searchWiki(wikiId, params.query, perWikiLimit);
            return { wikiId, response };
          } catch (err) {
            return { wikiId, error: err instanceof Error ? err.message : String(err) };
          }
        }),
      ),
    );

    const responseByWiki = new Map<string, SearchResponse>();
    const errorByWiki = new Map<string, string>();
    for (const o of outcomes) {
      if (o.response) responseByWiki.set(o.wikiId, o.response);
      else if (o.error !== undefined) errorByWiki.set(o.wikiId, o.error);
    }

    const candidates: RankedCandidate<KnowledgeEvidence>[] = [];
    // Distinct wikis the engine actually returned for. Incremented from the unique
    // response map, NOT once per owning project.
    const searchedWikiIds = new Set<string>();

    for (const target of targets) {
      const error = errorByWiki.get(target.wikiId);
      if (error !== undefined) {
        // One failure entry per (project, wiki) so attribution survives, but the
        // wiki itself is only counted once in `failed_wiki_count`.
        failures.push({
          project_id: target.projectId,
          project_name: target.projectName,
          asset_id: target.wikiId,
          reason: "error",
          message: error.slice(0, 500),
        });
        failedWikiIds.add(target.wikiId);
        continue;
      }
      searchedWikiIds.add(target.wikiId);
      const response = responseByWiki.get(target.wikiId);
      if (!response) continue;

      response.results.forEach((hit, index) => {
        const localRank = index + 1;
        const pageRef = hit.path;
        const metadata: WikiEvidenceMetadata = {
          wiki_id: target.wikiId,
          wiki_name: target.wikiName,
          page_ref: pageRef,
          page_type: hit.type,
          ...(hit.hop !== undefined ? { hop: hit.hop } : {}),
        };
        const evidence: KnowledgeEvidence = {
          project_id: target.projectId,
          project_name: target.projectName,
          source_type: "wiki",
          asset_id: target.wikiId,
          title: hit.title,
          location: pageRef,
          // Verbatim from the engine — never rewritten or LLM-generated.
          snippet: hit.snippet,
          local_rank: localRank,
          raw_score: typeof hit.score === "number" ? hit.score : null,
          // Overwritten with the fused value below; RRF is the only cross-wiki score.
          fusion_score: 0,
          metadata,
        };
        candidates.push({
          // Same wiki under two projects stays two pieces of evidence on purpose.
          key: `${target.projectId}|${target.wikiId}|${pageRef}`,
          projectOrder: target.projectOrder,
          wikiId: target.wikiId,
          pageRef,
          localRank,
          payload: evidence,
        });
      });
    }

    const fused = fuseByRrf(candidates);
    const results = fused.slice(0, limit).map((f) => ({ ...f.payload, fusion_score: f.fusionScore }));

    // Groups reference global indexes so evidence bodies are never duplicated.
    const groups: ProjectGroup[] = [];
    const groupIndexById = new Map<string, number>();
    results.forEach((evidence, index) => {
      let groupIndex = groupIndexById.get(evidence.project_id);
      if (groupIndex === undefined) {
        groupIndex = groups.length;
        groupIndexById.set(evidence.project_id, groupIndex);
        groups.push({
          project_id: evidence.project_id,
          project_name: evidence.project_name,
          result_count: 0,
          result_indexes: [],
        });
      }
      const group = groups[groupIndex];
      group.result_count++;
      group.result_indexes.push(index);
    });

    return {
      kind: "ok",
      response: {
        collection: collectionRef(collection),
        query: params.query,
        results,
        groups,
        failures,
        stats: {
          project_count: projects.length,
          wiki_binding_count: wikiBindingCount,
          unique_wiki_count: scopedWikiIds.size,
          wiki_count: wikiBindingCount,
          searched_wiki_count: searchedWikiIds.size,
          failed_wiki_count: failedWikiIds.size,
          attribution_failure_count: failures.length,
          candidate_count: fused.length,
          returned_count: results.length,
          partial: failures.length > 0,
        },
      },
    };
  }
}

function collectionRef(row: ProjectCollectionRow): { collection_id: string; name: string } {
  return { collection_id: row.collection_id, name: row.name };
}
