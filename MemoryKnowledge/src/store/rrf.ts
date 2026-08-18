/**
 * Reciprocal Rank Fusion for cross-asset ranking (design §8.3).
 *
 * Why rank fusion at all: BM25 scores are computed per index, against that index's
 * own corpus statistics. A 8.42 from a 12-page wiki and a 8.42 from a 2000-page wiki
 * mean different things, so raw scores must never be compared across wikis. RRF throws
 * the magnitudes away and keeps only each hit's *rank inside its own list*:
 *
 *     rrfScore(d) = Σ_i 1 / (k + rank_i(d))
 *
 * `k` is fixed at 60 (the value the original RRF paper settled on) and is deliberately
 * NOT a user-facing parameter — exposing it would let callers silently reshape ranking
 * between calls and make results unreproducible.
 *
 * The sum matters when one document is reachable through several lists; with the
 * `repository_id + wiki_id + page_ref` dedup key that normally means a duplicate candidate
 * from one engine, so the general form is kept rather than assuming a single term.
 *
 * Ordering is fully deterministic — equal scores fall through a fixed tie-break chain
 * (project order → wiki id → page ref), so the same inputs always produce the same page.
 */

/** Fixed RRF constant. Internal by design; see the module comment. */
export const RRF_K = 60;

export interface RankedCandidate<T> {
  /** Dedup identity: `repository_id + wiki_id + page_ref`. */
  key: string;
  /** Position of the owning project inside the collection — first tie-break. */
  repositoryOrder: number;
  /** Second tie-break. */
  wikiId: string;
  /** Third tie-break. */
  pageRef: string;
  /** 1-based rank inside its own wiki's result list. */
  localRank: number;
  payload: T;
}

export interface FusedResult<T> {
  key: string;
  fusionScore: number;
  /** How many candidate lists contributed this key. 1 in the normal case. */
  occurrences: number;
  /** Representative candidate — the occurrence with the best (smallest) local rank. */
  payload: T;
}

/** Contribution of a single rank. Exported so tests can assert the exact formula. */
export function rrfContribution(localRank: number, k: number = RRF_K): number {
  return 1 / (k + localRank);
}

/**
 * Fuse per-wiki ranked lists into one globally ordered list.
 *
 * Candidates must arrive in a deterministic order (the caller iterates projects in
 * collection order, then wikis in binding order, then hits in engine order); float
 * addition is order-sensitive, so a stable input order is what makes the scores
 * themselves reproducible, not just the sort.
 */
export function fuseByRrf<T>(candidates: RankedCandidate<T>[], k: number = RRF_K): FusedResult<T>[] {
  interface Acc {
    key: string;
    score: number;
    occurrences: number;
    bestRank: number;
    repositoryOrder: number;
    wikiId: string;
    pageRef: string;
    payload: T;
  }

  const byKey = new Map<string, Acc>();
  for (const c of candidates) {
    const existing = byKey.get(c.key);
    if (!existing) {
      byKey.set(c.key, {
        key: c.key,
        score: rrfContribution(c.localRank, k),
        occurrences: 1,
        bestRank: c.localRank,
        repositoryOrder: c.repositoryOrder,
        wikiId: c.wikiId,
        pageRef: c.pageRef,
        payload: c.payload,
      });
      continue;
    }
    existing.score += rrfContribution(c.localRank, k);
    existing.occurrences += 1;
    // Keep the strongest occurrence as the representative so the returned snippet /
    // local_rank / raw_score describe the best hit, not an arbitrary duplicate.
    if (c.localRank < existing.bestRank) {
      existing.bestRank = c.localRank;
      existing.repositoryOrder = c.repositoryOrder;
      existing.wikiId = c.wikiId;
      existing.pageRef = c.pageRef;
      existing.payload = c.payload;
    }
  }

  return [...byKey.values()]
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.repositoryOrder !== b.repositoryOrder) return a.repositoryOrder - b.repositoryOrder;
      if (a.wikiId !== b.wikiId) return a.wikiId < b.wikiId ? -1 : 1;
      if (a.pageRef !== b.pageRef) return a.pageRef < b.pageRef ? -1 : 1;
      return 0;
    })
    .map((a) => ({ key: a.key, fusionScore: a.score, occurrences: a.occurrences, payload: a.payload }));
}
