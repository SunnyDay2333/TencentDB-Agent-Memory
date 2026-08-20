/**
 * WorkspaceRelationSearchService — the read side.
 *
 * Everything an Agent or the API can ask about relations goes through here: list them,
 * filter them, and get them back as `KnowledgeEvidence` so a relation answer sits in the
 * same envelope as a wiki page or a code symbol.
 *
 * Two rules this service enforces that the store cannot:
 *
 *   1. Only VERIFIED relations are ever returned to an Agent. `stale` rows are readable
 *      through an explicit flag for operators, and candidates are not stored at all.
 *   2. `scope: "workspace"` appears on relation evidence and NOWHERE else. Code evidence
 *      keeps `scope: "repository"`, so an Agent reading a mixed result set can always
 *      tell which items may be composed across repositories and which may not.
 *
 * There is no reranker here, deliberately. A relation's ordering signal is its
 * confidence, which is deterministic and explainable from its own signals; running an
 * LLM over it would replace a number a reader can verify with one they cannot.
 */

import type {
  CrossRepositoryRelationEvidenceMetadata,
  KnowledgeEvidence,
} from "../retrieval/evidence.js";
import type { WorkspaceService } from "../store/workspace-service.js";
import type { IWorkspaceRelationStore, RelationQuery } from "./store/relation-store.js";
import {
  PHASE_2B_RELATION_TYPES,
  type CrossRepositoryRelationType,
  type RelationStatus,
  type VerifiedCrossRepositoryRelation,
} from "./types.js";
import {
  buildRelationGraphView,
  type WorkspaceRelationGraphView,
} from "./workspace-relation-graph.js";

export interface RelationSearchParams {
  serviceId: string;
  workspaceId: string;
  /**
   * Free text. Matched against repository names, symbols, files and relation type —
   * a filter over already-verified relations, never a way to create one.
   */
  query?: string;
  /** Relations where this repository is either endpoint. */
  repositoryId?: string;
  /** Exact symbol on either endpoint. */
  symbol?: string;
  relationTypes?: CrossRepositoryRelationType[];
  minConfidence?: number;
  limit?: number;
  offset?: number;
  /** Operator-only: include `stale` rows. Never set for an Agent-facing call. */
  includeStale?: boolean;
}

export interface RelationSearchStats {
  workspace_repository_count: number;
  matched_count: number;
  returned_count: number;
  by_type: Record<string, number>;
  /** Verified relations stored for this workspace, before any filter. */
  stored_relation_count: number;
  supported_relation_types: CrossRepositoryRelationType[];
  latency_ms: number;
}

export interface RelationSearchResponse {
  workspace: { workspace_id: string; name: string };
  relations: VerifiedCrossRepositoryRelation[];
  /** The same relations in the shared evidence envelope, for Agent consumption. */
  results: KnowledgeEvidence[];
  stats: RelationSearchStats;
}

export type RelationSearchOutcome =
  | { kind: "ok"; response: RelationSearchResponse }
  | { kind: "workspace_not_found" };

export type RelationGraphOutcome =
  | { kind: "ok"; graph: WorkspaceRelationGraphView; workspace: { workspace_id: string; name: string } }
  | { kind: "workspace_not_found" };

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
/** Candidate pool pulled from the store before free-text filtering narrows it. */
const SCAN_LIMIT = 1000;

export interface RelationSearchOptions {
  workspaceService: WorkspaceService;
  relationStore: IWorkspaceRelationStore;
  now?: () => number;
}

export class WorkspaceRelationSearchService {
  private readonly workspaceService: WorkspaceService;
  private readonly relationStore: IWorkspaceRelationStore;
  private readonly now: () => number;

  constructor(opts: RelationSearchOptions) {
    this.workspaceService = opts.workspaceService;
    this.relationStore = opts.relationStore;
    this.now = opts.now ?? (() => Date.now());
  }

