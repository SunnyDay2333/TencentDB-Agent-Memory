/**
 * Deterministic wiki-search fixtures for cross-repository search tests.
 *
 * No LLM, no network, no real index — the injected `searchWiki` seam is replaced by a
 * table of canned hits so fusion, attribution and partial-failure behaviour can be
 * asserted exactly. (A companion test drives the REAL wiki engine over on-disk
 * markdown; this fixture is for the cases that need precise control over ranks.)
 */

import type { SearchResponse, SearchResult } from "../../engines/wiki/types.js";
import type { WikiSearchFn } from "../../retrieval/workspace-retriever.js";

export interface FakeHit {
  path: string;
  title?: string;
  snippet?: string;
  score?: number;
  type?: string;
}

export interface FakeWikiSearchOptions {
  /** wikiId → hits, in engine rank order. */
  hits: Record<string, FakeHit[]>;
  /** wikiIds whose search throws, mapped to the error message. */
  errors?: Record<string, string>;
  /** Records every (wikiId, query, limit) call, in invocation order. */
  calls?: Array<{ wikiId: string; query: string; limit: number }>;
  /** Resolve asynchronously so bounded concurrency is actually exercised. */
  async?: boolean;
  /** Called on entry/exit so a test can observe peak in-flight count. */
  onEnter?: (wikiId: string) => void;
  onExit?: (wikiId: string) => void;
}

function toSearchResult(hit: FakeHit, index: number): SearchResult {
  return {
    path: hit.path,
    title: hit.title ?? hit.path,
    snippet: hit.snippet ?? `snippet for ${hit.path}`,
    // Descending default scores keep the hit order meaningful even when unspecified.
    score: hit.score ?? 10 - index,
    type: hit.type ?? "concept",
    hop: 0,
  };
}

export function makeFakeWikiSearch(opts: FakeWikiSearchOptions): WikiSearchFn {
  return (wikiId, query, limit) => {
    opts.calls?.push({ wikiId, query, limit });
    opts.onEnter?.(wikiId);

    const fail = opts.errors?.[wikiId];
    const build = (): SearchResponse => {
      if (fail) throw new Error(fail);
      const results = (opts.hits[wikiId] ?? []).slice(0, limit).map(toSearchResult);
      return { results, links: [], count: results.length };
    };

    if (!opts.async) {
      try {
        return build();
      } finally {
        opts.onExit?.(wikiId);
      }
    }

    return new Promise<SearchResponse>((resolve, reject) => {
      setTimeout(() => {
        try {
          resolve(build());
        } catch (err) {
          reject(err);
        } finally {
          opts.onExit?.(wikiId);
        }
      }, 1);
    });
  };
}
