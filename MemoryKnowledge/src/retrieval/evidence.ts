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

/**
 * Evidence modality. Phase 1 emits `wiki`; `code_graph` and
 * `cross_repository_relation` reuse this exact envelope.
 *
 * `cross_repository_relation` is the only modality whose evidence is about a
 * relationship rather than a location, and it is the only one allowed to carry
 * `scope: "workspace"`. See `CrossRepositoryRelationEvidenceMetadata`.
 */
export type KnowledgeEvidenceSourceType = "wiki" | "code_graph" | "cross_repository_relation";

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
   *   - code_graph → `path/to/file.ts#Symbol:startLine-endLine`
   */
  location: string;
  /** Verbatim from the underlying engine — never LLM-authored. */
  snippet: string;

  /** Routing score of the owning repository. Null in exhaustive mode (no routing ran). */
  repository_score: number | null;
  /** 1-based rank inside its own asset. */
  local_rank: number;
  /**
   * The producing engine's own score — BM25 for wiki, the graph's relevance score for
   * code. A LOCAL DIAGNOSTIC ONLY: scores come from one index's statistics, so they are
   * not comparable across wikis, across repositories, or between the two modalities.
   * Null when the engine exposes none.
   */
  raw_score: number | null;
  /** Semantic rerank score. Null unless `ranking_source === "llm"`. */
  rerank_score: number | null;
  /** The score the final ordering used. See the module comment. */
  ranking_score: number;
  ranking_source: EvidenceRankingSource;

  metadata: Record<string, unknown>;
}

/**
 * Code-specific `metadata` payload carried inside `KnowledgeEvidence`.
 *
 * There is deliberately no separate `CodeEvidence` type. Wiki and code answers differ in
 * what they point AT, not in what a consumer has to do with them — both need repository
 * provenance, a re-readable location and a verbatim snippet — so they share the envelope
 * and differ only in `source_type` and this payload. One evidence pipeline, one reranker,
 * one set of stats.
 */
export interface CodeEvidenceMetadata extends Record<string, unknown> {
  code_graph_id: string;
  /** Symbol name as the graph knows it. */
  symbol: string;
  /** `function` | `method` | `class` | `interface` | … whatever the language produced. */
  symbol_type: string;
  /** Fully-qualified name when the language has one (e.g. `AuthService::login`). */
  qualified_name?: string;
  /** Repository-relative path. */
  file: string;
  line?: number;
  end_line?: number;
  language?: string;
  signature?: string;
  /** Which query produced this item. */
  operation: CodeRetrievalOperation;
  /**
   * ALWAYS `"repository"`. Callers/callees are resolved inside a single repository's
   * graph; this service does not join graphs, so a relation never crosses a repository
   * boundary. The field exists so that guarantee is visible in the payload rather than
   * only in documentation.
   */
  scope: "repository";
  /** For `callers`/`callees`: the symbol the relation was resolved against. */
  related_to?: string;
  /** Edge kind the graph reported for the relation (e.g. `calls`). */
  edge_kind?: string;
  /** Graph's confidence in resolving the relation, when it reported one. */
  confidence?: number;
}

/** Code operations this phase supports. `impact` is deliberately absent — see the README. */
export type CodeRetrievalOperation = "search" | "callers" | "callees";

/**
 * Cross-repository relation `metadata`, carried inside `KnowledgeEvidence`.
 *
 * The one field that changes what a consumer may conclude is `scope`.
 *
 *   `scope: "repository"`  (code evidence) — the relation holds INSIDE one repository.
 *                          Two such items never compose into a chain across repositories.
 *   `scope: "workspace"`   (this type)     — the edge genuinely crosses a repository
 *                          boundary and was confirmed against source.
 *
 * ONLY a verified relation may carry `scope: "workspace"`. A RelationCandidate — an
 * unresolved import, an ambiguous package name, an HTTP call whose callee could not be
 * identified — is never emitted as evidence at all. The distinction is the whole point
 * of the layer, so it is visible in every payload rather than only in documentation.
 */
export interface CrossRepositoryRelationEvidenceMetadata extends Record<string, unknown> {
  relation_id: string;
  relation_type: string;

  source_repository_id: string;
  source_repository_name: string;
  target_repository_id: string;
  target_repository_name: string;

  source_code_graph_id: string;
  target_code_graph_id: string;

  source_symbol?: string;
  target_symbol?: string;
  source_file?: string;
  target_file?: string;

  /** Deterministic sum of `signals`; reproducible by hand from them. */
  confidence: number;
  /** Which resolver produced it — provenance, not decoration. */
  resolver: string;
  /** The signals that produced `confidence`, so the number stays explainable. */
  signals: Array<{ type: string; weight: number; description?: string }>;
  /** Every supporting file/line/snippet, so the claim can be re-read at the source. */
  evidence: Array<Record<string, unknown>>;

  /** Always `"workspace"`. A verified cross-repository edge, never a local one. */
  scope: "workspace";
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
