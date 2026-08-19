/**
 * RepositoryRetriever — server-side repository routing.
 *
 * This is the component that answers "which repositories should this query be sent to?"
 * so the Agent never has to. The anti-pattern this exists to prevent:
 *
 *     Agent: list_repositories → decide itself → loop wiki_search ten times
 *
 * That burns ten round trips, ten times the context, and produces ten locally-ranked
 * result sets nobody can compare. Instead the Agent asks the Workspace one question and
 * the server routes it.
 *
 * Phase 1 routing is lexical: FTS5/BM25 over the deterministic RepositoryProfile, using
 * the same tokenizer as the wiki engine. No vector database, no embedding model, no new
 * infrastructure. The interface is deliberately narrow so a later phase can add a
 * semantic or graph-based router behind it without touching the caller.
 *
 * `routingScore` ranks REPOSITORIES against each other for one query. It is not
 * comparable across queries and it says nothing about individual pages — page-level
 * ordering is the reranker's job.
 */

import type { RepositoryRoutingConfig } from "./config.js";
import type { IRepositoryProfileStore } from "./repository-profile-store.js";
import {
  PROFILE_MATCH_FIELDS,
  profileFieldTexts,
  type ProfileMatchField,
  type RepositoryProfile,
} from "./repository-profile.js";
import { tokenize } from "../engines/wiki/index.js";

/** How a candidate earned its place — lexical hit, or deterministic fallback. */
export type RoutingSource = "lexical" | "fallback";

export interface RepositoryCandidate {
  repositoryId: string;
  repositoryName: string;
  /** Higher = better match for THIS query. Repository-level only. */
  routingScore: number;
  /** Which profile fields the query hit. Absent/empty for fallback candidates. */
  matchedFields?: string[];
  /**
   * `fallback` means the router found no lexical signal and picked this repository by a
   * deterministic rule instead. Surfaced so `routing_fallback` in the search stats can
   * never be confused with a confident routing decision.
   */
  routingSource: RoutingSource;
}

export interface RepositoryRetrieveParams {
  /**
   * Tenant scope. The published interface sketch omitted this, but every read in this
   * service is service-scoped — routing must not be the one place a workspace id alone
   * can reach another tenant's profiles.
   */
  serviceId: string;
  workspaceId: string;
  query: string;
  limit: number;
  /**
   * Repository ids in the workspace, in workspace order. Passed in rather than re-read
   * because the caller has already expanded the workspace and the order doubles as the
   * fallback's deterministic tie-break.
   */
  repositoryIds: string[];
  /** Names for the candidates, so the result is renderable without a second query. */
  repositoryNames: Map<string, string>;
}

export interface RepositoryRetriever {
  retrieve(params: RepositoryRetrieveParams): Promise<RepositoryCandidate[]>;
}

export interface LexicalRepositoryRetrieverOptions {
  profileStore: IRepositoryProfileStore;
  config: RepositoryRoutingConfig;
}

/**
 * Which profile fields a query actually hit.
 *
 * Computed from the stored profile rather than from FTS5 (which reports no per-column
 * attribution). Deterministic and cheap: the query is already tokenised, and each field's
 * token set is small. Purely diagnostic — it never changes the ranking.
 */
function matchedFieldsFor(profile: RepositoryProfile, queryTokens: string[]): string[] {
  const texts = profileFieldTexts(profile);
  const matched: ProfileMatchField[] = [];
  for (const field of PROFILE_MATCH_FIELDS) {
    const fieldTokens = new Set(tokenize(texts[field]));
    if (fieldTokens.size === 0) continue;
    // Prefix semantics, mirroring the FTS5 `"tok"*` expression the search itself used.
    const hit = queryTokens.some((q) => {
      if (fieldTokens.has(q)) return true;
      for (const t of fieldTokens) if (t.startsWith(q)) return true;
      return false;
    });
    if (hit) matched.push(field);
  }
  return matched;
}

export class LexicalRepositoryRetriever implements RepositoryRetriever {
  private readonly profileStore: IRepositoryProfileStore;
  private readonly config: RepositoryRoutingConfig;

  constructor(opts: LexicalRepositoryRetrieverOptions) {
    this.profileStore = opts.profileStore;
    this.config = opts.config;
  }

  async retrieve(params: RepositoryRetrieveParams): Promise<RepositoryCandidate[]> {
    const limit = Math.max(1, Math.min(params.limit, this.config.maxCandidates));
    if (params.repositoryIds.length === 0) return [];

    const hits = this.profileStore.search({
      serviceId: params.serviceId,
      repositoryIds: params.repositoryIds,
      query: params.query,
      limit,
    });

    if (hits.length > 0) {
      const profiles = new Map(
        this.profileStore
          .getMany(params.serviceId, hits.map((h) => h.repositoryId))
          .map((p) => [p.repositoryId, p]),
      );
      const queryTokens = tokenize(params.query);
      return hits.map((hit) => {
        const profile = profiles.get(hit.repositoryId);
        const matchedFields = profile ? matchedFieldsFor(profile, queryTokens) : [];
        return {
          repositoryId: hit.repositoryId,
          repositoryName:
            profile?.name ?? params.repositoryNames.get(hit.repositoryId) ?? hit.repositoryId,
          routingScore: hit.score,
          ...(matchedFields.length > 0 ? { matchedFields } : {}),
          routingSource: "lexical" as const,
        };
      });
    }

    // ── Deterministic fallback ──
    // No lexical signal anywhere in the workspace. Returning nothing would report "no
    // evidence exists" for what is really "the router could not tell", so take the first
    // N repositories in workspace order — stable, explainable, and flagged as fallback so
    // the caller reports `routing_fallback: true` rather than passing it off as routing.
    const fallbackCount = Math.min(this.config.fallbackLimit, limit, params.repositoryIds.length);
    return params.repositoryIds.slice(0, fallbackCount).map((repositoryId) => ({
      repositoryId,
      repositoryName: params.repositoryNames.get(repositoryId) ?? repositoryId,
      routingScore: 0,
      routingSource: "fallback" as const,
    }));
  }
}

/**
 * Baseline router: every repository in the workspace, workspace order, no scoring.
 *
 * This is what the prototype did implicitly on every request. It is kept as an explicit,
 * named strategy so `retrieval_mode: "exhaustive"` can be measured against routed mode in
 * benchmarks and used as a debug escape hatch — but it is never the production default,
 * and it never silently replaces routing when a workspace happens to be small.
 */
export class ExhaustiveRepositoryRetriever implements RepositoryRetriever {
  async retrieve(params: RepositoryRetrieveParams): Promise<RepositoryCandidate[]> {
    return params.repositoryIds.map((repositoryId) => ({
      repositoryId,
      repositoryName: params.repositoryNames.get(repositoryId) ?? repositoryId,
      routingScore: 0,
      routingSource: "fallback" as const,
    }));
  }
}