  search(params: RelationSearchParams): RelationSearchOutcome {
    const startedAt = this.now();
    const expanded = this.workspaceService.expandWorkspace(params.serviceId, params.workspaceId);
    if (!expanded) return { kind: "workspace_not_found" };
    const { workspace, repositories } = expanded;

    const limit = Math.max(1, Math.min(params.limit ?? DEFAULT_LIMIT, MAX_LIMIT));
    const offset = Math.max(0, params.offset ?? 0);
    const statuses: RelationStatus[] = params.includeStale ? ["verified", "stale"] : ["verified"];

    const query: RelationQuery = {
      workspaceId: workspace.workspace_id,
      statuses,
      // Free text is applied in memory below, so the store call must not also paginate:
      // it would page over the pre-filter set and drop matches.
      limit: params.query ? SCAN_LIMIT : limit,
      ...(params.query ? {} : { offset }),
      ...(params.repositoryId ? { repositoryId: params.repositoryId } : {}),
      ...(params.symbol ? { symbol: params.symbol } : {}),
      ...(params.relationTypes && params.relationTypes.length > 0
        ? { relationTypes: params.relationTypes }
        : {}),
      ...(params.minConfidence !== undefined ? { minConfidence: params.minConfidence } : {}),
    };

    let matched = this.relationStore.query(params.serviceId, query);

    const nameById = new Map(repositories.map((r) => [r.repository.repository_id, r.repository.name]));

    if (params.query) {
      const terms = params.query
        .toLowerCase()
        .split(/[^a-z0-9_$@/.-]+/i)
        .map((t) => t.trim())
        .filter((t) => t.length > 1);
      if (terms.length > 0) {
        matched = matched.filter((relation) => {
          const haystack = relationHaystack(relation, nameById);
          // Every term must appear: a relation search is a filter, so widening it to
          // "any term" would return the whole workspace for a two-word question.
          return terms.every((term) => haystack.includes(term));
        });
      }
    }

    const page = params.query ? matched.slice(offset, offset + limit) : matched;

    const byType: Record<string, number> = {};
    for (const relation of matched) {
      byType[relation.type] = (byType[relation.type] ?? 0) + 1;
    }

    return {
      kind: "ok",
      response: {
        workspace: { workspace_id: workspace.workspace_id, name: workspace.name },
        relations: page,
        results: page.map((relation, index) => toEvidence(relation, index + 1, nameById)),
        stats: {
          workspace_repository_count: repositories.length,
          matched_count: matched.length,
          returned_count: page.length,
          by_type: byType,
          stored_relation_count: this.relationStore.countByType(
            params.serviceId,
            workspace.workspace_id,
          ).total,
          supported_relation_types: [...PHASE_2B_RELATION_TYPES],
          latency_ms: this.now() - startedAt,
        },
      },
    };
  }

  /** Repository-level overview of the workspace's crossing edges. */
  graph(params: { serviceId: string; workspaceId: string }): RelationGraphOutcome {
    const expanded = this.workspaceService.expandWorkspace(params.serviceId, params.workspaceId);
    if (!expanded) return { kind: "workspace_not_found" };
    const { workspace, repositories } = expanded;

    const relations = this.relationStore.query(params.serviceId, {
      workspaceId: workspace.workspace_id,
      statuses: ["verified"],
      limit: MAX_LIMIT * 2,
    });

    return {
      kind: "ok",
      workspace: { workspace_id: workspace.workspace_id, name: workspace.name },
      graph: buildRelationGraphView({
        workspaceId: workspace.workspace_id,
        relations,
        repositories: repositories.map((r) => ({
          repository_id: r.repository.repository_id,
          name: r.repository.name,
        })),
      }),
    };
  }
}

