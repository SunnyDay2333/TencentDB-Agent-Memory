/**
 * KnowledgeEvidence — the one evidence DTO every Workspace query returns.
 *
 * Hard rule: an evidence item MUST keep its original location. A natural-language
 * summary without `asset_id` + `location` is not evidence — the Agent can no longer
 * verify it or re-read the source. This service returns evidence; the Agent reasons.
 *
 * Field naming is snake_case because this interface IS the wire format: it is
 * serialised straight into the API response and into the MCP tool result, and the rest
 * of this service's DTOs are snake_case too.
 *
 * Scores, and what each one may be compared against:
 *
 *   repository_score  How well the owning REPOSITORY matched the query (routing).
 *                     Comparable between repositories within one response. Says
 *                     nothing about this particular page.
 *   local_rank        1-based position inside its own wiki's result list. Comparable
 *                     only within that wiki.
 *   raw_score         The wiki engine's own score (BM25). A LOCAL DIAGNOSTIC ONLY.
 *                     BM25 is computed against one index's corpus statistics, so an
 *                     8.4 from a 12-page wiki and an 8.4 from a 2000-page wiki are not
 *                     the same quantity. Never order across wikis by this.
 *   rerank_score      Semantic relevance of THIS candidate to the query, produced by
 *                     the LLM reranker. Present only when `ranking_source === "llm"`.
 *                     This is the only genuinely cross-repository relevance signal.
 *   ranking_score     The score the final ordering actually used. Equals rerank_score
 *                     under `llm`; under `fallback` it is a deterministic blend of
 *                     routing score and local-rank prior — useful for ordering, but
 *                     NOT a semantic judgement, which is why it is a separate field
 *                     and why rerank_score stays null there.
 *   ranking_source    Which of the two produced `ranking_score`. Always present, so a
 *                     consumer never has to guess whether it is reading a semantic
 *                     score or a fallback heuristic.
 *
 * There is deliberately no `fusion_score`. The prototype's cross-wiki RRF summed
 * 1/(60+rank) over per-wiki lists whose candidate keys included the wiki identity, so
 * no candidate ever appeared in two lists and the "fusion" degenerated into a
 * relabelling of local rank. It was not a relevance signal and has been removed.
 */

/** Evidence modality. Phase 1 emits `wiki`; `code_graph` reuses this exact envelope. */
export type KnowledgeEvidenceSourceType = "wiki" | "code_graph";

/** Which component decided the final ordering. */
export type EvidenceRankingSource = "llm" | "fallback";

export interface KnowledgeEvidence {
  /** Owning `repo-…`. Kept even when two repositories bind the same wiki. */
  repository_id: string;
  repository_name: string;

  source_type: KnowledgeEvidenceSourceType;
  /** `wiki-…` today, `cg-…` once code evidence lands. */
  asset_id: string;

  title: string;
  /**
   * Stable, re-readable location:
   *   - wiki       → page ref / relative path (e.g. `wiki/concepts/indexing.md`)
   *   - code_graph → `file#Symbol:start-end` (later phase)
   */
  location: string;
  /** Verbatim from the underlying engine — never LLM-authored. */
  snippet: string;

  /** Routing score of the owning repository. Null in exhaustive mode (no routing ran). */
  repository_score: number | null;
  /** 1-based rank inside its own asset. */
  local_rank: number;
  /** Engine score; local diagnostic only. Null when the engine exposes none. */
  raw_score: number | null;
  /** Semantic rerank score. Null unless `ranking_source === "llm"`. */
  rerank_score: number | null;
  /** The score the final ordering used. See the module comment. */
  ranking_score: number;
  ranking_source: EvidenceRankingSource;

  metadata: Record<string, unknown>;
}

/** Wiki-specific `metadata` payload carried inside `KnowledgeEvidence`. */
export interface WikiEvidenceMetadata extends Record<string, unknown> {
  wiki_id: string;
  wiki_name: string;
  page_ref: string;
  page_type: string;
  /** Graph-expansion hop distance from a BM25 seed (0 = direct hit). */
  hop?: number;
}

/**
 * Stable per-response candidate id (`c1`, `c2`, …).
 *
 * The reranker addresses candidates by this id instead of by title or index: an LLM
 * that echoes a title can silently rename it, and an index is easy to shift by one.
 * An opaque id either round-trips exactly or is rejected.
 */
export function candidateId(index: number): string {
  return `c${index + 1}`;
}
