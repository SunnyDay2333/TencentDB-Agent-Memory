/**
 * Path ordering — deterministic, and explainable without running it.
 *
 * No LLM ranks anything here, for the same reason `relation-search.ts` has no reranker:
 * a path's ordering signals are all facts the caller can re-derive (its semantic, its
 * confidence, its length, how much evidence it carries), and replacing them with a
 * model score would swap a number a reader can check for one they cannot.
 *
 * The order, and why:
 *
 *   1. SEMANTIC SPECIFICITY. A path that means something outranks a path that only
 *      connects. `graph_connectivity` is a real answer but it is the weakest one, and a
 *      caller scanning the first result should see the strongest claim available.
 *   2. CONFIDENCE. Bounded above by the weakest edge and reduced by every join, so a
 *      higher value really is a better-evidenced chain.
 *   3. HOPS, fewer first. A shorter chain rests on fewer composition assumptions.
 *   4. EVIDENCE COUNT, more first. Between two otherwise equal paths, prefer the one a
 *      reader can check in more places.
 *   5. PATH ID. Not a quality signal — a tie-break, so two identical runs return the
 *      same order.
 */

import type { VerifiedWorkspacePath, WorkspacePathSemantic } from "./types.js";

/**
 * 1 for a path that states a meaning, 0 for one that only states connectivity.
 *
 * `static_dependency` and `request_flow` are deliberately equal: they are incomparable
 * claims about different things, and inventing a preference between them would be a
 * judgement this layer has no basis for.
 */
export function semanticSpecificity(semantic: WorkspacePathSemantic): number {
  return semantic === "graph_connectivity" ? 0 : 1;
}

export function comparePaths(a: VerifiedWorkspacePath, b: VerifiedWorkspacePath): number {
  return (
    semanticSpecificity(b.semantic) - semanticSpecificity(a.semantic) ||
    b.confidence - a.confidence ||
    a.hops - b.hops ||
    b.evidenceCount - a.evidenceCount ||
    a.pathId.localeCompare(b.pathId)
  );
}

/** Sorts a copy — the traversal's own array is not reordered under it. */
export function rankPaths(paths: VerifiedWorkspacePath[]): VerifiedWorkspacePath[] {
  return [...paths].sort(comparePaths);
}