/** Lower-cased text a free-text filter matches against. Never shown to a caller. */
function relationHaystack(
  relation: VerifiedCrossRepositoryRelation,
  nameById: Map<string, string>,
): string {
  return [
    relation.type,
    relation.resolver,
    nameById.get(relation.source.repositoryId) ?? "",
    nameById.get(relation.target.repositoryId) ?? "",
    relation.source.symbol ?? "",
    relation.source.qualifiedName ?? "",
    relation.source.file ?? "",
    relation.target.symbol ?? "",
    relation.target.qualifiedName ?? "",
    relation.target.file ?? "",
    ...relation.evidence.map((e) => `${e.kind} ${e.snippet ?? ""}`),
  ]
    .join(" ")
    .toLowerCase();
}

/** `repo/file#Symbol:line` — enough to re-open exactly what the endpoint points at. */
function endpointLocation(
  endpoint: VerifiedCrossRepositoryRelation["source"],
  repositoryName: string,
): string {
  if (!endpoint.file) return repositoryName;
  const symbol = endpoint.symbol ? `#${endpoint.symbol}` : "";
  const line = endpoint.line !== undefined ? `:${endpoint.line}` : "";
  return `${repositoryName}/${endpoint.file}${symbol}${line}`;
}

/**
 * A relation as `KnowledgeEvidence`.
 *
 * `repository_id` is the SOURCE. A relation belongs to the repository that declares it —
 * `gateway` depends on `auth-sdk`, and it is the gateway's code that shows it — so
 * grouping by `repository_id` groups by "who has this dependency", which is what a
 * caller asking about a repository means.
 *
 * `ranking_source` is `fallback` and `rerank_score` is null because no LLM ranked
 * anything; `ranking_score` carries the relation's own deterministic confidence. That
 * keeps the fields honest against the contract in `evidence.ts`.
 */
function toEvidence(
  relation: VerifiedCrossRepositoryRelation,
  localRank: number,
  nameById: Map<string, string>,
): KnowledgeEvidence {
  const sourceName = nameById.get(relation.source.repositoryId) ?? relation.source.repositoryId;
  const targetName = nameById.get(relation.target.repositoryId) ?? relation.target.repositoryId;

  const metadata: CrossRepositoryRelationEvidenceMetadata = {
    relation_id: relation.relationId,
    relation_type: relation.type,
    source_repository_id: relation.source.repositoryId,
    source_repository_name: sourceName,
    target_repository_id: relation.target.repositoryId,
    target_repository_name: targetName,
    source_code_graph_id: relation.source.codeGraphId,
    target_code_graph_id: relation.target.codeGraphId,
    ...(relation.source.symbol !== undefined ? { source_symbol: relation.source.symbol } : {}),
    ...(relation.target.symbol !== undefined ? { target_symbol: relation.target.symbol } : {}),
    ...(relation.source.file !== undefined ? { source_file: relation.source.file } : {}),
    ...(relation.target.file !== undefined ? { target_file: relation.target.file } : {}),
    confidence: relation.confidence,
    resolver: relation.resolver,
    signals: relation.signals,
    evidence: relation.evidence.map((e) => ({ ...e })),
    // Only a verified relation reaches this function, so this is always sound.
    scope: "workspace",
  };

  const sourceLabel = relation.source.symbol ?? relation.source.file ?? sourceName;
  const targetLabel = relation.target.symbol ?? relation.target.file ?? targetName;

  return {
    repository_id: relation.source.repositoryId,
    repository_name: sourceName,
    source_type: "cross_repository_relation",
    // The relation's own id: what this evidence IS about, and re-fetchable by it.
    asset_id: relation.relationId,
    title: `${sourceName} ──${relation.type}──▶ ${targetName}`,
    location: `${endpointLocation(relation.source, sourceName)} → ${endpointLocation(relation.target, targetName)}`,
    // Verbatim: the first piece of evidence, which is always a real source line.
    snippet: relation.evidence[0]?.snippet ?? `${sourceLabel} → ${targetLabel}`,
    repository_score: null,
    local_rank: localRank,
    raw_score: null,
    rerank_score: null,
    ranking_score: relation.confidence,
    ranking_source: "fallback",
    metadata,
  };
}
