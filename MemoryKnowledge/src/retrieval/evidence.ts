/**
 * KnowledgeEvidence — the one evidence DTO every composite-asset query returns
 * (cross-repository design §7.2).
 *
 * Phase 2 fills it from wiki hits; a later phase reuses the exact same outer
 * shape for code evidence (`source_type: "code"`), so the Harness only ever has
 * to learn one envelope.
 *
 * Hard rule: an evidence item MUST keep the original location. Returning a
 * natural-language summary without `asset_id` + `location` is not evidence —
 * the Harness can no longer verify or re-read it.
 */

export type KnowledgeEvidenceSourceType = "wiki" | "code";

export interface KnowledgeEvidence {
  /** Owning `repo-...`. Kept even when two repositories bind the same wiki. */
  repository_id: string;
  repository_name: string;
  source_type: KnowledgeEvidenceSourceType;
  /** `wiki-...` today, `cg-...` once code evidence lands. */
  asset_id: string;
  title: string;
  /**
   * Stable, re-readable location:
   *   - wiki → page ref / relative path (e.g. `wiki/concepts/indexing.md`)
   *   - code → `file#Symbol:start-end` (later phase)
   */
  location: string;
  /** Verbatim snippet from the underlying engine — never LLM-authored. */
  snippet: string;
  /** Rank inside its own asset (1-based). */
  local_rank: number;
  /** Raw engine score (BM25 for wiki). Null when the engine exposes no score. */
  raw_score: number | null;
  /**
   * Cross-asset ranking score (RRF). Raw scores from different BM25 indexes are
   * NOT comparable, so only this field may be used to order across assets.
   */
  fusion_score: number;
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
